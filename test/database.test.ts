import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { decide } from "../entitlements";
import { FREE, GB, openDatabase, readMigration, start } from "./harness";

const bought = async (options = {}) => {
  const site = start(options);
  const user = site.addUser("ann");
  assert.equal((await site.buy(user, 100)).status, 200);
  return { site, user };
};
const MIGRATION = "0007_verify_subscriptions.sql";
const tables = (sql: any) => sql.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all().map((row: any) => ({ ...row }));

test("19. a migration that fails half way changes nothing", () => {
  const sql = openDatabase({ upTo: "0006" });
  sql.exec("INSERT INTO users (id, email, display_name) VALUES ('ann', 'ann@example.com', 'Ann')");
  const before = tables(sql);
  sql.exec("BEGIN");
  assert.throws(() => sql.exec(readMigration(MIGRATION) + "\nINSERT INTO no_such_table VALUES (1);"));
  sql.exec("ROLLBACK");
  assert.deepEqual(tables(sql), before);
  assert.equal(sql.prepare("SELECT limit_bytes AS n FROM storage_entitlements").get()!.n, FREE);
  sql.exec(readMigration(MIGRATION)); // And it still works afterwards.
});

test("the migration keeps allowances that administrators had raised, and no impossible ones", () => {
  const sql = openDatabase({ upTo: "0006", roomy: false });
  for (const [id, bytes] of [["usual", FREE], ["raised", 5 * GB], ["lowered", GB], ["impossible", 10_000 * GB]] as const) {
    sql.prepare("INSERT INTO users (id, email, display_name, storage_limit_bytes) VALUES (?, ?, ?, ?)").run(id, `${id}@example.com`, id, bytes);
  }
  sql.exec(readMigration(MIGRATION));
  const limits = Object.fromEntries(sql.prepare("SELECT user_id, limit_bytes FROM storage_entitlements").all().map((row: any) => [row.user_id, row.limit_bytes]));
  assert.deepEqual(limits, { usual: FREE, raised: 5 * GB, lowered: GB, impossible: FREE });
});

test("the rollback works before anyone has subscribed, and refuses afterwards", async () => {
  const undo = readFileSync(join(process.env.PROJECT!, "rollback/0006-0007.sql"), "utf8");
  const sql = openDatabase({ roomy: false });
  sql.exec("CREATE TABLE d1_migrations (id INTEGER, name TEXT); INSERT INTO d1_migrations VALUES (6, '0006_add_subscriptions.sql'), (7, '0007_verify_subscriptions.sql'), (8, '0008_custom_sizes.sql')");
  sql.exec(`BEGIN; ${undo} COMMIT;`);
  const old = openDatabase({ upTo: "0005", roomy: false });
  const names = (from: any) => tables(from).map((row: any) => row.name).filter((name: string) => name !== "d1_migrations");
  assert.deepEqual(names(sql), names(old));
  sql.exec(readMigration("0006_add_subscriptions.sql"));
  sql.exec(readMigration(MIGRATION));
  sql.exec(readMigration("0008_custom_sizes.sql"));

  const { site, user } = await bought();
  site.sql.exec("BEGIN");
  assert.throws(() => site.sql.exec(undo), /CHECK constraint/);
  site.sql.exec("ROLLBACK");
  assert.equal(site.limit(user), 100 * GB);
});

test("records of money and allowances can't be rewritten or deleted", async () => {
  const { site } = await bought();
  for (const query of [
    "UPDATE subscriptions SET storage_bytes = 10000000000000", "UPDATE subscriptions SET price_amount = 1", "UPDATE subscriptions SET user_id = 'bob'",
    "UPDATE subscriptions SET square_subscription_id = 'other'", "DELETE FROM subscriptions", "UPDATE subscription_plans SET storage_bytes = 10000000000000", "DELETE FROM subscription_plans",
    "UPDATE billing_customers SET user_id = 'bob'", "UPDATE billing_payments SET amount = 1", "UPDATE billing_payments SET subscription_id = 'other'", "DELETE FROM billing_payments",
    "UPDATE entitlement_changes SET new_bytes = 1", "DELETE FROM entitlement_changes", "DELETE FROM users WHERE id = 'ann'",
  ]) assert.throws(() => site.sql.exec(query), /cannot|in_use|FOREIGN KEY/, query);
  site.addUser("bob");
  assert.throws(() => site.sql.exec("INSERT INTO billing_customers (user_id, environment, square_customer_id) SELECT 'bob', environment, square_customer_id FROM billing_customers"), /UNIQUE/);
});

test("each single stale or missing record is enough to stop paid storage", async () => {
  for (const query of [
    "UPDATE subscriptions SET access_ends_at = '2027-01-01T00:00:00.000Z'", "UPDATE subscriptions SET access_ends_at = NULL", "UPDATE subscriptions SET access_ends_at = '2099-01-01T00:00:00.000Z'",
    "UPDATE subscriptions SET verified_until = NULL", "UPDATE subscriptions SET verified_until = '2099-01-01T00:00:00.000Z'", "UPDATE subscriptions SET verification = 'pending'",
    "UPDATE subscriptions SET last_paid_invoice_id = 'other'", "UPDATE subscriptions SET last_paid_invoice_id = NULL", "UPDATE subscriptions SET status = 'FAILED'",
    "UPDATE billing_payments SET status = 'PENDING'", "UPDATE billing_payments SET refunded_amount = 400", "DELETE FROM billing_customers", "DELETE FROM billing_settings", "UPDATE billing_settings SET environment = 'production'",
  ]) {
    const { site, user } = await bought();
    site.sql.exec(query);
    assert.equal(site.limit(user), FREE, query);
  }
});

test("a database backup restores completely, and nothing paid counts until Square confirms it", async () => {
  const { site, user } = await bought({ roomy: true });
  site.sql.exec("UPDATE storage_totals SET checked_at = '2027-01-01T12:00:00.000Z'");
  await site.jobs().alarm();
  const backup = [...site.stored].filter(([key]) => key.includes("/backups/"));
  assert.equal(backup.length, 1);
  const text = gunzipSync(backup[0][1]).toString();

  const sql = openDatabase();
  sql.exec(`BEGIN; ${text} COMMIT;`);
  for (const table of ["users", "subscriptions", "subscription_history", "billing_payments", "billing_payment_history", "entitlement_changes", "subscription_plans"]) {
    const count = (from: any) => from.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    assert.equal(count(sql), count(site.sql), table);
  }
  assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), []);
  const names = (from: any) => tables(from).map((row: any) => row.name);
  assert.deepEqual(names(sql), names(site.sql));
  assert.equal(sql.prepare("SELECT limit_bytes AS n FROM storage_entitlements").get()!.n, FREE);

  // Meanwhile it was canceled at Square. The old ACTIVE doesn't come back.
  const restored = start({ sql });
  Object.assign(restored.square, { subscriptions: site.square.subscriptions, invoices: site.square.invoices, orders: site.square.orders, payments: site.square.payments });
  await restored.check();
  assert.equal(restored.limit(user), 100 * GB);
  Object.assign([...site.square.subscriptions.values()][0], { status: "CANCELED", canceled_date: "2027-01-01" });
  sql.exec("UPDATE subscriptions SET verified_until = NULL, synced_at = NULL, last_attempt_at = NULL");
  await restored.check();
  assert.equal(restored.limit(user), FREE);
});

test("0008 keeps the service's numbers and limit, and every trigger", () => {
  const sql = openDatabase({ upTo: "0007", roomy: false });
  sql.exec("UPDATE storage_totals SET used_bytes = 123, reserved_bytes = 4, unaccounted_bytes = 5, warning_bytes = 8000000000, checked_at = '2027-01-01T00:00:00.000Z', check_result = '{}'");
  const before = { ...sql.prepare("SELECT * FROM storage_totals").get() };
  const names = tables(sql).map((row: any) => row.name);
  sql.exec(readMigration("0008_custom_sizes.sql"));
  assert.deepEqual({ ...sql.prepare("SELECT * FROM storage_totals").get() }, before);
  assert.equal(before.limit_bytes, 9_500_000_000);
  assert.deepEqual(tables(sql).map((row: any) => row.name).filter((name: string) => name !== "trg_subscriptions_replaces_fixed"), names);
  sql.exec("UPDATE storage_totals SET used_bytes = 9500000000");
  assert.equal(sql.prepare("SELECT level FROM storage_totals").get()!.level, "full");
});

test("50 GB can be sold while the service stops at 9.5 GB. An administrator is told, and can then raise it", async () => {
  const site = start({ roomy: false });
  const [user, admin] = [site.addUser("ann"), site.addUser("boss", "admin")];
  const { status, body } = await site.buy(user, 50);
  assert.equal(status, 200);
  assert.equal(body.readyBytes, 9_500_000_000);
  assert.equal(site.limit(user), 50 * GB);
  await site.check();
  const told = site.all("SELECT user_id, body FROM notifications WHERE type LIKE 'admin_sale_%'");
  assert.equal(told.length, 1);
  assert.equal(told[0].user_id, "boss");
  assert.match(told[0].body, /^50 GB for 1\.00 USD a month \(test mode\)\. The whole service still stops at 9\.5 GB/);

  // The cap is still on.
  assert.equal(await site.upload(user, 9 * GB), "ok");
  assert.equal(await site.upload(user, 10 * GB), "service_full");
  const limits = { warningBytes: 80 * GB, urgentBytes: 90 * GB, limitBytes: 100 * GB };
  assert.equal((await site.request("PATCH", "/api/admin/storage", user, limits)).status, 404);
  assert.equal((await site.request("PATCH", "/api/admin/storage", admin, limits)).status, 200);
  assert.equal(await site.upload(user, 50 * GB), "ok");
  assert.equal(await site.upload(user, 50 * GB + 1), "user_full");
});

test("the Cron Trigger wakes the background work", async () => {
  const site = start();
  const waiting: Promise<unknown>[] = [];
  await site.worker.scheduled({}, site.env, { waitUntil: (task: Promise<unknown>) => waiting.push(task) });
  await Promise.all(waiting);
  assert.equal(site.env.woken, true);
});

test("the rules by themselves", () => {
  const bill = (date: string, outcome: string) => ({ id: date, date, outcome }) as never;
  const facts = { status: "ACTIVE", chargedThrough: "2027-01-31", canceledDate: null, timezone: "UTC", frequency: "monthly", bills: [bill("2027-01-01", "paid")] };
  const at = (time: string, change = {}, grace = 7) => decide({ ...facts, ...change }, grace, Date.parse(time));
  assert.equal(at("2027-01-15T00:00:00Z").verification, "active");
  assert.equal(at("2027-02-02T00:00:00Z").verification, "payment_pending");
  assert.equal(at("2027-02-09T00:00:00Z").verification, "expired");
  assert.equal(at("2027-01-15T00:00:00Z", {}, 0).accessEndsAt, "2027-02-01T00:00:00.000Z");
  // One monthly payment is never worth more than about a month, whatever date Square gives.
  assert.equal(at("2027-01-15T00:00:00Z", { chargedThrough: "2037-01-01" }).paidThrough, "2027-02-03");
  for (const status of ["CANCELED", "DEACTIVATED", "COMPLETED", "PAUSED"]) assert.equal(at("2027-01-15T00:00:00Z", { status }).accessEndsAt, "2027-02-01T00:00:00.000Z", status);
  for (const status of ["PENDING", "", "active", "NEW", "toString"]) assert.equal(at("2027-01-15T00:00:00Z", { status }).accessEndsAt, null, status);
  assert.equal(at("2027-01-15T00:00:00Z", { bills: [] }).accessEndsAt, null);
  // An older paid bill doesn't help once a newer one was refunded.
  assert.equal(at("2027-02-02T00:00:00Z", { chargedThrough: "2027-02-28", bills: [bill("2027-02-01", "refunded"), bill("2027-01-01", "paid")] }).accessEndsAt, null);
  // A year, for anything billed that way.
  const annual = { frequency: "annual", chargedThrough: "2027-12-31" };
  assert.equal(at("2027-12-31T23:00:00Z", annual).verification, "active");
  assert.equal(at("2027-12-31T23:00:00Z", annual).paidThrough, "2027-12-31");
  // January 31 plus a month.
  assert.equal(at("2027-02-01T00:00:00Z", { chargedThrough: null, bills: [bill("2027-01-31", "paid")] }).paidThrough, "2027-02-27");
});
