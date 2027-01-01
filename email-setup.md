# Email setup (Mailjet)

The code is finished. Email sign-up, passwords and password resets turn on once the three secrets in
step 4 are saved. Until then they stay off, and everything else keeps working.

Mailjet is free for 200 emails a day (6,000 a month), and doesn't ask for a card. The site stops itself
at 190 a day. Mailjet's menus change now and then, so a name below may look slightly different.

## 1. Choose the address that sends the emails

You need an inbox you can open, because Mailjet sends a confirmation link to it. Everyone who gets a
code will see this address, so consider making a new one instead of using your personal one.

| Address | Use it? |
|---|---|
| An address at a domain you own | Best, and the only reliable choice for the public |
| Gmail, Outlook.com or Hotmail | Fine for testing. Mailjet advises against it, and codes may land in spam |
| Yahoo or iCloud | No. They tell other inboxes to reject or hide mail sent through another service |

`kivero.workers.dev` can't be used, because it belongs to Cloudflare and has no inbox.

## 2. Create the account and confirm the sender

1. Sign up for the free plan at <https://www.mailjet.com/pricing/>, and confirm your own email address.
   If Mailjet asks what you'll send, say: sign-up codes and password resets for your website, only to
   people who ask for them.
2. Turn on two-step sign-in in your Mailjet account, if it's offered.
3. Open <https://app.mailjet.com/account/sender> and add the address from step 1 as a **sender address**
   (not a domain).
4. Open the email Mailjet sends to that address and choose the activation link. Log in if it asks.
5. Go back to the sender page and check that the address is now active.

## 3. Get the two keys

1. In Mailjet, open **Account Settings**, then **API Key Management** (it may be called **API Keys**).
2. Under **Primary API Key**, choose **Generate Secret Key**. If a secret key already exists, use the
   eye icon to show it, or the gear icon and **Reset Secret Key** to make a new one.
3. Copy both values right away. Mailjet may show the secret key only once.

   - **API key** (also called the public key)
   - **Secret key** (also called the private key)

Keep the secret key out of the code, chats and screenshots. The GitHub repository is public.

## 4. Save them in Cloudflare

1. Open <https://dash.cloudflare.com>, then **Workers & Pages**, then the Worker named **`storage`**.
   If it's still named `get`, do "MOVING TO KIVERO" in `todo.txt` first.
2. Go to **Settings**, then **Variables and Secrets**, and choose **Add**.
3. Add these three, each with the type **Secret**. The names must match exactly:

   | Name | Value |
   |---|---|
   | `MAILJET_API_KEY` | the API key |
   | `MAILJET_SECRET_KEY` | the secret key |
   | `EMAIL_FROM` | the confirmed sender address, such as `kivero.storage@example.com`, with nothing else around it |

4. Choose **Deploy**.

Choose **Secret**, not Text: the next Git push would delete a Text variable.
If you ever added `BREVO_API_KEY`, delete it. Nothing uses it now.

The site also needs the new code. If it hasn't been pushed to GitHub yet, email stays off until it is.

## 5. Test it

1. Open <https://storage.kivero.workers.dev/api/auth-methods>. It should contain `"email":true`.
2. In a private window, open <https://storage.kivero.workers.dev/account> and create an account with an
   address that isn't the sender. An 8-digit code should arrive within a minute or so. Look in spam too.
3. Try **Forgot your password?** and changing your password.
4. Try it with a Gmail address and an Outlook.com address, because they filter mail differently.

## Testing on your own computer

You don't need Mailjet for this. With `npx wrangler dev`, codes are shown in the terminal.

To send real emails from your computer, add these lines to `.dev.vars` next to `wrangler.jsonc`. Git ignores that file.

```
MAILJET_API_KEY=your API key
MAILJET_SECRET_KEY=your secret key
EMAIL_FROM=your confirmed sender address
```

## If something goes wrong

The exact reason is in Cloudflare: open the Worker **`storage`**, then its logs, and try again while they're
open. Look for "Sending an email failed".

| What you see | What to do |
|---|---|
| `"email":false` in step 5.1 | Check all three names, that they're on the Worker `storage`, and that the new code is live |
| `Mailjet replied 401` | A key is wrong, or the two are swapped. Copy both again. It can also mean Mailjet has suspended the key |
| `send-0008` or `send-0007` | `EMAIL_FROM` isn't confirmed in Mailjet, or is spelled differently there |
| `Mailjet replied 429` | Too many emails at once. Mailjet can limit new accounts for each hour. Wait, or ask its support |
| No error, but no email | Look in spam, then at the message's status in Mailjet's statistics. Usually the sender address is the cause: see step 1 |
| "No more emails can be sent today" | The site reached its limit of 190 in 24 hours. It works again as older ones pass 24 hours |

**If a key leaks:** use **Reset Secret Key** in Mailjet, then save the new value as `MAILJET_SECRET_KEY` in Cloudflare.

## When you get your own domain

Add the domain in Mailjet instead of a single address, and add the SPF and DKIM records it shows you to the
domain's DNS. Then change `EMAIL_FROM` to an address at that domain. This is the real fix for codes landing in
spam, so do it before inviting the public. No code has to change.
