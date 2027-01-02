# Square setup

Paid storage is in **test mode**. Nothing here charges real money until step 7.

On January 2, 2027 the code was tested with the real Sandbox: paying, declined cards, canceling, keeping, upgrading and refunds.
Repeat steps 2 and 5 after changing anything about payments.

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
prints the variation ID for step 3, and a command to run **the next day** that checks a real renewal. Don't skip that.

If a line says `FAIL`, stop. Something at Square is different from what the code expects.

## 3. Turn on buying

Put the variation ID from step 2 in `.dev.vars` as `SQUARE_MONTHLY_VARIATION_ID`, and in `wrangler.jsonc` for the live site.
While it's `XXXXXXXX`, nobody can buy storage.

There are no plans to add. People choose any whole number of GB from 50 to 1,500, and `public/pricing.js` works out the price:

```
dollars a month = 1 + 6.99 x ((GB - 50) / 950) ^ 0.85
```

- Every subscription uses the same variation. Its exact price is sent with it (`price_override_money`).
- The most that's sold is 1.5 TB (`MAX_GB`). Above that, people are asked to get in touch. At Backblaze's $6.95 per TB for 30 days,
  an account over about 1.2 TB that's completely full can cost up to 42 cents a month more than it pays.
- Square's guide says that subscriptions can't be under $1, so the price can't start lower than that. The Sandbox does accept less
  (tried on January 2, 2027), but that isn't a promise about production, so don't rely on it.
- To change prices, change the formula and its tests. Existing subscribers keep the price they agreed to.
- Each size and price that's been sold is a row in `subscription_plans`. It's made by the checkout. Don't edit or delete it.

**Selling doesn't wait for space.** The whole service stops uploads at 9.5 GB until you raise that. Checkout works anyway,
and tells buyers that big uploads may have to wait. After the first payment, administrators get a notice in their files. Then
follow "Making room after a sale" in `backblaze-setup.md` straight away, because someone has paid for space they can't use yet.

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
- [ ] Choose **Get more storage** and change to 100 GB. Square shows the old subscription ending and one new one.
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
2. Set `SQUARE_MONTHLY_VARIATION_ID` in `wrangler.jsonc` to the production monthly variation.
3. Replace all four secrets with the production ones. Until step 4, payments are off, because the two don't match.
4. Set `SQUARE_ENVIRONMENT` to `production` and push. Sandbox subscriptions stop giving storage at once.
5. Buy 50 GB with a real card, check `/api/billing/admin`, then refund it in Square.
