/**
 * Talks to Square's REST API. Server only: this is the one file that reads the Square credentials. The
 * official Node library isn't used, because a few fetch() calls do the same without adding it to the Worker.
 */

/** Secrets are added in the Cloudflare dashboard, and the rest in wrangler.jsonc. See square-setup.md. */
export interface SquareEnv {
  /** "production" charges real money. Anything else is the Sandbox. */
  SQUARE_ENVIRONMENT?: string;
  SQUARE_ACCESS_TOKEN?: string;
  SQUARE_APPLICATION_ID?: string;
  SQUARE_LOCATION_ID?: string;
  /** The monthly plan variation that every subscription uses. Each one's own price is sent with it. */
  SQUARE_MONTHLY_VARIATION_ID?: string;
  SQUARE_WEBHOOK_SIGNATURE_KEY?: string;
  /** Exactly as typed into Square's Developer Console, because it's part of the signature. */
  SQUARE_WEBHOOK_URL?: string;
  BILLING_GRACE_DAYS?: string;
  BILLING_VERIFY_HOURS?: string;
}

export type Environment = "sandbox" | "production";
const API_VERSION = "2026-12-16";
const TIMEOUT = 8_000;

const filled = (value?: string): string => {
  const text = value?.trim() ?? "";
  return /^X+$/i.test(text) ? "" : text; // The placeholders from .dev.vars.example.
};

export const squareEnvironment = (env: SquareEnv): Environment =>
  filled(env.SQUARE_ENVIRONMENT) === "production" ? "production" : "sandbox";

export function squareConfig(env: SquareEnv) {
  const environment = squareEnvironment(env);
  const accessToken = filled(env.SQUARE_ACCESS_TOKEN);
  const applicationId = filled(env.SQUARE_APPLICATION_ID);
  const locationId = filled(env.SQUARE_LOCATION_ID);
  if (!accessToken || !applicationId || !locationId) return null;
  // Sandbox application IDs say so. Mixing the two up should turn payments off, not charge someone by surprise.
  if (applicationId.startsWith("sandbox-") !== (environment === "sandbox")) return null;
  return { environment, accessToken, applicationId, locationId };
}

/** Empty until it's filled in, and then nothing can be bought. Existing subscriptions don't need it. */
export const monthlyVariation = (env: SquareEnv): string => filled(env.SQUARE_MONTHLY_VARIATION_ID);

export interface Money { amount: number; currency: string }
export interface SquareSubscription {
  id: string; customer_id: string; plan_variation_id?: string; status: string; start_date?: string;
  canceled_date?: string | null; charged_through_date?: string; invoice_ids?: string[]; version?: number;
  timezone?: string; card_id?: string | null; price_override_money?: Money; source?: { name?: string | null };
}
export interface SquareInvoice {
  id: string; status: string; order_id?: string; subscription_id?: string; public_url?: string;
  created_at?: string; updated_at?: string; version?: number; primary_recipient?: { customer_id?: string };
}
export interface SquareOrder { id: string; tenders?: { id?: string; payment_id?: string | null }[] }
export interface SquarePayment {
  id: string; status: string; customer_id?: string; order_id?: string; created_at?: string; updated_at?: string;
  amount_money?: Money; refunded_money?: Money; card_details?: { errors?: { code?: string }[] };
}
export interface SquareDispute {
  id?: string; dispute_id?: string; state?: string; reason?: string; amount_money?: Money; updated_at?: string; created_at?: string;
  disputed_payment?: { payment_id?: string | null };
}

/**
 * Saved with each subscription at Square, so that Square's own copy says how much storage was sold. It's a second
 * record that a mistake in this site's database can't change.
 */
const SOURCE = "Kivero Storage";
export const sourceName = (bytes: number): string => `${SOURCE} (${bytes} bytes)`;
export const isFromHere = ({ source }: SquareSubscription): boolean => source?.name?.startsWith(SOURCE) ?? false;
/** Null if Square has no note of it. */
export const bytesAtSquare = ({ source }: SquareSubscription): number | null => {
  const bytes = source?.name?.match(/\((\d+) bytes\)$/)?.[1];
  return bytes === undefined ? null : Number(bytes);
};

/**
 * Square's "save card" answers with these under INVALID_REQUEST_ERROR, not PAYMENT_METHOD_ERROR, when the card was
 * declined or its details are wrong. It doesn't say which.
 */
const CARD_CODES = ["INVALID_CARD_DATA", "INVALID_CARD", "SOURCE_USED", "SOURCE_EXPIRED", "CARD_TOKEN_USED", "CARD_TOKEN_EXPIRED"];

/** Holds Square's error codes only. Its messages can repeat what was sent, which doesn't belong in logs. */
export class SquareError extends Error {
  constructor(readonly status: number, readonly codes: string[], readonly aboutCard: boolean, action: string) {
    super(`Square ${action} failed: ${status} ${codes.join(", ") || "no details"}`);
  }
  /** Square clearly said no, so nothing was created. Otherwise it may have been, without us hearing. */
  get refused(): boolean {
    return this.status >= 400 && this.status < 500 && ![408, 409, 429].includes(this.status);
  }
}

export class Square {
  readonly environment: Environment;
  readonly locationId: string;
  /** How many requests have been made, because the free plan limits them. */
  requests = 0;
  private accessToken: string;

  constructor(env: SquareEnv) {
    const config = squareConfig(env);
    if (!config) throw new Error("Square isn't set up");
    this.environment = config.environment;
    this.locationId = config.locationId;
    this.accessToken = config.accessToken;
  }

  private async call<T>(action: string, method: string, path: string, body?: object): Promise<T> {
    const host = this.environment === "production" ? "connect.squareup.com" : "connect.squareupsandbox.com";
    this.requests += 1;
    const response = await fetch(`https://${host}/v2/${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.accessToken}`, "Square-Version": API_VERSION, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const result: any = await response.json().catch(() => ({}));
    if (response.ok && !result.errors?.length) return result;
    const errors: { code?: string; category?: string }[] = Array.isArray(result.errors) ? result.errors : [];
    throw new SquareError(response.ok ? 500 : response.status, errors.map((error) => String(error.code)),
      errors.some((error) => error.category === "PAYMENT_METHOD_ERROR" || CARD_CODES.includes(String(error.code))), action);
  }

  /** Repeating this with the same person gives the same customer. */
  async customerFor(user: { id: string; name: string; email: string }): Promise<string> {
    try {
      const { customer } = await this.call<{ customer: { id: string } }>("create customer", "POST", "customers", {
        idempotency_key: `customer-${user.id}`, given_name: user.name.slice(0, 300), email_address: user.email, reference_id: user.id,
      });
      return customer.id;
    } catch (error) {
      // Made by an earlier try whose reply was lost, and their name or email has changed since.
      if (!(error instanceof SquareError && error.codes.includes("IDEMPOTENCY_KEY_REUSED"))) throw error;
      const { customers } = await this.call<{ customers?: { id: string }[] }>("find customer", "POST", "customers/search", {
        query: { filter: { reference_id: { exact: user.id } } }, limit: 1,
      });
      if (!customers?.length) throw error;
      return customers[0].id;
    }
  }

  async saveCard(key: string, token: string, customerId: string): Promise<string> {
    const { card } = await this.call<{ card: { id: string } }>("save card", "POST", "cards", {
      idempotency_key: `card-${key}`, source_id: token, card: { customer_id: customerId },
    });
    return card.id;
  }

  async disableCard(cardId: string): Promise<void> {
    await this.call("disable card", "POST", `cards/${encodeURIComponent(cardId)}/disable`);
  }

  /** Repeating this with the same key and details gives the same subscription, and never a second one. */
  async createSubscription(key: string, details: { customerId: string; cardId: string; variationId: string; price: Money; bytes: number }): Promise<SquareSubscription> {
    return (await this.call<{ subscription: SquareSubscription }>("create subscription", "POST", "subscriptions", {
      idempotency_key: key, location_id: this.locationId, plan_variation_id: details.variationId, customer_id: details.customerId,
      card_id: details.cardId, price_override_money: details.price, timezone: "UTC", source: { name: sourceName(details.bytes) },
    })).subscription;
  }

  async subscription(id: string): Promise<SquareSubscription> {
    return (await this.call<{ subscription: SquareSubscription }>("get subscription", "GET", `subscriptions/${encodeURIComponent(id)}`)).subscription;
  }

  async subscriptionsOf(customerId: string): Promise<SquareSubscription[]> {
    return (await this.call<{ subscriptions?: SquareSubscription[] }>("find subscriptions", "POST", "subscriptions/search", {
      query: { filter: { customer_ids: [customerId], location_ids: [this.locationId] } },
    })).subscriptions ?? [];
  }

  /** Everyone's, one page at a time. */
  async allSubscriptions(cursor?: string): Promise<{ subscriptions?: SquareSubscription[]; cursor?: string }> {
    return this.call("list subscriptions", "POST", "subscriptions/search", { query: { filter: { location_ids: [this.locationId] } }, cursor });
  }

  /** Stops it at the end of the period that's already been billed. */
  async cancelSubscription(id: string): Promise<void> {
    await this.call("cancel subscription", "POST", `subscriptions/${encodeURIComponent(id)}/cancel`);
  }

  /** Takes back a cancellation that hasn't happened yet. */
  async keepSubscription(id: string, version?: number): Promise<void> {
    await this.call("keep subscription", "PUT", `subscriptions/${encodeURIComponent(id)}`, { subscription: { canceled_date: null, version } });
  }

  async invoice(id: string): Promise<SquareInvoice> {
    return (await this.call<{ invoice: SquareInvoice }>("get invoice", "GET", `invoices/${encodeURIComponent(id)}`)).invoice;
  }

  async order(id: string): Promise<SquareOrder> {
    return (await this.call<{ order: SquareOrder }>("get order", "GET", `orders/${encodeURIComponent(id)}`)).order;
  }

  async payment(id: string): Promise<SquarePayment> {
    return (await this.call<{ payment: SquarePayment }>("get payment", "GET", `payments/${encodeURIComponent(id)}`)).payment;
  }

  /** Payments changed since a moment, oldest change first, one page at a time. */
  async paymentsSince(time: string, cursor?: string): Promise<{ payments?: SquarePayment[]; cursor?: string }> {
    const query = new URLSearchParams({ location_id: this.locationId, updated_at_begin_time: time, sort_field: "UPDATED_AT", sort_order: "ASC", ...(cursor && { cursor }) });
    return this.call("list payments", "GET", `payments?${query}`);
  }

  async refund(id: string): Promise<{ id: string; payment_id?: string | null }> {
    return (await this.call<{ refund: { id: string; payment_id?: string | null } }>("get refund", "GET", `refunds/${encodeURIComponent(id)}`)).refund;
  }

  async dispute(id: string): Promise<SquareDispute> {
    return (await this.call<{ dispute: SquareDispute }>("get dispute", "GET", `disputes/${encodeURIComponent(id)}`)).dispute;
  }

  async disputes(cursor?: string): Promise<{ disputes?: SquareDispute[]; cursor?: string }> {
    return this.call("list disputes", "GET", `disputes?${new URLSearchParams({ location_id: this.locationId, ...(cursor && { cursor }) })}`);
  }
}

/** Square signs the address and the exact body together: base64(HMAC-SHA256(key, address + body)). */
export async function isFromSquare(env: SquareEnv, signature: string | null, body: Uint8Array): Promise<boolean> {
  const secret = filled(env.SQUARE_WEBHOOK_SIGNATURE_KEY);
  const address = filled(env.SQUARE_WEBHOOK_URL);
  if (!secret || !address || !signature) return false;
  let given: Uint8Array<ArrayBuffer>;
  try {
    given = Uint8Array.from(atob(signature), (letter) => letter.charCodeAt(0));
  } catch {
    return false;
  }
  const encoder = new TextEncoder();
  const start = encoder.encode(address);
  const signed = new Uint8Array(start.length + body.length);
  signed.set(start);
  signed.set(body, start.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, given, signed); // Takes the same time whether or not it matches.
}
