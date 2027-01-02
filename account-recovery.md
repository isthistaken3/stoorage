# Getting back into an account

Files belong to the account itself, not to the way someone signs in. Losing a password, a passkey,
a Google account or an email address never deletes files.

## What people can do themselves

| What they lost | How they get back in |
|---|---|
| Password | **Forgot your password?** sends a code to their confirmed email. Or they use a passkey, Google or Microsoft |
| Device with their passkey | Any other way they sign in. Then they remove the old passkey and add a new one |
| Google or Microsoft account | Passkey or password. If they never set a password, **Forgot your password?** creates one, as long as they can still read the email and it's confirmed |
| The email address | Passkey, password, Google or Microsoft |
| Everything | Only you can help. See below |

Password codes and resets need email sending to be set up (see `email-setup.md`). Until then, someone who
signs in only with Google and loses that Google account can't get back in by themselves. That's why
the account page tells people with one way to sign in to add another.

**Microsoft-only accounts:** Microsoft doesn't say whether an email is confirmed, so it can't be used
for a reset until the person chooses **Confirm your email address** on the account page.

## Losing an email address is serious

If someone loses their address and somebody else gets it, such as a recycled work or phone-company
address, the new owner could request a reset code and get in. People should add a passkey while they
still have the address. Changing the email on an account isn't built yet; until it is, you'd have to
do it using the steps below.

## When someone has lost everything

Be suspicious. "I lost everything, please change my email" is exactly what a thief would write.

1. **Ask for proof before changing anything.** Good proof is a message from the account's current
   email address, or you knowing the person and talking to them directly. Knowing their name, email
   or file names isn't proof.
2. **If they can't prove it, say no.** Their files stay where they are, and they can try again later.
3. **If you're sure**, email the current address first, saying the change will happen in 7 days
   unless its owner objects. Then wait.
4. In Cloudflare, open **Storage & databases**, **D1**, **stoorage**, **Console**. Run these one at a
   time, replacing the values in capitals:

   ```sql
   -- Find the account and copy its id.
   SELECT id, email, display_name, created_at, last_login_at FROM users WHERE email = 'OLD@EXAMPLE.COM';

   -- Move it to the new address. This fails safely if another account already uses that address.
   UPDATE users SET email = 'new@example.com', email_verified = 1 WHERE id = 'THE-ID';

   -- Remove the old ways in, in case someone else has them.
   DELETE FROM sessions WHERE user_id = 'THE-ID';
   DELETE FROM passkeys WHERE user_id = 'THE-ID';
   DELETE FROM auth_identities WHERE user_id = 'THE-ID';

   -- Keep a record.
   INSERT INTO audit_logs (action, target_type, target_id, metadata)
   VALUES ('account.recovered', 'user', 'THE-ID', '{"reason":"WHAT PROOF YOU SAW"}');
   ```

   Type the new address in lowercase.
5. Tell them to choose **Forgot your password?** with the new address. The code proves they own it.

None of these commands touch `files`, `folders` or `storage_usage`.

## Locking an account

If an account is being misused or may be in someone else's hands, run both of these. The first stops new
sign-ins and all file access at once. The second signs every device out.

```sql
UPDATE users SET account_status = 'suspended' WHERE id = 'THE-ID';
DELETE FROM sessions WHERE user_id = 'THE-ID';
```

Their files stay where they are. To unlock it, set `account_status` back to `'active'`.

## Deleting an account never deletes files by itself

- The website has no "delete my account" button, and that request is turned off in the sign-in system.
- The database refuses to delete a row from `users` while that person still has rows in `files`.
- It also refuses if they ever subscribed, because payment records have to be kept. Cancel their subscription in
  Square first, or it keeps charging them. Then empty the personal details in their `users` row instead.
- The only things ever removed from Backblaze are canceled uploads, old backups, and files or older versions
  that someone deleted forever or that were deleted or replaced more than 30 days ago.

When you build account deletion, set `account_status` to `pending_deletion`, wait a while so the person
can change their mind, then remove the files as a separate step they've clearly agreed to.
