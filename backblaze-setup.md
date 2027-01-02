# Backblaze B2 setup

The code is finished. Until the five secrets in step 4 are saved,
<https://storage.kivero.workers.dev/files> says file storage isn't open yet, and nothing can be uploaded.

## 1. Create the account and set spending limits

1. Sign up at <https://www.backblaze.com/sign-up/cloud-storage> and turn on **B2 Cloud Storage**.
   The first 10 GB is free. Kivero Storage stops uploads at 9.5 GB.
2. Open **Caps & Alerts**, then **Edit Caps**. Clear **No Cap** for every category, enter **$0** and
   choose **Update Caps**. Without caps, Backblaze says charges are unlimited.
3. Don't use this Backblaze account for anything else. Other buckets share the free 10 GB, and
   Kivero Storage can't see them.

## 2. Create the bucket

Open **Buckets**, then **Create a Bucket**:

| Setting | Choose |
|---|---|
| Name | Anything unused, such as `kivero-storage-` and some random letters. Don't use personal details |
| Files in bucket are | **Private** |
| Default Encryption | **Enable** |
| Object Lock | **Disable**. It would stop people from permanently deleting their files |

Leave **Lifecycle Settings** on **Keep all versions**. Other rules can delete people's files without
Kivero Storage knowing. Write down the bucket's **Endpoint**.

## 3. Create the application key

Open **Application Keys**, then **Add a New Application Key**. Don't use the master key, because it
doesn't work with this API and controls the whole account.

| Setting | Choose |
|---|---|
| Allow access to Bucket(s) | Only your new bucket |
| Type of Access | **Read and Write** |
| File name prefix, Duration | Leave both empty |

Backblaze shows the `applicationKey` only once. Keep the page open until step 4 is done.

## 4. Save the five secrets in Cloudflare

Open the Worker named **storage**, then **Settings**, then **Variables and Secrets**. Add each of these
with the type **Secret**, then deploy the change from that page:

| Name | Value | Example of the format |
|---|---|---|
| `B2_ENDPOINT` | The bucket's Endpoint | `s3.us-east-005.backblazeb2.com` |
| `B2_REGION` | The middle part of the endpoint | `us-east-005` |
| `B2_BUCKET` | The bucket's name | `kivero-storage-k3v9` |
| `B2_KEY_ID` | `keyID` | Letters and numbers |
| `B2_APPLICATION_KEY` | `applicationKey` | Longer, shown only once |

Or use Wrangler. Each command asks for the value, so it isn't saved in your command history:

```
npx wrangler secret put B2_ENDPOINT --name storage
npx wrangler secret put B2_REGION --name storage
npx wrangler secret put B2_BUCKET --name storage
npx wrangler secret put B2_KEY_ID --name storage
npx wrangler secret put B2_APPLICATION_KEY --name storage
```

Never put these in `wrangler.jsonc`, `.dev.vars.example`, a chat or a screenshot.

**On your own computer (optional):** copy `.dev.vars.example` to `.dev.vars`, replace the X's there, and
run `npx wrangler dev`. Use a second bucket for this, or test files will mix with real ones.

## 5. Make yourself an administrator

Sign in to the site once. Then, in Cloudflare, open **Storage & databases**, **D1**, **stoorage**,
**Console**, and run this with your own email address:

```sql
UPDATE users SET role = 'admin' WHERE email = 'you@example.com';
```

An **Administrator** section appears on the Settings page (<https://storage.kivero.workers.dev/files/settings>).
It shows how full Kivero Storage is, lets you change anyone's allowance and the warning levels, and lists the
feedback people send. You'll also get the 8.5 GB and 9 GB warnings.

## 6. Test it

Open <https://storage.kivero.workers.dev/files>. The first visit starts a check of the bucket, so wait a
minute and reload. Use files you don't mind losing.

1. Upload a small file, several at once, a folder, and one file over 20 MB. Drag and drop some too.
2. In Backblaze, open **Browse Files**. The files are under `u/`, with random names and a lock icon.
3. Download the big file and check that it opens.
4. Rename a file, move it into a folder, and replace it by uploading another with the same name. Open
   its **More** menu (the three dots), then **Details and versions**, and restore the older one.
5. Delete a file, restore it from the recycle bin, then delete it forever. It disappears from Backblaze
   within a minute, and your used space goes down.
6. Start a big upload, close the tab halfway, and choose the same file again. It carries on.
7. Sign in as a second person in a private window. They see none of your files, and opening one of your
   download links says it wasn't found.
8. In the Administrator section, choose **Check storage now**. It should say 0 missing and 0 unexplained.
9. To see the full-storage warning, set all three levels to 0 and save. Uploads stop and the warning
   appears, but downloads still work. Set them back to 8.5, 9 and 9.5.

If uploads fail, open the Worker's **Logs** in Cloudflare. `InvalidAccessKeyId` or
`SignatureDoesNotMatch` means a secret is wrong. `AccessDenied` usually means the key can't use the bucket.

## Making room after a sale

Everything stops at 9.5 GB until you do this, including for someone who has paid for more.

1. In Backblaze, add a payment method, then raise the storage cap under **Caps & Alerts**. Keep a cap, a little above what you've sold.
2. On the Settings page, open the administrator tools. Raise **Stop uploads (GB)** to less than Backblaze's cap, then the two warnings.

## 7. Optional: send large files straight to Backblaze

Files over 16 MB try to go straight from the browser to Backblaze. That needs your permission on the
bucket. Without it they go through Cloudflare instead, which works but uses more of the free
100,000 requests a day. Backblaze's website can't set this rule, so it takes its command-line tool:

1. Download it from <https://www.backblaze.com/docs/cloud-storage-command-line-tools>.
2. Run `b2 account authorize` and enter your **master** key ID and key. They stay on your computer. The
   key from step 3 can't change bucket settings.
3. In Windows PowerShell, run this with your bucket's name:

```powershell
b2 bucket update --cors-rules '[{\"corsRuleName\":\"kiveroStorageUploads\",\"allowedOrigins\":[\"https://storage.kivero.workers.dev\"],\"allowedOperations\":[\"s3_put\"],\"allowedHeaders\":[],\"maxAgeSeconds\":3600}]' YOUR-BUCKET allPrivate
```

4. Run `b2 account clear`, so the master key isn't left on your computer.

If you get your own domain, run it again with the new address.

## If a key leaks

1. In Backblaze, delete the key under **Application Keys**. It stops working.
2. Create a new one (step 3) and save it in Cloudflare (step 4).
3. Choose **Check storage now**, and look for missing files. See `storage-recovery.md`.
