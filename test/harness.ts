/**
 * Runs the real Worker code and the real migrations against SQLite, with a stand-in for Square and for Backblaze.
 * The clock can be moved, for both the code and the database. It shows that this site's rules work. It can't show
 * that Square behaves as its documentation says: that's what square-sandbox.mjs is for.
 */
import { createHmac, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import worker from "../index";
import { reconcile } from "../billing-sync";
// @ts-ignore: plain JavaScript, because the browser loads the same file.
import { monthlyPriceCents } from "../public/pricing.js";
import { StorageJobs } from "../storage-jobs";

export const GB = 1_000_000_000;
export const FREE = 2 * GB;
const PROJECT = process.env.PROJECT!;
const ORIGIN = "http://localhost";
const KEY = "test-signature-key";
const HOOK = "https://storage.kivero.workers.dev/api/billing/webhook";

mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T12:00:00Z") });
export const setTime = (time: string) => mock.timers.setTime(Date.parse(time));
export const today = () => new Date().toISOString().slice(0, 10);

// ------------------------------------------------------------------ D1

const clock = new DatabaseSync(":memory:");
export function openDatabase({ roomy = true, upTo = "9999" } = {}) {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys = ON");
  for (const name of ["strftime", "date"]) {
    const at = name === "date" ? 0 : 1;
    sql.function(name, { varargs: true }, (...args: any[]) => {
      if (args[at] === "now") args[at] = new Date().toISOString();
      return Object.values(clock.prepare(`SELECT ${name}(${args.map(() => "?").join(",")})`).get(...args)!)[0] as string;
    });
  }
  for (const file of migrations().filter((item) => item.slice(0, 4) <= upTo)) sql.exec(readMigration(file, roomy));
  return sql;
}
export const migrations = () => readdirSync(join(PROJECT, "migrations")).filter((file) => file.endsWith(".sql")).sort();
/** The service as a whole starts at 9.5 GB, so filling bigger sizes can only be tried with that limit out of the way. */
export const readMigration = (file: string, roomy = false) => {
  const text = readFileSync(join(PROJECT, "migrations", file), "utf8");
  return roomy ? text.replaceAll("9500000000", "95000000000000") : text;
};

function d1(sql: DatabaseSync) {
  const run = (query: string, values: any[]) => {
    const statement = sql.prepare(query);
    const numbered = /\?\d/.test(query);
    // D1 refuses these, and SQLite doesn't.
    const wanted = numbered ? Math.max(...query.match(/\?\d+/g)!.map((name) => Number(name.slice(1)))) : (query.match(/\?/g) ?? []).length;
    if (wanted !== values.length || values.some((value) => value === undefined)) throw new Error(`Wrong number of values (${values.length} for ${wanted}): ${query}`);
    const used = numbered ? [Object.fromEntries([...new Set(query.match(/\?\d+/g))].map((name) => [name, values[Number(name.slice(1)) - 1]]))] : values;
    if (statement.columns().length) return { success: true, results: statement.all(...used).map((row) => ({ ...row })), meta: { changes: 0 } };
    return { success: true, results: [], meta: { changes: Number(statement.run(...used).changes) } };
  };
  const prepare = (query: string, values: any[] = []): any => ({
    query, values, bind: (...more: any[]) => prepare(query, more),
    run: async () => run(query, values), all: async () => run(query, values), first: async () => run(query, values).results[0] ?? null,
  });
  return {
    prepare: (query: string) => prepare(query),
    async batch(statements: any[]) {
      sql.exec("BEGIN");
      try {
        const results = statements.map((item) => run(item.query, item.values));
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

// ------------------------------------------------------------------ Square

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const addMonths = (date: string, months: number) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, new Date(Date.UTC(y, m + months, 0)).getUTCDate()))).toISOString().slice(0, 10);
};

export class FakeSquare {
  customers = new Map<string, any>();
  subscriptions = new Map<string, any>();
  invoices = new Map<string, any>();
  orders = new Map<string, any>();
  payments = new Map<string, any>();
  disputes = new Map<string, any>();
  refunds = new Map<string, any>();
  used = new Map<string, any>();
  /** "down": no answer. "silent": does what was asked, but the answer never arrives. */
  mode: "up" | "down" | "silent" = "up";
  declines = false;
  /** Says no to starting any subscription. */
  refuses = false;
  /** Accepts a subscription, then stops it at once without a bill, as it does for an email address that can't exist. */
  deactivates = false;
  calls: string[] = [];
  private number = 0;
  private id = (kind: string) => `${kind}-${++this.number}`;

  async handle(url: URL, init: any): Promise<Response> {
    const path = url.pathname.slice("/v2/".length);
    const body = init?.body ? JSON.parse(init.body) : {};
    this.calls.push(`${init?.method} ${path}`);
    if (this.mode === "down") throw new TypeError("fetch failed");
    const result = this.answer(init?.method ?? "GET", path, body);
    if (this.mode === "silent" && init?.method === "POST" && path === "subscriptions") throw new TypeError("connection lost");
    return result;
  }

  private answer(method: string, path: string, body: any): Response {
    const ok = (value: object) => Response.json(structuredClone(value));
    const no = (status: number, code: string, category = "INVALID_REQUEST_ERROR") => Response.json({ errors: [{ code, category }] }, { status });
    const [kind, id, action] = path.split("/");
    const once = (make: () => any) => {
      const key = `${path} ${body.idempotency_key}`;
      if (!this.used.has(key)) this.used.set(key, make());
      return this.used.get(key);
    };
    if (method === "POST" && path === "customers") {
      return ok({ customer: once(() => { const item = { id: this.id("customer"), reference_id: body.reference_id }; this.customers.set(item.id, item); return item; }) });
    }
    if (method === "POST" && path === "cards") {
      return body.source_id === "declined" ? no(400, "INVALID_CARD_DATA") : ok({ card: once(() => ({ id: this.id("card") })) });
    }
    if (kind === "cards") return ok({ card: { id } });
    if (method === "POST" && path === "subscriptions") {
      if (this.refuses) return no(400, "INVALID_CARD", "PAYMENT_METHOD_ERROR");
      return ok({ subscription: once(() => {
        const item: any = {
          id: this.id("subscription"), customer_id: body.customer_id, plan_variation_id: body.plan_variation_id, status: "ACTIVE", start_date: today(), version: 1,
          timezone: body.timezone, card_id: body.card_id, price_override_money: body.price_override_money, source: body.source, invoice_ids: [], annual: body.plan_variation_id.includes("annual"),
        };
        this.subscriptions.set(item.id, item);
        if (this.deactivates) item.status = "DEACTIVATED";
        else this.bill(item);
        return item;
      }) });
    }
    if (method === "POST" && path === "subscriptions/search") {
      const wanted = body.query.filter.customer_ids;
      return ok({ subscriptions: [...this.subscriptions.values()].filter((item) => !wanted || wanted.includes(item.customer_id)) });
    }
    if (kind === "payments" && !id) return ok({ payments: [...this.payments.values()] });
    if (kind === "disputes" && !id) return ok({ disputes: [...this.disputes.values()] });
    const item = (this as any)[kind]?.get(id);
    if (!item) return no(404, "NOT_FOUND");
    if (kind === "subscriptions" && action === "cancel") {
      if (item.canceled_date) return no(400, "BAD_REQUEST");
      item.canceled_date = item.charged_through_date;
    } else if (method === "PUT") {
      if (body.subscription.version !== item.version) return no(409, "CONFLICT");
      item.canceled_date = null;
      item.version++;
    }
    return ok({ [kind.slice(0, -1)]: item });
  }

  /** Sends a bill and charges the card, as Square does at the start of each period. */
  bill(subscription: any) {
    const order: any = { id: this.id("order"), tenders: [] };
    const now = new Date().toISOString();
    const invoice: any = {
      id: this.id("invoice"), version: 1, status: "UNPAID", order_id: order.id, subscription_id: subscription.id, public_url: "https://squareupsandbox.com/pay-invoice/x",
      created_at: now, updated_at: now, primary_recipient: { customer_id: subscription.customer_id },
    };
    this.orders.set(order.id, order);
    this.invoices.set(invoice.id, invoice);
    subscription.invoice_ids.unshift(invoice.id);
    // The day of the next bill, although Square's reference calls it the last day of this period.
    subscription.charged_through_date = addMonths(today(), subscription.annual ? 12 : 1);
    subscription.version++;
    this.charge(invoice);
    return invoice;
  }

  charge(invoice: any) {
    const subscription = this.subscriptions.get(invoice.subscription_id);
    const now = new Date().toISOString();
    const payment: any = {
      id: this.id("payment"), status: this.declines ? "FAILED" : "COMPLETED", customer_id: subscription.customer_id, order_id: invoice.order_id, created_at: now, updated_at: now,
      amount_money: { ...subscription.price_override_money }, ...(this.declines && { card_details: { errors: [{ code: "INSUFFICIENT_FUNDS" }] } }),
    };
    this.payments.set(payment.id, payment);
    // A refused try is listed too, until another one works.
    this.orders.get(invoice.order_id).tenders = [{ id: payment.id, payment_id: payment.id }];
    if (!this.declines) {
      invoice.status = "PAID";
      invoice.version++;
      invoice.updated_at = now;
    }
    return payment;
  }

  /** Does what Square would have done by now. */
  tick() {
    for (const item of this.subscriptions.values()) {
      if (item.status !== "ACTIVE") continue;
      if (item.canceled_date && item.canceled_date <= today()) { item.status = "CANCELED"; item.version++; }
      else if (item.charged_through_date <= today()) this.bill(item);
    }
  }

  refund(payment: any, amount = payment.amount_money.amount) {
    payment.refunded_money = { amount, currency: payment.amount_money.currency };
    payment.updated_at = new Date().toISOString();
    const invoice = [...this.invoices.values()].find((item) => item.order_id === payment.order_id);
    invoice.status = amount === payment.amount_money.amount ? "REFUNDED" : "PARTIALLY_REFUNDED";
    invoice.version++;
    const refund = { id: this.id("refund"), payment_id: payment.id, status: "COMPLETED" };
    this.refunds.set(refund.id, refund);
    return refund;
  }

  dispute(payment: any, state: string) {
    const dispute = { id: this.id("dispute"), state, disputed_payment: { payment_id: payment.id }, amount_money: payment.amount_money, updated_at: new Date().toISOString() };
    this.disputes.set(dispute.id, dispute);
    return dispute;
  }
}

// ------------------------------------------------------------------ Everything together

export type Site = ReturnType<typeof start>;
export function start(options: { roomy?: boolean; vars?: Record<string, string>; sql?: DatabaseSync } = {}) {
  const sql = options.sql ?? openDatabase(options);
  const square = new FakeSquare();
  const stored = new Map<string, Uint8Array>();
  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.host === "connect.squareupsandbox.com" || url.host === "connect.squareup.com") return square.handle(url, init);
    if (url.host.endsWith(".backblazeb2.com")) {
      const method = init?.method ?? input.method;
      if (method === "POST" && url.searchParams.has("uploads")) return new Response("<x><UploadId>upload-1</UploadId></x>");
      if (method === "PUT") stored.set(url.pathname, new Uint8Array(await new Response(init.body).arrayBuffer()));
      return new Response("<x></x>");
    }
    throw new Error(`Unexpected request to ${url}`);
  }) as typeof fetch;

  const tasks: Promise<unknown>[] = [];
  const allow = { limit: async () => ({ success: true }) };
  const person = (cookie: string) => sql.prepare("SELECT id, role FROM users WHERE id = ?").get(cookie.replace("user=", "")) as any;
  const env: any = {
    DB: d1(sql), SQUARE_ENVIRONMENT: "sandbox", SQUARE_ACCESS_TOKEN: "token", SQUARE_APPLICATION_ID: "sandbox-app", SQUARE_LOCATION_ID: "location", SQUARE_MONTHLY_VARIATION_ID: "variation-monthly", SQUARE_WEBHOOK_SIGNATURE_KEY: KEY,
    SQUARE_WEBHOOK_URL: HOOK, BILLING_GRACE_DAYS: "7", BILLING_VERIFY_HOURS: "72", INTEREST_LIMITER: allow, STORAGE_LIMITER: allow, BILLING_LIMITER: allow,
    AUTH: { idFromName: () => ({}), get: () => ({ whoIs: async (cookie: string) => person(cookie) ?? null }) },
    STORAGE_JOBS: { idFromName: () => ({}), get: () => ({ wake: async () => { env.woken = true; } }) },
    ASSETS: { fetch: async () => new Response("page") },
    B2_ENDPOINT: "s3.us-east-005.backblazeb2.com", B2_REGION: "us-east-005", B2_BUCKET: "test-bucket", B2_KEY_ID: "id", B2_APPLICATION_KEY: "secret", ...options.vars,
  };
  const ctx = { waitUntil: (task: Promise<unknown>) => { tasks.push(task); } };
  const one = (query: string, ...values: any[]): any => sql.prepare(query).get(...values);
  const all = (query: string, ...values: any[]): any[] => sql.prepare(query).all(...values);

  const request = async (method: string, path: string, user: string | null, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await (worker as any).fetch(new Request(ORIGIN + path, {
      method, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), headers: { Origin: ORIGIN, ...(user && { Cookie: `user=${user}` }), ...headers },
    }), env, ctx);
    await Promise.allSettled(tasks.splice(0));
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };

  const addUser = (id: string, role = "user") => { sql.prepare("INSERT INTO users (id, email, display_name, role) VALUES (?, ?, ?, ?)").run(id, `${id}@example.com`, id, role); return id; };
  /** A row like the ones checkouts make, for making up records by hand. */
  const addPlan = (gigabytes: number, frequency = "monthly", cents = gigabytes * 5) => {
    const id = `${gigabytes}-${frequency}-${cents}`;
    sql.prepare("INSERT INTO subscription_plans (id, environment, storage_bytes, billing_frequency, price_amount, square_plan_variation_id, is_available) VALUES (?, 'sandbox', ?, ?, ?, ?, 1)")
      .run(id, gigabytes * GB, frequency, cents, `variation-${frequency}`);
    return id;
  };
  /** As the page does it. */
  const buy = (user: string, storageGb: number, more: object = {}) => request("POST", "/api/billing/checkout", user, { attemptId: randomUUID(), storageGb, priceCents: monthlyPriceCents(storageGb), cardToken: "ok", ...more });

  /** Really asks to upload this much, then lets the space go again. Returns "ok", or why not. */
  const upload = async (user: string, bytes: number, more: object = {}): Promise<string> => {
    sql.prepare("UPDATE storage_totals SET checked_at = ?").run(new Date().toISOString());
    const id = randomUUID();
    const { status, body } = await request("POST", "/api/uploads", user, { id, name: `${id}.bin`, size: bytes, ...more });
    if (status !== 201) return body.code;
    sql.prepare("UPDATE upload_reservations SET status = 'canceled' WHERE id = ?").run(id);
    return "ok";
  };

  const sign = (body: string) => createHmac("sha256", KEY).update(HOOK + body).digest("base64");
  const notice = (type: string, kind: string, object: any, eventId: string = randomUUID()) =>
    JSON.stringify({ event_id: eventId, type, created_at: new Date().toISOString(), data: { id: object.id, type: kind, object: { [kind]: structuredClone(object) } } });
  const deliver = (body: string, signature = sign(body)) => request("POST", "/api/billing/webhook", null, body, { "x-square-hmacsha256-signature": signature });

  /** The hourly check, repeated while it asks to be. */
  const check = async () => {
    let result = await reconcile(env);
    for (let round = 0; result.more && round < 10; round++) { mock.timers.setTime(Date.now() + 1000); result = await reconcile(env); }
    return result;
  };
  /** Moves time on. Square does its part, but no notices arrive. */
  const travel = (time: string) => { setTime(time); square.tick(); };
  const limit = (user: string): number => one("SELECT limit_bytes AS n FROM storage_entitlements WHERE user_id = ?", user).n;
  const state = (user: string) => one("SELECT s.*, e.state, e.grants FROM subscriptions s JOIN subscription_entitlements e ON e.subscription_id = s.id WHERE s.user_id = ? ORDER BY s.created_at DESC, s.rowid DESC", user);
  const changes = (user: string) => all("SELECT previous_bytes / 1000000000 AS a, new_bytes / 1000000000 AS b, source, reason FROM entitlement_changes WHERE user_id = ? ORDER BY id", user).map((row) => ({ ...row }));
  const openProblems = () => all("SELECT kind FROM billing_discrepancies WHERE resolved_at IS NULL ORDER BY id").map((row) => row.kind);

  const jobs = () => {
    const kv = new Map<string, any>();
    let alarm: number | null = null;
    return new StorageJobs({ storage: { kv: { get: (key: string) => kv.get(key), put: (key: string, value: any) => kv.set(key, value), delete: (key: string) => kv.delete(key) },
      getAlarm: async () => alarm, setAlarm: async (time: number) => { alarm = time; } } } as never, env);
  };
  setTime("2027-01-01T12:00:00Z");
  return { sql, square, env, ctx, stored, request, addUser, addPlan, buy, upload, sign, notice, deliver, check, travel, limit, state, changes, openProblems, one, all, jobs, worker: worker as any };
}
