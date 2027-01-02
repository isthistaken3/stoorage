import assert from "node:assert/strict";
import { test } from "node:test";
import { FREE, GB, start } from "./harness";

const bought = async (gigabytes = 100, options = {}) => {
  const site = start(options);
  const user = site.addUser("ann");
  const { status, body } = await site.buy(user, gigabytes);
  assert.equal(status, 200, JSON.stringify(body));
  return { site, user, square: site.square, payment: [...site.square.payments.values()][0], subscription: [...site.square.subscriptions.values()][0] };
};

test("1. a free account has 2 GB and nothing more", async () => {
  const site = start();
  const user = site.addUser("ann");
  assert.equal(site.limit(user), FREE);
  assert.equal(await site.upload(user, FREE), "ok");
  assert.equal(await site.upload(user, FREE + 1), "user_full");
  assert.equal((await site.request("GET", "/api/billing", user)).body.subscription, null);
});

for (const [number, size, cents] of [[2, 50, 100], [3, 100, 157]]) {
  test(`${number}. buying ${size} GB gives exactly ${size} GB`, async () => {
    const { site, user } = await bought(size);
    assert.equal(site.state(user).state, "active");
    assert.equal(site.limit(user), size * GB);
    assert.equal(await site.upload(user, size * GB), "ok");
    assert.equal(await site.upload(user, size * GB + 1), "user_full");
    assert.equal(site.one("SELECT count(*) AS n FROM billing_payments WHERE status = 'COMPLETED' AND amount = ?", cents).n, 1);
    assert.deepEqual(site.changes(user), [{ a: 2, b: size, source: "checkout", reason: "active" }]);
    assert.equal(site.one("SELECT subscription_status AS s FROM users WHERE id = 'ann'").s, "active");
  });
}

test("5. a renewal carries on without a gap, even with no notices at all", async () => {
  const { site, user } = await bought();
  for (const [time, until] of [["2027-02-01T00:30:00Z", "2027-03-01"], ["2027-03-01T00:30:00Z", "2027-04-01"]]) {
    site.travel(time);
    assert.equal(await site.upload(user, 50 * GB), "ok");
    await site.check();
    assert.equal(site.state(user).state, "active");
    assert.equal(site.state(user).paid_through_date, until);
  }
  assert.equal(site.one("SELECT count(*) AS n FROM billing_payments WHERE subscription_id IS NOT NULL").n, 3);
  assert.equal(site.changes(user).length, 1);
});

test("6. a failed renewal gives a fixed grace period that more failures can't extend", async () => {
  const { site, user, square, subscription } = await bought();
  square.declines = true;
  site.travel("2027-02-01T01:00:00Z");
  const failed = [...square.payments.values()].at(-1);
  await site.deliver(site.notice("payment.updated", "payment", failed));
  assert.equal(site.state(user).state, "payment_failed");
  assert.equal(site.state(user).paid_through_date, "2027-01-31");
  assert.equal(site.state(user).access_ends_at, "2027-02-08T00:00:00.000Z");
  assert.equal(site.one("SELECT failure_code AS c, subscription_id IS NOT NULL AS linked FROM billing_payments WHERE status = 'FAILED'").c, "INSUFFICIENT_FUNDS");
  assert.equal(await site.upload(user, 50 * GB), "ok");
  for (const day of ["03", "05", "07"]) {
    site.travel(`2027-02-${day}T12:00:00Z`);
    await site.deliver(site.notice("payment.updated", "payment", square.charge(square.invoices.get(subscription.invoice_ids[0]))));
    assert.equal(site.state(user).access_ends_at, "2027-02-08T00:00:00.000Z");
  }
  site.travel("2027-02-08T00:00:01Z");
  assert.equal(await site.upload(user, 3 * GB), "user_full");
  assert.equal(site.limit(user), FREE);
  // And a whole further period that isn't paid either.
  site.travel("2027-03-02T00:00:00Z");
  await site.check();
  assert.equal(site.limit(user), FREE);
  // Paying the newest bill brings it back.
  square.declines = false;
  square.charge(square.invoices.get(subscription.invoice_ids[0]));
  await site.deliver(site.notice("invoice.payment_made", "invoice", square.invoices.get(subscription.invoice_ids[0])));
  assert.equal(site.limit(user), 100 * GB);
});

test("6b. a first payment that fails never gives anything", async () => {
  const site = start();
  const user = site.addUser("ann");
  site.square.declines = true;
  await site.buy(user, 100);
  await site.deliver(site.notice("payment.updated", "payment", [...site.square.payments.values()][0]));
  assert.equal(site.state(user).status, "ACTIVE"); // Square says so, and it's still not enough.
  assert.equal(site.state(user).state, "payment_failed");
  assert.equal(site.limit(user), FREE);
  assert.equal(await site.upload(user, 3 * GB), "user_full");
});

test("7, 8 and 9. canceling keeps storage to the end of the paid period, then it stops by itself", async () => {
  const { site, user } = await bought();
  site.travel("2027-01-10T12:00:00Z");
  const { body } = await site.request("POST", "/api/billing/cancel", user, {});
  assert.equal(body.subscription.state, "canceled");
  assert.equal(site.state(user).state, "cancellation_pending");
  assert.equal(site.state(user).canceled_date, "2027-02-01");
  assert.ok(site.state(user).cancel_requested_at.startsWith("2027-01-10"));
  site.travel("2027-01-31T23:59:59Z");
  assert.equal(await site.upload(user, 100 * GB), "ok");
  // Nothing runs and no notice comes, but the time is over. No grace period after canceling.
  site.square.mode = "down";
  site.travel("2027-02-01T00:00:00Z");
  assert.equal(site.limit(user), FREE);
  assert.equal(await site.upload(user, 3 * GB), "user_full");
  site.square.mode = "up";
  site.travel("2027-02-01T01:00:00Z");
  await site.check();
  assert.equal(site.state(user).status, "CANCELED");
  assert.equal(site.state(user).state, "expired");
  assert.ok(site.state(user).ended_at);
  assert.deepEqual(site.changes(user).map(({ a, b }) => [a, b]), [[2, 100], [100, 2]]);
});

test("7b. a cancellation can be taken back", async () => {
  const { site, user } = await bought();
  await site.request("POST", "/api/billing/cancel", user, {});
  const { body } = await site.request("POST", "/api/billing/keep", user, {});
  assert.equal(body.subscription.state, "active");
  assert.equal(site.state(user).cancel_requested_at, null);
});

test("10. a full refund ends paid storage, and the payment stays in the ledger", async () => {
  const { site, user, square, payment } = await bought();
  await site.deliver(site.notice("refund.updated", "refund", square.refund(payment)));
  assert.equal(site.state(user).state, "refunded");
  assert.equal(await site.upload(user, 3 * GB), "user_full");
  const row = site.one("SELECT * FROM billing_payments");
  assert.deepEqual([row.status, row.amount, row.refunded_amount, row.refund_status], ["COMPLETED", 157, 157, "full"]);
  assert.equal(site.one("SELECT count(*) AS n FROM billing_payment_history").n, 2);
  assert.deepEqual(site.openProblems(), ["refunded_but_running"]); // Square would charge again next month.
});

test("10b. a small refund changes nothing, and a refund of more than half does", async () => {
  const { site, user, square, payment } = await bought();
  await site.deliver(site.notice("refund.updated", "refund", square.refund(payment, 50)));
  assert.equal(site.limit(user), 100 * GB);
  await site.deliver(site.notice("refund.updated", "refund", square.refund(payment, 79)));
  assert.equal(site.limit(user), FREE);
});

test("10c. a dispute pauses storage until it's won. A question from the bank doesn't", async () => {
  const { site, user, square, payment } = await bought();
  const dispute = square.dispute(payment, "INQUIRY_EVIDENCE_REQUIRED");
  await site.deliver(site.notice("dispute.created", "object", dispute));
  assert.equal(site.limit(user), 100 * GB);
  for (const [state, expected] of [["EVIDENCE_REQUIRED", FREE], ["WON", 100 * GB], ["LOST", FREE], ["SOMETHING_NEW", FREE]] as const) {
    Object.assign(dispute, { state });
    await site.deliver(site.notice("dispute.state.updated", "object", dispute));
    assert.equal(site.limit(user), expected, state);
  }
});

test("a refund or dispute whose notice was lost is still found", async () => {
  const { site, user, square, payment } = await bought();
  site.travel("2027-01-03T12:00:00Z");
  await site.check();
  square.dispute(payment, "EVIDENCE_REQUIRED");
  site.travel("2027-01-05T12:00:00Z");
  await site.check();
  assert.equal(site.limit(user), FREE);
});

test("upgrading after canceling keeps the old record, and can't be used to pay twice for the same", async () => {
  const { site, user } = await bought(50);
  assert.equal((await site.buy(user, 100)).body.code, "already_subscribed");
  await site.request("POST", "/api/billing/cancel", user, {});
  assert.equal((await site.buy(user, 50)).body.code, "plan_can_wait");
  assert.equal((await site.buy(user, 100)).status, 200);
  assert.equal(site.limit(user), 100 * GB);
  assert.deepEqual(site.all("SELECT storage_bytes / 1000000000 AS n FROM subscriptions ORDER BY rowid").map((row) => row.n), [50, 100]);
  site.travel("2027-02-01T01:00:00Z");
  await site.check();
  assert.deepEqual(site.all("SELECT status FROM subscriptions ORDER BY rowid").map((row) => row.status), ["CANCELED", "ACTIVE"]);
  assert.equal(site.limit(user), 100 * GB);
});

test("after paid storage ends, files over the limit can still be listed and deleted", async () => {
  const { site, user } = await bought();
  site.sql.exec("PRAGMA foreign_keys = OFF; INSERT INTO files (id, user_id, name, size_bytes, b2_object_key, current_version_id) VALUES ('f1', 'ann', 'big', 50000000000, 'k', 'v1'); UPDATE storage_usage SET used_bytes = 50000000000 WHERE user_id = 'ann'");
  await site.request("POST", "/api/billing/cancel", user, {});
  site.travel("2027-02-02T00:00:00Z");
  await site.check();
  assert.equal(await site.upload(user, 1), "user_full");
  assert.equal((await site.request("GET", "/api/files", user)).body.files.length, 1);
  assert.equal((await site.request("DELETE", "/api/files/f1", user)).status, 200);
  assert.equal(site.one("SELECT count(*) AS n FROM files").n, 1); // In the recycle bin, and not gone.
});

// ------------------------------------------------------------------ What the real Sandbox does, found on January 2, 2027

test("the next payment is shown on the day that Square really takes it", async () => {
  const { site, user, subscription } = await bought();
  const shown = async () => (await site.request("GET", "/api/billing", user)).body.subscription.nextBillingDate;
  assert.equal(await shown(), subscription.charged_through_date);
  site.travel(`${await shown()}T00:30:00Z`);
  assert.equal(subscription.invoice_ids.length, 2);
});

test("a first payment that's declined is noticed without any notice from Square, and can still be paid", async () => {
  const site = start();
  const user = site.addUser("ann");
  site.square.declines = true;
  const { body } = await site.buy(user, 100);
  assert.equal(body.subscription.state, "past_due");
  assert.ok(body.subscription.paymentFailedAt && body.subscription.payUrl);
  assert.equal(site.limit(user), FREE);
  site.square.declines = false;
  const invoice = [...site.square.invoices.values()][0];
  site.square.charge(invoice);
  await site.deliver(site.notice("invoice.payment_made", "invoice", invoice));
  assert.equal(site.state(user).state, "active");
  assert.equal(site.limit(user), 100 * GB);
});

test("a subscription that Square stops at once gives nothing, costs nothing, and can be tried again", async () => {
  const site = start();
  const user = site.addUser("ann");
  site.square.deactivates = true;
  const { body } = await site.buy(user, 100);
  assert.equal(body.subscription.state, "ended");
  assert.equal(site.limit(user), FREE);
  assert.equal(site.square.payments.size, 0);
  site.square.deactivates = false;
  assert.equal((await site.buy(user, 100)).body.subscription.state, "active");
});

test("pressing cancel or keep twice at once works", async () => {
  const { site, user } = await bought();
  for (const [action, state] of [["cancel", "canceled"], ["keep", "active"]]) {
    const replies = await Promise.all([1, 2, 3].map(() => site.request("POST", `/api/billing/${action}`, user, {})));
    assert.deepEqual(replies.map(({ status, body }) => [status, body.subscription?.state]), Array(3).fill([200, state]));
  }
});
