import assert from "node:assert/strict";
import { test } from "node:test";
import { FREE, GB, start } from "./harness";

const bought = async (gigabytes = 50) => {
  const site = start();
  const user = site.addUser("ann");
  const { status, body } = await site.buy(user, gigabytes);
  assert.equal(status, 200, JSON.stringify(body));
  return { site, user, square: site.square };
};
const charged = (site: any) => [...site.square.payments.values()].filter((item: any) => item.status === "COMPLETED").map((item: any) => item.amount_money.amount);

test("any size is charged and given exactly", async () => {
  for (const [gb, cents] of [[50, 100], [51, 102], [777, 657], [1000, 799], [1500, 1101]]) {
    const { site, user } = await bought(gb);
    assert.deepEqual(charged(site), [cents], `${gb} GB`);
    assert.equal(site.limit(user), gb * GB);
    assert.equal(await site.upload(user, gb * GB), "ok");
    assert.equal(await site.upload(user, gb * GB + 1), "user_full");
  }
});

test("1.5 TB is the most that's sold, whatever a request says", async () => {
  const { site, user } = await bought(1500);
  const before = site.square.calls.length;
  assert.equal((await site.request("GET", "/api/billing", user)).body.offer, null); // Nothing bigger to offer.
  const other = site.addUser("bob");
  for (const storageGb of [1501, 2000, 10_000]) assert.equal((await site.buy(other, 1500, { storageGb })).body.code, "bad_size");
  assert.equal((await site.buy(user, 1500, { storageGb: 1501, upgrade: true })).body.code, "bad_size");
  assert.equal(site.square.calls.length, before);
});

test("what was agreed stays, and is written down", async () => {
  const { site } = await bought(777);
  const row = site.one("SELECT storage_bytes, price_amount, currency, billing_frequency FROM subscriptions");
  assert.deepEqual({ ...row }, { storage_bytes: 777 * GB, price_amount: 657, currency: "USD", billing_frequency: "monthly" });
  // Renewals use that price at Square, and nothing here sends a new one.
  site.travel("2027-02-01T01:00:00Z");
  await site.check();
  assert.deepEqual(charged(site), [657, 657]);
});

test("two people can buy the same size", async () => {
  const { site } = await bought(50);
  const other = site.addUser("bob");
  assert.equal((await site.buy(other, 50)).status, 200);
  assert.equal(site.limit(other), 50 * GB);
  assert.equal(site.one("SELECT count(*) AS n FROM subscription_plans").n, 1);
});

test("an upgrade needs to be asked for, then starts at once and stops the old one renewing", async () => {
  const { site, user, square } = await bought(50);
  assert.equal((await site.buy(user, 200)).body.code, "already_subscribed");
  const page = (await site.request("GET", "/api/billing", user)).body;
  assert.deepEqual(page.offer, { minGb: 51, maxGb: 1500, upgrade: true });
  assert.equal((await site.buy(user, 50, { upgrade: true })).body.code, "plan_can_wait");

  const { status, body } = await site.buy(user, 200, { upgrade: true });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.subscription.storageBytes, 200 * GB);
  assert.equal(site.limit(user), 200 * GB);
  assert.deepEqual(charged(site), [100, 246]);
  const [old, now] = site.all("SELECT id, canceled_date, replaces_subscription_id AS replaces FROM subscriptions ORDER BY rowid");
  assert.equal(old.canceled_date, "2027-02-01");
  assert.deepEqual([now.canceled_date, now.replaces], [null, old.id]);
  assert.throws(() => site.sql.exec("UPDATE subscriptions SET replaces_subscription_id = NULL"), /cannot_change/);

  site.travel("2027-02-01T01:00:00Z");
  await site.check();
  assert.deepEqual(charged(site), [100, 246, 246]); // The old one isn't charged again.
  assert.equal([...square.subscriptions.values()].filter((item) => item.status === "ACTIVE").length, 1);
  assert.equal(site.limit(user), 200 * GB);
});

test("an upgrade that's refused leaves the old subscription as it was", async () => {
  for (const how of ["card", "subscription"]) {
    const { site, user, square } = await bought(50);
    if (how === "subscription") square.refuses = true;
    assert.equal((await site.buy(user, 200, { upgrade: true, cardToken: how === "card" ? "declined" : "ok" })).body.code, "card_refused");
    assert.equal([...square.subscriptions.values()][0].canceled_date ?? null, null, how);
    const { body } = await site.request("GET", "/api/billing", user);
    assert.deepEqual([body.subscription.state, body.subscription.storageBytes], ["active", 50 * GB]);
    assert.equal(site.limit(user), 50 * GB);
    assert.deepEqual(charged(site), [100]);
    square.refuses = false;
    assert.equal((await site.buy(user, 200, { upgrade: true })).status, 200);
    assert.equal(site.limit(user), 200 * GB);
  }
});

test("an upgrade whose answer is lost is charged once, and the old storage stays meanwhile", async () => {
  const { site, user, square } = await bought(50);
  const attemptId = "11111111-1111-4111-8111-111111111111";
  square.mode = "silent";
  assert.equal((await site.buy(user, 200, { upgrade: true, attemptId })).body.code, "payment_unconfirmed");
  assert.equal(site.limit(user), 50 * GB);
  square.mode = "up";
  assert.equal((await site.buy(user, 200, { upgrade: true, attemptId })).status, 200);
  assert.deepEqual(charged(site), [100, 246]);
  assert.equal(site.limit(user), 200 * GB);
});

test("pressing upgrade twice at once makes one new subscription", async () => {
  const { site, user, square } = await bought(50);
  await Promise.all([site.buy(user, 200, { upgrade: true }), site.buy(user, 200, { upgrade: true }), site.buy(user, 300, { upgrade: true })]);
  assert.ok(square.subscriptions.size <= 2);
  assert.equal([...square.subscriptions.values()].filter((item) => !item.canceled_date).length, 1);
});

test("moving to a smaller size: cancel, wait, choose. Files stay", async () => {
  const { site, user } = await bought(200);
  await site.request("POST", "/api/billing/cancel", user, {});
  assert.equal((await site.buy(user, 100)).body.code, "plan_can_wait");
  site.travel("2027-02-01T01:00:00Z");
  await site.check();
  assert.equal(site.limit(user), FREE);
  assert.equal((await site.buy(user, 100)).status, 200);
  assert.equal(site.limit(user), 100 * GB);
});

test("nothing is for sale until Square is fully set up, or to the public in test mode", async () => {
  const unset = start({ vars: { SQUARE_MONTHLY_VARIATION_ID: "XXXXXXXX" } });
  const user = unset.addUser("ann");
  assert.deepEqual((await unset.request("GET", "/api/billing/offer", null)).body, { available: false });
  assert.equal((await unset.buy(user, 50)).body.code, "not_ready");
  assert.equal((await unset.request("GET", "/api/billing", user)).body.offer, null);

  const site = start();
  assert.deepEqual((await site.request("GET", "/api/billing/offer", null)).body, { available: true }); // localhost
  const live = await site.worker.fetch(new Request("https://storage.kivero.workers.dev/api/billing/offer"), site.env, site.ctx);
  assert.deepEqual(await live.json(), { available: false });
  Object.assign(site.env, { SQUARE_ENVIRONMENT: "production", SQUARE_APPLICATION_ID: "sq0idp-x" });
  const open = await site.worker.fetch(new Request("https://storage.kivero.workers.dev/api/billing/offer"), site.env, site.ctx);
  assert.deepEqual(await open.json(), { available: true });
});
