/**
 * What "/" shows someone who is logged in. Everyone else gets public/index.html itself, untouched.
 *
 * - There's one address for everybody. The server decides what it shows, from the session and the database, each time.
 * - The header and footer come from index.html, so there's only one copy of them. Only what differs is replaced.
 * - Plans, prices and storage come from billing.ts and pricing.js, the same as on the subscription page.
 */
import { readBilling } from "./billing";
import { CURRENCY, formatGb, MAX_GB, MIN_GB, monthlyPriceCents } from "./public/pricing.js";
import { Refusal, requireUser, type StorageEnv } from "./storage";

type Billing = Awaited<ReturnType<typeof readBilling>>;
type Subscription = NonNullable<Billing["subscription"]>;
/** `billing` is null if it couldn't be read. The page then says so, instead of guessing. */
export interface Account { name: string; billing: Billing | null }

const FILES = "/files"; // The file browser's own "My Files".

/** The page for the person who is logged in, or null if nobody is, or if that can't be confirmed. */
export async function showHome(request: Request, env: StorageEnv, url: URL, readPage: () => Promise<string>): Promise<Response | null> {
  let account: Account = { name: "", billing: null };
  try {
    const user = await requireUser(request, env, url);
    account = await readAccount(env, url, user).catch((error) => {
      console.error("Reading an account for the home page failed:", error);
      return account;
    });
  } catch (error) {
    if (!(error instanceof Refusal)) console.error("Checking who is logged in for the home page failed:", error);
    // Too many requests is the one refusal that means someone is logged in.
    if (!(error instanceof Refusal && error.status === 429)) return null;
  }
  return new Response(renderHome(await readPage(), account), {
    // It's one person's page, so nothing may keep a copy: no cache, and not the browser once they've logged out.
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
}

async function readAccount(env: StorageEnv, url: URL, user: { id: string; role: string }): Promise<Account> {
  const [person, billing] = await Promise.all([
    env.DB.prepare("SELECT display_name AS name FROM users WHERE id = ?").bind(user.id).first<{ name: string }>(),
    readBilling(env, url, user),
  ]);
  const name = person?.name?.trim() ?? "";
  return { name: name.includes("@") ? "" : name.split(/\s+/)[0], billing }; // As in header.js.
}

// ------------------------------------------------------------------ Formatting

const escape = (text: string): string => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

/** As in public/app/core.js, except that 1,500 GB is "1.5 TB", as on the subscription page. */
function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return formatGb(Number((bytes / 1e9).toFixed(2)));
  if (bytes >= 1e6) return `${Number((bytes / 1e6).toFixed(1))} MB`;
  if (bytes >= 1e3) return `${Number((bytes / 1e3).toFixed(1))} KB`;
  return bytes === 1 ? "1 byte" : `${bytes} bytes`;
}

const formatPrice = (amount: number, currency: string): string =>
  new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount / 100);
const formatDay = (time: string | number): string => new Date(time).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });

// ------------------------------------------------------------------ The page

/** How full it is, which decides how much is said about getting more. */
type Level = "low" | "moderate" | "near" | "full";
const levelOf = ({ used, reserved, limit }: Billing["storage"]): Level =>
  used + reserved >= limit ? "full" : used >= limit * 0.85 ? "near" : used >= limit * 0.6 ? "moderate" : "low";

const MAKE_ROOM = "Emptying the recycle bin makes room too.";
const FULL = "You can still open, download and delete your files, but you can't upload more until there's room.";

/** Has a subscription, or one that's being sorted out. Someone whose subscription is over has a free account again. */
const isSubscriber = ({ storage, subscription }: Billing): boolean =>
  storage.paid > 0 || (subscription !== null && !["ended", "refunded", "canceled"].includes(subscription.state));

function storagePanel(billing: Billing, subscriber: boolean): string {
  const { used, reserved, limit } = billing.storage;
  const level = levelOf(billing.storage);
  const share = limit ? Math.min(100, Math.round(used / limit * 100)) : 100;
  // Free accounts are told in the section about plans instead, so that nobody reads it twice.
  const warning = !subscriber ? "" : level === "full" ? `Your storage is full. ${FULL} ${MAKE_ROOM}`
    : level === "near" ? `You're getting close to your limit. ${MAKE_ROOM}` : "";
  return `
        <section class="content-panel" aria-labelledby="home-storage">
          <h2 id="home-storage">Your storage</h2>
          <p class="home-used"><strong>${formatBytes(used)}</strong> of ${formatBytes(limit)} used</p>
          <progress class="home-meter" max="100" value="${share}" data-level="${level}" aria-label="Storage used">${share}%</progress>
          <p>${formatBytes(Math.max(0, limit - used - reserved))} available.${reserved ? ` ${formatBytes(reserved)} is set aside for uploads in progress.` : ""} The recycle bin and older versions count too.</p>${warning && `
          <p class="home-note">${warning}</p>`}
        </section>`;
}

/** What to say about a subscription that isn't simply active. billing.js has the details, and the buttons. */
function statusOf({ state, storageEndsAt }: Subscription): [label: string, note: string] {
  const kept = storageEndsAt && Date.parse(storageEndsAt) > Date.now() ? `You keep your paid storage through ${formatDay(Date.parse(storageEndsAt) - 1)}.` : "";
  switch (state) {
    case "active": return ["Active", ""];
    case "confirming": return ["Confirming payment", "Your payment is still being confirmed."];
    case "past_due": return ["Payment failed", `Your last payment didn't go through. ${kept || "You get your paid storage back once it's paid."} Your files are safe.`];
    case "paused": return ["Paused", `Your subscription is paused. ${kept}`.trim()];
    case "canceled": return ["Canceled", `${kept} Nothing more will be charged, and your files won't be deleted.`.trim()];
    case "disputed": return ["Payment disputed", "The payment was disputed with your bank, so your paid storage is paused. Your files are safe."];
    case "unverified": return ["Waiting to check", "We couldn't confirm your subscription just now, so new uploads use your free storage. Your files are safe, and this is tried again automatically."];
    default: return ["Needs checking", "Something about your subscription needs checking. Your files are safe."];
  }
}

function paidPanel({ storage, subscription, offer }: Billing): string {
  const [label, note] = subscription ? statusOf(subscription) : ["Active", ""];
  const every = subscription?.billingFrequency === "annual" ? "year" : "month";
  const rows = subscription ? [["Price", `${formatPrice(subscription.price.amount, subscription.price.currency)} a ${every}`], ["Status", label]] : [];
  if (subscription?.state === "active" && subscription.nextBillingDate) rows.push(["Next payment", formatDay(subscription.nextBillingDate)]);
  // `offer` is null for the biggest size, and whenever there's nothing to buy.
  const larger = subscription?.state === "active" && offer;
  return `
        <section class="content-panel" aria-labelledby="home-plan">
          <h2 id="home-plan">${formatBytes(subscription?.storageBytes ?? storage.paid)} plan</h2>
          <dl class="account-details">${rows.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>${note && `
          <p class="home-note">${note}</p>`}
          <div class="actions"><a class="button button-plain" href="/billing">Manage subscription</a>${larger ? `<a class="text-link" href="/billing">See larger sizes <span>→</span></a>` : ""}</div>
        </section>`;
}

const freePanel = ({ storage }: Billing): string => `
        <section class="content-panel" aria-labelledby="home-plan">
          <h2 id="home-plan">Free plan</h2>
          <p>Your account includes ${formatBytes(storage.limit)} of storage at no cost, with every feature: previews, search, a 30-day recycle bin and older versions of replaced files.</p>
          <div class="actions"><a class="button button-plain" href="/account">Account settings</a></div>
        </section>`;

function plansSection({ storage, offer }: Billing): string {
  const level = levelOf(storage);
  const [title, start] = level === "full" ? ["Your storage is full", `${FULL} ${MAKE_ROOM}`]
    : level === "near" ? ["You're getting close to your limit", `You've used ${formatBytes(storage.used)} of ${formatBytes(storage.limit)}. ${MAKE_ROOM}`]
      : ["Need more room for your files?", ""];
  const sizes = `from ${formatPrice(monthlyPriceCents(MIN_GB), CURRENCY)} a month for ${formatGb(MIN_GB)}, up to ${formatGb(MAX_GB)}`;
  // Only says it can be bought when it can.
  const offered = offer ? `Get additional storage whenever you need it. Choose a size that fits your needs, with straightforward pricing: ${sizes}.`
    : `Paid storage isn't open yet, but you can already look at the sizes and prices: ${sizes}.`;
  return `
      <section class="home-plans" data-level="${level}" aria-labelledby="home-plans">
        <div><h2 id="home-plans">${title}</h2><p>${start} ${offered}</p></div>
        <a class="button button-plain" href="/billing">Explore Plans</a>
      </section>`;
}

const unavailable = `
      <section class="content-panel" role="status">
        <h2>Your storage details couldn't be loaded</h2>
        <p>This is a temporary problem on our side. Your files and your plan haven't changed. Please try again in a moment.</p>
        <div class="actions"><a class="button button-plain" href="/">Try again</a></div>
      </section>`;

function renderMain({ name, billing }: Account): string {
  const subscriber = billing !== null && isSubscriber(billing);
  return `<main>
    <div class="container home" id="top">
      <div class="home-welcome">
        <div><h1>Welcome back${name && `, ${escape(name)}`}!</h1><p>Pick up where you left off.</p></div>
        <a class="button button-primary" href="${FILES}">My Files <span aria-hidden="true">→</span></a>
      </div>${billing ? `
      <div class="content-grid">${storagePanel(billing, subscriber)}${subscriber ? paidPanel(billing) : freePanel(billing)}
      </div>${subscriber ? "" : plansSection(billing)}` : unavailable}
    </div>
  </main>`;
}

const FOOTER = `<nav class="footer-links" aria-label="Footer">
        <a href="/billing">Plans</a>
        <a href="/support">Support</a>
        <a href="/privacy">Privacy</a>
        <a href="/contact" target="_blank" rel="noopener" data-contact="Question">Contact via email</a>
        <a href="/donate">Support Kivero</a>
      </nav>`;

/** Puts the account's page into index.html. Throws if index.html has changed so much that a part isn't found. */
export function renderHome(page: string, account: Account): string {
  const swap = (part: RegExp, content: string) => {
    if (!part.test(page)) throw new Error(`index.html has no ${part}`);
    page = page.replace(part, () => content);
  };
  swap(/<title>[^<]*<\/title>/, "<title>Home | Kivero Storage</title>");
  swap(/<\/head>/, `  <link rel="stylesheet" href="/home.css">\n  <script src="/home.js" defer></script>\n</head>`);
  swap(/\s*<a href="\/donate" class="donate-link">Donate<\/a>/, ""); // It's in the footer instead.
  swap(/<div class="theme-picker">/, `<a class="button button-primary nav-files" href="${FILES}">My Files</a>\n      <div class="theme-picker">`);
  swap(/<main>[\s\S]*<\/main>/, renderMain(account));
  swap(/\s*<details class="jump">[\s\S]*?<\/details>/, ""); // Its sections aren't on this page.
  swap(/<nav class="footer-links"[\s\S]*?<\/nav>/, FOOTER);
  return page.replaceAll('href="#top"', 'href="/"');
}
