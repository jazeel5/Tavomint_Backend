# Tavomint Backend

Node.js, Express and PostgreSQL API for the Tavomint restaurant POS.

Frontend: [Tavomint_Frontend](https://github.com/jazeel5/Tavomint_Frontend).

For customizable 80 mm KOTs/receipts and printing from mobile data, see the
[deployment and printer setup guide](PRINTING.md). The Windows restaurant print
service is in [print-agent](print-agent/README.md); it runs on the restaurant PC.
The schema includes migration 019 for secondary customer phone numbers and 020
for [live fulfillment and delivery staff](FULFILLMENT.md), separate from payment.
Migration022 adds [automatic attendance, half-day leave and monthly salary
calculations](ATTENDANCE.md) under Accounts.
Migration 023 adds an administrator-only [restaurant data reset](DATA-RESET.md)
in Settings. Deploying it does not delete data; an administrator must review and
confirm the deletion in the app.

Migration 026 adds [custom roles and editable permissions](ROLES.md). Existing
staff keep their roles and default access. Apply this migration and deploy the
backend before the matching Roles & permissions frontend.

Migration 027 adds [independent companies and an owner dashboard](COMPANIES.md).
Each company has its own menu, staff, kitchens, orders and printer connections.
The existing restaurant remains the main company. The new
[Portion sales report](PORTION-SALES.md) converts paid Qtr/Half/Full sales into
full-equivalent portions using the sizes saved on historical order lines.

## Discounts, round-off and appearance

Migration 024 adds manual percentage discounts and saved rounding policies.
Order/draft input accepts `discountType: "amount" | "percent"`, `discountCents`
for amount mode, and `discountPercentBps` (0–10000, where 1000 means 10%) for
percent mode. Percent input must have zero `discountCents`; amount input must have
zero `discountPercentBps`. Coupons remain exclusive with manual discounts.
Percentages apply before tax and recalculate after item edits. Monetary values
remain integer paise. `PATCH /orders/:id/discount` also requires a reason.

`settings.roundOffEnabled` defaults to true for new orders. Each order snapshots
its policy; existing orders migrate with rounding disabled. The saved signed
`roundOffCents` adjusts the final payable to the nearest rupee, with 50 paise
rounding up. Payments, account balances, receipts and reports use the saved total.
Split bills round separately; merging different saved rounding policies is
rejected. Receipt `showRoundOff` defaults to true.

Migration 025 stores workspace appearance separately from print settings.
`GET /api/appearance` exposes only `{appName,logoDataUrl,theme,primaryColor,accentColor}`
for sign-in branding. `PUT /api/appearance` requires `settings.manage` permission and
CSRF protection. Themes are `light`, `dark` or `system`; colors are six-digit hex.
The app normalizes image uploads to bounded PNGs; the API validates decoded image
dimensions and size. App branding does not modify restaurant printing identity.

Deploy the backend with both migrations before deploying the matching frontend.

## Local development

Use Node.js 22.14 or newer and a running PostgreSQL server. DBeaver is a
database client; PostgreSQL must be installed and running separately.

From this repository:

```sh
npm ci
cp .env.example .env
```

Edit the private `.env` file before starting:

- Set `DATABASE_URL` to a PostgreSQL database and user you have created.
  The example uses port `5433`; change it if your PostgreSQL uses another port.
  Percent-encode special characters in the URL's username or password.
- Set `SESSION_SECRET` to a random secret of at least 32 characters.
  You can generate one with
  `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"`.
- Keep `CLIENT_ORIGIN=http://localhost:5173` for the frontend's local setup.
- Replace the `SEED_ADMIN_*` placeholders if you want sample development data.

Then create the schema and start the API:

```sh
npm run db:migrate
npm run dev
```

The default API address is `http://127.0.0.1:4000/api`.
`GET /api/health` checks database connectivity and every migration expected by
this release in the main restaurant and every active company. A successful
response includes `schema: "ready"`.

For a new development database only, `npm run db:seed` creates sample restaurant
data and an admin login using `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD`.
Sample seeding is disabled in production.

## Checks and production

```sh
npm test
npm start
```

Production requires HTTPS, `NODE_ENV=production`, a secure session secret and
the correct public `CLIENT_ORIGIN`. Serve the frontend and proxy `/api` on the
same public origin. Enable `TRUST_PROXY=1` only behind one trusted reverse
proxy. The API can run independently of the frontend files.

### Vercel deployment checks

The repository's `vercel.json` uses native Express deployment and runs
`npm run vercel-build` before Vercel publishes the new backend:

- **Production:** apply pending migrations to the main restaurant and every
  active company in one transaction, then verify every expected migration
  filename and checksum in each company. A failure rolls back that transaction
  and stops the deployment.
- **Preview, development and custom environments:** only inspect the configured
  database. The build fails if migrations are missing or changed; it never
  migrates a database that might be shared with production. Use a separate
  preview database and apply its migrations explicitly before deploying it.
- **Missing database or unknown deployment environment:** fail before attempting
  any migration. In Vercel, leave **Automatically expose System Environment
  Variables** enabled and configure `DATABASE_URL` for the intended environment.

Vercel documents the repository [build-command override](https://vercel.com/docs/project-configuration/vercel-json#buildcommand)
and [deployment environment variables](https://vercel.com/docs/environment-variables/system-environment-variables).
`NODE_ENV=production` alone does not authorize the migration step: preview builds
can also use that Node setting.

For an existing private production `.env.cloud`, check the schema without
changing data:

```sh
node --env-file=.env.cloud db/check.js
```

If the live application predates this deployment gate and needs repair, back up
the production database, verify that `.env.cloud` targets the same Neon database
as Vercel, and run:

```sh
node --env-file=.env.cloud db/migrate.js
node --env-file=.env.cloud db/check.js
```

For the database configured in `.env`, the equivalent commands are
`npm run db:migrate` and the read-only `npm run db:check`. Never run the development
seed or reset commands as a production upgrade.

After adding a new SQL migration, run `npm run db:manifest` and commit the
generated `src/generated/schema-manifest.js` and
`src/generated/company-migrations.js` with it. The build regenerates these static
bundles so the deployed API can verify the schema and provision new companies
without depending on SQL files being present in the function bundle. Unit tests
detect a stale checked-in manifest. Runtime readiness returns an actionable
HTTP 503 before normal requests when the selected company's database schema
needs an update. See [company migration maintenance](COMPANIES.md#deployment-and-migration-maintenance)
for shared migration handling and complete-database backup requirements.

Keep backups and use migrations compatible with the currently serving release:
the database migration commits before the new deployment is published. A later
build failure or Vercel rollback does not undo database changes. Do not put
destructive schema changes into an automatic release without a separate data
and application transition plan.

Keep existing migrations unchanged; add new migration files for schema changes.
The `db/migrations` directory contains the schema and indexes, not customer data.
Private `.env` files, database contents, backups and dependencies are excluded
from Git.

This repository has its own dependency lockfile. Shared setup, embedded
PostgreSQL, backup and integration test scripts from the original parent
workspace remain outside this repository. Configure PostgreSQL separately
when cloning this repository on a new computer. The `DB_*` and
`LOCAL_DB_ADMIN_PASSWORD` example variables also support those original
workspace tools; the API connects using `DATABASE_URL`.

## Optional guest contact

Customer POST/PUT accepts `optionalContact` as an email, second phone, or blank.
It replaces the optional contact slot and returns separate `email` and
`alternatePhone` fields. API clients may instead send `email` and/or
`alternatePhone`; omitted contact fields remain unchanged on PUT. Supplying both
input styles together is rejected. Migration019 adds the secondary phone to
customers and order snapshots without changing existing emails or old print jobs.

Both phone numbers are searchable and new orders copy `customerAlternatePhone`
alongside `customerPhone`. KOT and receipt phone visibility controls both numbers.
The secondary number can also be hidden separately under that phone switch.
The Print Agent requires no update for this change.

## Compact print controls and payment QR

KOT and receipt item names use the selected 12/14/16 px size. `itemBoldText`
controls their bold weight independently of the surrounding `boldText`; KOT
items default bold, and older receipt profiles inherit the body choice.
Visibility switches cover individual details, item fields, notes, financial
lines and QR captions. `showRemovedLabel` defaults false while strikeouts remain.
Sample/reprint and overall cancelled/refunded/merged status markers remain visible.

Each profile has `showPaymentQr` (KOT false, receipt true) and `qrSizeMm`
(integer 25–50, default 30). The global `paymentQr` recipient and enabled switch
are still required and start empty/disabled. A KOT uses the current linked bill's
remaining balance and identity, including credit receipts and other kitchens;
mixed-bill split tickets and removal-only notices omit the QR. Scanning never
records a payment. Queued HTML, amounts and recipients remain frozen.

Older clients preserve omitted newer switches and QR settings when saving.
These template/settings changes need no migration or Print Agent upgrade. See
[printing setup](PRINTING.md) for the UI controls and verification commands.

### Combos and complimentary dishes

Migration 021 adds configurable meal offers and immutable order-line offer snapshots.
In **Menu → Sizes, extras & offers → Combos & complimentary dishes**, enable a
combo, set its dish count and select eligible dishes with their exact portions.
Set the offer price on the main menu item. A two-dish combo allows either two of
one dish or one each of two dishes. A combo cannot contain another combo.
Ordinary dishes and combos can offer optional or required complimentary choices.
Each complimentary serving costs zero and uses the selected dish's kitchen and
ingredient recipe. Complimentary options belonging to a component dish do not
cascade; configure the free choices on the combo itself.

**Settings → Receipts & kitchen printing → Print complimentary items** is separate
for each document: KOT defaults on and bill defaults off. These controls change
printing only. Stock, kitchen work, order history and financial totals retain all
selected dishes. The existing restaurant agent needs no configuration change.

The server validates choice counts, availability, exact variants and offer prices.
Each actual dish is routed to its kitchen and has an ingredient snapshot. A fixed
combo price is allocated evenly in whole paise across the included paid dishes for
item sales reporting; the receipt shows the whole offer price once. Rounding
remainders are conserved. Complimentary dishes contribute zero revenue. Removing
or splitting any offer line includes the entire offer and its free dishes; this
prevents an orphaned free entitlement or a partial fixed-price combo. Historical
orders keep their saved offer identity, even after menu configuration changes.
