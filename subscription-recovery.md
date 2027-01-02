# How subscriptions are checked, and fixing them

Square decides what's been paid. This site's database only remembers what Square said, and for how long that can be relied on.

## What has to be true before someone gets paid storage

The database checks all of this again for **every upload**. No single column is enough:

- Square's status for the subscription is one this site knows, and it's from the Square account in use now.
- A completed payment for the current bill is in the ledger, for at least the agreed price and in the right currency. No more than half was refunded, and the bank hasn't taken it back.
- The paid time, plus any grace period, isn't over.
- Square confirmed all of it within the last 72 hours.
- The size and price match the plan, and the Square customer belongs to this person.

If any of it is missing, the person has their free 2 GB. They can always open, download and delete their files.

`users.subscription_status` is only for showing to people. Changing it, or `users.storage_limit_bytes`, gives nobody more than 2 GB.

## When Square is asked

| When | What |
|---|---|
| A notice arrives | The signature is checked and the notice is saved. Then Square is asked, because the notice itself isn't believed |
| Someone subscribes, cancels, or looks at a subscription that isn't confirmed | That subscription |
| An upload needs paid storage and the last answer is over an hour old | That subscription, before the upload |
| Every hour | Subscriptions waiting for something, twice a day all others, and notices that failed |
| Every day | Square's own lists, to find subscriptions, payments and disputes this site never heard of |

## The rules

| What happened | Paid storage |
|---|---|
| Canceled | Lasts to the end of the last paid day (UTC). No grace period |
| A renewal failed | 7 days after the last paid day. More failed tries don't add any |
| The first payment failed | Never starts |
| Refunded, more than half | Ends at once |
| Refunded, half or less | Carries on |
| Disputed, and the bank has taken the money or the dispute is lost | Paused. Comes back if it's won |
| The bank only asked a question | Carries on |
| Square can't be reached | Carries on for up to 72 hours from its last answer, but never past the end of the paid time and grace period. Then it's unverified: new uploads use the free allowance until Square answers |
| Square says it doesn't exist, or anything doesn't match | Paused and reported |
| A status nobody has seen before | Nothing |

An upload that was already finished sending when paid storage ended is kept.

## Looking into a problem

Administrators get a notice when something needs a person. Sign in as one, then open:

- `/api/billing/admin`: every subscription, what Square said last, whether the two agree, and open problems
- `/api/billing/admin/THE-USER-ID`: one person's payments, refunds, and every change in their allowance with its reason

To ask Square about one subscription now, run this in the browser's console on that page:

```
fetch("/api/billing/admin/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subscriptionId: "ID-FROM-THE-LIST" }) })
```

| Problem | What to do |
|---|---|
| `unknown_subscription` | Someone may be paying for nothing. Find the customer in Square: their reference ID is the user ID here. Cancel and refund it, then ask them to subscribe again |
| `missing_at_square` | If it's **everyone**, the wrong Square account's keys are probably in Cloudflare. Fixing them fixes this |
| `different_...` | Someone changed the subscription in Square. Cancel it there and let them subscribe again |
| `payment_does_not_match`, `bill_of_someone_else` | Compare the bill and payment in Square |
| `refunded_but_running`, `disputed_but_running` | Square will charge again. Cancel it there unless that's what you want |
| `corrected` | Nothing. It was already put right, and is only kept as a record |

A problem closes by itself once Square's answer is fine. An `unknown_subscription` closes once Square says it has ended, which
can be up to a day later. The ones that `square-sandbox.mjs` makes aren't reported. Don't change `subscriptions` or `billing_payments` by hand: the next check overwrites it.

## Copies, and going back

Copies protect the **history**. They never decide who has paid: after restoring one, paid storage waits until Square has confirmed it again.

- Cloudflare keeps 7 days of history (30 on a paid plan), called Time Travel.
- A full copy goes to Backblaze every day and is kept for 14 days. It includes every table here.

**Before a database change**, run `npx wrangler d1 time-travel info stoorage` and write down the bookmark.

**If a change fails**, D1 undoes that one file by itself. This was tested. Earlier files in the same run stay.

**If a change worked but turns out to be wrong:**

- If nobody has ever subscribed, put the older code back, then run
  `npx wrangler d1 execute stoorage --remote --file rollback/0006-0007.sql`. It refuses to run if anyone has.
- Otherwise restore the bookmark: `npx wrangler d1 time-travel restore stoorage --bookmark=THE-BOOKMARK`.
  This also undoes everything else since then, including uploads. Then:

```
npx wrangler d1 execute stoorage --remote --command "UPDATE subscriptions SET verified_until = NULL, synced_at = NULL, last_attempt_at = NULL"
```

Restoring a daily backup is in `storage-recovery.md`. It includes that last step already.

After either one, paid storage comes back as each subscription is confirmed, at the next hourly check or upload. Subscriptions
made after the copy was taken show up as `unknown_subscription`.
