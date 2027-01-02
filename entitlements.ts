/**
 * The rules for how long paid storage lasts. Nothing here talks to Square or the database: billing-sync.ts
 * collects the facts, and saves the answer. The subscription_entitlements view in
 * migrations/0007_verify_subscriptions.sql then checks it against the other records every time it's used.
 *
 *  - Paid storage needs a completed payment. A status, an invoice or a date alone never gives any.
 *  - It lasts until the end of the last day paid for. Canceling doesn't shorten that.
 *  - If a renewal hasn't been paid, it lasts BILLING_GRACE_DAYS longer, counted from the last paid day. More failed
 *    tries can't move that.
 *  - A refund of more than half, or a dispute where the bank has taken the money back, ends it at once.
 *  - Square's answer is relied on for BILLING_VERIFY_HOURS. After that it's unverified, and uploads go back to the
 *    free allowance until Square answers again.
 *  - Anything unknown gives nothing. Files are never deleted because of any of this.
 */
export type SquareStatus = "PENDING" | "ACTIVE" | "PAUSED" | "CANCELED" | "DEACTIVATED" | "COMPLETED";

/** What's saved as subscriptions.verification. The view adds "unverified", when the answer is too old. */
export type Verification = "pending" | "active" | "payment_pending" | "payment_failed" | "cancellation_pending"
  | "expired" | "refunded" | "disputed" | "inconsistent";

/**
 *  - "grace": until the end of the last paid day, plus the grace period
 *  - "paid": until the end of the last paid day, and not a moment longer
 *  - "none": no paid storage
 */
const POLICY: Record<SquareStatus, "grace" | "paid" | "none"> = {
  PENDING: "none", // Hasn't started.
  ACTIVE: "grace", // A failed renewal stays ACTIVE in Square, so this is also the failed-payment rule.
  PAUSED: "paid",
  CANCELED: "paid",
  DEACTIVATED: "paid", // Square stopped it, for example because the customer was deleted.
  COMPLETED: "paid", // Ran its whole length.
};
export const isKnownStatus = (status: string): status is SquareStatus => Object.hasOwn(POLICY, status);

const DAY = 86_400_000;
const HOUR = 3_600_000;
const readWhole = (value: string | undefined, min: number, max: number, otherwise: number): number =>
  value !== undefined && /^\d{1,3}$/.test(value) && Number(value) >= min && Number(value) <= max ? Number(value) : otherwise;

/** BILLING_GRACE_DAYS in wrangler.jsonc: whole days from 0 to 30. */
export const readGraceDays = (value?: string): number => readWhole(value, 0, 30, 7);
/** BILLING_VERIFY_HOURS in wrangler.jsonc: whole hours from 1 to 168 (a week). */
export const readVerifyTime = (value?: string): number => readWhole(value, 1, 168, 72) * HOUR;

export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** January 31 plus a month is the last day of February. */
function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, last))).toISOString().slice(0, 10);
}

/** One bill, after following it to its payments. Bills that haven't been sent yet aren't included. */
export interface Bill {
  id: string;
  date: string;
  outcome: "paid" | "unpaid" | "failed" | "refunded" | "disputed";
}

export interface Facts {
  status: string;
  /** The last day that has been BILLED. Square moves it on even if the card is then refused. */
  chargedThrough: string | null;
  /** The day it stops. Set as soon as it's been canceled, even if that day is still to come. */
  canceledDate: string | null;
  timezone?: string;
  frequency: string;
  bills: Bill[]; // Newest first.
}

export interface Verdict {
  verification: Verification;
  /** The last day really paid for, which is included. */
  paidThrough: string | null;
  /** When paid storage ends, or null if there's none. */
  accessEndsAt: string | null;
  paidBill: string | null;
}

export function decide({ status, chargedThrough, canceledDate, timezone, frequency, bills }: Facts, graceDays: number, now = Date.now()): Verdict {
  const nothing = (verification: Verification): Verdict => ({ verification, paidThrough: null, accessEndsAt: null, paidBill: null });
  if (!isKnownStatus(status)) return nothing("inconsistent");

  // The newest bill that was settled one way or another. Unpaid ones after it are failed or waiting renewals.
  const at = bills.findIndex(({ outcome }) => outcome !== "unpaid" && outcome !== "failed");
  const settled = bills[at];
  if (settled?.outcome === "refunded" || settled?.outcome === "disputed") return nothing(settled.outcome);
  const running = status === "ACTIVE" || status === "PENDING" || status === "PAUSED";
  const failed = bills[0]?.outcome === "failed";
  if (!settled) return nothing(!running ? "expired" : failed ? "payment_failed" : "pending");
  if (POLICY[status] === "none") return nothing("pending");

  // One payment covers one month or year, whatever else the dates say. The spare days allow for a bill made a little early.
  const atMost = addDays(addMonths(settled.date, frequency === "annual" ? 12 : 1), 2);
  const claimed = at === 0 ? chargedThrough ?? addDays(atMost, -3) : addDays(bills[at - 1].date, -1);
  const paidThrough = claimed < atMost ? claimed : atMost;

  const midnight = (date: string): number => Date.parse(`${date}T00:00:00Z`)
    // Subscriptions made here use UTC. For any other timezone, wait until the day is over everywhere.
    + (timezone && timezone !== "UTC" ? DAY / 2 : 0);
  let end = midnight(addDays(paidThrough, 1));
  const paidEnd = end;
  if (canceledDate) end = Math.min(end, midnight(canceledDate)); // Stopped early in Square, which also adjusts the bill.
  // There's no next payment to wait for after canceling, so there's no grace period either.
  else if (POLICY[status] === "grace") end += graceDays * DAY;

  const ending = canceledDate !== null || status === "CANCELED" || status === "DEACTIVATED" || status === "COMPLETED";
  const verification = now >= end ? (at > 0 && !ending ? "payment_failed" : "expired")
    : ending ? "cancellation_pending"
      : failed ? "payment_failed"
        : at > 0 || now >= paidEnd ? "payment_pending" : "active";
  return { verification, paidThrough, accessEndsAt: new Date(end).toISOString(), paidBill: settled.id };
}
