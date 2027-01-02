/**
 * Subscriptions: /api/billing/*. Buying, canceling, showing, notices from Square, and what administrators can look up.
 *
 * - The browser sends a size in GB, the price it showed, and a one-time card token. The price charged is always worked
 *   out here (public/pricing.js). The one from the browser is only compared, so nobody pays a price they didn't see.
 * - Nothing here decides what someone gets. billing-sync.ts asks Square, entitlements.ts has the rules, and the
 *   database checks the result on every upload.
 */
import { isLocal, type Database } from "./auth-server";
import { findRow, giveUp, keepNotice, linkSubscription, OPEN, processNotice, readNotice, syncSubscription, useEnvironment, type Row } from "./billing-sync";
import { BYTES_PER_GB, CURRENCY, isValidGb, MAX_GB, MIN_GB, monthlyPriceCents, storageBytes } from "./public/pricing.js";
import { isFromSquare, monthlyVariation, Square, squareConfig, squareEnvironment, SquareError, type SquareSubscription } from "./square";
import { audit, isoTime, jobs, readBody, readJson, Refusal, reply, requireUser, sendError, type Context, type StorageEnv } from "./storage";

const HOUR = 3_600_000;
const MAX_NOTICE = 256_000;
const NOTICE_TIME = 7_000; // Square allows 10 seconds for an answer.
const MINUTE = 60_000;
const MAX_TRIES_A_DAY = 10; // Each try can test a card, which is what thieves do with stolen ones.
const ID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/;

type User = { id: string; role: string };

/** One that will renew. Nobody can have two of these. */
const RUNNING = `status IN ${OPEN} AND canceled_date IS NULL`;

// ------------------------------------------------------------------ Subscribing

const CARD_MESSAGES: Record<string, string> = {
  CVV_FAILURE: "The card's security code isn't right.",
  ADDRESS_VERIFICATION_FAILURE: "The postal code doesn't match the card.",
  INVALID_EXPIRATION: "The card's expiry date isn't right.",
  CARD_EXPIRED: "That card has expired.",
  INSUFFICIENT_FUNDS: "The card doesn't have enough funds.",
};

/** Turns a clear "no" from Square into a reply. */
function refusal(error: SquareError): Refusal {
  if (error.aboutCard) {
    const known = error.codes.map((code) => CARD_MESSAGES[code]).find(Boolean);
    return new Refusal(402, "card_refused", `${known ?? "The card wasn't accepted."} You haven't been charged. Please check it or try another card.`);
  }
  return new Refusal(502, "payment_problem", "The payment service couldn't do that. You haven't been charged. Please try again later.");
}

/** Starts the subscription at Square. The row's ID is the idempotency key, so repeating this can't charge twice. */
async function submit(env: StorageEnv, square: Square, row: Row): Promise<void> {
  let subscription: SquareSubscription;
  try {
    subscription = await square.createSubscription(row.id, {
      customerId: row.square_customer_id!, cardId: row.square_card_id!, variationId: row.square_plan_variation_id,
      price: { amount: row.price_amount, currency: row.currency }, bytes: row.storage_bytes,
    });
  } catch (error) {
    console.error(`Starting subscription ${row.id} failed:`, error instanceof SquareError ? error.message : error);
    if (error instanceof SquareError && error.refused) {
      await giveUp(env.DB, row.id);
      await square.disableCard(row.square_card_id!).catch(() => {});
      if (row.replaces_subscription_id) await keepOld(env, square, row.replaces_subscription_id);
      throw refusal(error);
    }
    throw new Refusal(503, "payment_unconfirmed", "Square didn't answer in time, so we don't know yet whether your subscription started. Please try again in a minute. You won't be charged twice.");
  }
  await linkSubscription(env.DB, row.id, subscription.id);
  // The subscription exists now. If reading it back fails, a notice from Square or the hourly check will do it.
  await syncSubscription(env, square, subscription.id, "checkout").catch((error) => console.error(`Reading subscription ${row.id} failed:`, error));
}

/** Stops the old subscription at the end of its paid time, so that it and its replacement can't both renew. */
async function stopOld(env: StorageEnv, square: Square, id: string): Promise<void> {
  const squareId = (await findRow(env.DB, id))!.square_subscription_id!;
  if (!(await square.subscription(squareId)).canceled_date) await square.cancelSubscription(squareId);
  await syncSubscription(env, square, squareId, "checkout");
}

/** Square refused the bigger one, so the old one carries on as before. If this fails, the page still offers to keep it. */
async function keepOld(env: StorageEnv, square: Square, id: string): Promise<void> {
  try {
    const squareId = (await findRow(env.DB, id))!.square_subscription_id!;
    const latest = await square.subscription(squareId);
    if (latest.status === "ACTIVE" && latest.canceled_date) await square.keepSubscription(squareId, latest.version);
    await syncSubscription(env, square, squareId, "checkout");
  } catch (error) {
    console.error(`Keeping subscription ${id} failed:`, error instanceof Error ? error.message : "unknown");
  }
}

/** Whether anyone at all can buy storage. Sandbox cards are free to make up, so the live site doesn't take them from everyone. */
const isOnSale = (env: StorageEnv, url: URL): boolean =>
  squareConfig(env) !== null && monthlyVariation(env) !== "" && (squareEnvironment(env) === "production" || isLocal(url));
const canBuy = (env: StorageEnv, url: URL, user: User): boolean =>
  isOnSale(env, url) || (user.role === "admin" && squareConfig(env) !== null && monthlyVariation(env) !== "");

/** The same attempt is being worked on by another request. Joining in would make the two stop each other. */
const isUnderWay = (row: Row): boolean => row.status === "INCOMPLETE" && !row.submitted_at && row.created_at > isoTime(-MINUTE);
const underWay = () => new Refusal(503, "payment_unconfirmed", "This payment is still being worked on. Please try again in a minute. You won't be charged twice.");

async function checkout(env: StorageEnv, ctx: Context, url: URL, user: User, input: Record<string, unknown>): Promise<Response> {
  const { DB: db } = env;
  if (!canBuy(env, url, user)) throw new Refusal(503, "not_ready", "Paid storage isn't available yet.");
  await useEnvironment(env);
  const square = new Square(env);
  const { attemptId, storageGb, priceCents, upgrade, cardToken } = input;
  if (typeof attemptId !== "string" || !ID.test(attemptId) || typeof cardToken !== "string" || !cardToken || cardToken.length > 500) {
    throw new Refusal(422, "bad_request", "That request couldn't be read. Please reload the page and try again.");
  }

  // The same attempt again, because its reply didn't arrive.
  let row = await findRow(db, attemptId);
  if (row && (row.user_id !== user.id || row.environment !== square.environment)) throw new Refusal(404, "not_found", "That wasn't found.");
  if (row?.status === "FAILED") throw new Refusal(409, "attempt_over", "That attempt didn't go through. You haven't been charged. Please enter your card again.");
  if (row?.square_subscription_id) return showBilling(env, url, user);
  if (row && isUnderWay(row)) throw underWay();

  if (!row) {
    if (!isValidGb(storageGb)) throw new Refusal(422, "bad_size", `Please choose a whole number of GB from ${MIN_GB} to ${MAX_GB}.`);
    const gb = storageGb as number;
    const [bytes, price, variation] = [storageBytes(gb), monthlyPriceCents(gb), monthlyVariation(env)];
    if (priceCents !== price) throw new Refusal(409, "price_changed", "The price has changed since this page was opened. You haven't been charged. Please reload the page to see the new price.");

    const findEarlier = () => db.prepare(`SELECT * FROM subscriptions WHERE user_id = ? AND environment = ? AND ${RUNNING} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .bind(user.id, square.environment).first<Row>();
    let earlier = await findEarlier();
    if (earlier?.status === "INCOMPLETE") {
      if (earlier.id === attemptId) throw underWay(); // It arrived twice at once.
      if (earlier.submitted_at) {
        // It may have worked. Asking again with its own key finds out, without ever making a second one.
        await submit(env, square, earlier);
        return showBilling(env, url, user);
      }
      await giveUp(db, earlier.id);
      earlier = await findEarlier();
    }
    if (earlier?.square_subscription_id) {
      // Square knows best whether it's still running.
      await syncSubscription(env, square, earlier.square_subscription_id, "checkout");
      earlier = await findEarlier();
    }
    if (earlier) {
      if (upgrade !== true) throw new Refusal(409, "already_subscribed", "You already have a subscription. Please reload the page to change it.");
      const now = await currentRow(env, user.id);
      if (now?.id !== earlier.id || stateOf(now) !== "active") throw new Refusal(409, "not_settled", "Your current subscription has to be paid and active before you can change its size.");
    }
    // Anything that isn't bigger would be paying twice for the same time.
    if (bytes <= await paidBytes(db, user.id)) {
      throw new Refusal(409, "plan_can_wait", "You still have at least this much storage paid for. You can choose this size when that ends.");
    }

    // Every size and price that's been sold is kept as a row, which the database compares with the subscription each time it's used.
    const planId = `${square.environment}-${gb}gb-${price}-${variation}`;
    await db.prepare(
      `INSERT INTO subscription_plans (id, environment, storage_bytes, billing_frequency, price_amount, currency, square_plan_variation_id)
       VALUES (?, ?, ?, 'monthly', ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    ).bind(planId, square.environment, bytes, price, CURRENCY, variation).run();
    try {
      const { meta } = await db.prepare(
        `INSERT INTO subscriptions (id, user_id, environment, plan_id, storage_bytes, billing_frequency, price_amount, currency, square_plan_variation_id, replaces_subscription_id)
         SELECT ?1, ?2, ?3, ?4, ?5, 'monthly', ?6, ?7, ?8, ?9 WHERE (SELECT count(*) FROM subscriptions WHERE user_id = ?2 AND created_at > ?10) < ${MAX_TRIES_A_DAY}
           AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE user_id = ?2 AND environment = ?3 AND ${RUNNING} AND id IS NOT ?9)`,
      ).bind(attemptId, user.id, square.environment, planId, bytes, price, CURRENCY, variation, earlier?.id ?? null, isoTime(-24 * HOUR)).run();
      const latest = meta.changes ? null : await findEarlier();
      if (latest?.id === attemptId) throw underWay();
      if (!meta.changes && latest?.id !== earlier?.id) throw new Refusal(409, "already_subscribed", "Another payment is already under way. Please wait a moment and reload the page.");
      if (!meta.changes) throw new Refusal(429, "slow_down", "Too many tries today. Please try again tomorrow, or contact us.");
    } catch (error) {
      if (/UNIQUE constraint failed/.test(String(error)) && await findRow(db, attemptId)) throw underWay();
      if (/UNIQUE constraint failed/.test(String(error))) throw new Refusal(409, "already_subscribed", "Another payment is already under way. Please wait a moment and reload the page.");
      throw error;
    }
    row = (await findRow(db, attemptId))!;
  }

  if (!row.submitted_at) {
    try {
      const customerId = await findCustomer(db, square, user.id);
      const cardId = await square.saveCard(row.id, cardToken, customerId);
      await db.prepare("UPDATE subscriptions SET square_customer_id = ?, square_card_id = ? WHERE id = ? AND square_card_id IS NULL")
        .bind(customerId, cardId, row.id).run();
      // The card is fine, so the old subscription can stop renewing. Its paid time stays, whatever happens next.
      if (row.replaces_subscription_id) await stopOld(env, square, row.replaces_subscription_id);
    } catch (error) {
      // Nothing has been charged at this point, whatever went wrong.
      await giveUp(db, row.id);
      if (row.replaces_subscription_id) await keepOld(env, square, row.replaces_subscription_id);
      if (error instanceof Refusal) throw error;
      console.error(`Saving a card for subscription ${row.id} failed:`, error instanceof SquareError ? error.message : error);
      throw error instanceof SquareError ? refusal(error)
        : new Refusal(503, "payment_problem", "The payment service couldn't be reached. You haven't been charged. Please try again in a few minutes.");
    }
    // Stops here if another tab gave up on this attempt meanwhile.
    await db.prepare("UPDATE subscriptions SET submitted_at = ? WHERE id = ? AND status = 'INCOMPLETE' AND submitted_at IS NULL").bind(isoTime(), row.id).run();
    row = (await findRow(db, row.id))!;
    if (!row.submitted_at || row.status === "FAILED") throw new Refusal(409, "attempt_over", "That attempt was replaced by a newer one. You haven't been charged for it.");
  }
  await submit(env, square, row);
  await audit(db, user.id, "subscription.started", "subscription", row.id, { plan: row.plan_id, environment: row.environment, replaces: row.replaces_subscription_id }).run();
  ctx.waitUntil(jobs(env).wake()); // Makes sure the hourly check is running.
  return showBilling(env, url, user);
}

async function findCustomer(db: Database, square: Square, userId: string): Promise<string> {
  const find = () => db.prepare("SELECT square_customer_id AS id FROM billing_customers WHERE user_id = ? AND environment = ?")
    .bind(userId, square.environment).first<{ id: string }>();
  const known = await find();
  if (known) return known.id;
  const person = (await db.prepare("SELECT id, email, display_name AS name FROM users WHERE id = ?").bind(userId).first<{ id: string; email: string; name: string }>())!;
  const id = await square.customerFor({ ...person, name: person.name.trim() || person.email });
  await db.prepare("INSERT INTO billing_customers (user_id, environment, square_customer_id) VALUES (?, ?, ?) ON CONFLICT (user_id, environment) DO NOTHING")
    .bind(userId, square.environment, id).run();
  return (await find())!.id;
}

// ------------------------------------------------------------------ Viewing, canceling and keeping a subscription

const paidBytes = async (db: Database, userId: string): Promise<number> =>
  (await db.prepare("SELECT paid_bytes AS bytes FROM storage_entitlements WHERE user_id = ?").bind(userId).first<{ bytes: number }>())?.bytes ?? 0;

type Shown = Row & { state: string; grants: number };
/** The one to show: the one that will renew, or else the one whose storage lasts longest. Always the signed-in person's own. */
const currentRow = (env: StorageEnv, userId: string) => env.DB.prepare(
  `SELECT s.*, e.state, e.grants FROM subscriptions s JOIN subscription_entitlements e ON e.subscription_id = s.id WHERE s.user_id = ? AND s.environment = ? AND s.status <> 'FAILED'
   ORDER BY s.${RUNNING.replace("canceled_date", "s.canceled_date")} DESC, s.access_ends_at DESC, s.created_at DESC, s.rowid DESC LIMIT 1`,
).bind(userId, squareEnvironment(env)).first<Shown>();

/** The view's answer, in the words billing.js uses. */
function stateOf(row: Shown): string {
  if (row.status === "INCOMPLETE" || row.status === "PENDING") return "confirming";
  if (row.status === "PAUSED") return "paused";
  switch (row.state) {
    case "pending": return "confirming";
    case "active": case "payment_pending": return "active";
    case "payment_failed": return "past_due";
    case "cancellation_pending": return "canceled";
    case "expired": return "ended";
    case "inconsistent": return "problem";
    default: return row.state; // refunded, disputed or unverified
  }
}

const describe = (row: Shown) => ({
  state: stateOf(row), storageBytes: row.storage_bytes, billingFrequency: row.billing_frequency, price: { amount: row.price_amount, currency: row.currency },
  startDate: row.start_date, nextBillingDate: row.next_billing_date, paidThroughDate: row.paid_through_date, canceledDate: row.canceled_date,
  storageEndsAt: row.grants ? row.access_ends_at : null, lastPaymentAt: row.last_payment_at, paymentFailedAt: row.last_payment_failed_at, payUrl: row.unpaid_invoice_url,
  canCancel: ["PENDING", "ACTIVE", "PAUSED"].includes(row.status) && row.square_subscription_id !== null && !row.canceled_date,
  canKeep: row.status === "ACTIVE" && row.canceled_date !== null,
});

async function showBilling(env: StorageEnv, url: URL, user: User): Promise<Response> {
  const config = squareConfig(env);
  let row = await currentRow(env, user.id);
  // Someone is watching the page, so don't wait for Square's notice.
  if (config && row?.square_subscription_id && ["confirming", "unverified", "problem"].includes(stateOf(row)) && (row.last_attempt_at ?? "") < isoTime(-3000)) {
    await useEnvironment(env);
    await syncSubscription(env, new Square(env), row.square_subscription_id, "billing page").catch((error) => console.error("Reading a subscription failed:", error));
    row = await currentRow(env, user.id);
  }
  return reply(200, await describeBilling(env, url, user, row));
}

/** What's known already, without waiting for Square. Also used by the home page (home.ts). */
export const readBilling = async (env: StorageEnv, url: URL, user: User) => describeBilling(env, url, user, await currentRow(env, user.id));

async function describeBilling(env: StorageEnv, url: URL, user: User, row: Shown | null) {
  const { DB: db } = env;
  const config = squareConfig(env);
  const running = row !== null && ["INCOMPLETE", "PENDING", "ACTIVE", "PAUSED"].includes(row.status) && !row.canceled_date;
  // Someone with a subscription can only move to a bigger one, and only once the current one is paid.
  const open = canBuy(env, url, user) && (!running || stateOf(row!) === "active");
  const [storage] = await db.batch<any>([
    db.prepare(`SELECT e.limit_bytes AS "limit", e.free_bytes AS free, e.paid_bytes AS paid, u.used_bytes AS used, u.reserved_bytes AS reserved,
        (SELECT limit_bytes FROM storage_totals WHERE id = 1) AS service
      FROM storage_entitlements e JOIN storage_usage u ON u.user_id = e.user_id WHERE e.user_id = ?`).bind(user.id),
  ]);
  const { service, ...mine } = storage.results[0];
  const minGb = Math.max(MIN_GB, Math.floor(mine.paid / BYTES_PER_GB) + 1);
  const offer = open && minGb <= MAX_GB ? { minGb, maxGb: MAX_GB, upgrade: running } : null;
  return {
    storage: { ...mine, overLimit: mine.used > mine.limit },
    subscription: row && describe(row),
    offer,
    // Space is added after someone subscribes. Sizes above this can be bought, but not filled straight away.
    readyBytes: service,
    // Both IDs are meant for browsers. The access token never leaves the server.
    square: offer && config ? { environment: config.environment, applicationId: config.applicationId, locationId: config.locationId } : null,
  };
}

async function changeSubscription(env: StorageEnv, url: URL, user: User, action: "cancel" | "keep"): Promise<Response> {
  if (!squareConfig(env)) throw new Refusal(503, "not_ready", "Subscriptions can't be changed right now. Please try again later.");
  await useEnvironment(env);
  const square = new Square(env);
  const row = await currentRow(env, user.id);
  if (!row?.square_subscription_id) throw new Refusal(404, "no_subscription", "You don't have a subscription to change.");
  const id = row.square_subscription_id;
  const latest = await square.subscription(id);
  // Already the way they want it, for example because the button was pressed twice.
  const done = action === "cancel" ? Boolean(latest.canceled_date) : !latest.canceled_date;
  if (!done) {
    if (action === "keep" && latest.status !== "ACTIVE") throw new Refusal(409, "subscription_over", "That subscription has already ended. You can start a new one.");
    try {
      if (action === "cancel") await square.cancelSubscription(id);
      else await square.keepSubscription(id, latest.version);
    } catch (error) {
      // Square refuses the second of two presses at once. It's only a problem if the first didn't work either.
      if (!(error instanceof SquareError) || Boolean((await square.subscription(id)).canceled_date) !== (action === "cancel")) throw error;
    }
    await audit(env.DB, user.id, `subscription.${action === "cancel" ? "canceled" : "kept"}`, "subscription", row.id).run();
  }
  await syncSubscription(env, square, id, "billing page");
  return showBilling(env, url, user);
}

// ------------------------------------------------------------------ Notices from Square

/**
 * Each notice is kept before anything else happens, so losing one takes more than a crash. A reply other than 2xx makes
 * Square send it again for up to a day, and the hourly check repeats the ones that failed as well.
 */
async function receiveNotice(request: Request, env: StorageEnv, ctx: Context): Promise<Response> {
  if (request.method !== "POST") return reply(405, { ok: false }, { Allow: "POST" });
  const body = await readBody(request, MAX_NOTICE);
  if (!body) return reply(413, { ok: false });
  if (!(await isFromSquare(env, request.headers.get("x-square-hmacsha256-signature"), body))) {
    console.warn("A billing notice had a wrong signature, or the webhook settings are missing");
    return reply(401, { ok: false });
  }
  let notice: ReturnType<typeof readNotice> = null;
  try {
    notice = readNotice(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    // Handled below.
  }
  if (!notice) return reply(400, { ok: false });
  if (!(await keepNotice(env.DB, notice))) return reply(200, { ok: true }); // A repeat.
  if (!squareConfig(env)) return reply(503, { ok: false });
  await useEnvironment(env);

  const { id, type } = notice;
  const work = processNotice(env, new Square(env), notice).then(() => 200, (error) => {
    console.error(`Billing notice ${id} (${type}) failed:`, error instanceof Error ? error.message : "unknown");
    return 500;
  });
  ctx.waitUntil(work); // Carries on after the reply. If it's cut off, the hourly check finds the notice still waiting.
  const status = await Promise.race([work, new Promise<number>((done) => setTimeout(done, NOTICE_TIME, 200))]);
  return reply(status, { ok: status === 200 });
}

// ------------------------------------------------------------------ Administrators

/** GET admin: everyone who has ever subscribed. GET admin/<user ID>: one person's whole history. POST admin/check: asks Square now. */
async function handleAdmin(request: Request, env: StorageEnv, admin: User, path: string): Promise<Response> {
  const { DB: db } = env;
  if (admin.role !== "admin") throw new Refusal(404, "not_found", "That wasn't found.");
  const environment = squareEnvironment(env);
  if (request.method === "POST" && path === "check") {
    const { subscriptionId } = await readJson(request);
    const row = typeof subscriptionId === "string" ? await findRow(db, subscriptionId) : null;
    if (!row?.square_subscription_id) throw new Refusal(404, "not_found", "That subscription wasn't found.");
    await syncSubscription(env, new Square(env), row.square_subscription_id, "administrator");
    await audit(db, admin.id, "subscription.checked", "subscription", row.id).run();
    return reply(200, { ok: true });
  }
  if (request.method !== "GET") throw new Refusal(404, "not_found", "That wasn't found.");
  if (path) {
    const all = (query: string) => db.prepare(query).bind(path);
    const [person, subscriptions, history, payments, paymentHistory, disputes, allowances, grants, problems] = await db.batch<any>([
      all("SELECT u.id, u.email, u.storage_limit_bytes, e.free_bytes, e.paid_bytes, e.limit_bytes, s.used_bytes, s.reserved_bytes FROM users u JOIN storage_entitlements e ON e.user_id = u.id JOIN storage_usage s ON s.user_id = u.id WHERE u.id = ?"),
      all("SELECT s.*, e.state, e.grants FROM subscriptions s JOIN subscription_entitlements e ON e.subscription_id = s.id WHERE s.user_id = ? ORDER BY s.created_at DESC"),
      all("SELECT h.* FROM subscription_history h JOIN subscriptions s ON s.id = h.subscription_id WHERE s.user_id = ? ORDER BY h.id DESC LIMIT 500"),
      all("SELECT * FROM billing_payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 500"),
      all("SELECT h.* FROM billing_payment_history h JOIN billing_payments p USING (square_payment_id) WHERE p.user_id = ? ORDER BY h.id DESC LIMIT 500"),
      all("SELECT d.* FROM billing_disputes d JOIN billing_payments p USING (square_payment_id) WHERE p.user_id = ? ORDER BY d.updated_at DESC"),
      all("SELECT * FROM entitlement_changes WHERE user_id = ? ORDER BY id DESC LIMIT 500"),
      all("SELECT * FROM storage_grants WHERE user_id = ? ORDER BY id DESC"),
      all("SELECT * FROM billing_discrepancies WHERE user_id = ? ORDER BY id DESC LIMIT 200"),
    ]);
    if (!person.results.length) throw new Refusal(404, "not_found", "That person wasn't found.");
    return reply(200, {
      person: person.results[0], subscriptions: subscriptions.results, subscriptionHistory: history.results, payments: payments.results, paymentHistory: paymentHistory.results,
      disputes: disputes.results, allowanceChanges: allowances.results, grants: grants.results, discrepancies: problems.results,
    });
  }
  const [subscriptions, problems, notices, settings] = await db.batch<any>([
    // What Square said last is in squareStatus, at lastCheckedAt. POST admin/check asks again.
    db.prepare(`SELECT s.id, s.user_id AS userId, u.email, s.square_customer_id AS squareCustomerId, s.square_subscription_id AS squareSubscriptionId, s.status AS squareStatus,
        e.state AS localState, e.grants, s.storage_bytes AS purchasedBytes, x.limit_bytes AS allowedBytes, t.used_bytes AS usedBytes, s.last_payment_at AS lastPaymentAt,
        s.next_billing_date AS nextBillingDate, s.paid_through_date AS paidThroughDate, s.access_ends_at AS accessEndsAt, s.synced_at AS lastCheckedAt, s.verified_until AS verifiedUntil, s.last_error AS lastError,
        (SELECT json_group_array(kind) FROM billing_discrepancies d WHERE d.subject = s.id AND d.resolved_at IS NULL) AS discrepancies
      FROM subscriptions s JOIN users u ON u.id = s.user_id JOIN subscription_entitlements e ON e.subscription_id = s.id JOIN storage_entitlements x ON x.user_id = s.user_id
        JOIN storage_usage t ON t.user_id = s.user_id WHERE s.environment = ? ORDER BY s.created_at DESC LIMIT 500`).bind(environment),
    db.prepare("SELECT * FROM billing_discrepancies WHERE resolved_at IS NULL ORDER BY id DESC LIMIT 200"),
    db.prepare("SELECT * FROM billing_events WHERE status IN ('received', 'failed') ORDER BY received_at DESC LIMIT 100"),
    db.prepare("SELECT * FROM billing_settings WHERE id = 1"),
  ]);
  return reply(200, {
    environment, isSetUp: squareConfig(env) !== null, settings: settings.results[0] ?? null,
    subscriptions: subscriptions.results.map((row: any) => {
      const discrepancies = JSON.parse(row.discrepancies);
      // Only true when Square answered within the time its answers are trusted for, and nothing was different.
      const agrees = !discrepancies.length && !row.lastError && (row.verifiedUntil ?? "") > isoTime() && row.localState !== "inconsistent";
      return { ...row, grants: Boolean(row.grants), discrepancies, agrees };
    }),
    discrepancies: problems.results, waitingNotices: notices.results,
  });
}

// ------------------------------------------------------------------ Choosing what to do

export const isBillingRoute = (path: string): boolean => /^\/api\/billing(?:\/|$)/.test(path);

export async function handleBilling(request: Request, env: StorageEnv, ctx: Context, url: URL): Promise<Response> {
  const at = `${request.method} ${url.pathname.slice("/api/billing".length).replace(/^\/|\/+$/g, "")}`;
  try {
    if (at.endsWith(" webhook")) return await receiveNotice(request, env, ctx); // Signed by Square, so there's no sign-in to check.
    if (at === "GET offer") return reply(200, { available: isOnSale(env, url) }); // For visitors who aren't logged in.
    const user = await requireUser(request, env, url);
    const admin = url.pathname.match(/^\/api\/billing\/admin(?:\/([\w-]{1,64}))?\/?$/);
    if (admin) return await handleAdmin(request, env, user, admin[1] ?? "");
    if (at === "GET ") return await showBilling(env, url, user);
    if (request.method === "POST" && !(await env.BILLING_LIMITER.limit({ key: user.id })).success) {
      throw new Refusal(429, "slow_down", "Too many tries. Please wait a minute.");
    }
    if (at === "POST checkout") return await checkout(env, ctx, url, user, await readJson(request));
    if (at === "POST cancel") return await changeSubscription(env, url, user, "cancel");
    if (at === "POST keep") return await changeSubscription(env, url, user, "keep");
    throw new Refusal(404, "not_found", "That wasn't found.");
  } catch (error) {
    if (!(error instanceof SquareError)) return sendError(error, request, url);
    console.error(`${at} failed:`, error.message);
    return reply(502, { ok: false, code: "payment_problem", message: "The payment service had a problem. Please try again in a few minutes." });
  }
}
