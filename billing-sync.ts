/**
 * Keeps subscriptions, payments and allowances in step with Square. Everything that can change what someone
 * gets goes through syncSubscription, whoever asked for it: a notice, a checkout, an upload or the hourly check.
 *
 * It never believes a notice, a browser or this site's own database about a payment. It asks Square for the
 * subscription, follows each bill to its order and payments, and saves what it found in one transaction.
 * entitlements.ts has the rules. migrations/0007_verify_subscriptions.sql checks the result each time it's used.
 */
import type { Database } from "./auth-server";
import { decide, isKnownStatus, readGraceDays, readVerifyTime, type Bill } from "./entitlements";
import { bytesAtSquare, isFromHere, Square, squareConfig, squareEnvironment, SquareError, type SquareDispute, type SquareInvoice, type SquarePayment, type SquareSubscription } from "./square";
import type { StorageEnv } from "./storage";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BILLS_TO_READ = 6;
const PAYMENTS_PER_BILL = 4;
/** Square can need a moment before a payment shows up with its bill. Until then it's waited for, not reported. */
const SETTLE_TIME = 15 * MINUTE;
const MAX_TRIES = 12; // For one notice.
/** What square-sandbox.mjs says it sold. Far smaller than anything on sale, so it can't be a real one. */
const SANDBOX_TEST_BYTES = 1000;
const isoTime = (offset = 0): string => new Date(Date.now() + offset).toISOString();
const messageOf = (error: unknown): string => (error instanceof Error ? `${error.name === "Error" ? "" : `${error.name}: `}${error.message}` : "unknown").slice(0, 300);

type Statement = ReturnType<Database["prepare"]>;
export type Source = "webhook" | "checkout" | "upload" | "billing page" | "reconciliation" | "administrator";

export interface Row {
  id: string; user_id: string; environment: string; plan_id: string; storage_bytes: number; billing_frequency: string;
  price_amount: number; currency: string; square_plan_variation_id: string; square_customer_id: string | null;
  square_card_id: string | null; square_subscription_id: string | null; status: string; submitted_at: string | null;
  start_date: string | null; canceled_date: string | null; charged_through_date: string | null; paid_through_date: string | null;
  next_billing_date: string | null; access_ends_at: string | null; last_paid_invoice_id: string | null; last_payment_at: string | null;
  unpaid_invoice_url: string | null; last_payment_failed_at: string | null; last_payment_failure_code: string | null;
  square_version: number | null; synced_at: string | null; created_at: string; verification: string; verified_until: string | null;
  last_attempt_at: string | null; last_error: string | null; cancel_requested_at: string | null; ended_at: string | null;
  replaces_subscription_id: string | null;
}

export const OPEN = "('INCOMPLETE', 'PENDING', 'ACTIVE', 'PAUSED')";
export const findRow = (db: Database, id: string) => db.prepare("SELECT * FROM subscriptions WHERE id = ?").bind(id).first<Row>();
export const findBySquareId = (db: Database, id: string) => db.prepare("SELECT * FROM subscriptions WHERE square_subscription_id = ?").bind(id).first<Row>();

/** Tells the database which Square account counts. Subscriptions from the other one stop giving storage. */
export const useEnvironment = (env: StorageEnv) => env.DB.prepare(
  `INSERT INTO billing_settings (id, environment) VALUES (1, ?1) ON CONFLICT (id) DO UPDATE
     SET environment = ?1, scanned_at = NULL, payments_scanned_to = NULL WHERE environment <> ?1`).bind(squareEnvironment(env)).run();

// ------------------------------------------------------------------ Records

/**
 * users.subscription_status is a one-word summary for showing to people. Nothing is allowed or refused because
 * of it. An unpaid renewal is past_due, and canceled means paid storage that won't renew.
 */
const gives = (more: string) => `EXISTS (SELECT 1 FROM subscriptions s JOIN subscription_entitlements e ON e.subscription_id = s.id WHERE s.user_id = users.id AND ${more})`;
const SUMMARY = `CASE
  WHEN ${gives("e.grants AND e.state IN ('active', 'payment_pending')")} THEN 'active'
  WHEN ${gives("e.state = 'payment_failed' AND s.status = 'ACTIVE' AND s.canceled_date IS NULL")} THEN 'past_due'
  WHEN ${gives("e.grants")} THEN 'canceled' ELSE 'free' END`;

/**
 * Notes every allowance that's different from the last one noted, including paid storage that ended only because time
 * passed. Without a userId it looks at everyone.
 */
export function recordAllowances(db: Database, source: string, userId: string | null = null, reason: string | null = null, automated = true): Statement[] {
  const latest = (column: string) => `(SELECT ${column} FROM subscriptions s WHERE s.user_id = e.user_id
    ORDER BY s.id IN (SELECT subscription_id FROM subscription_entitlements g WHERE g.user_id = e.user_id AND g.grants) DESC, s.created_at DESC LIMIT 1)`;
  return [
    db.prepare(
      `INSERT INTO entitlement_changes (user_id, previous_bytes, new_bytes, reason, subscription_id, square_payment_id, verified_at, source, is_automated)
       SELECT user_id, before, limit_bytes, COALESCE(?2, (SELECT state FROM subscription_entitlements x WHERE x.subscription_id = sub), 'free allowance'), sub,
         (SELECT p.square_payment_id FROM billing_payments p JOIN subscriptions s ON s.id = p.subscription_id AND s.last_paid_invoice_id = p.square_invoice_id
           WHERE p.subscription_id = sub ORDER BY p.status = 'COMPLETED' DESC, p.created_at DESC LIMIT 1), verified, ?3, ?4
       FROM (SELECT e.user_id, e.limit_bytes, COALESCE((SELECT new_bytes FROM entitlement_changes c WHERE c.user_id = e.user_id ORDER BY c.id DESC LIMIT 1), 2000000000) AS before,
           ${latest("s.id")} AS sub, ${latest("s.synced_at")} AS verified
         FROM storage_entitlements e WHERE ?1 IS NULL OR e.user_id = ?1) WHERE limit_bytes <> before`,
    ).bind(userId, reason, source, automated ? 1 : 0),
    db.prepare(`UPDATE users SET subscription_status = ${SUMMARY} WHERE (?1 IS NULL OR id = ?1) AND subscription_status <> ${SUMMARY}`).bind(userId),
  ];
}

/**
 * Tells administrators about a first payment, once. It also says when the service can't hold what was sold, because
 * space is only added after someone has paid for it.
 */
const announceSale = (db: Database, row: Row): Statement => db.prepare(
  `INSERT INTO notifications (user_id, type, title, body, link) SELECT u.id, ?1, 'Someone paid for storage', ?2 || (SELECT CASE WHEN limit_bytes < ?3
       THEN ' The whole service still stops at ' || (limit_bytes / 1000000000.0) || ' GB, so raise the cap at Backblaze and then the limit in Settings.' ELSE '' END FROM storage_totals WHERE id = 1), '/files/settings'
     FROM users u WHERE u.role = 'admin' AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.type = ?1)`,
).bind(`admin_sale_${row.id}`, `${row.storage_bytes / 1e9} GB for ${(row.price_amount / 100).toFixed(2)} ${row.currency} a month${row.environment === "sandbox" ? " (test mode)" : ""}.`, row.storage_bytes);

const report = (db: Database, subject: string, kind: string, userId: string | null, details: object, resolved = false): Statement => resolved
  ? db.prepare("INSERT INTO billing_discrepancies (subject, kind, user_id, details, resolved_at) VALUES (?, ?, ?, ?, ?)")
    .bind(subject, kind, userId, JSON.stringify(details), isoTime())
  : db.prepare(`INSERT INTO billing_discrepancies (subject, kind, user_id, details) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (subject, kind) WHERE resolved_at IS NULL DO UPDATE SET last_seen_at = ?5, details = ?4`)
    .bind(subject, kind, userId, JSON.stringify(details), isoTime());

/** Closes the ones that are no longer true. */
const resolve = (db: Database, subject: string, except: string[] = []): Statement => db.prepare(
  `UPDATE billing_discrepancies SET resolved_at = ? WHERE subject = ? AND resolved_at IS NULL AND kind NOT IN (${except.map(() => "?").join(", ")})`,
).bind(isoTime(), subject, ...except);

const wholeAmount = (amount: unknown): amount is number => typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0;

/** Copies a payment to the ledger. An older answer never replaces a newer one. An unreadable amount isn't recorded, so it never counts. */
function savePayment(db: Database, environment: string, userId: string, payment: SquarePayment, paidFor?: { subscriptionId: string; invoiceId: string }): Statement {
  const { amount, currency } = payment.amount_money ?? {};
  const refunded = payment.refunded_money?.amount ?? 0;
  if (!wholeAmount(amount) || !currency || !wholeAmount(refunded)) throw new Error(`Payment ${payment.id} has an amount that can't be read`);
  const updated = new Date(payment.updated_at ?? payment.created_at ?? Date.now()).toISOString();
  return db.prepare(
    `INSERT INTO billing_payments (square_payment_id, environment, user_id, subscription_id, square_invoice_id, square_order_id, square_customer_id,
       amount, currency, status, refunded_amount, refund_status, failure_code, created_at, completed_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?15, ?12, ?13, CASE WHEN ?10 = 'COMPLETED' THEN ?14 END, ?14)
     ON CONFLICT (square_payment_id) DO UPDATE SET
       subscription_id = COALESCE(subscription_id, ?4), square_invoice_id = COALESCE(square_invoice_id, ?5),
       status = CASE WHEN updated_at <= ?14 THEN ?10 ELSE status END, refunded_amount = CASE WHEN updated_at <= ?14 THEN ?11 ELSE refunded_amount END,
       refund_status = CASE WHEN updated_at <= ?14 THEN ?15 ELSE refund_status END, failure_code = CASE WHEN updated_at <= ?14 THEN ?12 ELSE failure_code END,
       completed_at = COALESCE(completed_at, CASE WHEN ?10 = 'COMPLETED' THEN ?14 END), updated_at = max(updated_at, ?14)`,
  ).bind(payment.id, environment, userId, paidFor?.subscriptionId ?? null, paidFor?.invoiceId ?? null, payment.order_id ?? null, payment.customer_id ?? null,
    amount, currency, String(payment.status), refunded, payment.status === "FAILED" ? payment.card_details?.errors?.[0]?.code ?? "UNKNOWN" : null,
    new Date(payment.created_at ?? updated).toISOString(), updated, refunded === 0 ? "none" : refunded < amount ? "partial" : "full");
}

function saveDispute(db: Database, environment: string, dispute: SquareDispute): Statement | null {
  const id = dispute.id ?? dispute.dispute_id;
  const paymentId = dispute.disputed_payment?.payment_id;
  if (!id || !paymentId) return null;
  const updated = new Date(dispute.updated_at ?? dispute.created_at ?? Date.now()).toISOString();
  return db.prepare(
    `INSERT INTO billing_disputes (square_dispute_id, environment, square_payment_id, state, reason, amount, currency, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT (square_dispute_id) DO UPDATE SET state = ?4, updated_at = ?8 WHERE updated_at <= ?8`,
  ).bind(id, environment, paymentId, dispute.state ?? "UNKNOWN", dispute.reason ?? null, dispute.amount_money?.amount ?? null, dispute.amount_money?.currency ?? null, updated);
}

/** The bank has asked a question but hasn't taken the money back, or it was given back. Any other state counts as taken. */
const HARMLESS_DISPUTES = ["WON", "INQUIRY_CLOSED", "INQUIRY_EVIDENCE_REQUIRED", "INQUIRY_PROCESSING"];

// ------------------------------------------------------------------ Asking Square

type Problem = [kind: string, details: object];

/** The payments that Square's order lists for a bill. */
async function readPayments(square: Square, invoice: SquareInvoice): Promise<SquarePayment[]> {
  const order = invoice.order_id ? await square.order(invoice.order_id) : null;
  const ids = [...new Set((order?.tenders ?? []).map((tender) => tender.payment_id || tender.id))].filter((id): id is string => Boolean(id)).slice(0, PAYMENTS_PER_BILL);
  const found: SquarePayment[] = [];
  for (const id of ids) {
    const payment = await square.payment(id);
    if (payment.order_id === invoice.order_id) found.push(payment);
  }
  return found;
}

/** Follows a bill to its order and payments. The bill's own "paid" isn't believed without them. */
async function readBill(db: Database, square: Square, row: Row, invoice: SquareInvoice, payments: SquarePayment[], problems: Problem[]): Promise<Bill["outcome"]> {
  const { status } = invoice;
  const payer = invoice.primary_recipient?.customer_id;
  if (invoice.subscription_id !== row.square_subscription_id || (payer && payer !== row.square_customer_id)) {
    problems.push(["bill_of_someone_else", { invoice: invoice.id }]);
    return "unpaid";
  }
  if (!["PAID", "PARTIALLY_REFUNDED", "REFUNDED"].includes(status)) {
    const failure = await db.prepare(
      `SELECT 1 AS yes FROM billing_payments WHERE environment = ?1 AND status = 'FAILED' AND user_id = ?2 AND (square_order_id = ?3
         OR (subscription_id IS NULL AND square_customer_id = ?4 AND amount = ?5 AND created_at >= ?6)) LIMIT 1`,
    ).bind(row.environment, row.user_id, invoice.order_id ?? "", row.square_customer_id, row.price_amount, new Date(invoice.created_at ?? Date.now()).toISOString()).first();
    if (failure || status === "FAILED") return "failed";
    // No notice said that the card was refused, but Square's order does. Waiting for the notice would leave people guessing.
    const found = await readPayments(square, invoice);
    payments.push(...found);
    return found.some((payment) => payment.status === "FAILED") ? "failed" : "unpaid";
  }

  const found = await readPayments(square, invoice);
  const ids = found.map(({ id }) => id);
  payments.push(...found);
  let paid = 0;
  let refunded = 0;
  for (const payment of found) {
    if (payment.status !== "COMPLETED" || payment.amount_money?.currency !== row.currency || !wholeAmount(payment.amount_money.amount)) continue;
    paid += payment.amount_money.amount;
    refunded += payment.refunded_money?.amount ?? 0;
  }
  if (ids.length) {
    const { results } = await db.prepare(`SELECT state FROM billing_disputes WHERE environment = ? AND square_payment_id IN (${ids.map(() => "?").join(", ")})`)
      .bind(row.environment, ...ids).all<{ state: string }>();
    if (results.some(({ state }) => !HARMLESS_DISPUTES.includes(state))) return "disputed";
  }
  if (status === "REFUNDED" || refunded * 2 > paid) return "refunded";
  if (paid >= row.price_amount) return "paid";
  if (Date.parse(invoice.updated_at ?? "") < Date.now() - SETTLE_TIME) {
    problems.push(["payment_does_not_match", { invoice: invoice.id, says: status, expected: row.price_amount, found: paid, currency: row.currency }]);
  }
  return "unpaid";
}

/** What was bought here has to be what's running at Square. */
function compare(row: Row, subscription: SquareSubscription): Problem[] {
  const problems: Problem[] = [];
  const check = (kind: string, here: unknown, there: unknown) => { if (here !== there) problems.push([kind, { here, square: there ?? null }]); };
  check("different_subscription", row.square_subscription_id, subscription.id);
  check("different_customer", row.square_customer_id, subscription.customer_id);
  check("different_plan", row.square_plan_variation_id, subscription.plan_variation_id);
  check("different_price", `${row.price_amount} ${row.currency}`, subscription.price_override_money && `${subscription.price_override_money.amount} ${subscription.price_override_money.currency}`);
  // Older or hand-made ones have no note. The plan and price still have to match.
  const bytes = bytesAtSquare(subscription);
  if (bytes !== null) check("different_storage", row.storage_bytes, bytes);
  if (!isKnownStatus(subscription.status)) problems.push(["unknown_status", { square: subscription.status }]);
  return problems;
}

/** Square hasn't caught up with its own notice yet. */
const notReady = () => new Error("Square's answer is older than its notice");

/**
 * Asks Square for everything about one subscription, and saves it. Safe to run at any time, any number of times, and
 * in any order. If Square doesn't answer, nothing that was verified changes, so it runs out at verified_until.
 */
export async function syncSubscription(env: StorageEnv, square: Square, squareId: string, source: Source, minVersion = 0): Promise<void> {
  const { DB: db } = env;
  const asked = isoTime(); // Before asking, so that if two run at once, the older answer can't replace the newer.
  const row = await findBySquareId(db, squareId);
  if (!row || row.environment !== square.environment) return;
  try {
    await readAndSave(env, square, row, asked, source, minVersion);
  } catch (error) {
    await db.prepare("UPDATE subscriptions SET last_attempt_at = ?, last_error = ? WHERE id = ?").bind(asked, messageOf(error), row.id).run();
    throw error;
  }
}

/** Newer answers stay. A time in the future can only be a mistake, so it doesn't count as newer. */
const NOT_NEWER = (at: string) => `(synced_at IS NULL OR synced_at <= ${at} OR synced_at > strftime('%Y-%m-%dT%H:%M:%fZ', ${at}, '+5 minutes'))`;

async function readAndSave(env: StorageEnv, square: Square, row: Row, asked: string, source: Source, minVersion: number): Promise<void> {
  const { DB: db } = env;
  const squareId = row.square_subscription_id!;
  let subscription: SquareSubscription;
  try {
    subscription = await square.subscription(squareId);
  } catch (error) {
    if (!(error instanceof SquareError && error.status === 404)) throw error;
    // A clear answer that it doesn't exist. Its status is left alone, so it keeps being checked in case this was wrong.
    await db.batch([
      db.prepare(`UPDATE subscriptions SET verification = 'inconsistent', access_ends_at = NULL, last_attempt_at = ?1, synced_at = ?1, last_error = ?2 WHERE id = ?3 AND ${NOT_NEWER("?1")}`)
        .bind(asked, messageOf(error), row.id),
      report(db, row.id, "missing_at_square", row.user_id, { squareSubscription: squareId }),
      ...recordAllowances(db, source, row.user_id),
    ]);
    return;
  }
  if ((subscription.version ?? 0) < minVersion) throw notReady();

  const problems = compare(row, subscription);
  const bills: Bill[] = [];
  const payments: [SquarePayment, string][] = [];
  let newest: SquareInvoice | null = null;
  const orders: [string, string][] = [];
  for (const id of problems.length ? [] : (subscription.invoice_ids ?? []).slice(0, BILLS_TO_READ)) {
    const invoice = await square.invoice(id);
    if (invoice.status === "DRAFT" || invoice.status === "SCHEDULED") continue; // Hasn't been sent yet.
    newest ??= invoice;
    if (invoice.order_id) orders.push([invoice.order_id, id]);
    const found: SquarePayment[] = [];
    const outcome = await readBill(db, square, row, invoice, found, problems);
    payments.push(...found.map((payment): [SquarePayment, string] => [payment, id]));
    bills.push({ id, date: (invoice.created_at ?? asked).slice(0, 10), outcome });
    if (outcome !== "unpaid" && outcome !== "failed") break; // Anything older has been used up.
  }

  const canceledDate = subscription.canceled_date ?? null;
  const charged = subscription.charged_through_date ?? null;
  const different = problems.some(([kind]) => /^(different|unknown)_/.test(kind));
  const verdict = different ? { verification: "inconsistent", paidThrough: null, accessEndsAt: null, paidBill: null }
    : decide({ status: subscription.status, chargedThrough: charged, canceledDate, timezone: subscription.timezone, frequency: row.billing_frequency, bills }, readGraceDays(env.BILLING_GRACE_DAYS));
  const running = ["ACTIVE", "PENDING", "PAUSED"].includes(subscription.status);
  if (running && !canceledDate && (verdict.verification === "refunded" || verdict.verification === "disputed")) {
    problems.push([`${verdict.verification}_but_running`, { note: "Square will charge them again. Cancel it in Square if that's wrong." }]);
  }
  const upToDate = bills[0]?.outcome === "paid";
  // For a status this site has never heard of, the last known one stays. It gives nothing either way.
  const status = isKnownStatus(subscription.status) ? subscription.status : row.status;
  const paidAt = payments.filter(([payment, bill]) => bill === verdict.paidBill && payment.status === "COMPLETED").map(([payment]) => payment.updated_at ?? payment.created_at ?? asked).sort().at(-1);
  const fixed = source === "reconciliation" && row.synced_at !== null
    && (row.status !== status || row.canceled_date !== canceledDate || row.paid_through_date !== verdict.paidThrough);

  await db.batch([
    ...payments.map(([payment, invoiceId]) => savePayment(db, row.environment, row.user_id, payment, { subscriptionId: row.id, invoiceId })),
    // Failed tries were noted before it was known which bill they were for.
    ...orders.map(([order, invoice]) => db.prepare(
      `UPDATE billing_payments SET subscription_id = ?1, square_invoice_id = ?2 WHERE square_order_id = ?3 AND user_id = ?4 AND environment = ?5 AND subscription_id IS NULL AND square_invoice_id IS NULL`,
    ).bind(row.id, invoice, order, row.user_id, row.environment)),
    db.prepare(
      `UPDATE subscriptions SET status = ?1, start_date = ?2, canceled_date = ?3, charged_through_date = ?4, paid_through_date = ?5,
         next_billing_date = ?6, access_ends_at = ?7, last_paid_invoice_id = ?8, last_payment_at = COALESCE(?9, last_payment_at), unpaid_invoice_url = ?10,
         last_payment_failed_at = CASE WHEN ?11 = 1 THEN NULL ELSE COALESCE((SELECT max(created_at) FROM billing_payments p WHERE p.subscription_id = ?15 AND p.status = 'FAILED'), last_payment_failed_at) END,
         last_payment_failure_code = CASE WHEN ?11 = 1 THEN NULL ELSE COALESCE((SELECT failure_code FROM billing_payments p WHERE p.subscription_id = ?15 AND p.status = 'FAILED' ORDER BY created_at DESC LIMIT 1), last_payment_failure_code) END,
         square_card_id = COALESCE(?12, square_card_id), square_version = ?13, synced_at = ?14, last_attempt_at = ?14, last_error = NULL,
         verification = ?16, verified_until = ?17,
         cancel_requested_at = CASE WHEN ?3 IS NULL THEN NULL ELSE COALESCE(cancel_requested_at, ?14) END,
         ended_at = CASE WHEN ?18 = 1 THEN NULL ELSE COALESCE(ended_at, ?14) END
       WHERE id = ?15 AND ${NOT_NEWER("?14")}`,
    ).bind(status, subscription.start_date ?? null, canceledDate, charged, verdict.paidThrough,
      subscription.status === "ACTIVE" && !canceledDate ? charged : null, verdict.accessEndsAt,
      verdict.paidBill, paidAt ? new Date(paidAt).toISOString() : null, upToDate ? null : newest?.public_url ?? null, upToDate ? 1 : 0, subscription.card_id ?? null,
      subscription.version ?? 0, asked, row.id, verdict.verification, new Date(Date.parse(asked) + readVerifyTime(env.BILLING_VERIFY_HOURS)).toISOString(), running ? 1 : 0),
    ...(verdict.paidBill && !row.last_paid_invoice_id ? [announceSale(db, row)] : []),
    ...problems.map(([kind, details]) => report(db, row.id, kind, row.user_id, details)),
    resolve(db, row.id, problems.map(([kind]) => kind)),
    resolve(db, squareId),
    ...(fixed ? [report(db, row.id, "corrected", row.user_id, {
      before: { status: row.status, canceledDate: row.canceled_date, paidThrough: row.paid_through_date },
      after: { status, canceledDate, paidThrough: verdict.paidThrough },
    }, true)] : []),
    ...recordAllowances(db, source, row.user_id),
  ]);
}

// ------------------------------------------------------------------ Connecting Square's subscriptions to checkouts

/** A checkout that Square refused, or seemed to, can still turn out to have worked. */
export const linkSubscription = async (db: Database, id: string, squareId: string): Promise<boolean> => (await db.prepare(
  `UPDATE subscriptions SET square_subscription_id = ?1, status = 'PENDING' WHERE id = ?2 AND square_subscription_id IS NULL AND status IN ('INCOMPLETE', 'FAILED')
     AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE square_subscription_id = ?1)`).bind(squareId, id).run()).meta.changes > 0;

/**
 * Connects a subscription at Square to the checkout it came from, in case its reply never arrived. Returns false if
 * there's no such checkout. Those never give anyone storage, but if it belongs to one of our customers, it's reported.
 */
async function isOurs(db: Database, square: Square, squareId: string, known?: SquareSubscription): Promise<boolean> {
  if (await findBySquareId(db, squareId)) return true;
  const subscription = known ?? await square.subscription(squareId);
  const { results } = await db.prepare(
    `SELECT * FROM subscriptions WHERE square_customer_id = ? AND environment = ? AND square_subscription_id IS NULL AND submitted_at IS NOT NULL
     ORDER BY status = 'INCOMPLETE' DESC, submitted_at DESC LIMIT 20`,
  ).bind(subscription.customer_id, square.environment).all<Row>();
  const waiting = results.find((row) => !compare({ ...row, square_subscription_id: squareId }, subscription).length);
  if (waiting && await linkSubscription(db, waiting.id, squareId)) return true;
  if (await findBySquareId(db, squareId)) return true; // Connected by something else at the same moment.

  const owner = await db.prepare("SELECT user_id AS id FROM billing_customers WHERE square_customer_id = ? AND environment = ?")
    .bind(subscription.customer_id, square.environment).first<{ id: string }>();
  const isTest = !owner && square.environment === "sandbox" && bytesAtSquare(subscription) === SANDBOX_TEST_BYTES;
  const running = ["ACTIVE", "PENDING", "PAUSED"].includes(subscription.status);
  if (isTest || (!running && isKnownStatus(subscription.status))) {
    await resolve(db, squareId).run(); // Nobody is being charged for nothing, or not any more.
  } else if (running && (owner || isFromHere(subscription))) {
    await report(db, squareId, "unknown_subscription", owner?.id ?? null, {
      customer: subscription.customer_id, planVariation: subscription.plan_variation_id ?? null, status: subscription.status,
      note: "Someone may be paying for storage they don't have. See subscription-recovery.md.",
    }).run();
  }
  return false;
}

// ------------------------------------------------------------------ Uploads

/**
 * Called before an upload. If it only fits because of paid storage, and Square hasn't been asked for an hour, asks
 * now. The database still has the last word: this only makes sure that what it knows is fresh. If Square can't be
 * reached, the last answer counts until verified_until.
 */
export async function verifyBeforeUpload(env: StorageEnv, userId: string, bytes: number): Promise<void> {
  const { DB: db } = env;
  const { results } = await db.prepare(
    `SELECT s.square_subscription_id AS id FROM subscriptions s JOIN storage_entitlements e ON e.user_id = s.user_id JOIN storage_usage u ON u.user_id = s.user_id
     WHERE s.user_id = ?1 AND s.environment = ?2 AND s.square_subscription_id IS NOT NULL AND (s.status IN ${OPEN} OR s.access_ends_at > ?3)
       AND u.used_bytes + u.reserved_bytes + ?4 > e.free_bytes AND (s.synced_at IS NULL OR s.synced_at < ?5 OR s.synced_at > ?6)
       AND (s.last_attempt_at IS NULL OR s.last_attempt_at < ?7 OR s.last_attempt_at > ?6) ORDER BY s.access_ends_at DESC LIMIT 2`,
  ).bind(userId, squareEnvironment(env), isoTime(), bytes, isoTime(-HOUR), isoTime(5 * MINUTE), isoTime(-MINUTE)).all<{ id: string }>();
  if (!results.length || !squareConfig(env)) return;
  await useEnvironment(env);
  const square = new Square(env);
  for (const { id } of results) {
    await syncSubscription(env, square, id, "upload").catch((error) => console.error("Checking a subscription before an upload failed:", messageOf(error)));
  }
}

// ------------------------------------------------------------------ Notices from Square

export interface Notice { id: string; type: string; objectId: string | null; relatedId: string | null; version: number | null; createdAt: string | null }

/** Only IDs are taken from a notice. Everything else in it is asked for again. */
export function readNotice(event: any): Notice | null {
  const { event_id: id, type, data, created_at: createdAt } = event ?? {};
  if (typeof id !== "string" || !id || id.length > 200 || typeof type !== "string" || type.length > 100) return null;
  const object = data?.object ?? {};
  const about = object.subscription ?? object.invoice ?? object.payment ?? object.refund ?? object.dispute ?? object.object ?? {};
  const text = (value: unknown) => (typeof value === "string" && value.length <= 200 ? value : null);
  return {
    id, type, objectId: text(about.id) ?? text(about.dispute_id) ?? text(data?.id), relatedId: text(about.subscription_id) ?? text(about.payment_id),
    version: Number.isSafeInteger(about.version) ? about.version : null, createdAt: text(createdAt),
  };
}

/** Returns false if this notice was already dealt with. */
export async function keepNotice(db: Database, notice: Notice): Promise<boolean> {
  await db.prepare(
    `INSERT INTO billing_events (event_id, type, object_id, related_id, object_version, event_created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
  ).bind(notice.id, notice.type, notice.objectId, notice.relatedId, notice.version, notice.createdAt).run();
  const kept = await db.prepare("SELECT status FROM billing_events WHERE event_id = ?").bind(notice.id).first<{ status: string }>();
  return kept?.status === "received" || kept?.status === "failed";
}

/** Acts on a notice that's been kept. If it fails, the hourly check tries again, and so does Square. */
export async function processNotice(env: StorageEnv, square: Square, notice: Notice): Promise<void> {
  const { DB: db } = env;
  const now = isoTime();
  await db.prepare("UPDATE billing_events SET attempts = attempts + 1, last_attempt_at = ? WHERE event_id = ?").bind(now, notice.id).run();
  try {
    const tries = (await db.prepare("SELECT attempts FROM billing_events WHERE event_id = ?").bind(notice.id).first<{ attempts: number }>())!.attempts;
    // Square doesn't promise that versions always go up, so after a few tries its answer is taken as it is.
    const used = await act(env, square, { ...notice, version: tries > 3 ? null : notice.version });
    await db.prepare("UPDATE billing_events SET status = ?, processed_at = ?, last_error = NULL WHERE event_id = ?").bind(used ? "processed" : "ignored", isoTime(), notice.id).run();
  } catch (error) {
    await db.prepare("UPDATE billing_events SET status = 'failed', last_error = ? WHERE event_id = ? AND status <> 'processed'").bind(messageOf(error), notice.id).run();
    throw error;
  }
}

async function act(env: StorageEnv, square: Square, { type, objectId, version }: Notice): Promise<boolean> {
  const { DB: db } = env;
  if (!objectId) return false;
  if (type.startsWith("subscription.")) {
    if (!(await isOurs(db, square, objectId))) return false;
    await syncSubscription(env, square, objectId, "webhook", version ?? 0);
    return true;
  }
  if (type.startsWith("invoice.")) {
    const invoice = await square.invoice(objectId).catch((error) => {
      if (error instanceof SquareError && error.status === 404) return null; // Deleted since.
      throw error;
    });
    if (!invoice?.subscription_id) return false;
    if ((invoice.version ?? 0) < (version ?? 0)) throw notReady();
    if (!(await isOurs(db, square, invoice.subscription_id))) return false;
    await syncSubscription(env, square, invoice.subscription_id, "webhook");
    return true;
  }
  if (type.startsWith("payment.")) return updatePayment(env, square, await square.payment(objectId));
  if (type.startsWith("refund.")) {
    const refund = await square.refund(objectId);
    return refund.payment_id ? updatePayment(env, square, await square.payment(refund.payment_id)) : false;
  }
  if (type.startsWith("dispute.")) {
    const dispute = await square.dispute(objectId);
    const save = saveDispute(db, square.environment, dispute);
    if (!save) return false;
    await save.run();
    return updatePayment(env, square, await square.payment(dispute.disputed_payment!.payment_id!));
  }
  return false;
}

/** Notes a payment, then checks the subscriptions it could be about. Returns false for someone else's, such as a sale in a shop. */
async function updatePayment(env: StorageEnv, square: Square, payment: SquarePayment, source: Source = "webhook"): Promise<boolean> {
  const { DB: db } = env;
  const owner = await db.prepare(
    `SELECT user_id AS id FROM billing_payments WHERE square_payment_id = ?1 AND environment = ?3
     UNION ALL SELECT user_id FROM billing_customers WHERE square_customer_id = ?2 AND environment = ?3 LIMIT 1`,
  ).bind(payment.id, payment.customer_id ?? "", square.environment).first<{ id: string }>();
  if (!owner) return false;
  await savePayment(db, square.environment, owner.id, payment).run();
  const { results } = await db.prepare(
    `SELECT square_subscription_id AS id FROM subscriptions s WHERE user_id = ?1 AND environment = ?2 AND square_subscription_id IS NOT NULL
       AND (status IN ${OPEN} OR access_ends_at > ?3 OR id = (SELECT subscription_id FROM billing_payments WHERE square_payment_id = ?4)) ORDER BY created_at DESC LIMIT 3`,
  ).bind(owner.id, square.environment, isoTime(), payment.id).all<{ id: string }>();
  for (const { id } of results) await syncSubscription(env, square, id, source);
  return true;
}

// ------------------------------------------------------------------ The hourly check

const REQUESTS = 24; // Out of the 50 that the free plan allows each time. storage-jobs.ts needs the rest.
const SYNC_COST = 6;

/**
 * Finds and repairs anything that notices missed. Run by storage-jobs.ts. Does a little each time, and `more` asks to
 * be run again straight away. Problems are for administrators.
 */
export async function reconcile(env: StorageEnv): Promise<{ requests: number; more: boolean; problems: string[] }> {
  const { DB: db } = env;
  const environment = squareEnvironment(env);
  await useEnvironment(env);
  await db.batch([
    ...recordAllowances(db, "reconciliation"),
    db.prepare("DELETE FROM billing_events WHERE received_at < ? AND status IN ('processed', 'ignored')").bind(isoTime(-400 * DAY)),
    db.prepare("UPDATE subscriptions SET status = 'FAILED' WHERE status = 'INCOMPLETE' AND submitted_at IS NULL AND created_at < ?").bind(isoTime(-HOUR)),
  ]);
  if (!squareConfig(env)) return { requests: 0, more: false, problems: await findProblems(env) };

  const square = new Square(env);
  const hasRoom = () => square.requests + SYNC_COST <= REQUESTS;
  let more = false;
  let worked = false;
  const attempt = async (what: string, task: () => Promise<unknown>) => {
    try {
      await task();
      worked = true;
    } catch (error) {
      console.error(`${what} failed:`, messageOf(error));
    }
  };

  // Square was asked to start these, but the answer never came.
  const { results: unanswered } = await db.prepare(
    `SELECT * FROM subscriptions WHERE status = 'INCOMPLETE' AND square_subscription_id IS NULL AND submitted_at < ? AND environment = ? ORDER BY submitted_at LIMIT 3`,
  ).bind(isoTime(-10 * MINUTE), environment).all<Row>();
  for (const row of unanswered) {
    await attempt(`Looking for subscription ${row.id}`, async () => {
      for (const found of await square.subscriptionsOf(row.square_customer_id!)) await isOurs(db, square, found.id, found);
      // Only after a day of looking. It can still be connected later if it turns up.
      if (row.submitted_at! < isoTime(-DAY)) await giveUp(db, row.id);
    });
  }

  // Twice a day for everything that can give storage, and every half hour while something is being waited for.
  // Ones that have ended are looked at once a week for three months, in case that was a mistake.
  const { results: due } = await db.prepare(
    `SELECT id, square_subscription_id AS square FROM subscriptions WHERE square_subscription_id IS NOT NULL AND environment = ?1
       AND (last_attempt_at IS NULL OR last_attempt_at < ?2 OR last_attempt_at > ?7) AND (synced_at IS NULL OR synced_at > ?7
         OR (synced_at < ?3 AND (status IN ${OPEN} OR access_ends_at > ?4))
         OR (status IN ${OPEN} AND (access_ends_at > ?4 OR created_at > ?5)
           AND (verification IN ('pending', 'payment_pending', 'payment_failed') OR paid_through_date < substr(?4, 1, 10)))
         OR (status IN ${OPEN} AND (verification = 'inconsistent' OR canceled_date <= substr(?4, 1, 10))) OR (synced_at < ?5 AND created_at > ?6) OR (synced_at < ?5 AND paid_through_date > ?6))
     ORDER BY last_attempt_at LIMIT 20`,
  ).bind(environment, isoTime(-25 * MINUTE), isoTime(-12 * HOUR), isoTime(), isoTime(-7 * DAY), isoTime(-90 * DAY), isoTime(5 * MINUTE)).all<{ id: string; square: string }>();
  for (const row of due) {
    if (!hasRoom()) { more = true; break; }
    await attempt(`Checking subscription ${row.id}`, () => syncSubscription(env, square, row.square, "reconciliation"));
  }

  const { results: waiting } = await db.prepare(
    `SELECT event_id AS id, type, object_id AS objectId, related_id AS relatedId, object_version AS version, event_created_at AS createdAt FROM billing_events
     WHERE status IN ('received', 'failed') AND attempts < ${MAX_TRIES} AND received_at < ? AND (last_attempt_at IS NULL OR last_attempt_at < ?) ORDER BY received_at LIMIT 20`,
  ).bind(isoTime(-2 * MINUTE), isoTime(-25 * MINUTE)).all<Notice>();
  for (const notice of waiting) {
    if (!hasRoom()) { more = true; break; }
    await attempt(`Repeating notice ${notice.id}`, () => processNotice(env, square, notice));
  }

  const last = await db.prepare("SELECT scanned_at AS at FROM billing_settings WHERE id = 1").first<{ at: string | null }>();
  if (!last?.at || last.at < isoTime(-DAY + HOUR / 2)) {
    if (hasRoom()) await attempt("Looking through Square's lists", () => scan(env, square));
    more = true; // To look at anything it found, or to do it with a fresh allowance of requests.
  }
  return { requests: square.requests, more: more && worked, problems: await findProblems(env) };
}

export const giveUp = (db: Database, id: string) =>
  db.prepare("UPDATE subscriptions SET status = 'FAILED' WHERE id = ? AND status = 'INCOMPLETE' AND square_subscription_id IS NULL").bind(id).run();

const SCAN_PAGES = 4;
/** Once a day, starts from Square's side instead: subscriptions, payments and disputes that this site never heard of. */
async function scan(env: StorageEnv, square: Square): Promise<void> {
  const { DB: db } = env;
  const started = isoTime();
  const incomplete: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < SCAN_PAGES; page++) {
    const found = await square.allSubscriptions(cursor);
    for (const item of found.subscriptions ?? []) await isOurs(db, square, item.id, item);
    cursor = found.cursor;
    if (!cursor) break;
  }
  if (cursor) incomplete.push("subscriptions");

  cursor = undefined;
  for (let page = 0; page < SCAN_PAGES; page++) {
    const found = await square.disputes(cursor);
    for (const item of found.disputes ?? []) await saveDispute(db, square.environment, item)?.run();
    cursor = found.cursor;
    if (!cursor) break;
  }
  if (cursor) incomplete.push("disputes");

  const settings = await db.prepare("SELECT payments_scanned_to AS at FROM billing_settings WHERE id = 1").first<{ at: string | null }>();
  let scannedTo = settings?.at ?? isoTime(-90 * DAY);
  const since = scannedTo;
  cursor = undefined;
  for (let page = 0; page < SCAN_PAGES; page++) {
    const found = await square.paymentsSince(since, cursor);
    for (const payment of found.payments ?? []) {
      const owner = payment.customer_id && await db.prepare("SELECT user_id AS id FROM billing_customers WHERE square_customer_id = ? AND environment = ?")
        .bind(payment.customer_id, square.environment).first<{ id: string }>();
      if (owner) await savePayment(db, square.environment, owner.id, payment).run();
      if (payment.updated_at && new Date(payment.updated_at).toISOString() > scannedTo) scannedTo = new Date(payment.updated_at).toISOString();
    }
    cursor = found.cursor;
    if (!cursor) break;
  }
  if (cursor) incomplete.push("payments"); // The next one carries on from here.
  else if (scannedTo < isoTime(-HOUR)) scannedTo = isoTime(-HOUR); // A little overlap, for any that were slow to appear.

  await db.batch([
    db.prepare("UPDATE billing_settings SET scanned_at = ?, payments_scanned_to = ? WHERE id = 1").bind(started, scannedTo),
    ...(incomplete.length ? [report(db, "scan", "scan_incomplete", null, { lists: incomplete })] : [resolve(db, "scan")]),
    // Newly found refunds and disputes change what their subscriptions give, so those are looked at again next.
    db.prepare(
      `UPDATE subscriptions SET synced_at = NULL, last_attempt_at = NULL WHERE environment = ?1 AND id IN (SELECT e.subscription_id FROM subscription_entitlements e
         JOIN subscriptions s ON s.id = e.subscription_id WHERE e.state = 'inconsistent' AND s.verification NOT IN ('inconsistent', 'refunded', 'disputed') AND s.square_subscription_id IS NOT NULL)`,
    ).bind(square.environment),
  ]);
}

/** Things a person should look at, in words. */
async function findProblems(env: StorageEnv): Promise<string[]> {
  const counts = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM billing_discrepancies WHERE resolved_at IS NULL) AS open,
       (SELECT count(*) FROM billing_events WHERE status IN ('received', 'failed') AND attempts >= ${MAX_TRIES}) AS notices,
       (SELECT count(*) FROM subscriptions WHERE environment = ?1 AND access_ends_at > ?2 AND square_subscription_id IS NOT NULL AND COALESCE(synced_at, created_at) < ?3) AS old`,
  ).bind(squareEnvironment(env), isoTime(), isoTime(-26 * HOUR)).first<{ open: number; notices: number; old: number }>();
  return [
    counts?.open && `${counts.open} disagreement(s) between this site and Square`,
    counts?.notices && `${counts.notices} notice(s) from Square that couldn't be handled`,
    counts?.old && `${counts.old} paid subscription(s) that couldn't be checked for over a day. Their paid storage pauses ${readVerifyTime(env.BILLING_VERIFY_HOURS) / HOUR} hours after the last check`,
  ].filter((text): text is string => Boolean(text));
}
