# What can be recovered, and how

Being in Backblaze doesn't mean a file is backed up. There is **one** copy of each version, in one
bucket. If that's lost, it's gone.

| What happened | Can it be undone? |
|---|---|
| Someone deleted a file or folder | Yes, for 30 days, from the recycle bin |
| Someone replaced a file | Yes, for 30 days, from **Details and versions** |
| Someone chose **Delete forever**, or 30 days passed | **No** |
| An upload was interrupted | Yes, for 2 hours, by choosing the same file again |
| The database was damaged or changed by mistake | Yes. See below |
| Files were deleted in Backblaze, or the bucket or account was lost | **No** |
| Someone stole the Backblaze key | They could read and delete everything in the bucket |

Backblaze encrypts the files on its disks. That protects against stolen disks. It doesn't protect
against deletion or a stolen key, because Backblaze decrypts files for anyone with the key.

## Copies of the database

The database holds file names, folders, owners and accounts. Without it, the files in the bucket are
just random names. There are three kinds of copy:

1. **Cloudflare's own history**, for the last 7 days on the free plan.
2. **Daily backups** in the bucket under `backups/`, for about 14 days. They leave out sign-in sessions
   and codes. They're in the same bucket as the files, so they don't help if the bucket is lost.
3. **Your own copy.** Once a week, choose **Download the latest backup** in the Administrator section of
   the Settings page and keep it somewhere private. It contains email addresses and scrambled passwords. Large
   databases have several parts, and the button only gives you the last. In that case, run
   `npx wrangler d1 export stoorage --remote --output stoorage.sql` instead.

## Undo a database mistake from the last 7 days

This replaces the live database, so ask for help if you're unsure:

```
npx wrangler d1 time-travel restore stoorage --timestamp="2027-01-15T09:00:00Z"
```

Then choose **Check storage now**. Files uploaded after that time show up as unexplained, because the
database has forgotten them. Files deleted forever after that time show up as missing.

## Rebuild the database from a daily backup

1. Unzip the `.sql.gz` file. If there are several parts, you need them all.
2. Create an empty database: `npx wrangler d1 create stoorage-restored`
3. In `wrangler.jsonc`, change `database_name` and `database_id` to the new ones.
4. Create the tables: `npx wrangler d1 migrations apply stoorage-restored --remote`
5. Load each part in order:
   `npx wrangler d1 execute stoorage-restored --remote --file backup-part-001.sql`
6. Commit and push `wrangler.jsonc`. Everyone has to sign in again.
7. Choose **Check storage now**. Keep the old database until everything looks right.

## When the daily check reports a problem

The check compares every file in Backblaze with the database. It never deletes a stored file because of a
problem. The details are in the `audit_logs` table, under `storage.check_problem`.

- **Missing:** the database lists a file that Backblaze doesn't have. Look for it in Backblaze first.
  If it's gone, tell its owner.
- **Unexplained:** something is in the bucket that the database doesn't know. It counts towards the
  9.5 GB. Before deleting anything in Backblaze, make sure the database wasn't recently restored.

If the check can't finish for 48 hours, uploads stop until it can, because the real total isn't known.
