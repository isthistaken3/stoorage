/**
 * Checks that the real Square Sandbox answers the way billing-sync.ts expects. No real money is involved: this file
 * only ever talks to the Sandbox. See square-setup.md.
 *
 *   node square-sandbox.mjs                 creates plans, then tests paying, canceling and refunding
 *   node square-sandbox.mjs renewal <ID>    a day or more later: has the daily test subscription renewed?
 *
 * It reads SQUARE_ACCESS_TOKEN and SQUARE_LOCATION_ID from .dev.vars.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const settings = Object.fromEntries(readFileSync(new URL(".dev.vars", import.meta.url), "utf8").split(/\r?\n/)
  .map((line) => line.match(/^\s*(SQUARE_\w+)\s*=\s*"?([^"]*)"?\s*$/)).filter(Boolean).map(([, name, value]) => [name, value]));
const { SQUARE_ACCESS_TOKEN: token, SQUARE_LOCATION_ID: location } = settings;
if (!token || !location || /^X+$/.test(token) || /^X+$/.test(location)) throw new Error("Put the Sandbox SQUARE_ACCESS_TOKEN and SQUARE_LOCATION_ID in .dev.vars first");

const call = async (method, path, body) => {
  const response = await fetch(`https://connect.squareupsandbox.com/v2/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Square-Version": "2026-12-16", "Content-Type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(`${method} ${path}: ${response.status} ${JSON.stringify(result.errors)}`), { status: response.status });
  return result;
};
let failed = 0;
const check = (what, passed, found) => { if (!passed) failed++; console.log(`${passed ? "ok  " : "FAIL"} ${what}${passed ? "" : `: ${JSON.stringify(found)}`}`); };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (read, done, tries = 12) => {
  let found;
  for (let time = 0; time < tries; time++) {
    found = await read();
    if (done(found)) break;
    await wait(2500);
  }
  return found;
};
const PRICE = { amount: 100, currency: "USD" }; // 50 GB. Also the least that Square's guide allows for a subscription.
const LIST_PRICE = { amount: 500, currency: "USD" }; // The plan's own. Every subscription replaces it with its own price.
const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The same path that billing-sync.ts follows. */
async function followBill(invoiceId, subscription) {
  const { invoice } = await until(() => call("GET", `invoices/${invoiceId}`), ({ invoice: found }) => found.status === "PAID");
  check("the bill is PAID", invoice.status === "PAID", invoice.status);
  check("the bill names its subscription", invoice.subscription_id === subscription.id, invoice.subscription_id);
  check("the bill names the customer", invoice.primary_recipient?.customer_id === subscription.customer_id, invoice.primary_recipient);
  const { order } = await until(() => call("GET", `orders/${invoice.order_id}`), ({ order: found }) => found.tenders?.length);
  const id = order.tenders?.[0]?.payment_id || order.tenders?.[0]?.id;
  check("the order lists its payment", Boolean(id), order.tenders);
  const { payment } = await call("GET", `payments/${id}`);
  check("the payment is COMPLETED", payment.status === "COMPLETED", payment.status);
  check("the payment is for the agreed price", payment.amount_money.amount === PRICE.amount && payment.amount_money.currency === PRICE.currency, payment.amount_money);
  check("the payment names the same order", payment.order_id === invoice.order_id, payment.order_id);
  return { invoice, payment };
}

if (process.argv[2] === "renewal") {
  const { subscription } = await call("GET", `subscriptions/${process.argv[3]}`);
  console.log(`Status ${subscription.status}, billed through ${subscription.charged_through_date}, ${subscription.invoice_ids.length} bill(s)`);
  check("there's more than one bill", subscription.invoice_ids.length > 1, subscription.invoice_ids);
  const bills = [];
  for (const id of subscription.invoice_ids.slice(0, 3)) bills.push((await call("GET", `invoices/${id}`)).invoice);
  check("bills are listed newest first", bills.every((bill, index) => !index || bill.created_at <= bills[index - 1].created_at), bills.map((bill) => bill.created_at));
  await followBill(subscription.invoice_ids[0], subscription);
} else {
  const plan = { type: "SUBSCRIPTION_PLAN", id: "#plan", subscription_plan_data: { name: "Kivero Storage (Sandbox)" } };
  const { catalog_object: savedPlan } = await call("POST", "catalog/object", { idempotency_key: randomUUID(), object: plan });
  const variations = {};
  for (const cadence of ["MONTHLY", "DAILY"]) {
    variations[cadence] = (await call("POST", "catalog/object", { idempotency_key: randomUUID(), object: {
      type: "SUBSCRIPTION_PLAN_VARIATION", id: "#variation", subscription_plan_variation_data: {
        name: `Kivero Storage ${cadence.toLowerCase()}`, subscription_plan_id: savedPlan.id, phases: [{ cadence, ordinal: 0, pricing: { type: "STATIC", price_money: LIST_PRICE } }] },
    } })).catalog_object.id;
  }
  console.log(`For .dev.vars, and for wrangler.jsonc while the live site is in test mode:\n  SQUARE_MONTHLY_VARIATION_ID="${variations.MONTHLY}"\n`);

  const { customer } = await call("POST", "customers", { idempotency_key: randomUUID(), given_name: "Sandbox test", email_address: "director.camera.d@gmail.com", reference_id: randomUUID() });
  const { card } = await call("POST", "cards", { idempotency_key: randomUUID(), source_id: "cnon:card-nonce-ok", card: { customer_id: customer.id } });
  const create = (variation, cardId, key = randomUUID()) => call("POST", "subscriptions", {
    idempotency_key: key, location_id: location, plan_variation_id: variation, customer_id: customer.id, card_id: cardId, price_override_money: PRICE, timezone: "UTC", source: { name: "Kivero Storage (1000 bytes)" },
  });

  const key = randomUUID();
  const { subscription: created } = await create(variations.MONTHLY, card.id, key);
  const { subscription: again } = await create(variations.MONTHLY, card.id, key);
  check("the same key gives the same subscription", created.id === again.id, again.id);
  const { subscription } = await until(() => call("GET", `subscriptions/${created.id}`), ({ subscription: found }) => found.invoice_ids?.length && found.charged_through_date);
  const id = subscription.id;
  check("it's ACTIVE", subscription.status === "ACTIVE", subscription.status);
  check("it keeps the price", subscription.price_override_money?.amount === PRICE.amount, subscription.price_override_money);
  check("it keeps the plan variation", subscription.plan_variation_id === variations.MONTHLY, subscription.plan_variation_id);
  check("it keeps the note of how much storage", subscription.source?.name === "Kivero Storage (1000 bytes)", subscription.source);
  check("it uses UTC", subscription.timezone === "UTC", subscription.timezone);
  const { payment } = await followBill(subscription.invoice_ids[0], subscription);

  await call("POST", `subscriptions/${id}/cancel`, {});
  const { subscription: canceled } = await call("GET", `subscriptions/${id}`);
  check("canceling leaves it ACTIVE for now", canceled.status === "ACTIVE", canceled.status);
  check("canceling stops it the day after the paid period", canceled.canceled_date >= addDays(canceled.charged_through_date, 0) && canceled.canceled_date <= addDays(canceled.charged_through_date, 1), canceled);
  console.log(`     billed through ${canceled.charged_through_date}, stops ${canceled.canceled_date}`);
  await call("PUT", `subscriptions/${id}`, { subscription: { canceled_date: null, version: canceled.version } });
  check("a cancellation can be taken back", !(await call("GET", `subscriptions/${id}`)).subscription.canceled_date);

  await call("POST", "refunds", { idempotency_key: randomUUID(), payment_id: payment.id, amount_money: PRICE });
  const { payment: refunded } = await until(() => call("GET", `payments/${payment.id}`), ({ payment: found }) => found.refunded_money?.amount);
  check("a refund shows on the payment", refunded.refunded_money?.amount === PRICE.amount, refunded.refunded_money);
  check("a refunded payment still says COMPLETED", refunded.status === "COMPLETED", refunded.status);
  const { invoice: after } = await until(() => call("GET", `invoices/${subscription.invoice_ids[0]}`), ({ invoice: found }) => found.status === "REFUNDED");
  check("its bill says REFUNDED", after.status === "REFUNDED", after.status);

  const missing = await call("GET", "subscriptions/00000000-0000-0000-0000-000000000000").then(() => 200, (error) => error.status);
  check("an unknown subscription is a 404", missing === 404, missing);
  const search = await call("POST", "subscriptions/search", { query: { filter: { location_ids: [location] } } });
  check("searching by location finds it", search.subscriptions?.some((item) => item.id === id) || Boolean(search.cursor), search.subscriptions?.length);
  const list = await call("GET", `payments?${new URLSearchParams({ location_id: location, updated_at_begin_time: new Date(Date.now() - 600_000).toISOString(), sort_field: "UPDATED_AT", sort_order: "ASC" })}`);
  check("listing recent payments finds it", list.payments?.some((item) => item.id === payment.id) || Boolean(list.cursor), list.payments?.length);
  await call("GET", `disputes?location_id=${location}`);
  check("disputes can be listed", true);
  await call("POST", `subscriptions/${id}/cancel`, {});

  const { subscription: daily } = await create(variations.DAILY, card.id);
  console.log(`\nA subscription that renews every day was started. Tomorrow, run:\n  node square-sandbox.mjs renewal ${daily.id}`);
}
console.log(failed ? `\n${failed} check(s) FAILED. Don't turn on production until the code matches.` : "\nEverything matched.");
process.exitCode = failed ? 1 : 0;
