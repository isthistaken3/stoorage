# Kivero

Kivero is a technology brand that develops several independent products. This repository is the home for all of them.

| Product | Status | Address |
|---|---|---|
| **Kivero Storage** (Storage for short) | Available | `storage.kivero.workers.dev` |

Kivero Storage is a cloud storage service, and the first Kivero product. There are no others yet.

The four-square logo ([public/favicon.svg](public/favicon.svg)) belongs to Kivero, the parent brand. Products can have
their own icons, but should be recognizable as part of Kivero.

## What's here now

Everything in the top folder is Kivero Storage:

| Path | What it is |
|---|---|
| `wrangler.jsonc` | Settings for the `storage` Worker: its database, background objects, rate limits and public files |
| `index.ts` | The Worker's entry point: page addresses, and routing to everything below |
| `home.ts`, `public/home.css`, `public/home.js` | What `/` shows someone who is logged in. Visitors get `public/index.html` at the same address |
| `auth-server.ts`, `auth.ts` | Accounts and sign-in, using Better Auth inside a Durable Object |
| `storage.ts`, `b2.ts` | The file API, and the connection to Backblaze B2 |
| `storage-jobs.ts` | Background cleanup, daily checks and backups, in a second Durable Object |
| `billing.ts` | Subscriptions: buying, canceling, notices from Square, and what administrators can look up |
| `billing-sync.ts` | Asks Square what's really been paid, saves it, and repairs differences every hour |
| `entitlements.ts` | The rules for how long paid storage lasts |
| `public/pricing.js` | What each size costs. Used by both the server and the page |
| `square.ts` | The connection to Square |
| `square-sandbox.mjs` | Checks the real Square Sandbox against what the code expects |
| `rollback/` | Undoes database changes. See `subscription-recovery.md` |
| `test/` | Automated tests. They use stand-ins for Square and Backblaze |
| `migrations/` | The D1 database's tables and rules. Never edit one that has been applied; add a new one |
| `public/` | The website. Everything in it is published except what `.assetsignore` lists, and nothing outside it is |
| `public/contact.js`, `contact.html`, `contact-page.js` | The "Contact via email" links, and the page they open |
| `public/error.html` | The page for unknown addresses and other errors |
| `public/header.js` | The "Log in" link and the greeting at the top of every page |
| `server.py` | A quick local preview of the pages, without accounts or files |

The D1 database is still named `stoorage`, the project's original name. Cloudflare can't rename a database, so this is
intentional. Don't rename, recreate or re-point it.

## Running it on your computer

You need Node.js. Python is only needed for the quick preview.

```
npm install
npx wrangler d1 migrations apply stoorage --local
npx wrangler dev
```

Then open <http://localhost:8787>. To preview only the pages, run `python server.py` and open <http://localhost:1111>.

To check that the Worker builds, without publishing anything: `npx wrangler deploy --dry-run`.
To run the tests: `npm test`. They don't need any accounts or the internet.

## Deploying

Cloudflare's Git connection (Workers Builds) publishes Kivero Storage when `main` is pushed. There are no GitHub Actions.
The Worker's name in Cloudflare must be `storage`, the same as in `wrangler.jsonc`.

Database changes aren't published by a push. Apply them first: `npx wrangler d1 migrations apply stoorage --remote`.

Secrets are saved in the Cloudflare dashboard, never in this repository.

## Adding more products

Each product gets its own folder, its own `wrangler.jsonc` and its own Worker, so publishing one can't change another:

```
Kivero/
  (top folder)        Kivero Storage, as it is now
  apps/<product>/     One folder for each new product: wrangler.jsonc, package.json, code, public/
  shared/             Code that two or more products really use
```

Create these folders when there's something to put in them. For each new product:

1. Give its `wrangler.jsonc` a unique `name`. The name is also the address, so `docs` becomes `docs.kivero.workers.dev`.
   `get` is set aside for the main Kivero website.
2. Give it its own rate-limit `namespace_id` values. Storage uses 1001 to 1003.
3. In Cloudflare, create its Worker, connect it to this repository, and set **Settings > Build > Root directory** to
   `apps/<product>`.
4. Set **Build watch paths** so that each Worker is only rebuilt for its own changes. The new product includes
   `apps/<product>/*` and `shared/*`. Storage excludes `apps/*`.

Kivero Storage can move to `apps/storage/` later. All its paths are relative to its own folder, so the files can move
together unchanged. Its **Root directory** in Cloudflare has to change at the same time, or the next push won't publish.

## Guides

- [Checklist before launch](launch-checklist.md)
- [Backblaze setup](backblaze-setup.md)
- [Email setup](email-setup.md)
- [Google sign-in setup](google-setup.md) and [Microsoft sign-in setup](microsoft-setup.md)
- [Recovering an account](account-recovery.md)
- [Recovering files and data](storage-recovery.md)
- [Square setup](square-setup.md)
- [How subscriptions are checked, and fixing them](subscription-recovery.md)
- [To-do list](todo.txt)
