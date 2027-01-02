# Before letting people store files

Do these in order. Don't invite anyone until the first two sections are done, because file storage has
only been tested against a stand-in for Backblaze, never the real thing.

## 1. Turn on storage safely

- [ ] Follow `backblaze-setup.md`, steps 1 to 5. Check especially that:
  - [ ] the bucket is **Private**, and its lifecycle is **Keep all versions**
  - [ ] the key only works for that one bucket, and isn't the master key
  - [ ] every spending cap is **$0**
- [ ] In Cloudflare, the Worker named **storage** lists all five `B2_` values as **Secret**, not as plain text.
- [ ] Turn on two-step sign-in for your Cloudflare, Backblaze, GitHub, Google and Microsoft accounts.
      Anyone who gets into Cloudflare or Backblaze can read or delete everything.
- [ ] If you use `.dev.vars` on your computer, give it a **second** bucket. A test copy using the real
      bucket would treat the real backups as its own and delete old ones.

## 2. Test with the real Backblaze

Use files you don't mind losing.

- [ ] Do all of step 6 in `backblaze-setup.md`, including the second person in a private window.
- [ ] Start uploading a file of about 15 MB and cancel it. The used space should drop back within 15
      minutes. Then choose **Check storage now**: 0 missing and 0 unexplained.
- [ ] The next day, choose **Download the latest backup**. Unzip it and check that your email is inside and
      the last line says `End of backup`.
- [ ] Practise "Rebuild the database from a daily backup" in `storage-recovery.md` up to step 5, with a
      spare database. Don't change `wrangler.jsonc`. Delete the spare one afterwards.

## 3. Sign-in

- [ ] Sign in with Microsoft once, and ask a friend to sign in with Google.
- [ ] Add a passkey to your own administrator account as a second way in.
- [ ] Only if enough people ask for it: turn on email (`email-setup.md`), then test sign-up, "Forgot your password?" and changing your password. Codes have 8 digits.
      Until then, someone who only uses Google or Microsoft and loses that account needs your help.

## 4. Before the public

- [ ] Decide how many people to let in. Four full accounts fill the 9.5 GB.
- [ ] Tell people that Kivero Storage keeps one copy of each file, so it shouldn't be their only copy.
- [x] Write a privacy policy. It's at <https://storage.kivero.workers.dev/privacy>. Update it when what's collected changes.
- [x] Remove the home IP address from `server.py`. The repository is public, and its history still has the address.

## 5. Before charging real money

- [ ] Do everything in `square-setup.md` in the Sandbox first, including the renewal check a day later.
- [ ] Be ready to make room the same day someone pays: see "Making room after a sale" in `backblaze-setup.md`. Until then, they can't
      use more than what's left of 9.5 GB.
- [ ] Don't publish the $1 offer on the home page before people can buy it (`SQUARE_ENVIRONMENT` is `production`).

## Every week

- [ ] Download the latest backup and keep it somewhere private. It contains email addresses and scrambled
      passwords. It's your only copy if the bucket is lost.
- [ ] Check the Administrator section: 0 missing, 0 unexplained, and no warnings about late backups or checks.

## If something goes wrong

- **Someone's account is misused:** see "Locking an account" in `account-recovery.md`.
- **A key leaks:** see the end of `backblaze-setup.md`.
- **Files or data are missing:** see `storage-recovery.md`. Don't delete anything in Backblaze first.
