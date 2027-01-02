# Square setup

Paid storage is in **test mode**. Nothing here charges real money until step 7.

The code has been tested against a stand-in for Square, never the real one. Steps 2 and 5 are what show that it works.

## 1. Get the Sandbox credentials

1. Sign in at <https://developer.squareup.com/apps> and create an application, or open the one you have.
2. Switch to **Sandbox** at the top. Copy the **Application ID** (it starts with `sandbox-`) and the **Access token**.
3. Open **Locations** and copy the Sandbox location's ID. Its currency has to match the prices in step 3.

On your computer, copy `.dev.vars.example` to `.dev.vars` and fill in the `SQUARE_` lines. Git ignores that file.

## 2. Check that Square answers as expected

```
node square-sandbox.mjs
```

It creates plan variations in the Sandbox, then tests paying, canceling and refunding. Every line should say `ok`. It
prints the two variation IDs for step 3, and a command to run **the next day** that checks a real renewal. Don't skip that.

If a line says `FAIL`, stop. Something at Square is different from what the code expects.

## 3. Add plans

Prices aren't in the code. Each row is one plan: a size in bytes, `monthly` or `annual`, and a price in cents. These prices
are only examples:

```
npx wrangler d1 execute stoorage --local --command "INSERT INTO subscription_plans (id, environment, storage_bytes, billing_frequency, price_amount, square_plan_variation_id, is_available) VALUES ('sandbox-5gb-monthly-v1', 'sandbox', 5000000000, 'monthly', 100, 'MONTHLY-VARIATION-ID', 1)"
```

- Use `--remote` instead of `--local` for the live site.
- Many plans can share one variation, because the price is sent with each subscription. The variation only decides
  monthly or annual.
- A plan's size and price can't be changed, because it's the record of what people bought. To change a price, set
  `is_available = 0` on the old plan and add a new one. Existing subscribers keep theirs.
- For custom sizes later, add a row for the size someone asks for. Nothing else has to change.

**Nobody can buy a plan bigger than 9.5 GB yet.** That's the limit for the whole service (`storage_totals.limit_bytes`). It's
fixed in `migrations/0003_add_file_storage.sql` and `MAX_TOTAL_BYTES` in `storage.ts`, to stay inside Backblaze's free 10 GB.
Selling 50 GB needs a paid Backblaze plan, and a new migration that raises it.

## 4. Save the secrets in Cloudflare

Apply the database changes first. Write down the bookmark that the first command prints. It's the way back:

```
npx wrangler d1 time-travel info stoorage
npx wrangler d1 migrations apply stoorage --remote
```

Then add these to the Worker named **storage**, under **Settings > Variables and Secrets**, with the type **Secret**:

| Name | Where it's from |
|---|---|
| `SQUARE_ACCESS_TOKEN` | Credentials page |
| `SQUARE_APPLICATION_ID` | Credentials page |
| `SQUARE_LOCATION_ID` | Locations page |
| `SQUARE_WEBHOOK_SIGNATURE_KEY` | The webhook subscription, below |

These are in `wrangler.jsonc`, because they aren't secret:

| Name | Now | Meaning |
|---|---|---|
| `SQUARE_ENVIRONMENT` | `sandbox` | `production` charges real money |
| `SQUARE_WEBHOOK_URL` | `https://storage.kivero.workers.dev/api/billing/webhook` | Exactly what Square has, letter for letter |
| `BILLING_GRACE_DAYS` | `7` | Days that storage lasts after the last paid day when a renewal fails. 0 to 30 |
| `BILLING_VERIFY_HOURS` | `72` | Hours that Square's last answer is trusted for during an outage. 1 to 168 |

In Square, open **Webhooks > Subscriptions** (still in Sandbox) and add one with that address and these events:

- `subscription.created`, `subscription.updated`
- `invoice.published`, `invoice.updated`, `invoice.payment_made`, `invoice.scheduled_charge_failed`, `invoice.canceled`, `invoice.refunded`
- `payment.created`, `payment.updated`, `refund.created`, `refund.updated`
- `dispute.created`, `dispute.state.updated`

Anything missed is still found by the hourly check, only later.

## 5. Test on the live site

While Square is in Sandbox, only administrators can subscribe on the live site. Open `/billing` as one.

- [ ] Subscribe with card `4111 1111 1111 1111`, any future date, any CVV and postal code. Your allowance goes up within seconds.
- [ ] `/api/billing/admin` shows the subscription with `"agrees": true`, and nothing under `waitingNotices`.
- [ ] Square's webhook log shows `200` for each event.
- [ ] Cancel. The allowance stays until the date shown. Choose **Keep my subscription**.
- [ ] Refund the payment in the Sandbox seller dashboard. The allowance goes back to 2 GB.
- [ ] Subscribe again, close the tab straight after choosing **Subscribe**, and check that it still worked.
- [ ] Find out what a declined renewal does, with one of Square's Sandbox cards that save but don't charge
      (<https://developer.squareup.com/docs/devtools/sandbox/payments>).

## 6. What Square can't tell us

Square's documentation doesn't say how often it retries a failed renewal. The rules here don't depend on it.

## 7. Turning on production

Only when everything above passes, including the renewal:

1. In **Production**, create the plan and variations, and a webhook subscription with the same events.
2. Add plans with `environment = 'production'`.
3. Replace all four secrets with the production ones. Until step 4, payments are off, because the two don't match.
4. Set `SQUARE_ENVIRONMENT` to `production` and push. Sandbox subscriptions stop giving storage at once.
5. Buy the cheapest plan with a real card, check `/api/billing/admin`, then refund it in Square.
