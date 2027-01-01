# Microsoft sign-in setup

The code is finished. The "Continue with Microsoft" button appears on
<https://storage.kivero.workers.dev/account> once the two secrets in step 4 are saved.

## Before you start: it's free, but probably needs a card

Microsoft doesn't charge for registering an app. But you need a "directory" to register it in, and
the usual way to get one is a free Azure account. Microsoft asks for a phone number and a credit or
debit card to check who you are. It says it charges nothing, though you may see a temporary $1 hold.

- Never choose **Upgrade** or **pay-as-you-go**. Microsoft says it won't charge you unless you do.
- Azure for Students doesn't ask for a card, if you qualify:
  <https://azure.microsoft.com/free/students>
- If you'd rather not give a card, skip Microsoft. Everything else works without it.
- The free Azure trial ends after a while. People report that app registrations keep working after
  that, but Microsoft's documentation doesn't promise it.

## Which accounts can sign in

| Account type | Works? |
|---|---|
| Personal: Outlook.com, Hotmail, Live, Xbox, or any email used for a personal Microsoft account | Yes |
| Work or school | No |

Work and school accounts are off on purpose. Whoever runs an organization can give its accounts any
email address, including someone else's, and could use that to claim addresses on Kivero Storage.
Turning them on later means changing `tenantId` in `auth.ts` and the account type in step 2, plus
confirming each person's email with a code first.

## 1. Get a directory

1. Try <https://entra.microsoft.com> with your Microsoft account first. If it opens and shows
   **App registrations**, you already have one. Go to step 2.
2. If it doesn't, create a free account at <https://azure.microsoft.com/free>, then try again.

## 2. Register the app

1. In <https://entra.microsoft.com>, open **Entra ID**, then **App registrations**, then
   **New registration**.
2. Name: `Kivero Storage`. People see this when they sign in.
3. Supported account types: **Personal accounts only**.
4. Redirect URI: choose the platform **Web**, not "Single-page application", and enter exactly:

   ```
   https://storage.kivero.workers.dev/api/auth/callback/microsoft
   ```

   If you registered the app before the move to `storage.kivero.workers.dev`, add this address under
   **Authentication** instead. You don't need a new app or secret.

5. Choose **Register**.
6. On the **Overview** page, copy the **Application (client) ID**.
7. Optional, for testing on your own computer: open **Authentication** and add a second Web address,
   `http://localhost:8787/api/auth/callback/microsoft`.

You don't need to add any API permissions.

## 3. Create the client secret

1. Open **Certificates & secrets**, then **Client secrets**, then **New client secret**.
2. Description: `Kivero Storage website`. Choose when it expires. The longest allowed is 24 months, and
   Microsoft recommends less than 12.
3. Copy the **Value** right away. It's shown only once. Don't copy the **Secret ID**, which is a
   different thing.
4. Write the expiry date in `todo.txt`. Microsoft sign-in stops working that day unless you create a
   new secret and save it in Cloudflare first.

## 4. Save them in Cloudflare

1. In the Cloudflare dashboard, open **Workers & Pages**, then the Worker named **`storage`**.
2. Go to **Settings**, then **Variables and Secrets**, and add both with the type **Secret**:

   | Name | Value |
   |---|---|
   | `MICROSOFT_CLIENT_ID` | the Application (client) ID |
   | `MICROSOFT_CLIENT_SECRET` | the secret's **Value** |

3. Save and deploy from that page.

Never put the secret in the code, because the GitHub repository is public.

## 5. Test it

1. Open <https://storage.kivero.workers.dev/account> and choose **Continue with Microsoft**.
2. Sign out, then sign in with Microsoft again. It should be the same account.
3. In Cloudflare, open **Storage & databases**, **D1**, **stoorage**:
   - `auth_identities` has a row with `provider_id` set to `microsoft`.
   - In `users`, `email_verified` is `0` for that account. That's expected: Microsoft doesn't say
     whether an email is confirmed.
4. Sign in with Google, then choose **Connect Microsoft**. Use a Microsoft account that hasn't
   signed in to Kivero Storage by itself, because an account can only belong to one person.

For testing on your own computer, follow that section in `google-setup.md`, using the Microsoft names.

## If something goes wrong

| What you see | What to do |
|---|---|
| Microsoft says the redirect URI isn't valid | The address in step 2.4 must match exactly, under **Web** |
| Microsoft says the app isn't enabled for consumers | The account type in step 2.3 is wrong |
| No Microsoft button | Check both secret names, and that they're on the Worker `storage` |
| "That sign-in didn't work. Please try again." | You may have copied the Secret ID, or the secret expired |
| "That email already has an account" | Sign in the way you did before, then choose **Connect Microsoft** |

If you move to a new domain, add `https://NEW-DOMAIN/api/auth/callback/microsoft` as a Web address first.
