# Companies and independent restaurant workspaces

Migration **027** adds independent companies inside one Tavomint installation.
The existing restaurant remains the main company, with its menu, orders, staff,
settings and printer connections intact. Deploying the migration does not create
sample companies or copy restaurant records.

## Owner setup

1. Sign in with an administrator account from the main company and open
   **Companies** (`/companies`).
2. Choose **Add company**, enter its name and a unique company code, such as
   `juice-company`, then save. Codes use lowercase letters, numbers and single
   hyphens. This installation supports up to 25 companies.
3. Choose **Open company**. Save unfinished orders first: switching reloads the
   workspace and clears unsaved drafts and open dialogs.
4. Set up that company's menu, employees, staff logins, roles, kitchens and
   printer connections. A new company starts with an owner account, a Main
   kitchen and default roles/settings. Its business data is empty; employees
   and payroll are not copied from the main company.
5. Give staff their company code. They enter it in **Company code (optional)**
   on the sign-in screen alongside their own login. Leaving the code blank
   signs in to the main company.

Each company has its own orders, customers, menu, inventory, staff, attendance,
payroll, roles, settings, KOTs and print queue. A company's administrator can
manage that company but cannot become an installation owner by granting every
local permission. Main-company administrators are the installation owners.

Use **Companies** to switch workspaces and see an owner overview across all
companies. Regular reports, including [Portion sales](PORTION-SALES.md), show only
the company currently open. Deleting restaurant history in Settings affects only
that selected company's business history and preserves other companies.

## Kitchens and printing

Open each company and configure its own **Kitchens & KOT routing**. Assign each
menu item to its kitchen. A mixed order creates tickets containing only the
items for each destination kitchen; the bill remains within the same company.

Create a separate printer connection key inside each company. The key determines
which company's queue the print agent can claim. Keep the backend API URL the
same; do not add a company code or use the frontend or database URL. Printer keys
such as `kot` and `juice` can be reused in different companies because their
queues are independent.

When one Windows PC serves several companies, run a separately configured print
agent instance for each company. Each needs its own private `.env`, connection
key and local `PRINT_AGENT_STATE_DIR`; never share its journal/state directory.
Follow the [print-agent setup guide](print-agent/README.md) for instance startup
and printer address configuration. The restaurant PC must stay awake, signed in
and online. A cloud connection alone does not prove the LAN printer is reachable;
verify one test KOT and receipt for each company on site.

## Dashboard definitions

The owner dashboard uses inclusive **Asia/Kolkata** calendar dates.

- **Paid sales** count completed bills still marked paid, using their settlement
  date. Bills subsequently refunded are excluded from this figure.
- **Settled sales** include paid and subsequently refunded completed bills,
  using their original settlement date.
- **Refunds** use the date the refund was recorded.
- **Net sales** are settled sales in the selected period minus refunds recorded
  in that period. A refund can belong to a bill settled in an earlier period.
- Active orders, open KOTs, queued/claimed/printing jobs and online print agents
  show current operational status, independent of the selected sales dates.
  An active agent is online when it has checked in within the last 120 seconds.

Amounts returned by the API are integer paise. Company dashboard totals sum the
same metrics across the active companies; no order is shared between companies.

## API and isolation

All endpoints below are under `/api`, require a signed-in installation owner,
and require normal CSRF protection for writes:

| Endpoint                                                | Purpose                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /companies`                                        | Active companies and the selected company ID.                                  |
| `POST /companies`                                       | Create a company using `{ "name": "Juice Company", "slug": "juice-company" }`. |
| `POST /companies/:id/select`                            | Select a company in the current session; send an empty object.                 |
| `GET /companies/overview?from=YYYY-MM-DD&to=YYYY-MM-DD` | Company metrics and combined totals.                                           |

The selected company is stored in the server session. Authenticated browser
requests also send `X-Company-Id` so an old tab cannot silently write to a newly
selected company. A stale tab must reload. Print-agent and guest tokens resolve
their own company from a shared token registry and cannot select another company
by changing this header.

The original business schema is `public`; each additional company receives a
generated `company_<32 hexadecimal characters>` schema. A shared
`tavomint_control` schema contains the company registry, owner memberships and
token mappings. Company queries set a validated search path to only that
company's schema and `pg_catalog`, without falling back to `public`. Connections
are reset before returning to the pool.

## Deployment and migration maintenance

Production deployment migrates the original restaurant and **every active
company in one transaction**, then verifies their migration filenames and
checksums. If any company's migration fails, the complete migration transaction
rolls back and deployment fails. The migration lock and company-provisioning
lock prevent a new company from being created halfway through this operation.

Migration `027_companies.sql` creates shared control objects only once, in the
main migration pass. Other company ledgers record its checksum as compatible
without replaying that shared SQL. Ordinary business migrations run in every
company's schema.

After adding a migration, run `npm run db:manifest` and commit both generated
files together with the SQL:

- `src/generated/schema-manifest.js` — the checksums expected at runtime.
- `src/generated/company-migrations.js` — business SQL bundled for creating
  new companies in the serverless backend.

Write business migrations against the selected schema, without hardcoding
`public` for business tables. A future shared-control-only migration needs
explicit handling in both the migration runner and the company provisioning
bundle; do not run shared DDL once per company by accident. Never edit a
migration that has already been applied.

`npm run db:check` and `GET /api/health` verify all active company schemas. Normal
requests verify the selected company's schema. A missing company ledger cannot
pass by finding the main restaurant's ledger. Preview deployments remain
read-only and fail if any active company requires a migration. New company
creation requires the current backend release; an older deployment cannot
provision a company from an outdated SQL bundle.

Back up the complete database, including `public`, `tavomint_control` and every
`company_*` schema. A backup restricted to `public` does not cover the additional
companies. Applying migrations is separate from publishing the frontend, so
deploy the backend first. Rolling back application code does not undo committed
database migrations; keep release migrations compatible with the serving code.

See [the backend deployment guide](README.md#vercel-deployment-checks) for the
production and preview commands. Integration verification uses disposable local
databases and includes a forward migration across all companies followed by a
deliberately failing tenant migration to verify complete rollback.
