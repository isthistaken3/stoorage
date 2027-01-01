# Google sign-in setup

The code is finished. The "Continue with Google" button appears on
<https://storage.kivero.workers.dev/account> once the two secrets in step 3 are saved.
Everything here is free.

## 1. Set up the Google project

1. Open <https://console.cloud.google.com/> and create a project named `Kivero Storage`.
   If Google offers a paid trial or asks for a card, skip it. Sign-in doesn't need billing.
2. Open <https://console.cloud.google.com/auth/overview> and choose **Get started**.
3. Fill in:
   - App name: `Kivero Storage`
   - Support email: yours
   - Audience: **External**
   - Contact email: yours
4. Don't upload a logo. A logo means Google has to review the app first.
5. Don't add any scopes. Kivero Storage only asks for name, email and profile picture.

## 2. Create the credentials

1. Open <https://console.cloud.google.com/auth/clients> and choose **Create client**.
2. Application type: **Web application**. Name: `Kivero Storage website`.
3. Leave **Authorized JavaScript origins** empty.
4. Under **Authorized redirect URIs**, add these exactly, with no slash at the end:

   ```
   https://storage.kivero.workers.dev/api/auth/callback/google
   http://localhost:8787/api/auth/callback/google
   ```

   The second one is only for testing on your own computer.
   If you set this up before the move to `storage.kivero.workers.dev`, add the new address to the
   existing client. You don't need a new client or secret.
5. Choose **Create**, then copy the client ID and client secret right away.
   Google shows the secret only once.

## 3. Save them in Cloudflare

1. In the Cloudflare dashboard, open **Workers & Pages**, then the Worker named **`storage`**.
2. Go to **Settings**, then **Variables and Secrets**, and add both with the type **Secret**:

   | Name | Value |
   |---|---|
   | `GOOGLE_CLIENT_ID` | the client ID, ending in `.apps.googleusercontent.com` |
   | `GOOGLE_CLIENT_SECRET` | the client secret |

3. Save and deploy from that page.

Choose **Secret**, not Text: the next Git push would delete a Text variable.
Never put the client secret in the code, because the GitHub repository is public.

## 4. Test it

1. Open <https://storage.kivero.workers.dev/account> and choose **Continue with Google**.
   You should come back signed in, with your name and email shown.
2. Sign out and sign in with Google again. It should be the same account.
3. In Cloudflare, open **Storage & databases**, **D1**, **stoorage**, and look at the tables:
   - `users` has one row for you, with `last_login_at` filled in.
   - `auth_identities` has one row with `provider_id` set to `google`. The token columns are empty on purpose.
4. Start signing in, then cancel on Google's page. You should see "Sign-in was canceled."

## 5. Open it to everyone

On <https://console.cloud.google.com/auth/audience>, choose **Publish app** when you want the
public to sign in. Until Google verifies the branding, its sign-in page shows
`storage.kivero.workers.dev` instead of the name Kivero Storage. Sign-in still works.

## Testing on your own computer

1. Create a file named `.dev.vars` next to `wrangler.jsonc`. Git ignores it.

   ```
   GOOGLE_CLIENT_ID=your client ID
   GOOGLE_CLIENT_SECRET=your client secret
   ```

2. Run `npx wrangler d1 migrations apply stoorage --local`, then `npx wrangler dev`.
3. Open <http://localhost:8787/account>.

## If something goes wrong

| What you see | What to do |
|---|---|
| `redirect_uri_mismatch` from Google | The address in step 2.4 must match exactly |
| No Google button | Check both secret names, and that they're on the Worker `storage` |
| "That email already has an account" | Sign in the way you did before, then choose **Connect Google** |
| "That sign-in didn't work. Please try again." | The client secret is probably wrong. Create a new one and save it again |

If you move to a new domain, add `https://NEW-DOMAIN/api/auth/callback/google` in step 2.4 first.
