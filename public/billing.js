/* Subscription page. The server (billing.ts) decides prices, storage and who owns what; this only shows it. */
const byId = (id) => document.getElementById(id);
const statusBox = byId("billing-status");

let billing = null;
let card = null; // Square's card form. What's typed there goes to Square, never to this page or to Kivero.
/** A try at paying whose result isn't known. Sending the same one again can't charge twice. */
let unconfirmed = null;

const showMessage = (message = "", tone = "error", problem = null) => {
  statusBox.textContent = message;
  if (problem) statusBox.append(" ", contactLink("Problem with a payment", { ...problem, message })); // In contact.js.
  statusBox.dataset.tone = tone;
  statusBox.hidden = !message;
  if (message) statusBox.scrollIntoView({ block: "nearest" });
};

const api = async (path, body) => {
  let response;
  let result;
  try {
    response = await fetch(`/api/billing${path}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
    });
    result = await response.json();
  } catch (error) {
    throw Object.assign(new Error("Storage couldn't be reached. Please check your connection and try again."), { status: 0, detail: `${error.name}: ${error.message}` });
  }
  if (response.ok) return result;
  throw Object.assign(new Error(result?.message || "Something went wrong. Please try again."), { code: result?.code, status: response.status });
};

const formatBytes = (bytes) => `${Number((bytes / 1e9).toFixed(2))} GB`;
const formatPrice = ({ amount, currency }) => {
  const format = new Intl.NumberFormat(undefined, { style: "currency", currency });
  return format.format(amount / 10 ** format.resolvedOptions().maximumFractionDigits);
};
/** Square's dates are days, not moments, so they mustn't shift with the visitor's timezone. */
const formatDay = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, { dateStyle: "long", timeZone: "UTC" });
const formatMoment = (time) => new Date(time).toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" });
const EVERY = { monthly: "month", annual: "year" };

const STATES = {
  confirming: "Waiting for the payment to be confirmed",
  active: "Active",
  past_due: "Payment failed",
  paused: "Paused",
  canceled: "Canceled",
  ended: "Ended",
  refunded: "Refunded",
  disputed: "Payment disputed",
  unverified: "Waiting to check with Square",
  problem: "Needs checking",
};

const notesFor = ({ state, storageEndsAt, payUrl, paymentFailedAt }) => {
  const has = storageEndsAt && new Date(storageEndsAt) > new Date();
  if (state === "past_due") {
    return `${payUrl ? "Use the button below to pay." : "Square will email you a link to pay."} ${has
      ? `You keep your paid storage until ${formatMoment(storageEndsAt)}.` : "Your paid storage has stopped until it's paid."} Your files are safe.`;
  }
  if (state === "confirming") return paymentFailedAt ? "The card wasn't accepted." : "This usually takes a few seconds. You can close this page.";
  if (state === "canceled") return `You keep your paid storage until ${formatMoment(storageEndsAt)}. Nothing more will be charged. Your files won't be deleted.`;
  if (state === "refunded") return "The payment was refunded, so you're back on your free storage. Your files haven't been deleted.";
  if (state === "disputed") return "The payment was disputed with your bank, so your paid storage is paused. Your files are safe. Please contact us.";
  if (state === "unverified") return "We couldn't confirm your subscription with Square, so new uploads use your free storage for now. Your files are safe, and this is tried again automatically.";
  if (state === "problem") return "Something about this subscription doesn't match our records, so your paid storage is paused while we look into it. Your files are safe. Please contact us if this lasts.";
  if (state === "ended") return "You're back on your free storage. Your files haven't been deleted.";
  return "";
};

const draw = () => {
  const { storage, subscription, plans, square } = billing;
  const details = [["Storage allowance", formatBytes(storage.limit)], ["Used", formatBytes(storage.used)]];
  if (subscription) {
    const { state } = subscription;
    details.push(["Subscription", STATES[state]]);
    details.push(["Plan", `${formatBytes(subscription.storageBytes)}, ${formatPrice(subscription.price)} a ${EVERY[subscription.billingFrequency]}`]);
    if (state === "active" && subscription.nextBillingDate) details.push(["Next payment", formatDay(subscription.nextBillingDate)]);
    if (state === "canceled") details.push(["Paid storage ends", formatMoment(subscription.storageEndsAt)]);
  } else {
    details.push(["Subscription", "None. You have free storage."]);
  }
  byId("billing-details").replaceChildren(...details.map(([name, value]) => {
    const row = document.createElement("div");
    row.append(Object.assign(document.createElement("dt"), { textContent: name }), Object.assign(document.createElement("dd"), { textContent: value }));
    return row;
  }));

  const note = subscription ? notesFor(subscription) : "";
  byId("billing-note").textContent = note;
  byId("billing-note").hidden = !note;
  byId("over-limit").hidden = !storage.overLimit;
  const pay = byId("pay-bill");
  // Only ever a link to Square.
  const safe = /^https:\/\/([\w-]+\.)*(squareup|squareupsandbox)\.com\//.test(subscription?.payUrl ?? "");
  pay.hidden = !(safe && ["past_due", "confirming"].includes(subscription.state) && subscription.paymentFailedAt);
  if (safe) pay.href = subscription.payUrl;
  byId("cancel").hidden = !subscription?.canCancel;
  byId("keep").hidden = !subscription?.canKeep;
  byId("sandbox-note").hidden = square?.environment !== "sandbox";

  const busy = subscription && subscription.state !== "ended";
  const canSubscribe = Boolean(square) && plans.length > 0; // The server only sends plans that can be bought now.
  byId("subscribe").hidden = !canSubscribe;
  byId("no-plans").hidden = canSubscribe || Boolean(busy);
  if (canSubscribe) {
    const select = byId("plan");
    const chosen = select.value;
    select.replaceChildren(...plans.map((plan) => Object.assign(document.createElement("option"), {
      value: plan.id, textContent: `${formatBytes(plan.storageBytes)}: ${formatPrice(plan)} a ${EVERY[plan.billingFrequency]}`,
    })));
    if (plans.some((plan) => plan.id === chosen)) select.value = chosen;
    setUpCard().catch((error) => showMessage(error.message, "error", { status: 0, detail: error.detail }));
  }
  byId("billing").hidden = false;
};

let settingUp = null;
/** Loads Square's code only when there's something to pay for. */
const setUpCard = () => settingUp ??= (async () => {
  try {
    const { environment, applicationId, locationId } = billing.square;
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = `https://${environment === "sandbox" ? "sandbox." : ""}web.squarecdn.com/v1/square.js`;
      script.addEventListener("load", resolve);
      script.addEventListener("error", () => reject(new Error("square.js didn't load")));
      document.head.append(script);
    });
    card = await window.Square.payments(applicationId, locationId).card();
    await card.attach("#card");
    byId("pay").disabled = false;
  } catch (error) {
    settingUp = null;
    throw Object.assign(new Error("The card form couldn't be loaded. Please turn off any content blocker for this page and reload it."), { detail: error.message });
  }
})();

const refresh = async () => { billing = await api(""); draw(); };

/** The payment is confirmed a few seconds after subscribing. */
const waitForPayment = async () => {
  for (let check = 0; check < 8 && billing.subscription?.state === "confirming" && !billing.subscription.paymentFailedAt; check++) {
    await new Promise((resolve) => setTimeout(resolve, 3500));
    await refresh();
  }
};

const subscribe = async () => {
  if (!unconfirmed) {
    const plan = billing.plans.find((item) => item.id === byId("plan").value);
    const { user } = await (await fetch("/api/auth/get-session")).json();
    const result = await card.tokenize({
      amount: (plan.amount / 10 ** new Intl.NumberFormat("en", { style: "currency", currency: plan.currency }).resolvedOptions().maximumFractionDigits).toString(),
      currencyCode: plan.currency, intent: "STORE", customerInitiated: true, sellerKeyedIn: false,
      billingContact: { givenName: user.name, email: user.email },
    });
    if (result.status !== "OK") throw new Error(result.errors?.[0]?.message || "Please check the card details.");
    unconfirmed = { attemptId: crypto.randomUUID(), planId: plan.id, cardToken: result.token };
  }
  try {
    billing = await api("/checkout", unconfirmed);
    unconfirmed = null;
  } catch (error) {
    // Only keep it when nobody knows whether it worked.
    if (!(error.status === 0 || error.code === "payment_unconfirmed" || error.code === "failed")) unconfirmed = null;
    throw error;
  }
  draw();
  showMessage("Thank you. Your subscription has been set up.", "info");
  await waitForPayment();
};

const run = async (button, label, task) => {
  if (button.disabled) return;
  const text = button.textContent;
  button.disabled = true;
  button.textContent = label;
  showMessage();
  try {
    await task();
  } catch (error) {
    showMessage(error.message, "error", error.status === undefined ? null : { code: error.code, status: error.status, detail: error.detail });
  } finally {
    button.disabled = false;
    button.textContent = text;
  }
};

byId("subscribe").addEventListener("submit", (event) => {
  event.preventDefault();
  run(byId("pay"), "Processing…", subscribe);
});
byId("cancel").addEventListener("click", () => {
  if (!confirm("Cancel your subscription? You keep your paid storage until the end of the time you've paid for, and your files won't be deleted.")) return;
  run(byId("cancel"), "Canceling…", async () => { billing = await api("/cancel", {}); draw(); showMessage("Your subscription has been canceled.", "info"); });
});
byId("keep").addEventListener("click", () => run(byId("keep"), "Saving…", async () => {
  billing = await api("/keep", {});
  draw();
  showMessage("Your subscription will carry on.", "info");
}));
document.addEventListener("loggedout", () => location.assign("/account"));

refresh().then(waitForPayment).catch((error) => {
  if (error.status === 401) location.replace("/account");
  else showMessage(error.message, "error", { code: error.code, status: error.status, detail: error.detail });
});
