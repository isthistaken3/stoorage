/**
 * The file API: uploads, downloads, browsing, the recycle bin, older versions, storage limits and feedback.
 *
 * - Every query includes the signed-in person's ID, so changing an ID in a request finds nothing.
 * - Both storage limits are enforced by triggers. The newest version of the check is in migrations/0007_verify_subscriptions.sql.
 * - Permanent deletion is only requested here. storage-jobs.ts carries it out.
 */
import type { Database } from "./auth-server";
import { B2, B2Error, isB2Ready, MAX_SENDING_TIME, type B2Env, type StoredObject } from "./b2";
import { recordAllowances, verifyBeforeUpload } from "./billing-sync";
import type { SquareEnv } from "./square";

export interface StorageEnv extends B2Env, SquareEnv {
  DB: Database;
  AUTH: {
    idFromName(name: string): object;
    get(id: object, options?: { locationHint?: string }): {
      whoIs(cookie: string, address: string): Promise<{ id: string; role: string } | null>;
    };
  };
  STORAGE_JOBS: {
    idFromName(name: string): object;
    get(id: object, options?: { locationHint?: string }): { wake(checkNow?: boolean): Promise<void> };
  };
  STORAGE_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
  BILLING_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

export type Context = { waitUntil(promise: Promise<unknown>): void };
type Json = Record<string, unknown>;

/** The highest the whole service's limit can be set. The limit itself is in storage_totals, and is 9.5 GB until an administrator raises it. */
export const MAX_TOTAL_BYTES = 1_000_000_000_000_000; // Also fixed in the database.
export const MAX_FREE_BYTES = 9_500_000_000; // For one person's free allowance. Also fixed in the database.
export const KEEP_DELETED_DAYS = 30; // For the recycle bin and older versions.
const PART_SIZE = 16 * 1024 * 1024; // Files up to this size go through the Worker in one piece.
const HOUR = 3_600_000;
const UPLOAD_IDLE_TIME = 2 * HOUR; // An upload is given up after this long without progress...
const UPLOAD_MAX_TIME = 24 * HOUR; // ...or after this long in total.
const LINK_SECONDS = 15 * 60;
/** Until this has passed, an upload marked as sending may still reach Backblaze. Its space is never given back before then. */
export const SENDING_TIME = MAX_SENDING_TIME + 60_000;
const SETTLE_TIME = 30_000; // After a broken connection, in case the data got through anyway.
const PAGE_SIZE = 100;
const MAX_SELECTED = 100; // Items changed by one request.
const MAX_THUMBNAIL = 3_000_000; // Bigger pictures get an icon, so that browsing stays quick.

export interface Reservation {
  id: string; user_id: string; folder_id: string | null; file_name: string; reserved_bytes: number;
  b2_object_key: string; b2_upload_id: string | null; status: string; file_id: string | null;
  expires_at: string; created_at: string; mime_type: string | null; content_modified_at: string | null;
  replace_file_id: string | null; part_size: number | null; sending_at: string | null; closed_at: string | null;
}

export const isoTime = (offset = 0): string => new Date(Date.now() + offset).toISOString();
export const reply = (status: number, body: object, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });

/** An expected problem, with a message the visitor can read. */
export class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Json = {}) {
    super(message);
  }
}

const notFound = () => new Refusal(404, "not_found", "That wasn't found. It may have been moved or deleted.");
const NOT_READY = "File storage is temporarily unavailable. Please try again later.";

/** Messages from the database triggers, turned into replies. */
const LIMIT_REFUSALS: Record<string, [number, string]> = {
  usage_unknown: [503, "Storage is checking how much space is left. Please try again in a minute."],
  service_full: [507, "Storage as a whole doesn't have room for this right now. This isn't about your own allowance, and your files aren't affected."],
  user_full: [507, "This doesn't fit in the space you have left. Older versions and the recycle bin count too."],
  account_inactive: [403, "This account can't upload files right now."],
  too_many_uploads: [429, "Too many uploads are open. Please finish or cancel some first."],
  too_many_files: [507, "You've reached 10,000 files, which is the most one account can have. Older versions and the recycle bin count too."],
};

const isNameTaken = (error: unknown): boolean => /idx_(files|folders)_unique_name/.test(String(error));

export const jobs = (env: StorageEnv) => env.STORAGE_JOBS.get(env.STORAGE_JOBS.idFromName("storage"), { locationHint: "enam" });

export const audit = (db: Database, actor: string | null, action: string, type: string, id: string | null, details: Json = {}) =>
  db.prepare("INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, metadata) VALUES (?, ?, ?, ?, ?)")
    .bind(actor, action, type, id, JSON.stringify(details));

const history = (db: Database, fileId: string, userId: string, action: string) =>
  db.prepare("INSERT INTO file_access_history (file_id, user_id, action) VALUES (?, ?, ?)").bind(fileId, userId, action);

// ------------------------------------------------------------------ Reading requests

/** The body, or null if it's longer than `max` bytes. Stops reading there, because the stated length can be missing or wrong. */
export async function readBody(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("Content-Length")) > max) return null;
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
    if (done) break;
    length += value!.length;
    if (length > max) {
      await reader!.cancel().catch(() => {});
      return null;
    }
    chunks.push(value!);
  }
  const body = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}

export async function readJson(request: Request): Promise<Json> {
  const body = await readBody(request, 30_000);
  try {
    const input = JSON.parse(new TextDecoder().decode(body ?? new Uint8Array()));
    if (typeof input === "object" && input !== null && !Array.isArray(input)) return input;
  } catch {
    // Handled below.
  }
  throw new Refusal(400, "bad_request", "That request couldn't be read. Please reload the page and try again.");
}

function readName(value: unknown): string {
  const name = typeof value === "string" ? value.normalize("NFC").trim() : "";
  if (!name || name === "." || name === ".." || /[\u0000-\u001f\u007f/\\]/.test(name)) {
    throw new Refusal(422, "bad_name", "Please use a name without slashes or special control characters.");
  }
  if (name.length > 255) throw new Refusal(422, "bad_name", "Please keep the name under 255 characters.");
  return name;
}

const readId = (value: unknown): string | null => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string" && /^[\w-]{1,64}$/.test(value)) return value;
  throw notFound();
};

const readBytes = (value: unknown): number => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Refusal(422, "bad_size", "Sizes must be whole numbers of bytes.");
};

const readType = (value: unknown): string => {
  const type = typeof value === "string" ? value.toLowerCase().split(";")[0].trim() : "";
  return /^[\w.+-]{1,60}\/[\w.+-]{1,80}$/.test(type) ? type : "application/octet-stream";
};

async function requireFolder(db: Database, userId: string, folderId: string | null): Promise<void> {
  if (folderId === null) return;
  const folder = await db.prepare("SELECT id FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
    .bind(folderId, userId).first();
  if (!folder) throw new Refusal(404, "folder_not_found", "That folder wasn't found. It may have been moved or deleted.");
}

/** "photo.jpg" -> "photo (1).jpg", or the first number that's free in that folder. */
async function freeName(db: Database, table: "files" | "folders", userId: string, parentId: string | null, name: string): Promise<string> {
  const dot = table === "files" ? name.lastIndexOf(".") : -1;
  const [start, end] = dot > 0 && name.length - dot <= 20 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const variant = (label: string) => `${start.slice(0, 255 - end.length - label.length)}${label}${end}`;
  const options = [name, ...Array.from({ length: 50 }, (_, index) => variant(` (${index + 1})`))];
  const { results } = await db.prepare(
    `SELECT name FROM ${table} WHERE user_id = ? AND COALESCE(${table === "files" ? "folder_id" : "parent_id"}, '') = ?
       AND deleted_at IS NULL AND name COLLATE NOCASE IN (${options.map(() => "?").join(",")})`,
  ).bind(userId, parentId ?? "", ...options).all<{ name: string }>();
  // Matches SQLite's NOCASE, which only ignores the case of A to Z.
  const lower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const taken = new Set(results.map((row) => lower(row.name)));
  return options.find((option) => !taken.has(lower(option))) ?? variant(` ${crypto.randomUUID().slice(0, 8)}`);
}

// ------------------------------------------------------------------ Uploads

const partCount = (upload: Reservation): number => Math.ceil(upload.reserved_bytes / (upload.part_size ?? Infinity));
const partSize = (upload: Reservation, part: number): number =>
  part < partCount(upload) ? upload.part_size! : upload.reserved_bytes - upload.part_size! * (partCount(upload) - 1);

const describeUpload = (upload: Reservation) => ({
  id: upload.id, name: upload.file_name, size: upload.reserved_bytes, folderId: upload.folder_id,
  modifiedAt: upload.content_modified_at, startedAt: upload.created_at, replaces: upload.replace_file_id,
  status: upload.status === "pending" && upload.closed_at ? "canceled" : upload.status, fileId: upload.file_id,
  partSize: upload.part_size, parts: upload.part_size ? partCount(upload) : 0,
});

const findUpload = (db: Database, id: string) =>
  db.prepare("SELECT * FROM upload_reservations WHERE id = ?").bind(id).first<Reservation>();

async function requireUpload(db: Database, userId: string, id: string): Promise<Reservation> {
  const upload = await findUpload(db, id);
  if (!upload || upload.user_id !== userId) throw notFound();
  return upload;
}

function requireOpen(upload: Reservation): void {
  if (upload.status !== "pending" || upload.closed_at || upload.expires_at < isoTime()) {
    throw new Refusal(409, "upload_closed", "This upload was canceled or took too long. Please start it again.");
  }
}

/** Stops data for uploads already under way if the total is somehow above the limit, or the person's allowance has shrunk since. */
async function requireRoom(db: Database, userId: string): Promise<void> {
  const over = await db.prepare(
    "SELECT 1 AS over FROM storage_totals WHERE used_bytes + reserved_bytes + unaccounted_bytes > limit_bytes",
  ).first();
  if (over) throw new Refusal(LIMIT_REFUSALS.service_full[0], "service_full", LIMIT_REFUSALS.service_full[1]);
  // What's reserved for this upload is already counted.
  const full = await db.prepare(
    "SELECT 1 AS full FROM storage_entitlements e JOIN storage_usage u ON u.user_id = e.user_id WHERE e.user_id = ? AND u.used_bytes + u.reserved_bytes > e.limit_bytes",
  ).bind(userId).first();
  if (full) throw new Refusal(LIMIT_REFUSALS.user_full[0], "user_full", LIMIT_REFUSALS.user_full[1]);
}

async function startUpload(env: StorageEnv, ctx: Context, userId: string, input: Json): Promise<Response> {
  const id = typeof input.id === "string" ? input.id.toLowerCase() : "";
  // The browser picks the ID, so repeating a request can't reserve space or create a file twice.
  if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(id)) throw new Refusal(422, "bad_request", "That upload has no valid ID.");
  const existing = await findUpload(env.DB, id);
  if (existing) {
    if (existing.user_id !== userId) throw notFound();
    if (existing.status !== "completed") requireOpen(existing);
    if (existing.status === "completed" || !existing.part_size || existing.b2_upload_id) return reply(200, describeUpload(existing));
  }

  let upload = existing;
  if (!upload) {
    let name = readName(input.name);
    const size = readBytes(input.size);
    const folderId = readId(input.folderId);
    await requireFolder(env.DB, userId, folderId);
    const modified = typeof input.modifiedAt === "number" && Math.abs(input.modifiedAt) < 8e15 ? new Date(input.modifiedAt).toISOString() : null;

    const same = await env.DB.prepare(
      `SELECT id FROM files WHERE user_id = ? AND COALESCE(folder_id, '') = ? AND name = ? COLLATE NOCASE AND deleted_at IS NULL`,
    ).bind(userId, folderId ?? "", name).first<{ id: string }>();
    let replaces: string | null = null;
    if (same && input.ifExists === "replace") replaces = same.id;
    else if (same && input.ifExists === "rename") name = await freeName(env.DB, "files", userId, folderId, name);
    else if (same) throw new Refusal(409, "name_taken", "A file with that name is already in this folder.", { fileId: same.id });

    await verifyBeforeUpload(env, userId, size);
    try {
      // The triggers check both limits and reserve the space as part of this one statement.
      await env.DB.prepare(
        `INSERT INTO upload_reservations (id, user_id, folder_id, file_name, reserved_bytes, b2_object_key,
           expires_at, mime_type, content_modified_at, replace_file_id, part_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, userId, folderId, name, size, `u/${userId}/${crypto.randomUUID()}`, isoTime(UPLOAD_IDLE_TIME),
        readType(input.type), modified, replaces, size > PART_SIZE ? PART_SIZE : null).run();
    } catch (error) {
      const code = Object.keys(LIMIT_REFUSALS).find((key) => String(error).includes(key));
      if (code) {
        if (code === "usage_unknown") ctx.waitUntil(jobs(env).wake(true));
        throw new Refusal(LIMIT_REFUSALS[code][0], code, LIMIT_REFUSALS[code][1]);
      }
      // The same request arrived twice at once, and the other one got here first.
      if (!/UNIQUE constraint failed: upload_reservations\.id/.test(String(error))) throw error;
    }
    upload = await requireUpload(env.DB, userId, id);
  }

  if (upload.part_size && !upload.b2_upload_id) {
    const b2 = new B2(env);
    const uploadId = await b2.startMultipart(upload.b2_object_key, upload.mime_type!);
    const saved = await env.DB.prepare(
      "UPDATE upload_reservations SET b2_upload_id = ? WHERE id = ? AND b2_upload_id IS NULL AND status = 'pending' AND closed_at IS NULL",
    ).bind(uploadId, id).run();
    if (!saved.meta.changes) await b2.abortMultipart(upload.b2_object_key, uploadId);
    upload = await requireUpload(env.DB, userId, id);
  }
  return reply(201, describeUpload(upload));
}

const extendUpload = (db: Database, upload: Reservation) =>
  db.prepare("UPDATE upload_reservations SET expires_at = ? WHERE id = ? AND status = 'pending' AND closed_at IS NULL")
    .bind(new Date(Math.min(Date.now() + UPLOAD_IDLE_TIME, Date.parse(upload.created_at) + UPLOAD_MAX_TIME)).toISOString(), upload.id).run();

/** Links for sending parts straight from the browser to Backblaze. */
async function partLinks(env: StorageEnv, upload: Reservation, input: Json): Promise<Response> {
  requireOpen(upload);
  const wanted = Array.isArray(input.parts) ? input.parts : [];
  const valid = wanted.every((part) => Number.isInteger(part) && part >= 1 && part <= partCount(upload));
  if (!upload.b2_upload_id || !wanted.length || wanted.length > 10 || !valid) {
    throw new Refusal(422, "bad_request", "Those parts don't belong to this upload.");
  }
  await requireRoom(env.DB, upload.user_id);
  await extendUpload(env.DB, upload);
  const b2 = new B2(env);
  const links: Record<string, string> = {};
  for (const part of wanted as number[]) {
    links[part] = await b2.partLink(upload.b2_object_key, upload.b2_upload_id, part, partSize(upload, part), LINK_SECONDS);
  }
  return reply(200, { links });
}

function requireLength(request: Request, size: number): void {
  if (request.headers.get("Content-Length") !== String(size)) {
    throw new Refusal(400, "size_mismatch", "The file changed size while it was uploading. Please try again.");
  }
}

/** The way in for parts when the browser can't reach Backblaze directly. */
async function receivePart(request: Request, env: StorageEnv, upload: Reservation, part: number): Promise<Response> {
  requireOpen(upload);
  if (!upload.b2_upload_id || part < 1 || part > partCount(upload)) throw notFound();
  requireLength(request, partSize(upload, part));
  await requireRoom(env.DB, upload.user_id);
  await extendUpload(env.DB, upload);
  await new B2(env).putPart(upload.b2_object_key, upload.b2_upload_id, part, request.body, partSize(upload, part));
  return reply(200, { ok: true });
}

/** A whole small file. */
async function receiveFile(request: Request, env: StorageEnv, ctx: Context, upload: Reservation): Promise<Response> {
  if (upload.status === "completed") return reply(200, { fileId: upload.file_id });
  requireOpen(upload);
  if (upload.part_size) throw new Refusal(409, "bad_request", "This file has to be sent in parts.");
  requireLength(request, upload.reserved_bytes);
  await requireRoom(env.DB, upload.user_id);

  // Only one attempt at a time, so a retry can't leave a second copy behind.
  const claimed = await env.DB.prepare(
    `UPDATE upload_reservations SET sending_at = ? WHERE id = ? AND status = 'pending' AND closed_at IS NULL
       AND (sending_at IS NULL OR sending_at < ?)`,
  ).bind(isoTime(), upload.id, isoTime(-SENDING_TIME)).run();
  if (!claimed.meta.changes) throw new Refusal(409, "still_sending", "This file is already being uploaded.");

  const send = async (): Promise<Response> => {
    const b2 = new B2(env);
    try {
      // An earlier attempt may have arrived even though its reply didn't.
      const earlier = upload.sending_at && await finishUpload(env.DB, b2, upload.id);
      if (earlier) return reply(200, earlier);
      await b2.put(upload.b2_object_key, request.body, upload.reserved_bytes, upload.mime_type!);
      const file = await finishUpload(env.DB, b2, upload.id);
      if (file) return reply(200, file);
      requireOpen(await requireUpload(env.DB, upload.user_id, upload.id)); // Canceled meanwhile. storage-jobs.ts clears it away.
      throw new Error(`Backblaze accepted upload ${upload.id} but doesn't list it`);
    } catch (error) {
      // After a clear "no" it's safe to try again at once. Otherwise, wait a little first.
      const settled = error instanceof B2Error || error instanceof Refusal;
      await stoppedSending(env.DB, upload.id, settled ? 0 : SETTLE_TIME);
      throw error;
    }
  };
  const sent = send();
  ctx.waitUntil(sent.catch(() => {})); // So the note above is made even if the visitor has gone.
  return sent;
}

/** Notes that nothing is on its way to Backblaze any more, or won't be after `wait`. */
const stoppedSending = (db: Database, id: string, wait = 0) =>
  db.prepare("UPDATE upload_reservations SET sending_at = ? WHERE id = ? AND status = 'pending'").bind(isoTime(wait - SENDING_TIME), id).run();

/** Checks every part with Backblaze, joins them, and records the file. */
async function completeUpload(env: StorageEnv, upload: Reservation): Promise<Response> {
  if (upload.status === "completed") return reply(200, { fileId: upload.file_id });
  requireOpen(upload);
  if (!upload.b2_upload_id) throw new Refusal(409, "bad_request", "This upload isn't ready to finish.");
  const b2 = new B2(env);
  const parts = await b2.parts(upload.b2_object_key, upload.b2_upload_id).catch((error) => {
    if (error instanceof B2Error && error.status === 404) return null; // Already joined by an earlier try.
    throw error;
  });
  // Joining the parts makes a file, so the space mustn't be given back while that's under way.
  const marked = await env.DB.prepare("UPDATE upload_reservations SET sending_at = ? WHERE id = ? AND status = 'pending' AND closed_at IS NULL")
    .bind(isoTime(), upload.id).run();
  if (!marked.meta.changes) return completeUpload(env, await requireUpload(env.DB, upload.user_id, upload.id));
  try {
    return await joinParts(env, b2, upload, parts);
  } catch (error) {
    await stoppedSending(env.DB, upload.id, error instanceof Refusal ? 0 : SETTLE_TIME);
    throw error;
  }
}

async function joinParts(env: StorageEnv, b2: B2, upload: Reservation, parts: Awaited<ReturnType<B2["parts"]>> | null): Promise<Response> {
  if (parts) {
    const good = new Map(parts.map((item) => [item.part, item]));
    const missing: number[] = [];
    for (let part = 1; part <= partCount(upload); part++) {
      if (good.get(part)?.size !== partSize(upload, part)) missing.push(part);
    }
    if (missing.length || parts.length !== partCount(upload)) {
      throw new Refusal(409, "parts_missing", "Some of the file didn't arrive.", { missing });
    }
    await b2.finishMultipart(upload.b2_object_key, upload.b2_upload_id!, parts.sort((a, b) => a.part - b.part)).catch((error) => {
      if (!(error instanceof B2Error && error.status === 404)) throw error;
    });
  }
  const file = await finishUpload(env.DB, b2, upload.id);
  if (!file) throw new Refusal(409, "upload_closed", "This upload couldn't be finished. Please start it again.");
  return reply(200, file);
}

/** Makes the newest-version flags match files.current_version_id. */
const markSuperseded = (db: Database, fileId: string) => db.prepare(
  `UPDATE file_versions SET superseded_at = CASE
     WHEN id = (SELECT current_version_id FROM files WHERE id = ?1) THEN NULL ELSE COALESCE(superseded_at, ?2) END
   WHERE file_id = ?1`,
).bind(fileId, isoTime());

/**
 * Records an upload that Backblaze has in full. Returns null if it doesn't have it.
 * Everything is saved in one transaction, so an upload is either completely recorded or not at all,
 * and doing this twice changes nothing.
 */
export async function finishUpload(db: Database, b2: B2, id: string): Promise<{ fileId: string; name: string } | null> {
  let upload = await findUpload(db, id);
  if (!upload || upload.status !== "pending") return doneResult(db, upload);
  const stored = (await b2.versions(upload.b2_object_key)).filter((object) => !object.marker);
  const good = stored.filter((object) => object.size === upload!.reserved_bytes)
    .sort((a, b) => b.modified.localeCompare(a.modified))[0];
  if (!good) return null;

  let name = upload.file_name;
  for (let attempt = 0; ; attempt++) {
    const replaced = upload.replace_file_id && await db.prepare(
      "SELECT id FROM files WHERE id = ? AND user_id = ? AND deleted_at IS NULL").bind(upload.replace_file_id, upload.user_id).first();
    const fileId = replaced ? upload.replace_file_id! : crypto.randomUUID();
    const now = isoTime();
    const type = upload.mime_type ?? "application/octet-stream";
    const save = replaced
      ? db.prepare(
        `UPDATE files SET size_bytes = ?, mime_type = ?, b2_object_key = ?, b2_file_id = ?, checksum = ?,
           content_modified_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      ).bind(good.size, type, good.key, good.versionId, good.etag, upload.content_modified_at, now, fileId, upload.user_id)
      : db.prepare(
        // If the folder was deleted meanwhile, the file goes to the top level instead.
        `INSERT INTO files (id, user_id, folder_id, name, size_bytes, mime_type, b2_object_key, b2_file_id, checksum,
           content_modified_at, created_at, updated_at)
         VALUES (?1, ?2, (SELECT id FROM folders WHERE id = ?3 AND user_id = ?2 AND deleted_at IS NULL), ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)`,
      ).bind(fileId, upload.user_id, upload.folder_id, name, good.size, type, good.key, good.versionId, good.etag, upload.content_modified_at, now);
    try {
      await db.batch([
        save,
        db.prepare(
          `UPDATE upload_reservations SET status = 'completed', file_id = ?, file_name = ? WHERE id = ? AND status = 'pending' AND closed_at IS NULL`,
        ).bind(fileId, name, id),
        // Refused by a trigger, undoing everything above, unless the line before it just worked.
        db.prepare(
          `INSERT INTO file_versions (id, file_id, user_id, size_bytes, mime_type, b2_object_key, b2_version_id, checksum, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(id, fileId, upload.user_id, good.size, type, good.key, good.versionId, good.etag, now),
        db.prepare("UPDATE files SET current_version_id = ? WHERE id = ?").bind(id, fileId),
        markSuperseded(db, fileId),
        history(db, fileId, upload.user_id, "uploaded"),
      ]);
    } catch (error) {
      upload = await findUpload(db, id);
      if (!upload || upload.status !== "pending") return doneResult(db, upload);
      if (upload.closed_at) return null;
      if (attempt >= 3) throw error;
      if (isNameTaken(error)) {
        const folder = await db.prepare("SELECT id FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
          .bind(upload.folder_id, upload.user_id).first<{ id: string }>(); // Where it's really going. See above.
        name = await freeName(db, "files", upload.user_id, folder?.id ?? null, name);
      }
      continue;
    }
    // Copies left by a repeated attempt at this same upload. Nothing refers to them.
    for (const extra of stored) if (extra.versionId !== good.versionId) await b2.deleteVersion(extra.key, extra.versionId);
    return { fileId, name };
  }
}

async function doneResult(db: Database, upload: Reservation | null) {
  return upload?.status === "completed" && upload.file_id ? { fileId: upload.file_id, name: upload.file_name } : null;
}

// ------------------------------------------------------------------ Downloads and previews

/** Safe to show inside a page. Web pages and SVGs aren't, because they can contain scripts. */
const PREVIEW_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp",
  "video/mp4", "video/webm", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm", "audio/flac", "audio/aac", "application/pdf"]);
const PREVIEW_AS_TEXT = new Set(["text/plain", "text/csv", "text/markdown", "application/json"]);
const previewType = (type: string): string | null =>
  PREVIEW_TYPES.has(type) ? type : PREVIEW_AS_TEXT.has(type) ? "text/plain; charset=utf-8" : null;

function sendHeaders(name: string, type: string, inline: boolean): Record<string, string> {
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (mark) => `%${mark.charCodeAt(0).toString(16)}`);
  return {
    "Content-Type": type,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${plain}"; filename*=UTF-8''${encoded}`,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Cross-Origin-Resource-Policy": "same-origin", // Other websites can't show or measure it.
    // Even if a browser misread the file, nothing in it could run. Browsers' PDF viewers don't work in a sandbox.
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'${type === "application/pdf" ? "" : "; sandbox"}`,
  };
}

/** Passes the file straight through. The Worker never holds it in memory. */
async function sendFile(request: Request, env: StorageEnv, ctx: Context, userId: string, fileId: string, inline: boolean, versionId: string | null, thumbnail = false): Promise<Response> {
  const file = await env.DB.prepare(
    `SELECT f.name, f.last_accessed_at, v.size_bytes, v.mime_type, v.b2_object_key, v.b2_version_id
     FROM files f JOIN file_versions v ON v.file_id = f.id AND v.user_id = f.user_id AND v.id = COALESCE(?, f.current_version_id)
     WHERE f.id = ? AND f.user_id = ? AND f.deleted_at IS NULL AND v.purging_at IS NULL`,
  ).bind(versionId, fileId, userId).first<{ name: string; last_accessed_at: string | null; size_bytes: number; mime_type: string; b2_object_key: string; b2_version_id: string }>();
  if (!file) throw notFound();
  const type = inline ? previewType(file.mime_type) : "application/octet-stream";
  if (!type) throw new Refusal(415, "no_preview", "This kind of file can't be previewed. You can download it instead.");
  if (thumbnail && (!type.startsWith("image/") || file.size_bytes > MAX_THUMBNAIL)) throw notFound();
  const headers = sendHeaders(file.name, type, inline);
  // The address includes the version, so a replaced picture gets a new one.
  if (thumbnail) headers["Cache-Control"] = "private, max-age=604800";
  if (request.method === "HEAD") return new Response(null, { headers: { ...headers, "Content-Length": String(file.size_bytes) } });

  const source = await new B2(env).get(file.b2_object_key, file.b2_version_id, request.headers);
  if (source.status !== 200 && source.status !== 206) {
    const details = (await source.text()).slice(0, 300);
    if (source.status === 416) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.size_bytes}` } });
    console.error(`Backblaze wouldn't return file ${fileId}: ${source.status} ${details}`);
    if (source.status === 404) await audit(env.DB, null, "storage.file_missing", "file", fileId, { status: 404 }).run();
    throw new Refusal(502, "storage_problem", "This file can't be opened right now. Please try again in a few minutes.");
  }

  const range = source.status === 206 ? source.headers.get("Content-Range") : null;
  const [, first, last] = range?.match(/bytes (\d+)-(\d+)/) ?? [null, "0", String(file.size_bytes - 1)];
  const length = Number(source.headers.get("Content-Length") ?? Number(last) - Number(first) + 1);
  if (range) headers["Content-Range"] = range;
  const etag = source.headers.get("ETag");
  if (etag) headers.ETag = etag;

  const { readable, writable } = new (globalThis as any).FixedLengthStream(length);
  const sent = source.body ? source.body.pipeTo(writable) : writable.close();
  // Counted once: a download when its last byte is sent, and a preview when its first is.
  // Pictures shown while browsing aren't counted, because nobody chose to open them.
  const counts = !thumbnail && (inline ? Number(first) === 0 : Number(last) === file.size_bytes - 1);
  ctx.waitUntil(sent.then(
    () => counts && recordUse(env.DB, fileId, userId, inline, file.last_accessed_at),
    () => {}, // Canceled by the visitor, so it doesn't count.
  ).catch((error: unknown) => console.error("Counting a download failed:", error)));
  return new Response(readable, { status: source.status, headers });
}

async function recordUse(db: Database, fileId: string, userId: string, preview: boolean, lastUsed: string | null): Promise<void> {
  const column = preview ? "preview_count" : "download_count";
  const update = db.prepare(`UPDATE files SET ${column} = ${column} + 1, last_accessed_at = ? WHERE id = ? AND user_id = ?`)
    .bind(isoTime(), fileId, userId);
  // Looking at the same file again within an hour doesn't need another history entry.
  const quiet = preview && lastUsed !== null && lastUsed > isoTime(-HOUR);
  await db.batch(quiet ? [update] : [update, history(db, fileId, userId, preview ? "viewed" : "downloaded")]);
}

// ------------------------------------------------------------------ Browsing

const FILE_COLUMNS = `f.id, f.name, f.folder_id AS folderId, f.size_bytes AS size, f.mime_type AS type, f.created_at AS uploadedAt,
  COALESCE(f.content_modified_at, f.updated_at) AS modifiedAt, f.last_accessed_at AS lastAccessedAt, f.download_count AS downloads,
  f.preview_count AS previews, f.starred_at IS NOT NULL AS starred, f.current_version_id AS version, f.deleted_at AS deletedAt`;
const FOLDER_COLUMNS = "d.id, d.name, d.parent_id AS folderId, d.created_at AS uploadedAt, d.starred_at IS NOT NULL AS starred, d.deleted_at AS deletedAt";

/** "Trips / 2026", or nothing for the top level. Used where files from different folders are listed together. */
const locationOf = (column: string) => `(WITH RECURSIVE up (name, parent_id, depth) AS (
    SELECT name, parent_id, 0 FROM folders WHERE id = ${column}
    UNION ALL SELECT p.name, p.parent_id, depth + 1 FROM folders p JOIN up ON p.id = up.parent_id WHERE depth < 100
  ) SELECT group_concat(name, ' / ' ORDER BY depth DESC) FROM up) AS location`;

type FileRow = Json & { type: string; size: number };
const describeFiles = (rows: FileRow[]) => rows.map((row) => ({
  ...row, starred: Boolean(row.starred), canPreview: previewType(row.type) !== null,
  hasThumbnail: row.type.startsWith("image/") && PREVIEW_TYPES.has(row.type) && row.size <= MAX_THUMBNAIL,
}));
const describeFolders = (rows: Json[]) => rows.map((row) => ({ ...row, starred: Boolean(row.starred) }));

const SORTS: Record<string, string> = {
  name: "f.name COLLATE NOCASE",
  size: "f.size_bytes",
  date: "COALESCE(f.content_modified_at, f.updated_at)",
  accessed: "COALESCE(f.last_accessed_at, '')",
  deleted: "f.deleted_at",
};

/**
 * One page of files. `next` says where the following page starts: just after the last file shown,
 * so nothing is skipped or repeated when files are added or deleted while someone scrolls.
 */
async function listItems(db: Database, userId: string, view: "folder" | "starred" | "search" | "trash", query: URLSearchParams): Promise<Response> {
  const folderId = view === "folder" ? readId(query.get("folder")) : null;
  const words = view === "search" ? (query.get("q") ?? "").normalize("NFC").trim().slice(0, 100) : "";
  if (view === "search" && !words) return reply(200, { path: [], folders: [], files: [], next: null });
  await requireFolder(db, userId, folderId);

  const sort = view === "trash" ? "deleted" : Object.hasOwn(SORTS, query.get("sort") ?? "") ? query.get("sort")! : "name";
  const down = view === "trash" || query.get("dir") === "desc";
  let after: [string | number, string] | null = null;
  try {
    const [value, id] = JSON.parse(query.get("after") ?? "");
    if ((typeof value === "string" || typeof value === "number") && typeof id === "string") after = [value, id];
  } catch {
    // The first page.
  }

  const active = view === "trash" ? "deleted_at IS NOT NULL AND purging_at IS NULL" : "deleted_at IS NULL";
  const [which, value] = {
    folder: ["COALESCE(f.folder_id, '') = ?", folderId ?? ""],
    starred: ["f.starred_at IS NOT NULL AND ? = ''", ""],
    search: ["instr(lower(f.name), lower(?)) > 0", words],
    trash: ["f.trashed_with IS NULL AND ? = ''", ""],
  }[view];
  const direction = down ? "DESC" : "ASC";
  const files = db.prepare(
    `SELECT ${FILE_COLUMNS}, ${SORTS[sort]} AS _key${view === "folder" ? "" : `, ${locationOf("f.folder_id")}`}
     FROM files f WHERE f.user_id = ? AND f.${active.replace("AND ", "AND f.")} AND ${which}
       ${after ? `AND (${SORTS[sort]}, f.id) ${down ? "<" : ">"} (?, ?)` : ""}
     ORDER BY ${SORTS[sort]} ${direction}, f.id ${direction} LIMIT ${PAGE_SIZE + 1}`,
  ).bind(userId, value, ...(after ?? []));

  // Folders come first, so they're only needed with the first page.
  const statements = [files];
  if (!after) {
    const [whichFolders, folderValue] = {
      folder: ["COALESCE(d.parent_id, '') = ?", folderId ?? ""],
      starred: ["d.starred_at IS NOT NULL AND ? = ''", ""],
      search: ["instr(lower(d.name), lower(?)) > 0", words],
      trash: ["d.trashed_with = d.id AND ? = ''", ""],
    }[view];
    statements.push(db.prepare(
      `SELECT ${FOLDER_COLUMNS}${view === "folder" ? "" : `, ${locationOf("d.parent_id")}`}
         ${view === "trash" ? `, (SELECT count(*) FROM files WHERE trashed_with = d.id) AS files,
           (SELECT COALESCE(sum(size_bytes), 0) FROM files WHERE trashed_with = d.id) AS size` : ""}
       FROM folders d WHERE d.user_id = ? AND d.${active.replace("AND ", "AND d.")} AND ${whichFolders}
       ORDER BY ${view === "trash" ? "d.deleted_at DESC" : `d.name COLLATE NOCASE ${sort === "name" ? direction : "ASC"}`} LIMIT 1000`,
    ).bind(userId, folderValue));
    if (view === "folder" && folderId) {
      statements.push(db.prepare(
        `WITH RECURSIVE up (id, name, parent_id, depth) AS (
           SELECT id, name, parent_id, 0 FROM folders WHERE id = ?1 AND user_id = ?2
           UNION SELECT p.id, p.name, p.parent_id, depth + 1 FROM folders p JOIN up ON p.id = up.parent_id WHERE p.user_id = ?2 AND depth < 100
         ) SELECT id, name FROM up ORDER BY depth DESC`,
      ).bind(folderId, userId));
    }
  }
  const [found, folders, path] = await db.batch<any>(statements);
  const page = found.results.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  return reply(200, {
    path: path?.results ?? [], folders: describeFolders(folders?.results ?? []), files: describeFiles(page.map(({ _key, ...file }) => file)),
    next: found.results.length > PAGE_SIZE ? JSON.stringify([last._key, last.id]) : null,
    ...(view === "trash" && { keptForDays: KEEP_DELETED_DAYS }),
  });
}

const RECENTLY_OPENED = "f.user_id = ? AND f.deleted_at IS NULL AND f.last_accessed_at IS NOT NULL ORDER BY f.last_accessed_at DESC";
const RECENTLY_UPLOADED = "f.user_id = ? AND f.deleted_at IS NULL ORDER BY f.created_at DESC";

/** The Home page. The counts are real downloads and previews, recorded when they finish. */
async function listHome(db: Database, userId: string): Promise<Response> {
  const list = (condition: string) => db.prepare(
    `SELECT ${FILE_COLUMNS}, ${locationOf("f.folder_id")} FROM files f WHERE ${condition} LIMIT 6`).bind(userId);
  const [opened, uploaded, frequent] = await db.batch<any>([
    list(RECENTLY_OPENED),
    list(RECENTLY_UPLOADED),
    list(`f.user_id = ? AND f.deleted_at IS NULL AND f.download_count + f.preview_count > 0
      ORDER BY f.download_count + f.preview_count DESC, f.last_accessed_at DESC`),
  ]);
  return reply(200, {
    opened: describeFiles(opened.results), uploaded: describeFiles(uploaded.results), frequent: describeFiles(frequent.results),
  });
}

/** The latest 100 files that were uploaded or opened, whichever happened last. */
async function listRecent(db: Database, userId: string): Promise<Response> {
  const { results } = await db.prepare(
    `SELECT ${FILE_COLUMNS}, ${locationOf("f.folder_id")} FROM files f WHERE f.id IN (
       SELECT id FROM (SELECT f.id FROM files f WHERE ${RECENTLY_OPENED} LIMIT ${PAGE_SIZE})
       UNION SELECT id FROM (SELECT f.id FROM files f WHERE ${RECENTLY_UPLOADED} LIMIT ${PAGE_SIZE}))
     ORDER BY max(f.created_at, COALESCE(f.last_accessed_at, '')) DESC LIMIT ${PAGE_SIZE}`,
  ).bind(userId, userId).all<FileRow>();
  return reply(200, { path: [], folders: [], files: describeFiles(results), next: null });
}

async function summary(env: StorageEnv, ctx: Context, user: { id: string; role: string }): Promise<Response> {
  const configured = isB2Ready(env);
  const [usage, totals, notices] = await env.DB.batch<any>([
    env.DB.prepare(`SELECT used_bytes AS used, reserved_bytes AS reserved, limit_bytes AS "limit" FROM storage_usage JOIN storage_entitlements USING (user_id)
      WHERE user_id = ?`).bind(user.id),
    env.DB.prepare("SELECT level, COALESCE(checked_at, '') AS checked_at FROM storage_totals WHERE id = 1"),
    env.DB.prepare(`SELECT id, type, title, body, link, created_at AS createdAt FROM notifications WHERE user_id = ? AND read_at IS NULL
      ORDER BY id DESC LIMIT 20`).bind(user.id),
  ]);
  const checked = totals.results[0]?.checked_at > isoTime(-48 * HOUR);
  if (configured && !checked) ctx.waitUntil(jobs(env).wake(true));
  return reply(200, {
    configured, checking: configured && !checked, ...usage.results[0], serviceFull: totals.results[0]?.level === "full",
    notices: notices.results, admin: user.role === "admin",
  });
}

// ------------------------------------------------------------------ Changing files and folders

async function changeItem(db: Database, userId: string, kind: "files" | "folders", id: string, input: Json): Promise<Response> {
  const parent = kind === "files" ? "folder_id" : "parent_id";
  const item = await db.prepare(`SELECT name, ${parent} AS parent FROM ${kind} WHERE id = ? AND user_id = ? AND deleted_at IS NULL`)
    .bind(id, userId).first<{ name: string; parent: string | null }>();
  if (!item) throw notFound();
  const name = "name" in input ? readName(input.name) : item.name;
  const target = "folderId" in input ? readId(input.folderId) : item.parent;
  await requireFolder(db, userId, target);
  try {
    const result = await db.prepare(
      `UPDATE ${kind} SET name = ?1, ${parent} = ?2, updated_at = ?3 WHERE id = ?4 AND user_id = ?5 AND deleted_at IS NULL
         AND (?2 IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id = ?2 AND user_id = ?5 AND deleted_at IS NULL))` +
      // A folder can't be moved inside itself.
      (kind === "files" ? "" : ` AND ?4 NOT IN (WITH RECURSIVE up (id, parent_id) AS (SELECT id, parent_id FROM folders WHERE id = ?2
         UNION SELECT p.id, p.parent_id FROM folders p JOIN up ON p.id = up.parent_id) SELECT id FROM up)`),
    ).bind(name, target, isoTime(), id, userId).run();
    if (!result.meta.changes) throw new Refusal(409, "cannot_move", "A folder can't be moved inside itself.");
  } catch (error) {
    if (isNameTaken(error)) throw new Refusal(409, "name_taken", "Something with that name is already there.");
    throw error;
  }
  if (kind === "files") {
    const actions = [name !== item.name && "renamed", target !== item.parent && "moved"].filter((action) => action !== false);
    if (actions.length) await db.batch(actions.map((action) => history(db, id, userId, action)));
  }
  return reply(200, { id, name, folderId: target });
}

async function createFolder(db: Database, userId: string, input: Json): Promise<Response> {
  const name = readName(input.name);
  const parentId = readId(input.folderId);
  await requireFolder(db, userId, parentId);
  const id = crypto.randomUUID();
  const { total } = (await db.prepare("SELECT count(*) AS total FROM folders WHERE user_id = ?").bind(userId).first<{ total: number }>())!;
  if (total >= 5000) throw new Refusal(507, "too_many_folders", "You've reached 5,000 folders, which is the most one account can have.");
  try {
    // Checked again as it's saved, in case the folder it goes in was deleted a moment ago.
    const { meta } = await db.prepare(
      `INSERT INTO folders (id, user_id, parent_id, name) SELECT ?1, ?2, ?3, ?4
       WHERE ?3 IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id = ?3 AND user_id = ?2 AND deleted_at IS NULL)`,
    ).bind(id, userId, parentId, name).run();
    if (!meta.changes) throw new Refusal(404, "folder_not_found", "That folder wasn't found. It may have been moved or deleted.");
    return reply(201, { id, name });
  } catch (error) {
    if (!isNameTaken(error)) throw error;
    // Uploading a folder again adds to the one that's there.
    const existing = input.reuse === true && await db.prepare(
      "SELECT id, name FROM folders WHERE user_id = ? AND COALESCE(parent_id, '') = ? AND name = ? COLLATE NOCASE AND deleted_at IS NULL",
    ).bind(userId, parentId ?? "", name).first<{ id: string; name: string }>();
    if (existing) return reply(200, existing);
    throw new Refusal(409, "name_taken", "A folder with that name is already there.");
  }
}

/** Moves to the recycle bin. Nothing changes in Backblaze. */
async function trashItem(db: Database, userId: string, kind: string, id: string): Promise<Response> {
  if (kind === "files") {
    const { meta } = await db.prepare("UPDATE files SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL").bind(isoTime(), id, userId).run();
    if (!meta.changes) throw notFound();
    await history(db, id, userId, "trashed").run();
    return reply(200, { ok: true });
  }
  const tree = `WITH RECURSIVE tree (id) AS (SELECT id FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL
    UNION SELECT f.id FROM folders f JOIN tree ON f.parent_id = tree.id WHERE f.user_id = ?2 AND f.deleted_at IS NULL) SELECT id FROM tree`;
  const now = isoTime();
  const [, folders] = await db.batch([
    db.prepare(`UPDATE files SET deleted_at = ?3, trashed_with = ?1 WHERE user_id = ?2 AND deleted_at IS NULL AND folder_id IN (${tree})`).bind(id, userId, now),
    db.prepare(`UPDATE folders SET deleted_at = ?3, trashed_with = ?1 WHERE user_id = ?2 AND id IN (${tree})`).bind(id, userId, now),
  ]);
  if (!folders.meta.changes) throw notFound();
  return reply(200, { ok: true });
}

/** Puts something back where it was, or at the top level if that folder is gone. */
async function restoreItem(db: Database, userId: string, kind: "files" | "folders", id: string): Promise<Response> {
  const parent = kind === "files" ? "folder_id" : "parent_id";
  const find = () => db.prepare(
    `SELECT i.name, p.id AS parent FROM ${kind} i LEFT JOIN folders p ON p.id = i.${parent} AND p.user_id = i.user_id AND p.deleted_at IS NULL
     WHERE i.id = ? AND i.user_id = ? AND i.deleted_at IS NOT NULL AND i.purging_at IS NULL AND ${kind === "files" ? "i.trashed_with IS NULL" : "i.trashed_with = i.id"}`,
  ).bind(id, userId).first<{ name: string; parent: string | null }>();
  for (let attempt = 0; ; attempt++) {
    const item = await find();
    if (!item) throw notFound();
    const name = await freeName(db, kind, userId, item.parent, item.name);
    const back = db.prepare(`UPDATE ${kind} SET deleted_at = NULL, trashed_with = NULL, name = ?, ${parent} = ?, updated_at = ?
      WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL AND purging_at IS NULL`).bind(name, item.parent, isoTime(), id, userId);
    // Undoes the whole restore if the folder it goes back to was deleted a moment ago.
    const check = db.prepare(`SELECT CASE WHEN ?1 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM folders WHERE id = ?1 AND deleted_at IS NULL)
      THEN json('folder_gone') END`).bind(item.parent);
    try {
      await db.batch(kind === "files" ? [check, back, history(db, id, userId, "restored")] : [
        check, back,
        db.prepare("UPDATE folders SET deleted_at = NULL, trashed_with = NULL WHERE trashed_with = ? AND user_id = ? AND purging_at IS NULL").bind(id, userId),
        db.prepare("UPDATE files SET deleted_at = NULL, trashed_with = NULL WHERE trashed_with = ? AND user_id = ? AND purging_at IS NULL").bind(id, userId),
      ]);
      return reply(200, { id, name, folderId: item.parent });
    } catch (error) {
      if (!(isNameTaken(error) || /malformed JSON/.test(String(error))) || attempt >= 3) throw error;
    }
  }
}

/** Asks for permanent deletion of the chosen things in the recycle bin, or all of it. The page confirms first. */
async function purgeTrash(env: StorageEnv, ctx: Context, userId: string, input: Json, chosen?: Chosen): Promise<number> {
  if (input.confirm !== true) throw new Refusal(400, "not_confirmed", "Please confirm that you want to delete this forever.");
  const db = env.DB;
  const values = chosen ? [isoTime(), userId, JSON.stringify(chosen.folders)] : [isoTime(), userId];
  const inFolders = "trashed_with IN (SELECT value FROM json_each(?3))";
  const [files, folders] = await db.batch([
    db.prepare(`UPDATE files SET purging_at = ?1 WHERE user_id = ?2 AND deleted_at IS NOT NULL AND purging_at IS NULL
      ${chosen ? `AND (${inFolders} OR (trashed_with IS NULL AND id IN (SELECT value FROM json_each(?4))))` : ""}`)
      .bind(...values, ...(chosen ? [JSON.stringify(chosen.files)] : [])),
    db.prepare(`UPDATE folders SET purging_at = ?1 WHERE user_id = ?2 AND deleted_at IS NOT NULL AND purging_at IS NULL
      ${chosen ? `AND ${inFolders}` : ""}`).bind(...values),
  ]);
  const marked = files.meta.changes + folders.meta.changes;
  if (chosen && !marked) throw notFound();
  await db.batch([markPurged(db), audit(db, userId, "files.deleted_forever", chosen ? "items" : "recycle_bin", null, { files: files.meta.changes, chosen: chosen ?? "all" })]);
  ctx.waitUntil(jobs(env).wake());
  return marked;
}

/** Marks every version of the files being permanently deleted. storage-jobs.ts repeats this, in case it's missed. */
export const markPurged = (db: Database) => db.prepare(
  `UPDATE file_versions SET purging_at = ? WHERE purging_at IS NULL AND file_id IN (SELECT id FROM files WHERE purging_at IS NOT NULL)`,
).bind(isoTime());

// ------------------------------------------------------------------ Stars and several things at once

type Chosen = { files: string[]; folders: string[] };

/** Stars aren't changes to a file, so its date stays the same. */
async function setStars(db: Database, userId: string, chosen: Chosen, starred: boolean): Promise<number> {
  const change = (table: string, ids: string[]) => db.prepare(
    `UPDATE ${table} SET starred_at = ${starred ? "COALESCE(starred_at, ?)" : "CASE WHEN ? = '' THEN starred_at END"}
     WHERE user_id = ? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`).bind(isoTime(), userId, JSON.stringify(ids));
  const results = await db.batch([change("files", chosen.files), change("folders", chosen.folders)]);
  return results.reduce((sum, result) => sum + result.meta.changes, 0);
}

/** Does one thing to everything that was selected. Items that can't be changed are reported, not skipped silently. */
async function changeSeveral(env: StorageEnv, ctx: Context, userId: string, input: Json): Promise<Response> {
  const db = env.DB;
  const read = (value: unknown) => (Array.isArray(value) ? value.map(readId).filter((id) => id !== null) : []);
  const chosen: Chosen = { files: read(input.files), folders: read(input.folders) };
  const total = chosen.files.length + chosen.folders.length;
  if (!total || total > MAX_SELECTED) throw new Refusal(422, "bad_request", `Please choose between 1 and ${MAX_SELECTED} items.`);

  if (input.action === "star" || input.action === "unstar") return reply(200, { done: await setStars(db, userId, chosen, input.action === "star"), failed: [] });
  if (input.action === "purge") return reply(202, { done: await purgeTrash(env, ctx, userId, input, chosen), failed: [] });

  let done = 0;
  const failed: { id: string; message: string }[] = [];
  const each = async (kind: "files" | "folders", work: (id: string) => Promise<unknown>) => {
    for (const id of chosen[kind]) {
      try {
        await work(id);
        done++;
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        failed.push({ id, message: error.message });
      }
    }
  };
  if (input.action === "trash") {
    const now = isoTime();
    const ids = JSON.stringify(chosen.files);
    const [files] = await db.batch([
      db.prepare("UPDATE files SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))").bind(now, userId, ids),
      db.prepare(`INSERT INTO file_access_history (file_id, user_id, action) SELECT id, user_id, 'trashed' FROM files
        WHERE deleted_at = ? AND user_id = ? AND id IN (SELECT value FROM json_each(?))`).bind(now, userId, ids),
    ]);
    done = files.meta.changes;
    await each("folders", (id) => trashItem(db, userId, "folders", id));
  } else if (input.action === "restore") {
    await each("folders", (id) => restoreItem(db, userId, "folders", id));
    await each("files", (id) => restoreItem(db, userId, "files", id));
  } else if (input.action === "move") {
    const target = { folderId: readId(input.folderId) };
    await requireFolder(db, userId, target.folderId);
    for (const kind of ["folders", "files"] as const) await each(kind, (id) => changeItem(db, userId, kind, id, target));
  } else {
    throw notFound();
  }
  return reply(200, { done, failed });
}

// ------------------------------------------------------------------ Feedback

const FEEDBACK_TYPES = ["bug", "feature_request", "general", "rating"];
const FEEDBACK_COLUMNS = "f.id, f.category, f.rating, f.message, f.created_at AS createdAt";
const RATING_ONLY = "(Rating only)"; // The table needs some text.

async function sendFeedback(db: Database, userId: string, input: Json): Promise<Response> {
  const type = FEEDBACK_TYPES.find((name) => name === input.type);
  if (!type) throw new Refusal(422, "bad_type", "Please choose what your feedback is about.");
  const rating = input.rating ?? null;
  if (rating !== null && !(Number.isInteger(rating) && (rating as number) >= 1 && (rating as number) <= 5)) {
    throw new Refusal(422, "bad_rating", "Please choose a rating from 1 to 5.");
  }
  if (type === "rating" && rating === null) throw new Refusal(422, "bad_rating", "Please choose a rating from 1 to 5.");
  const message = typeof input.message === "string" ? input.message.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").trim() : "";
  if (!message && type !== "rating") throw new Refusal(422, "bad_message", "Please write a few words.");
  if (message.length > 5000) throw new Refusal(422, "bad_message", "Please keep this under 5,000 characters.");
  const saved = await db.prepare(
    `INSERT INTO feedback (user_id, category, rating, message, page)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT count(*) FROM feedback WHERE user_id = ?1 AND created_at > ?6) < 10`,
  ).bind(userId, type === "rating" ? "general" : type, rating as number | null, message || RATING_ONLY,
    typeof input.page === "string" ? input.page.slice(0, 100) : null, isoTime(-24 * HOUR)).run();
  if (!saved.meta.changes) throw new Refusal(429, "slow_down", "Thanks, you've sent a lot today. Please send more tomorrow.");
  return reply(201, { ok: true });
}

const listFeedback = async (db: Database, userId: string): Promise<Response> => reply(200, {
  feedback: (await db.prepare(`SELECT ${FEEDBACK_COLUMNS} FROM feedback f WHERE f.user_id = ? ORDER BY f.id DESC LIMIT 20`).bind(userId).all()).results,
});

// ------------------------------------------------------------------ Older versions

async function listVersions(db: Database, userId: string, fileId: string): Promise<Response> {
  const { results } = await db.prepare(
    `SELECT v.id, v.size_bytes AS size, v.created_at AS uploadedAt, v.superseded_at AS replacedAt, v.id = f.current_version_id AS current
     FROM file_versions v JOIN files f ON f.id = v.file_id WHERE f.id = ? AND f.user_id = ? AND f.deleted_at IS NULL AND v.purging_at IS NULL
     ORDER BY current DESC, v.created_at DESC LIMIT 200`,
  ).bind(fileId, userId).all();
  if (!results.length) throw notFound();
  return reply(200, { versions: results, keptForDays: KEEP_DELETED_DAYS });
}

async function restoreVersion(db: Database, userId: string, fileId: string, versionId: string): Promise<Response> {
  const [changed] = await db.batch([
    db.prepare(
      `UPDATE files SET (current_version_id, size_bytes, mime_type, b2_object_key, b2_file_id, checksum) =
         (SELECT id, size_bytes, mime_type, b2_object_key, b2_version_id, checksum FROM file_versions WHERE id = ?1), content_modified_at = NULL, updated_at = ?4
       WHERE id = ?2 AND user_id = ?3 AND deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM file_versions WHERE id = ?1 AND file_id = ?2 AND user_id = ?3 AND purging_at IS NULL)`,
    ).bind(versionId, fileId, userId, isoTime()),
    markSuperseded(db, fileId),
  ]);
  if (!changed.meta.changes) throw notFound();
  await history(db, fileId, userId, "restored").run();
  return reply(200, { ok: true });
}

async function purgeVersion(env: StorageEnv, ctx: Context, userId: string, fileId: string, versionId: string, input: Json): Promise<Response> {
  if (input.confirm !== true) throw new Refusal(400, "not_confirmed", "Please confirm that you want to delete this forever.");
  const { meta } = await env.DB.prepare(
    `UPDATE file_versions SET purging_at = ?1 WHERE id = ?2 AND file_id = ?3 AND user_id = ?4 AND purging_at IS NULL
       AND EXISTS (SELECT 1 FROM files WHERE id = ?3 AND user_id = ?4 AND deleted_at IS NULL AND current_version_id <> ?2)`,
  ).bind(isoTime(), versionId, fileId, userId).run();
  if (!meta.changes) throw notFound();
  await audit(env.DB, userId, "version.deleted_forever", "file", fileId, { version: versionId }).run();
  ctx.waitUntil(jobs(env).wake());
  return reply(202, { ok: true });
}

// ------------------------------------------------------------------ Administrators

/** Every part of the newest finished backup, or of the one asked for, in order. The last part's name ends in "-last". */
function findBackup(objects: StoredObject[], wanted: string | null): StoredObject[] | null {
  const backups = new Map<string, StoredObject[]>();
  for (const object of objects) {
    const name = object.key.split("_part-")[0];
    if (!object.marker) backups.set(name, [...backups.get(name) ?? [], object]);
  }
  for (const [name, stored] of [...backups].sort(([a], [b]) => (a < b ? 1 : -1))) {
    if (!name.startsWith(`backups/${wanted ?? ""}`)) continue;
    const parts: StoredObject[] = [];
    for (let number = 1; ; number++) {
      const start = `${name}_part-${String(number).padStart(3, "0")}`;
      const part = stored.filter((object) => object.key.startsWith(start)).sort((a, b) => b.modified.localeCompare(a.modified))[0];
      if (!part) break;
      parts.push(part);
      if (part.key.includes("-last.")) return parts;
    }
  }
  return null;
}

async function handleAdmin(request: Request, env: StorageEnv, ctx: Context, url: URL, adminId: string, path: string): Promise<Response> {
  const db = env.DB;
  if (path === "storage" && request.method === "GET") {
    const [totals, users] = await db.batch<any>([
      db.prepare("SELECT * FROM storage_totals WHERE id = 1"),
      db.prepare(`SELECT id, email, used_bytes AS used, reserved_bytes AS reserved, file_count AS files, storage_limit_bytes AS "limit",
        (SELECT paid_bytes FROM storage_entitlements e WHERE e.user_id = users.id) AS paid
        FROM users JOIN storage_usage ON user_id = users.id ORDER BY used_bytes DESC LIMIT 200`),
    ]);
    const { check_result, ...rest } = totals.results[0];
    return reply(200, { totals: { ...rest, check: JSON.parse(check_result ?? "null") }, users: users.results });
  }
  if (path === "storage" && request.method === "PATCH") {
    const input = await readJson(request);
    const [warning, urgent, limit] = [input.warningBytes, input.urgentBytes, input.limitBytes].map(readBytes);
    if (limit > MAX_TOTAL_BYTES || warning > urgent || urgent > limit) {
      throw new Refusal(422, "bad_limits", "The limits must go up in order, and the last can't be above 1,000,000 GB.");
    }
    await db.batch([
      db.prepare("UPDATE storage_totals SET warning_bytes = ?, urgent_bytes = ?, limit_bytes = ? WHERE id = 1").bind(warning, urgent, limit),
      audit(db, adminId, "service_limits.changed", "storage_totals", "1", { warning, urgent, limit }),
    ]);
    return reply(200, { ok: true });
  }
  if (path === "feedback" && request.method === "GET") {
    const { results } = await db.prepare(
      `SELECT ${FEEDBACK_COLUMNS}, u.email FROM feedback f LEFT JOIN users u ON u.id = f.user_id ORDER BY f.id DESC LIMIT 100`).bind().all();
    return reply(200, { feedback: results });
  }
  if (path === "check" && request.method === "POST") {
    await jobs(env).wake(true);
    return reply(202, { ok: true });
  }
  if (path === "backup" && request.method === "GET") {
    const b2 = new B2(env);
    const { objects } = await b2.list("backups/");
    const wanted = url.searchParams.get("name"); // The date of an older one, in case the newest is no good.
    const parts = findBackup(objects, wanted);
    if (!parts) {
      throw new Refusal(404, "no_backup", wanted ? "There's no complete backup with that name." : "There's no database backup yet. One is made every day.");
    }
    const name = parts[0].key.slice("backups/".length).split("_part-")[0];
    await audit(db, adminId, "backup.downloaded", "backup", name).run();
    // Zipped files can be joined end to end, so a backup in several parts downloads as one file.
    const { readable, writable } = new TransformStream();
    ctx.waitUntil((async () => {
      try {
        for (const part of parts) {
          const source = await b2.get(part.key, part.versionId, new Headers());
          if (!source.ok || !source.body) throw new B2Error(source.status, "backup", "download");
          await source.body.pipeTo(writable, { preventClose: true });
        }
        await writable.close();
      } catch (error) {
        console.error("Downloading a backup failed:", error);
        await writable.abort(error).catch(() => {}); // The browser shows a failed download, not a short file.
      }
    })());
    return new Response(readable, { headers: sendHeaders(`${name}.sql.gz`, "application/octet-stream", false) });
  }
  const user = path.match(/^users\/([\w-]{1,64})$/)?.[1];
  if (user && request.method === "PATCH") {
    const limit = readBytes((await readJson(request)).limitBytes);
    if (limit > MAX_FREE_BYTES) throw new Refusal(422, "bad_limits", "One person's allowance can't be above 9.5 GB.");
    const old = await db.prepare("SELECT storage_limit_bytes AS bytes FROM users WHERE id = ?").bind(user).first<{ bytes: number }>();
    if (!old) throw notFound();
    await db.batch([
      // Both are needed. The column alone can't give more than the free 2 GB.
      db.prepare("INSERT INTO storage_grants (user_id, limit_bytes, granted_by, reason) VALUES (?, ?, ?, 'Set by an administrator')").bind(user, limit, adminId),
      db.prepare("UPDATE users SET storage_limit_bytes = ? WHERE id = ?").bind(limit, user),
      ...recordAllowances(db, "administrator", user, "Free allowance set by an administrator", false),
      audit(db, adminId, "storage_limit.changed", "user", user, { from: old.bytes, to: limit }),
    ]);
    return reply(200, { ok: true });
  }
  throw notFound();
}

// ------------------------------------------------------------------ Choosing what to do

const ROUTES = /^\/api\/(storage|home|recent|starred|search|files|folders|trash|selection|uploads|notifications|feedback|admin)(?:\/|$)/;
export const isStorageRoute = (path: string): boolean => ROUTES.test(path);

/** Who is asking, from their session and never from anything else in the request. Also refuses other websites and floods. */
export async function requireUser(request: Request, env: StorageEnv, url: URL): Promise<{ id: string; role: string }> {
  const cookie = request.headers.get("Cookie") ?? "";
  const user = cookie && await env.AUTH.get(env.AUTH.idFromName("auth"), { locationHint: "enam" }).whoIs(cookie, url.origin);
  if (!user) throw new Refusal(401, "signed_out", "Please log in first.");

  const reading = request.method === "GET" || request.method === "HEAD";
  // Other websites can't make changes using someone's sign-in.
  if (!reading && request.headers.get("Origin") !== url.origin) throw new Refusal(403, "wrong_site", "Please use the Storage website.");
  if (!(await env.STORAGE_LIMITER.limit({ key: user.id })).success) throw new Refusal(429, "slow_down", "Too many requests. Please wait a minute.");
  return user;
}

async function route(request: Request, env: StorageEnv, ctx: Context, url: URL): Promise<Response> {
  const { DB: db } = env;
  const { method } = request;
  const user = await requireUser(request, env, url);

  const [section, id, action, extra, last] = url.pathname.replace(/\/+$/, "").slice("/api/".length).split("/");
  const at = `${method === "HEAD" ? "GET" : method} ${section}${id ? "/:id" : ""}${action ? `/${action}` : ""}${extra ? "/:id" : ""}${last ? `/${last}` : ""}`;

  if (section === "admin") {
    if (user.role !== "admin") throw notFound();
    return handleAdmin(request, env, ctx, url, user.id, [id, action].filter(Boolean).join("/"));
  }
  if (at === "GET storage") return summary(env, ctx, user);
  if (at === "POST notifications/:id" && id === "read") {
    await db.prepare("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL").bind(isoTime(), user.id).run();
    return reply(200, { ok: true });
  }
  // Everything else works from the database, even before Backblaze is set up.
  const usesB2 = section === "uploads" || action === "download" || action === "preview";
  if (usesB2 && !isB2Ready(env)) throw new Refusal(503, "not_ready", NOT_READY);

  readId(id);
  const query = url.searchParams;
  switch (at) {
    case "GET home": return listHome(db, user.id);
    case "GET recent": return listRecent(db, user.id);
    case "GET starred": return listItems(db, user.id, "starred", query);
    case "GET search": return listItems(db, user.id, "search", query);
    case "GET trash": return listItems(db, user.id, "trash", query);
    case "GET files": return listItems(db, user.id, "folder", query);
    case "POST selection": return changeSeveral(env, ctx, user.id, await readJson(request));
    case "GET feedback": return listFeedback(db, user.id);
    case "POST feedback": return sendFeedback(db, user.id, await readJson(request));

    case "GET files/:id/download": return sendFile(request, env, ctx, user.id, id, false, readId(query.get("version")));
    case "GET files/:id/preview": return sendFile(request, env, ctx, user.id, id, true, null, query.has("thumbnail"));
    case "GET files/:id/versions": return listVersions(db, user.id, id);
    case "POST files/:id/versions/:id/restore": return restoreVersion(db, user.id, id, readId(extra)!);
    case "DELETE files/:id/versions/:id": return purgeVersion(env, ctx, user.id, id, readId(extra)!, await readJson(request));
    case "PATCH files/:id": return changeItem(db, user.id, "files", id, await readJson(request));
    case "DELETE files/:id": return trashItem(db, user.id, "files", id);

    case "POST folders": return createFolder(db, user.id, await readJson(request));
    case "PATCH folders/:id": return changeItem(db, user.id, "folders", id, await readJson(request));
    case "DELETE folders/:id": return trashItem(db, user.id, "folders", id);

    case "DELETE trash":
      await purgeTrash(env, ctx, user.id, await readJson(request));
      return reply(202, { ok: true });

    case "GET uploads": {
      const { results } = await db.prepare(
        "SELECT * FROM upload_reservations WHERE user_id = ? AND status = 'pending' AND closed_at IS NULL AND expires_at > ? ORDER BY created_at",
      ).bind(user.id, isoTime()).all<Reservation>();
      return reply(200, { uploads: results.map(describeUpload) });
    }
    case "POST uploads": return startUpload(env, ctx, user.id, await readJson(request));
    case "GET uploads/:id": {
      const upload = await requireUpload(db, user.id, id);
      const open = upload.status === "pending" && !upload.closed_at && upload.b2_upload_id;
      const parts = open ? await new B2(env).parts(upload.b2_object_key, upload.b2_upload_id!).catch(() => []) : [];
      return reply(200, { ...describeUpload(upload), arrived: parts.filter((item) => item.size === partSize(upload, item.part)).map((item) => item.part) });
    }
    case "POST uploads/:id/parts": return partLinks(env, await requireUpload(db, user.id, id), await readJson(request));
    case "PUT uploads/:id/parts/:id": return receivePart(request, env, await requireUpload(db, user.id, id), /^[1-9]\d{0,4}$/.test(extra ?? "") ? Number(extra) : 0);
    case "PUT uploads/:id/content": return receiveFile(request, env, ctx, await requireUpload(db, user.id, id));
    case "POST uploads/:id/complete": return completeUpload(env, await requireUpload(db, user.id, id));
    case "DELETE uploads/:id": {
      await requireUpload(db, user.id, id);
      await db.prepare("UPDATE upload_reservations SET closed_at = ? WHERE id = ? AND user_id = ? AND status = 'pending' AND closed_at IS NULL")
        .bind(isoTime(), id, user.id).run();
      ctx.waitUntil(jobs(env).wake());
      return reply(200, { ok: true });
    }
  }
  // /api/trash/files/<id> and /api/trash/folders/<id>
  if (section === "trash" && (id === "files" || id === "folders") && readId(action) && !last) {
    if (method === "POST" && extra === "restore") return restoreItem(db, user.id, id, action);
    if (method === "DELETE" && !extra) {
      await purgeTrash(env, ctx, user.id, await readJson(request), { files: [], folders: [], [id]: [action] });
      return reply(202, { ok: true });
    }
  }
  throw notFound();
}

export async function handleStorage(request: Request, env: StorageEnv, ctx: Context, url: URL): Promise<Response> {
  try {
    return await route(request, env, ctx, url);
  } catch (error) {
    return sendError(error, request, url);
  }
}

/** Turns anything that went wrong into a reply that's safe to show. */
export function sendError(error: unknown, request: Request, url: URL): Response {
  if (error instanceof Refusal) {
    const wait: Record<string, string> = error.status === 429 || error.status === 503 ? { "Retry-After": "30" } : {};
    return reply(error.status, { ok: false, code: error.code, message: error.message, ...error.extra }, wait);
  }
  console.error(`${request.method} ${url.pathname} failed:`, error);
  const storage = error instanceof B2Error;
  return reply(storage ? 502 : 500, {
    ok: false, code: storage ? "storage_problem" : "failed",
    message: storage ? "The storage service had a problem. Please try again in a few minutes." : "Something went wrong. Please try again in a few minutes.",
  });
}
