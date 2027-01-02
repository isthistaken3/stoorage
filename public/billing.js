/*
 * Subscription page. The server (billing.ts) decides prices, storage and who owns what; this only shows it. Both use
 * the same formula, and the server refuses a price that isn't its own, so the price shown is always the one charged.
 */
import { formatGb, gbToSlider, isValidGb, MAX_GB, MIN_GB, monthlyPriceCents, sliderToGb } from "/pricing.js";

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

const formatBytes = (bytes) => formatGb(Number((bytes / 1e9).toFixed(2)));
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
      ? `You keep your paid storage until ${formatMoment(storageEndsAt)}.` : "You get your paid storage once it's paid."} Your files are safe.`;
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
  const { storage, subscription, offer } = billing;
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

  // Paid for, but the service hasn't been given the space yet.
  const waiting = subscription?.state === "active" && billing.readyBytes < subscription.storageBytes;
  const note = subscription ? notesFor(subscription) || (waiting ? "We're getting your space ready. Until then, big uploads may have to wait." : "") : "";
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
  const running = Boolean(subscription?.canCancel);
  byId("change").hidden = !(running && offer);
  byId("smaller").hidden = !(running && subscription.state === "active");
  byId("at-most").hidden = !(running && subscription.state === "active" && subscription.storageBytes >= MAX_GB * 1e9);
  if (!running) changing = false;
  drawOffer();
  byId("billing").hidden = false;
};

// ------------------------------------------------------------------ Choosing a size

const range = byId("size-range");
const sizeBox = byId("size");
const SIZE_KEY = "kivero-storage-size"; // Only kept while someone logs in. Otherwise the page starts at 50 GB.
let gb = MIN_GB;
let changing = false; // Someone with a subscription has asked for more.
let onSale = false; // For visitors who aren't logged in.

const priceOf = (size) => formatPrice({ amount: monthlyPriceCents(size), currency: "USD" });

/** Shows one size everywhere. `from` is the control being used, which is left alone so that it doesn't fight back. */
const showSize = (size, from = null) => {
  const least = billing?.offer?.minGb ?? MIN_GB;
  const valid = isValidGb(size) && size >= least;
  byId("size-field").classList.toggle("has-error", !valid);
  sizeBox.setAttribute("aria-invalid", String(!valid));
  byId("size-error").hidden = valid;
  byId("size-error").textContent = valid ? "" : `Please enter a whole number from ${least.toLocaleString()} to ${MAX_GB.toLocaleString()}.${size > MAX_GB ? " For more than that, please contact us." : ""}`;
  byId("pay").disabled = !valid || !card;
  if (!valid) {
    gb = null;
    byId("size-shown").textContent = "–";
    byId("price-shown").textContent = "–";
    return;
  }
  gb = size;
  if (from !== range) range.value = gbToSlider(gb);
  if (from !== sizeBox) sizeBox.value = gb;
  const [name, price] = [formatGb(gb), priceOf(gb)];
  range.setAttribute("aria-valuetext", `${name}, ${price} a month`);
  range.style.setProperty("--filled", `${(range.value - range.min) / (range.max - range.min || 1) * 100}%`);
  byId("size-shown").textContent = name;
  byId("price-shown").textContent = price;
  const upgrade = billing?.offer?.upgrade;
  byId("pay").textContent = upgrade ? `Change to ${name} for ${price} a month` : `Subscribe for ${price} a month`;
  byId("consent").textContent = `${upgrade ? `Your new size starts today. Your card is charged ${price} now, and ${price} again each month until you cancel. Your current plan stops renewing, and the days left on it aren't refunded.`
    : `Your card is charged ${price} now, and ${price} again each month until you cancel.`} Square handles the payment, and Kivero never sees your card number.`;
  byId("not-ready").hidden = !billing?.offer || billing.readyBytes >= gb * 1e9;
};

range.addEventListener("input", () => showSize(sliderToGb(Number(range.value)), range));
sizeBox.addEventListener("input", () => showSize(sizeBox.value.trim() === "" ? NaN : Number(sizeBox.value), sizeBox));
/** One press of an arrow key is 1 GB. The slider's own steps are much smaller than that at the low end. */
range.addEventListener("keydown", (event) => {
  const now = gb ?? MIN_GB;
  const big = Math.max(10, Math.round(now / 10));
  const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: big, PageDown: -big }[event.key];
  if (!step || event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  showSize(Math.min(MAX_GB, Math.max(billing?.offer?.minGb ?? MIN_GB, now + step)));
});

/** The prices are always shown, except to someone whose subscription hasn't been settled or who hasn't asked to change it. */
const drawOffer = () => {
  const { offer, square, subscription } = billing ?? {};
  const running = Boolean(subscription) && !offer && !["ended", "canceled", "refunded"].includes(subscription.state);
  byId("subscribe").hidden = running || Boolean(offer?.upgrade && !changing);
  byId("change").setAttribute("aria-expanded", String(changing));
  byId("subscribe-title").textContent = offer?.upgrade ? "Change your storage" : "Choose your storage";
  byId("sandbox-note").hidden = square?.environment !== "sandbox";
  byId("checkout").hidden = !offer;
  byId("log-in-first").hidden = Boolean(billing) || !onSale;
  byId("not-on-sale").hidden = Boolean(offer) || (!billing && onSale);
  const least = offer?.minGb ?? MIN_GB;
  range.min = gbToSlider(least);
  sizeBox.min = least;
  byId("size-min").textContent = formatGb(least);
  showSize(Math.max(least, gb ?? MIN_GB));
  if (offer && !byId("subscribe").hidden) setUpCard().catch((error) => showMessage(error.message, "error", { status: 0, detail: error.detail }));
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
    byId("pay").disabled = gb === null;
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
    if (gb === null) throw new Error("Please choose a size first.");
    const [size, priceCents, { upgrade }] = [gb, monthlyPriceCents(gb), billing.offer];
    if (upgrade && !confirm(`Change to ${formatGb(size)} for ${priceOf(size)} a month?\n\nYou'll be charged ${priceOf(size)} now. Your current plan stops renewing, and the days left on it aren't refunded.`)) return;
    const session = await fetch("/api/auth/get-session").then((response) => response.json()).catch(() => null);
    if (!session?.user) throw new Error("You've been logged out. You haven't been charged. Please reload the page and log in again.");
    const { user } = session;
    const result = await card.tokenize({
      intent: "STORE", customerInitiated: true, sellerKeyedIn: false,
      billingContact: { givenName: user.name, email: user.email },
    });
    if (result.status !== "OK") throw new Error(result.errors?.[0]?.message || "Please check the card details.");
    unconfirmed = { attemptId: crypto.randomUUID(), storageGb: size, priceCents, upgrade, cardToken: result.token };
  }
  try {
    billing = await api("/checkout", unconfirmed);
    unconfirmed = null;
  } catch (error) {
    // Only keep it when nobody knows whether it worked.
    if (!(error.status === 0 || error.code === "payment_unconfirmed" || error.code === "failed")) unconfirmed = null;
    throw error;
  }
  changing = false;
  draw();
  showMessage("Your subscription has been started. Waiting for the payment to be confirmed…", "info");
  await waitForPayment();
  showMessage(...resultOf(billing));
};

/** Only says thank you for a payment that Square has confirmed. */
const resultOf = ({ storage, subscription }) => {
  const { state, paymentFailedAt } = subscription ?? {};
  if (state === "active") return [`Thank you. Your payment is confirmed, and you now have ${formatBytes(storage.limit)} of storage.`, "info"];
  if (paymentFailedAt) return ["Your card was declined, so you haven't been charged. Use “Pay with Square” to pay with another card, or cancel the subscription."];
  if (state === "ended") return ["Square couldn't start the subscription, and you haven't been charged. Please check that your account has a working email address, or contact us."];
  return ["The payment hasn't been confirmed yet. You don't need to pay again. This page shows it as soon as it is.", "info"];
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
    if (button === byId("pay")) showSize(gb ?? NaN); // Its price may have changed, or it may need to stay off.
  }
};

byId("log-in-first").querySelector("a").addEventListener("click", () => {
  try {
    if (gb) sessionStorage.setItem(SIZE_KEY, gb);
  } catch {
    // Storage is blocked: the size just isn't remembered.
  }
});
byId("change").addEventListener("click", () => {
  changing = !changing;
  drawOffer();
  if (changing) range.focus();
});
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
for (const type of ["loggedin", "loggedout"]) document.addEventListener(type, () => location.reload());

try {
  const saved = Number(sessionStorage.getItem(SIZE_KEY));
  sessionStorage.removeItem(SIZE_KEY);
  if (isValidGb(saved)) gb = saved;
} catch {
  // Storage is blocked: starts at 50 GB.
}

/** Anyone can look at the prices. Subscribing needs an account. */
const showVisitor = async () => {
  onSale = await api("/offer").then(({ available }) => available, () => false);
  drawOffer();
};
refresh().then(waitForPayment).catch((error) => {
  if (error.status === 401) return showVisitor();
  drawOffer();
  showMessage(error.message, "error", { code: error.code, status: error.status, detail: error.detail });
});
