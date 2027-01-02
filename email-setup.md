# Email setup (Cloudflare Email Sending)

Email sign-up, passwords and password resets are **off**. The code is finished, but sending the codes needs
two things that cost money, so the login page says email sign-in is coming soon and asks people to say if
they want it. Their messages have the subject **Storage: I want email sign-in**.

## What it costs

| What | Cost |
|---|---|
| Cloudflare's Workers Paid plan | At least $5 a month. Includes 3,000 emails a month, then $0.35 for each 1,000 |
| A domain you own, using Cloudflare's DNS | Usually about $10 to $15 a year |

The free plan can only send to addresses you've confirmed in your own Cloudflare account, so it can't send
codes to visitors. `kivero.workers.dev` can't send email, because it belongs to Cloudflare.
The site stops itself at 95 emails a day, to stay within the 3,000. That's `MAX_EMAILS_PER_DAY` in `auth-server.ts`.

Email Sending is in beta, and new accounts start with a daily limit that Cloudflare doesn't publish. Check the
[prices](https://developers.cloudflare.com/email-service/platform/pricing/) and
[limits](https://developers.cloudflare.com/email-service/platform/limits/) before paying.

## Turning it on

1. Switch to the Workers Paid plan, and add your domain to the same Cloudflare account.
2. In the Cloudflare dashboard, open **Compute**, **Email Service**, **Email Sending**, then **Onboard Domain**.
   Choose the domain. Cloudflare adds the DNS records itself, which usually takes 5 to 15 minutes.
3. Add this to `wrangler.jsonc`, next to `"triggers"`:

   ```jsonc
   "send_email": [{ "name": "EMAIL" }],
   ```

4. Open the Worker **`storage`**, then **Settings**, then **Variables and Secrets**. Add `EMAIL_FROM` with the type
   **Secret**, and an address at your domain, such as `codes@example.com`, with nothing else around it.
5. In `public/privacy.html`, say that Cloudflare also sends login codes and account emails.
6. Push to GitHub.

The "coming soon" message disappears and the email forms appear by themselves. The site itself can stay at its
current address.

## Test it

1. Open <https://storage.kivero.workers.dev/api/auth-methods>. It should contain `"email":true`.
2. In a private window, create an account at <https://storage.kivero.workers.dev/account>. An 8-digit code should
   arrive within a minute or so. Look in spam too.
3. Try **Forgot your password?** and changing your password.
4. Try it with a Gmail address and an Outlook.com address, because they filter mail differently.

## Testing on your own computer

With `npx wrangler dev`, the email forms always work, and codes are shown in the terminal instead of being sent.
That also means the "coming soon" message doesn't appear there.

## If something goes wrong

Open the Worker **`storage`**, then its logs, and try again while they're open. Look for "Sending an email failed".

| What you see | What to do |
|---|---|
| `"email":false` | Check that `EMAIL_FROM` is saved and that the change to `wrangler.jsonc` is live |
| `E_RECIPIENT_PLAN_RESTRICTED` | The account isn't on the Workers Paid plan |
| `E_SENDER_NOT_VERIFIED` or `E_SENDER_DOMAIN_NOT_CONFIGURED` | `EMAIL_FROM` isn't at the domain from step 2, or its setup isn't finished |
| `E_DAILY_LIMIT_EXCEEDED` | Cloudflare's own daily limit was reached. Ask Cloudflare for a higher one |
| "No more emails can be sent today" | The site reached its own limit of 95 in 24 hours |
