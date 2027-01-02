import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { FREE, GB, start } from "./harness";

const bought = async (options = {}) => {
  const site = start(options);
  const user = site.addUser("ann");
  assert.equal((await site.buy(user, 100)).status, 200);
  const subscription = [...site.square.subscriptions.values()][0];
  return { site, user, square: site.square, subscription, invoice: site.square.invoices.get(subscription.invoice_ids[0]), payment: [...site.square.payments.values()][0] };
};
const TB10 = 10_000 * GB;

test("11. the same notice many times has one effect", async () => {
  const { site, user, invoice } = await bought();
  const body = site.notice("invoice.payment_made", "invoice", invoice, "event-1");
  for (let time = 0; time < 5; time++) assert.equal((await site.deliver(body)).status, 200);
  await Promise.all([site.deliver(body), site.deliver(site.notice("invoice.payment_made", "invoice", invoice, "event-2")), site.deliver(site.notice("invoice.payment_made", "invoice", invoice, "event-3"))]);
  assert.equal(site.one("SELECT attempts AS n FROM billing_events WHERE event_id = 'event-1'").n, 1);
  assert.equal(site.one("SELECT count(*) AS n FROM billing_payments").n, 1);
  assert.equal(site.one("SELECT count(*) AS n FROM subscriptions").n, 1);
  assert.equal(site.changes(user).length, 1);
});

test("12. notices in the wrong order end in the right state", async () => {
  const { site, user, subscription } = await bought();
  const old = site.notice("subscription.updated", "subscription", subscription); // Says ACTIVE.
  subscription.status = "CANCELED";
  subscription.canceled_date = "2027-01-01";
  subscription.version++;
  await site.deliver(site.notice("subscription.updated", "subscription", subscription));
  await site.deliver(old);
  await site.deliver(site.notice("subscription.created", "subscription", { ...subscription, status: "ACTIVE", version: 1 }));
  assert.equal(site.state(user).status, "CANCELED");
  assert.equal(site.limit(user), FREE);
});

test("12b. a notice that's newer than Square's own answer is tried again", async () => {
  const { site, subscription } = await bought();
  const body = site.notice("subscription.updated", "subscription", { ...subscription, version: subscription.version + 1 });
  assert.equal((await site.deliver(body)).status, 500);
  assert.equal(site.one("SELECT status FROM billing_events").status, "failed");
  subscription.version++;
  assert.equal((await site.deliver(body)).status, 200);
  assert.equal(site.one("SELECT status FROM billing_events").status, "processed");
});

test("13. a notice that couldn't be handled is kept, and repeated by the hourly check", async () => {
  const { site, user, square, payment } = await bought();
  const refund = square.refund(payment);
  square.mode = "down";
  assert.equal((await site.deliver(site.notice("refund.updated", "refund", refund))).status, 500);
  assert.match(site.one("SELECT last_error AS e FROM billing_events").e, /fetch failed/);
  square.mode = "up";
  site.travel("2027-01-01T13:00:00Z");
  await site.check();
  assert.equal(site.one("SELECT status FROM billing_events").status, "processed");
  assert.equal(site.limit(user), FREE);
});

test("13b. forged, changed and unsigned notices are refused and leave nothing behind", async () => {
  const { site, invoice } = await bought();
  const body = site.notice("invoice.payment_made", "invoice", invoice);
  for (const [text, signature] of [[body, "wrong"], [body, ""], [body.replace("PAID", "FREE"), site.sign(body)]]) assert.equal((await site.deliver(text, signature)).status, 401);
  assert.equal(site.one("SELECT count(*) AS n FROM billing_events").n, 0);
});

test("14. an outage changes nothing for 72 hours, then uploads stop until Square answers", async () => {
  const { site, user, square } = await bought();
  square.mode = "down";
  site.travel("2027-01-04T11:00:00Z");
  await site.check();
  assert.equal(await site.upload(user, 50 * GB), "ok");
  site.travel("2027-01-04T12:00:01Z");
  const { problems } = await site.check();
  assert.equal(site.state(user).state, "unverified");
  assert.equal(await site.upload(user, 3 * GB), "user_full");
  assert.equal(await site.upload(user, GB), "ok"); // The free allowance still works.
  assert.match(problems.join(), /couldn't be checked/);
  square.mode = "up";
  site.travel("2027-01-04T13:00:00Z");
  assert.equal(await site.upload(user, 50 * GB), "ok"); // The upload itself asks Square again.
  assert.equal(site.state(user).state, "active");
});

test("14b. an outage can't stretch storage past the end of what was paid for", async () => {
  const { site, user, square } = await bought();
  await site.request("POST", "/api/billing/cancel", user, {});
  site.travel("2027-01-31T20:00:00Z");
  await site.check();
  square.mode = "down";
  site.travel("2027-02-01T00:00:01Z");
  assert.equal(await site.upload(user, 3 * GB), "user_full");
});

test("15. the hourly check finds a subscription that ended without a notice", async () => {
  const { site, user, subscription } = await bought();
  Object.assign(subscription, { status: "DEACTIVATED", canceled_date: "2027-01-02" });
  site.travel("2027-01-02T12:00:00Z");
  await site.check();
  assert.equal(site.state(user).status, "DEACTIVATED");
  assert.equal(site.limit(user), FREE);
  assert.equal(site.one("SELECT count(*) AS n FROM billing_discrepancies WHERE kind = 'corrected' AND resolved_at IS NOT NULL").n, 1);
  assert.equal(site.changes(user).at(-1)!.source, "reconciliation");
});

test("16. ACTIVE here but CANCELED at Square: Square wins, at the next upload or check", async () => {
  for (const how of ["upload", "check"]) {
    const { site, user, subscription } = await bought();
    Object.assign(subscription, { status: "CANCELED", canceled_date: "2027-01-01" });
    // As wrong as the database can be: every field says it's fine, and the version is far ahead.
    site.sql.exec("UPDATE subscriptions SET status = 'ACTIVE', verification = 'active', square_version = 999999, paid_through_date = '2027-12-31', access_ends_at = '2028-01-07T00:00:00.000Z', verified_until = '2027-01-20T00:00:00.000Z', synced_at = '2099-01-01T00:00:00.000Z'");
    site.travel("2027-01-01T14:00:00Z");
    if (how === "check") await site.check();
    assert.equal(await site.upload(user, 3 * GB), "user_full", how);
    assert.equal(site.state(user).status, "CANCELED");
  }
});

test("17. MANDATORY: a stale 10 TB in the database gives a free account nothing", async () => {
  const site = start();
  const user = site.addUser("ann");
  // The two columns anyone would think of.
  site.sql.prepare("UPDATE users SET subscription_status = 'active', storage_limit_bytes = ?").run(TB10);
  assert.equal(site.limit(user), FREE);
  assert.equal(await site.upload(user, 3 * GB), "user_full");

  // A whole made-up subscription, with a real-looking plan, dates, customer and status.
  const plan = site.addPlan(10_000);
  site.sql.exec("INSERT INTO billing_settings (id, environment) VALUES (1, 'sandbox'); INSERT INTO billing_customers (user_id, environment, square_customer_id) VALUES ('ann', 'sandbox', 'customer-x')");
  site.sql.prepare(`INSERT INTO subscriptions (id, user_id, environment, plan_id, storage_bytes, billing_frequency, price_amount, currency, square_plan_variation_id, square_customer_id, square_subscription_id,
    status, verification, paid_through_date, access_ends_at, verified_until, last_paid_invoice_id, synced_at) VALUES ('s1', 'ann', 'sandbox', ?, ?, 'monthly', 50000, 'USD', 'variation-monthly', 'customer-x', 'gone',
    'ACTIVE', 'active', '2027-01-31', '2027-02-08T00:00:00.000Z', '2027-01-04T00:00:00.000Z', 'invoice-x', '2027-01-01T11:59:00.000Z')`).run(plan, TB10);
  assert.equal(site.state(user).state, "inconsistent"); // No payment in the ledger.
  assert.equal(await site.upload(user, 3 * GB), "user_full");

  // Even with a made-up payment, Square is asked within the hour, and has never heard of it.
  site.sql.exec("INSERT INTO billing_payments (square_payment_id, environment, user_id, subscription_id, square_invoice_id, amount, currency, status, created_at, updated_at) VALUES ('p', 'sandbox', 'ann', 's1', 'invoice-x', 50000, 'USD', 'COMPLETED', '2027-01-01', '2027-01-01')");
  site.travel("2027-01-01T13:00:00Z");
  assert.equal(await site.upload(user, 3 * GB), "user_full");
  assert.equal(site.limit(user), FREE);
  await site.check();
  assert.deepEqual(site.openProblems(), ["missing_at_square"]);
  assert.equal((await site.request("GET", "/api/storage", user)).body.limit, FREE);
});

test("17b. an expired subscriber with every stale field left behind gets nothing", async () => {
  const { site, user } = await bought();
  site.square.mode = "down";
  site.travel("2027-06-01T00:00:00Z");
  site.sql.exec("UPDATE users SET subscription_status = 'active'");
  assert.equal(site.state(user).status, "ACTIVE");
  assert.equal(await site.upload(user, 3 * GB), "user_full");
});

test("18. nothing in a request can claim more storage", async () => {
  const { site, user } = await bought();
  const other = site.addUser("bob");
  const claims = { storageBytes: TB10, limitBytes: TB10, paid_bytes: TB10, subscriptionStatus: "ACTIVE", planId: "10000-monthly", price: 1, priceAmount: 1 };
  assert.equal(await site.upload(other, 3 * GB, claims), "user_full");
  assert.equal(await site.upload(user, 101 * GB, claims), "user_full");
  assert.equal((await site.request("PATCH", `/api/admin/users/${other}`, other, { limitBytes: 9 * GB })).status, 404);
  assert.equal((await site.request("GET", "/api/billing/admin", other)).status, 404);
  const attempt = site.state(user).id; // Somebody else's checkout.
  assert.equal((await site.buy(other, 100, { attemptId: attempt })).status, 404);
  // A price that isn't the server's own, or a size that isn't for sale, is refused before anything reaches Square.
  const before = site.square.calls.length;
  for (const priceCents of [1, 156, 158, "157", 157.5, null, undefined]) assert.equal((await site.buy(other, 100, { priceCents })).body.code, "price_changed");
  assert.equal((await site.buy(other, 100, { storageGb: 1500 })).body.code, "price_changed"); // 1.5 TB for the price of 100 GB.
  for (const storageGb of [49, 1501, 50.5, "100", -100, null, undefined, [100], 1e300]) assert.equal((await site.buy(other, 100, { storageGb })).body.code, "bad_size");
  assert.equal(site.square.calls.length, before);
  assert.equal(site.limit(other), FREE);
  // A claimed price or size changes nothing about what's charged and given.
  await site.buy(other, 100, { ...claims, cardToken: "ok" });
  assert.equal(site.limit(other), 100 * GB);
  assert.equal([...site.square.payments.values()].at(-1).amount_money.amount, 157);
});

test("20. the browser closes, and even Square's reply is lost: the payment still counts, once", async () => {
  for (const how of ["notice", "check", "again"]) {
    const site = start();
    const user = site.addUser("ann");
    site.square.mode = "silent";
    const attemptId = randomUUID();
    assert.equal((await site.buy(user, 100, { attemptId })).body.code, "payment_unconfirmed");
    assert.equal(site.limit(user), FREE);
    site.square.mode = "up";
    site.travel("2027-01-01T12:15:00Z");
    if (how === "notice") await site.deliver(site.notice("invoice.payment_made", "invoice", [...site.square.invoices.values()][0]));
    else if (how === "check") await site.check();
    else await site.buy(user, 100, { attemptId });
    if (how === "check") { site.travel("2027-01-01T12:45:00Z"); await site.check(); }
    assert.equal(site.limit(user), 100 * GB, how);
    assert.equal(site.square.payments.size, 1, how);
    assert.equal(site.square.subscriptions.size, 1, how);
  }
});

test("two checkouts at the same moment start one subscription", async () => {
  const site = start();
  const user = site.addUser("ann");
  await Promise.all([site.buy(user, 100), site.buy(user, 100), site.buy(user, 100)]);
  assert.ok(site.square.subscriptions.size <= 1);
  await site.buy(user, 100);
  assert.equal(site.square.subscriptions.size, 1);
  assert.equal(site.square.payments.size, 1);
});

test("a declined card gives nothing and can be tried again", async () => {
  const site = start();
  const user = site.addUser("ann");
  assert.equal((await site.buy(user, 100, { cardToken: "declined" })).body.code, "card_refused");
  assert.equal(site.limit(user), FREE);
  assert.equal((await site.buy(user, 100)).status, 200);
});

test("anything at Square that differs from what was bought stops it and is reported", async () => {
  const cases: [string, (found: Awaited<ReturnType<typeof bought>>) => void][] = [
    ["different_customer", ({ subscription }) => { subscription.customer_id = "customer-other"; }],
    ["different_plan", ({ subscription }) => { subscription.plan_variation_id = "cheap"; }],
    ["different_price", ({ subscription }) => { subscription.price_override_money = { amount: 1, currency: "USD" }; }],
    ["different_storage", ({ subscription }) => { subscription.source = { name: "Kivero Storage (1000 bytes)" }; }],
    ["unknown_status", ({ subscription }) => { subscription.status = "BRAND_NEW"; }],
    ["bill_of_someone_else", ({ invoice }) => { invoice.subscription_id = "another"; }],
    ["payment_does_not_match", ({ payment }) => { payment.amount_money.amount = 156; }],
    ["payment_does_not_match", ({ payment }) => { payment.amount_money.currency = "JPY"; }],
    ["payment_does_not_match", ({ payment }) => { payment.status = "PENDING"; }],
    ["payment_does_not_match", ({ payment }) => { payment.status = "SOMETHING_NEW"; }],
    ["payment_does_not_match", ({ payment }) => { payment.order_id = "another"; }],
    ["missing_at_square", ({ square, subscription }) => { square.subscriptions.delete(subscription.id); }],
  ];
  for (const [kind, change] of cases) {
    const found = await bought();
    change(found);
    found.site.travel("2027-01-02T12:00:00Z");
    await found.site.check();
    assert.equal(found.site.limit(found.user), FREE, kind);
    assert.ok(found.site.openProblems().includes(kind), `${kind}: ${found.site.openProblems()}`);
  }
});

test("someone paying at Square without a record here is reported, not given storage", async () => {
  const { site, user, square, subscription } = await bought();
  square.subscriptions.set("by-hand", { ...subscription, id: "by-hand", plan_variation_id: "other", invoice_ids: [] });
  site.travel("2027-01-03T12:00:00Z");
  await site.check();
  assert.deepEqual(site.openProblems(), ["unknown_subscription"]);
  assert.equal(site.limit(user), 100 * GB);
});

/** A subscription at Square that no checkout here knows about. */
const addStranger = (square: any, bytes: number, customer = "customer-stranger") => {
  const item = { id: `stranger-${bytes}`, customer_id: customer, plan_variation_id: "variation-monthly", status: "ACTIVE", version: 1, timezone: "UTC", invoice_ids: [],
    charged_through_date: "2027-06-30", price_override_money: { amount: 100, currency: "USD" }, source: { name: `Kivero Storage (${bytes} bytes)` } };
  square.subscriptions.set(item.id, item);
  return item;
};

test("an unknown subscription stays reported while it runs, and closes once it has ended", async () => {
  const { site, square } = await bought();
  const stranger = addStranger(square, 50 * GB);
  await site.check();
  assert.deepEqual(site.openProblems(), ["unknown_subscription"]);
  site.travel("2027-01-02T13:00:00Z");
  await site.check();
  assert.deepEqual(site.openProblems(), ["unknown_subscription"]);
  stranger.status = "SOMETHING_NEW"; // Not a clear answer that it has ended.
  site.travel("2027-01-03T14:00:00Z");
  await site.check();
  assert.deepEqual(site.openProblems(), ["unknown_subscription"]);
  stranger.status = "CANCELED";
  site.travel("2027-01-04T15:00:00Z");
  const { problems } = await site.check();
  assert.deepEqual(site.openProblems(), []);
  assert.deepEqual(problems, []);
});

test("a notice that an unknown subscription has ended closes its report straight away", async () => {
  const { site, square } = await bought();
  const stranger = addStranger(square, 50 * GB);
  await site.deliver(site.notice("subscription.created", "subscription", stranger));
  assert.deepEqual(site.openProblems(), ["unknown_subscription"]);
  stranger.status = "CANCELED";
  await site.deliver(site.notice("subscription.updated", "subscription", stranger));
  assert.deepEqual(site.openProblems(), []);
});

test("square-sandbox.mjs's subscriptions aren't reported, and earlier reports of them close", async () => {
  const { site, square } = await bought();
  const stranger = addStranger(square, 1000);
  site.sql.prepare("INSERT INTO billing_discrepancies (subject, kind) VALUES (?, 'unknown_subscription')").run(stranger.id);
  await site.check();
  assert.deepEqual(site.openProblems(), []);
});

test("a subscription that looks like a test is still reported in production, or if it's a customer's", async () => {
  const live = start({ vars: { SQUARE_ENVIRONMENT: "production", SQUARE_APPLICATION_ID: "sq0idp-x" } });
  addStranger(live.square, 1000);
  await live.check();
  assert.deepEqual(live.openProblems(), ["unknown_subscription"]);

  const { site, square, subscription } = await bought();
  addStranger(square, 1000, subscription.customer_id);
  await site.check();
  assert.deepEqual(site.openProblems(), ["unknown_subscription"]);
});

test("Sandbox subscriptions stop counting the moment production is turned on", async () => {
  const { site, user } = await bought();
  Object.assign(site.env, { SQUARE_ENVIRONMENT: "production", SQUARE_APPLICATION_ID: "sq0idp-x" });
  await site.check();
  assert.equal(site.limit(user), FREE);
});

test("uploads already under way stop getting links when paid storage ends", async () => {
  const { site, user } = await bought();
  site.sql.exec("UPDATE storage_totals SET checked_at = '2027-01-31T22:00:00.000Z'");
  await site.request("POST", "/api/billing/cancel", user, {});
  site.travel("2027-01-31T23:30:00Z");
  const id = randomUUID();
  assert.equal((await site.request("POST", "/api/uploads", user, { id, name: "big", size: 50 * GB })).status, 201);
  assert.equal((await site.request("POST", `/api/uploads/${id}/parts`, user, { parts: [1] })).status, 200);
  site.travel("2027-02-01T00:10:00Z");
  assert.equal((await site.request("POST", `/api/uploads/${id}/parts`, user, { parts: [2] })).body.code, "user_full");
  assert.equal((await site.request("PUT", `/api/uploads/${id}/parts/2`, user, "x")).status >= 400, true);
});

test("the administrator's page shows both sides and whether they agree", async () => {
  const { site, user } = await bought();
  const admin = site.addUser("boss", "admin");
  const { body } = await site.request("GET", "/api/billing/admin", admin);
  const [row] = body.subscriptions;
  assert.deepEqual([row.email, row.squareStatus, row.localState, row.purchasedBytes, row.agrees, row.paidThroughDate, row.nextBillingDate],
    ["ann@example.com", "ACTIVE", "active", 100 * GB, true, "2027-02-01", "2027-02-01"]);
  const { body: person } = await site.request("GET", `/api/billing/admin/${user}`, admin);
  assert.equal(person.payments.length, 1);
  assert.equal(person.allowanceChanges.length, 1);
  assert.equal((await site.request("POST", "/api/billing/admin/check", admin, { subscriptionId: row.id })).status, 200);
});

test("an administrator can raise a free allowance, and that's recorded", async () => {
  const site = start({ roomy: false });
  const user = site.addUser("ann");
  const admin = site.addUser("boss", "admin");
  assert.equal((await site.request("PATCH", `/api/admin/users/${user}`, admin, { limitBytes: 5 * GB })).status, 200);
  assert.equal(site.limit(user), 5 * GB);
  assert.equal(await site.upload(user, 5 * GB), "ok");
  const change = site.one("SELECT * FROM entitlement_changes");
  assert.deepEqual([change.source, change.is_automated, change.new_bytes], ["administrator", 0, 5 * GB]);
});

test("the same attempt arriving several times at once goes through, once", async () => {
  const site = start();
  const user = site.addUser("ann");
  const attemptId = randomUUID();
  const replies = await Promise.all([1, 2, 3, 4].map(() => site.buy(user, 100, { attemptId })));
  assert.equal(replies.filter(({ status }) => status === 200).length, 1);
  for (const { status, body } of replies) assert.ok(status === 200 || body.code === "payment_unconfirmed", body.code); // The page keeps those, and asks again.
  assert.equal((await site.buy(user, 100, { attemptId })).status, 200);
  assert.equal(site.square.subscriptions.size, 1);
  assert.equal(site.square.payments.size, 1);
  assert.equal(site.limit(user), 100 * GB);
});
