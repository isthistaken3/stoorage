/**
 * Background work for file storage, done by one Durable Object so that two jobs never overlap:
 *   - gives back space reserved by canceled or abandoned uploads, once Backblaze has nothing left of them
 *   - permanently deletes what people asked for, and what's been in the recycle bin for 30 days
 *   - backs up the database every day
 *   - compares the database with the bucket every day
 *   - checks subscriptions and payments with Square, in case one of its notices was missed (billing-sync.ts)
 *
 * It wakes itself every hour, and sooner when storage.ts asks. A Cron Trigger (wrangler.jsonc) also wakes it, in
 * case that ever stops. The free plan allows 50 outside
 * requests each time, so big jobs are done in steps. This is the only code that deletes people's
 * files from Backblaze, and it only deletes versions the database has already marked.
 */
import { DurableObject } from "cloudflare:workers";
import type { Database } from "./auth-server";
import { B2, B2Error, isB2Ready } from "./b2";
import { reconcile } from "./billing-sync";
import { audit, finishUpload, KEEP_DELETED_DAYS, markPurged, MAX_FREE_BYTES, SENDING_TIME, type Reservation, type StorageEnv } from "./storage";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REQUESTS = 40; // Out of 50, leaving room for retries.
const KEEP_BACKUPS = 14;
const ROWS_PER_READ = 1000;
const ROWS_AT_ONCE = 20_000; // A database up to this size is backed up as of one exact moment.
/** Short-lived sign-in data. Leaving it out means a stolen backup can't be used to sign in as someone. */
const NOT_BACKED_UP = ["sessions", "auth_verifications", "auth_rate_limits", "d1_migrations"];
/** Tables others refer to come first. Any table not listed is added at the end. */
const BACKUP_ORDER = ["users", "auth_identities", "passkeys", "storage_usage", "storage_totals", "folders", "files", "file_versions", "upload_reservations",
  "billing_settings", "subscription_plans", "billing_customers", "subscriptions", "subscription_history", "billing_payments", "billing_payment_history"];
/**
 * A restored database only knows what was true when it was backed up, so nobody's paid storage counts until Square has been
 * asked again. That starts with the next hourly check, or someone's next upload.
 */
const ASK_SQUARE_AGAIN = "UPDATE subscriptions SET verified_until = NULL, synced_at = NULL, last_attempt_at = NULL;";

const isoTime = (offset = 0): string => new Date(Date.now() + offset).toISOString();
const logProblem = (error: unknown) => console.error("Storage job failed:", error);

interface Check {
  startedAt: string;
  step: "files" | "uploads";
  after?: { key: string; versionId: string };
  lastKey: string;
  objects: number;
  backupBytes: number;
  unknownFiles: number;
  unknownBytes: number;
  missing: string[];
  examples: string[];
}

interface Backup {
  name: string;
  part: number;
  tables: string[];
  row: number;
}

export class StorageJobs extends DurableObject<StorageEnv> {
  private requests = 0;

  private get storage() {
    return (this.ctx as any).storage as {
      kv: { get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): void };
      getAlarm(): Promise<number | null>;
      setAlarm(time: number): Promise<void>;
    };
  }

  private get db(): Database {
    return this.env.DB;
  }

  /** Starts work within moments. `checkNow` also compares the bucket with the database. */
  async wake(checkNow = false): Promise<void> {
    if (checkNow && !this.storage.kv.get<Check>("check")) this.storage.kv.put("check-due", true);
    const next = await this.storage.getAlarm();
    if (next === null || next > Date.now() + 500) await this.storage.setAlarm(Date.now());
  }

  async alarm(): Promise<void> {
    // Set first, so the hourly routine carries on even if something below fails.
    await this.storage.setAlarm(Date.now() + HOUR);
    await this.forgetOldSignIns().catch(logProblem);
    this.requests = 0;
    let more = await this.checkBilling().catch((error) => (logProblem(error), false));
    if (!isB2Ready(this.env)) {
      if (more) await this.storage.setAlarm(Date.now() + 1000);
      return;
    }
    const b2 = new B2(this.env);
    // One job failing doesn't stop the others. Unfinished work is tried again next time.
    for (const job of [this.closeUploads, this.deleteForever, this.backUp, this.compare]) {
      if (this.requests >= REQUESTS) {
        more = true;
        break;
      }
      try {
        more = await job.call(this, b2) || more;
      } catch (error) {
        logProblem(error);
      }
    }
    await this.warnIfLate().catch(logProblem);
    if (more) await this.storage.setAlarm(Date.now() + 1000);
  }

  private async checkBilling(): Promise<boolean> {
    const { requests, more, problems } = await reconcile(this.env);
    this.requests += requests;
    if (problems.length) {
      await this.tellAdmins("admin_billing_problem", "Some subscriptions need looking at", `${problems.join(". ")}. See subscription-recovery.md.`);
    }
    return more;
  }

  /** Expired sessions and codes don't work any more, but still hold IP addresses. */
  private async forgetOldSignIns(): Promise<void> {
    const yesterday = isoTime(-DAY);
    await this.db.batch(["sessions", "auth_verifications"].map((table) =>
      this.db.prepare(`DELETE FROM ${table} WHERE expires_at < ?`).bind(yesterday)));
  }

  /** Backups and checks run unseen, so say so when they stop working. */
  private async warnIfLate(): Promise<void> {
    const { kv } = this.storage;
    const since = kv.get<string>("watching-since");
    if (!since) kv.put("watching-since", isoTime());
    const start = since ?? isoTime();
    const last = await this.db.prepare("SELECT backed_up_at AS backup, checked_at AS checked FROM storage_totals WHERE id = 1")
      .first<{ backup: string | null; checked: string | null }>();
    if ((last?.backup ?? start) < isoTime(-3 * DAY)) {
      await this.tellAdmins("admin_backup_late", "The database hasn't been backed up for 3 days",
        "Download a copy yourself with \"npx wrangler d1 export\" (see storage-recovery.md), then look at the Worker's logs.");
    }
    if ((last?.checked ?? start) < isoTime(-1.5 * DAY)) {
      await this.tellAdmins("admin_check_late", "The daily storage check isn't finishing",
        "Uploads stop if it hasn't worked for 2 days. Look at the Worker's logs, and check that the Backblaze key still works.");
    }
  }

  /** Once, until it's been read. */
  private async tellAdmins(type: string, title: string, body: string): Promise<void> {
    await this.db.prepare(
      `INSERT INTO notifications (user_id, type, title, body, link) SELECT id, ?1, ?2, ?3, '/files' FROM users WHERE role = 'admin'
         AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = users.id AND n.type = ?1 AND n.read_at IS NULL)`,
    ).bind(type, title, body).run();
  }

  // ---------------------------------------------------------------- Canceled and abandoned uploads

  private async closeUploads(b2: B2): Promise<boolean> {
    const { results } = await this.db.prepare(
      `SELECT * FROM upload_reservations WHERE status = 'pending' AND (closed_at IS NOT NULL OR expires_at < ?) ORDER BY expires_at LIMIT 100`,
    ).bind(isoTime()).all<Reservation>();
    let waiting = false;
    for (const upload of results) {
      if (this.requests + 8 > REQUESTS) return true;
      // Data may still be on its way to B2. Wait, so it can't arrive after the clean-up.
      if (upload.sending_at && upload.sending_at > isoTime(-SENDING_TIME)) {
        waiting = true;
        continue;
      }
      try {
        await this.closeUpload(b2, upload);
      } catch (error) {
        logProblem(error); // The space stays reserved until this works.
      }
    }
    if (waiting) await this.storage.setAlarm(Date.now() + 60_000);
    return false;
  }

  private async closeUpload(b2: B2, upload: Reservation): Promise<void> {
    const key = upload.b2_object_key;
    if (!upload.closed_at) {
      // It ran out of time. If everything did arrive, keep the file rather than throwing it away.
      this.requests += 1;
      if (await finishUpload(this.db, b2, upload.id)) return;
      const closed = await this.db.prepare(
        "UPDATE upload_reservations SET closed_at = ? WHERE id = ? AND status = 'pending' AND closed_at IS NULL",
      ).bind(isoTime(), upload.id).run();
      if (!closed.meta.changes) return;
    }
    // From here on it can't be finished, so nothing will ever refer to what's stored under this key.
    if (upload.part_size) {
      this.requests += 2;
      if (upload.b2_upload_id) await b2.abortMultipart(key, upload.b2_upload_id);
      for (const left of (await b2.listMultipart(key)).uploads) {
        if (left.key !== key) continue;
        this.requests += 1;
        await b2.abortMultipart(key, left.uploadId);
      }
      if ((await b2.listMultipart(key)).uploads.some((left) => left.key === key)) throw new Error(`Upload ${upload.id} wouldn't cancel`);
      this.requests += 1;
    }
    this.requests += 1;
    for (const stored of await b2.versions(key)) {
      this.requests += 2;
      await b2.deleteVersion(key, stored.versionId);
    }
    const expired = !upload.closed_at || upload.closed_at > upload.expires_at;
    await this.db.prepare("UPDATE upload_reservations SET status = ? WHERE id = ? AND status = 'pending' AND closed_at IS NOT NULL")
      .bind(expired ? "expired" : "canceled", upload.id).run();
  }

  // ---------------------------------------------------------------- Permanent deletion

  private async deleteForever(b2: B2): Promise<boolean> {
    const old = isoTime(-KEEP_DELETED_DAYS * DAY);
    const now = isoTime();
    const [files, , versions] = await this.db.batch([
      this.db.prepare("UPDATE files SET purging_at = ? WHERE deleted_at < ? AND purging_at IS NULL").bind(now, old),
      this.db.prepare("UPDATE folders SET purging_at = ? WHERE deleted_at < ? AND purging_at IS NULL").bind(now, old),
      this.db.prepare(`UPDATE file_versions SET purging_at = ? WHERE superseded_at < ? AND purging_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM files WHERE current_version_id = file_versions.id AND files.id = file_versions.file_id)`).bind(now, old),
      markPurged(this.db),
    ]);
    if (files.meta.changes || versions.meta.changes) {
      await audit(this.db, null, "storage.kept_time_ended", "files", null, { files: files.meta.changes, versions: versions.meta.changes }).run();
    }

    const { results } = await this.db.prepare(
      "SELECT id, b2_object_key, b2_version_id FROM file_versions WHERE purging_at IS NOT NULL ORDER BY purging_at LIMIT 21",
    ).all<{ id: string; b2_object_key: string; b2_version_id: string }>();
    let deleted = 0;
    for (const version of results.slice(0, 20)) {
      if (this.requests + 2 > REQUESTS) break;
      this.requests += 2;
      try {
        // Only once Backblaze confirms it's gone is the row removed, which gives the space back.
        await b2.deleteVersion(version.b2_object_key, version.b2_version_id);
        await this.db.prepare("DELETE FROM file_versions WHERE id = ? AND purging_at IS NOT NULL").bind(version.id).run();
        deleted++;
      } catch (error) {
        logProblem(error);
      }
    }

    await this.db.batch([
      this.db.prepare("DELETE FROM files WHERE purging_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM file_versions WHERE file_id = files.id)"),
      // Anything deleted on its own earlier no longer has a folder to go back to.
      this.db.prepare(`UPDATE files SET folder_id = NULL WHERE purging_at IS NULL AND deleted_at IS NOT NULL
        AND folder_id IN (SELECT id FROM folders WHERE purging_at IS NOT NULL)`),
      this.db.prepare(`UPDATE folders SET parent_id = NULL WHERE deleted_at IS NOT NULL
        AND parent_id IN (SELECT id FROM folders WHERE purging_at IS NOT NULL)`),
      this.db.prepare("UPDATE upload_reservations SET folder_id = NULL WHERE folder_id IN (SELECT id FROM folders WHERE purging_at IS NOT NULL)"),
      this.db.prepare(`DELETE FROM folders WHERE purging_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM files WHERE folder_id = folders.id)
        AND NOT EXISTS (SELECT 1 FROM folders inside WHERE inside.parent_id = folders.id)`),
      this.db.prepare("DELETE FROM upload_reservations WHERE status <> 'pending' AND created_at < ?").bind(old),
    ]);
    // Carry on straight away only while it's working, so a problem at Backblaze can't cause a busy loop.
    return deleted > 0 && results.length > deleted;
  }

  // ---------------------------------------------------------------- Daily database backup

  private async backUp(b2: B2): Promise<boolean> {
    if (this.storage.kv.get("check")) return false; // Would confuse a comparison that's under way.
    let backup = this.storage.kv.get<Backup>("backup");
    if (!backup) {
      const last = await this.db.prepare("SELECT backed_up_at AS at FROM storage_totals WHERE id = 1").first<{ at: string | null }>();
      if (last?.at && last.at > isoTime(-DAY + HOUR / 2)) return false;
      const { results } = await this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
      const names = results.map((row) => row.name).filter((name) => !/^(sqlite|_cf)_/.test(name) && !NOT_BACKED_UP.includes(name));
      const place = (name: string) => (BACKUP_ORDER.indexOf(name) + 1 || 99);
      backup = { name: isoTime().slice(0, 19).replace(/:/g, "-"), part: 1, tables: names.sort((a, b) => place(a) - place(b)), row: 0 };
      await this.removeOldBackups(b2);
    }

    const first = backup.part === 1;
    const { results: triggers } = await this.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all<{ name: string; sql: string }>();
    // The triggers would count everything a second time, so they're removed while the data goes back in.
    const lines = ["PRAGMA defer_foreign_keys = on;"];
    if (first) lines.push(...triggers.map(({ name }) => `DROP TRIGGER IF EXISTS "${name}";`), "DELETE FROM storage_totals;");

    let tables = backup.tables;
    let row = backup.row;
    if (first) {
      // A small database is read in one transaction, so the backup is one exact moment.
      const counts = await this.db.batch<any>(tables.map((table) => this.db.prepare(`SELECT count(*) AS n FROM "${table}"`)));
      if (counts.reduce((sum, count) => sum + count.results[0].n, 0) <= ROWS_AT_ONCE) {
        const all = await this.db.batch<any>(tables.map((table) => this.db.prepare(`SELECT * FROM "${table}"`)));
        tables.forEach((table, index) => lines.push(...all[index].results.map((item: object) => insertLine(table, item))));
        tables = [];
      }
    }
    for (let reads = 0; tables.length && reads < 10; reads++) {
      const { results } = await this.db.prepare(`SELECT rowid AS "_row", * FROM "${tables[0]}" WHERE rowid > ? ORDER BY rowid LIMIT ${ROWS_PER_READ}`)
        .bind(row).all<any>();
      for (const { _row, ...item } of results) {
        lines.push(insertLine(tables[0], item));
        row = _row;
      }
      if (results.length < ROWS_PER_READ) [tables, row] = [tables.slice(1), 0];
    }
    const done = !tables.length;
    if (done) lines.push(ASK_SQUARE_AGAIN, ...triggers.map(({ sql }) => `${sql};`), `-- End of backup ${backup.name}`);

    const zipped = new Response(new Blob([lines.join("\n") + "\n"]).stream().pipeThrough(new CompressionStream("gzip")));
    const data = new Uint8Array(await zipped.arrayBuffer());
    // Backups count towards the service's limit as well, or 9.5 GB if it's been set lower. If one doesn't fit, it isn't made.
    const room = await this.db.prepare(
      `UPDATE storage_totals SET unaccounted_bytes = unaccounted_bytes + ?1 WHERE id = 1 AND used_bytes + reserved_bytes + unaccounted_bytes + ?1 <= max(limit_bytes, ${MAX_FREE_BYTES})`,
    ).bind(data.length).run();
    if (!room.meta.changes) throw new Error("There's no room for a database backup");
    this.requests += 1;
    const key = `backups/${backup.name}_part-${String(backup.part).padStart(3, "0")}${done ? "-last" : ""}.sql.gz`;
    try {
      await b2.put(key, data, data.length, "application/gzip");
    } catch (error) {
      if (error instanceof B2Error) { // A clear "no": nothing was stored, so don't count it.
        await this.db.prepare("UPDATE storage_totals SET unaccounted_bytes = max(0, unaccounted_bytes - ?) WHERE id = 1").bind(data.length).run();
      }
      throw error;
    }
    if (done) {
      this.storage.kv.delete("backup");
      await this.db.prepare("UPDATE storage_totals SET backed_up_at = ? WHERE id = 1").bind(isoTime()).run();
    } else {
      this.storage.kv.put("backup", { ...backup, part: backup.part + 1, tables, row });
    }
    return !done;
  }

  /** Keeps the newest 14 days of backups. */
  private async removeOldBackups(b2: B2): Promise<void> {
    this.requests += 1;
    const stored = (await b2.list("backups/")).objects;
    const nameOf = (key: string) => key.split("_part-")[0];
    const keep = new Set([...new Set(stored.map((object) => nameOf(object.key)))].sort().slice(-(KEEP_BACKUPS - 1)));
    for (const object of stored.filter((item) => !keep.has(nameOf(item.key))).slice(0, 10)) {
      this.requests += 2;
      await b2.deleteVersion(object.key, object.versionId);
      await this.db.prepare("UPDATE storage_totals SET unaccounted_bytes = max(0, unaccounted_bytes - ?) WHERE id = 1").bind(object.size).run();
    }
  }

  // ---------------------------------------------------------------- Daily comparison with the bucket

  /**
   * Goes through everything in the bucket and matches it with the database. It reports problems
   * but never deletes a file because of one. If it can't finish, uploads stop after 48 hours.
   */
  private async compare(b2: B2): Promise<boolean> {
    const { kv } = this.storage;
    let check = kv.get<Check>("check");
    if (!check) {
      const last = await this.db.prepare("SELECT checked_at AS at FROM storage_totals WHERE id = 1").first<{ at: string | null }>();
      if (!kv.get("check-due") && last?.at && last.at > isoTime(-DAY + HOUR / 2)) return false;
      check = {
        startedAt: isoTime(), step: "files", lastKey: "", objects: 0, backupBytes: 0, unknownFiles: 0, unknownBytes: 0, missing: [], examples: [],
      };
    }

    while (check.step === "files") {
      if (this.requests + 1 > REQUESTS) return kv.put("check", check), true;
      this.requests += 1;
      const { objects, next } = await b2.list("", check.after);
      const upTo = next?.key ?? "\uffff";
      // Read after the listing, in one transaction. Anything listed was reserved before it was stored.
      const [versions, uploads] = await this.db.batch<any>([
        this.db.prepare(`SELECT b2_object_key AS key, b2_version_id AS versionId, size_bytes AS size, created_at, file_id FROM file_versions
          WHERE b2_object_key >= ? AND b2_object_key <= ?`).bind(check.lastKey, upTo),
        this.db.prepare("SELECT b2_object_key AS key FROM upload_reservations WHERE status = 'pending'"),
      ]);
      const known = new Map<string, any>(versions.results.map((row: any) => [`${row.key} ${row.versionId}`, row]));
      const uploading = new Set(uploads.results.map((row: any) => row.key));
      const seen = new Set<string>();
      for (const object of objects) {
        check.objects += 1;
        const row = known.get(`${object.key} ${object.versionId}`);
        if (row && row.size === object.size) {
          seen.add(row.key);
        } else if (object.key.startsWith("backups/")) {
          check.backupBytes += object.size;
        } else if (!uploading.has(object.key)) {
          check.unknownFiles += 1;
          check.unknownBytes += object.size;
          if (check.examples.length < 20) check.examples.push(object.key);
        }
      }
      for (const row of known.values()) {
        // Very new files may have been stored after the list was made. The last key may continue on the next page.
        if (seen.has(row.key) || row.key === next?.key || (row.key === check.lastKey && check.after) || row.created_at > check.startedAt) continue;
        if (check.missing.length < 100) check.missing.push(row.file_id);
      }
      check.lastKey = next?.key ?? "";
      check.after = next;
      if (!next) check.step = "uploads";
    }

    if (this.requests + 5 > REQUESTS) return kv.put("check", check), true;
    // Parts of unfinished uploads take up space too, but don't appear in the list of files.
    this.requests += 1;
    const unfinished = (await b2.listMultipart("")).uploads;
    const { results: open } = await this.db.prepare("SELECT b2_object_key AS key FROM upload_reservations WHERE status = 'pending'").all<{ key: string }>();
    const openKeys = new Set(open.map((row) => row.key));
    let partBytes = 0;
    let canceled = 0;
    for (const upload of unfinished.filter((item) => !openKeys.has(item.key))) {
      if (this.requests + 2 > REQUESTS) {
        // Start this step again next time. The ones canceled so far will be gone by then.
        if (!canceled) throw new Error("Too many unexplained unfinished uploads to check");
        return kv.put("check", check), true;
      }
      this.requests += 1;
      if (upload.key.startsWith("u/") && upload.started < isoTime(-DAY)) {
        await b2.abortMultipart(upload.key, upload.uploadId); // Its reservation is closed, so it can never become a file.
        canceled += 1;
      } else {
        for (const part of await b2.parts(upload.key, upload.uploadId)) partBytes += part.size;
      }
    }
    check.unknownBytes += partBytes;
    await this.finishCheck(check);
    return false;
  }

  private async finishCheck(check: Check): Promise<void> {
    const { db } = this;
    const result = {
      objects: check.objects, backupBytes: check.backupBytes, unknownFiles: check.unknownFiles, unknownBytes: check.unknownBytes,
      missingFiles: check.missing.length,
    };
    // The triggers keep these totals right. Adding everything up again is a safety net.
    const userSum = `(SELECT COALESCE(sum(size_bytes), 0) FROM file_versions v WHERE v.user_id = storage_usage.user_id)`;
    const userCount = `(SELECT count(*) FROM file_versions v WHERE v.user_id = storage_usage.user_id)`;
    const userHeld = `(SELECT COALESCE(sum(reserved_bytes), 0) FROM upload_reservations r WHERE r.user_id = storage_usage.user_id AND status = 'pending')`;
    const sum = "(SELECT COALESCE(sum(size_bytes), 0) FROM file_versions)";
    const held = "(SELECT COALESCE(sum(reserved_bytes), 0) FROM upload_reservations WHERE status = 'pending')";
    const [usage, totals] = await db.batch([
      db.prepare(`UPDATE storage_usage SET used_bytes = ${userSum}, file_count = ${userCount}, reserved_bytes = ${userHeld}
        WHERE used_bytes <> ${userSum} OR file_count <> ${userCount} OR reserved_bytes <> ${userHeld}`),
      db.prepare(`UPDATE storage_totals SET used_bytes = ${sum}, reserved_bytes = ${held} WHERE used_bytes <> ${sum} OR reserved_bytes <> ${held}`),
      db.prepare("UPDATE storage_totals SET unaccounted_bytes = ?, checked_at = ?, check_result = ? WHERE id = 1")
        .bind(check.backupBytes + check.unknownBytes, isoTime(), JSON.stringify(result)),
    ]);
    this.storage.kv.delete("check");
    this.storage.kv.delete("check-due");

    const corrected = usage.meta.changes + totals.meta.changes > 0;
    if (!corrected && !check.missing.length && !check.unknownFiles && !check.unknownBytes) return;
    console.error("The daily storage check found a problem:", JSON.stringify(result));
    await audit(db, null, "storage.check_problem", "bucket", null, { ...result, corrected, missing: check.missing.slice(0, 20), unknown: check.examples }).run();
    await this.tellAdmins("admin_storage_check", "The daily storage check found a problem",
      `Missing from Backblaze: ${check.missing.length}. In Backblaze but not in the database: ${check.unknownFiles} (${check.unknownBytes} bytes). ` +
      `Totals corrected: ${corrected ? "yes" : "no"}. Nothing was deleted. See storage-recovery.md.`);
  }
}

function insertLine(table: string, item: object): string {
  const values = Object.values(item).map((value) => {
    if (value === null) return "NULL";
    if (typeof value === "number") return String(value);
    if (typeof value === "string") return `'${value.replace(/'/g, "''")}'`;
    return `X'${[...new Uint8Array(value as ArrayBuffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}'`;
  });
  return `INSERT INTO "${table}" (${Object.keys(item).map((name) => `"${name}"`).join(", ")}) VALUES (${values.join(", ")});`;
}
