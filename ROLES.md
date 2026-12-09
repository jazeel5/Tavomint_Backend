# Roles and permissions

Administrators can open **Roles & permissions** to create a custom role, duplicate
a role, or edit Manager, Cashier, Waiter and Kitchen. Select permissions with
checkboxes, then assign the role in **Team → Add team member / Manage → Role**.
The editor includes required permissions automatically and removes dependent
permissions when their prerequisite is cleared.

There are 32 permissions covering orders, payments, discounts, kitchen work,
delivery, menu, inventory, guests, reports, cash, employees, payroll, printing and
restaurant settings. A role with no permissions can only sign in and manage its
own account. Employees who have no login remain assignable delivery staff;
assigning them work does not grant website access.

Administrator is protected. Role management, staff login management, audit logs
and restaurant data deletion remain administrator-only, even when a custom role
has every checkbox selected. At least one active administrator must remain.
Built-in roles cannot be deleted. A custom role can be deleted only after every
member, including inactive members, is reassigned.

Saving a role expires every member's existing sessions. Changing a staff member's
role or deactivating their account also expires their sessions. They must sign in
again to use their new permissions. Role changes are recorded in the audit log.

## Upgrade

Migration `026_roles_permissions.sql` adds `access_roles`, seeds the five existing
roles and links each staff login to its role. It preserves restaurant records and
existing role assignments. The restaurant data reset preserves these roles too.

For a local installation, run `npm run db:migrate` from the backend repository,
then restart the API. The production Vercel build applies pending migrations
through the existing deployment gate. Publish the backend before the matching
frontend. The print agent requires no update.

## API and enforcement

All paths below are relative to `/api`. Role endpoints require an administrator
session; mutations also require the normal CSRF token.

| Method | Path | Request / response |
| --- | --- | --- |
| GET | `/roles` | `{roles, permissions}`; includes permission labels, prerequisites and staff counts |
| POST | `/roles` | `{name, description, permissions}`; returns the new role |
| PUT | `/roles/:id` | `{name, description, permissions, revision}`; stale revisions return 409 |
| DELETE | `/roles/:id` | Deletes an unused custom role |

`POST /staff` and `PUT /staff/:id` accept the selected role's stable `key`, not its
display name. Login, `/auth/me`, bootstrap and staff responses include `roleName`
and the effective `permissions` array. An empty array grants nothing. Clients
must not infer access from the display name.

`src/modules/access/permissions.js` defines capabilities and prerequisites.
`route-permissions.js` explicitly classifies each staff method and route. A new
unclassified staff route stops API startup. Route access is checked before any
legacy role middleware, and action-specific checks protect mixed endpoints such
as preparation versus delivery and KOT versus receipt printing. Transactions
recheck session versions while holding the access lock so revoked sessions cannot
perform writes that were waiting behind a role change.

`orders.view` grants order details and live order access; `orders.history` adds
history search. It is not a restriction to only the current day's records.
Kitchen and receipt printing have separate permissions. Configured automatic KOT
printing still runs when authorized staff send or amend orders, even without
permission to manually print or reprint tickets.

## Verification

`npm test` includes permission catalog and route coverage tests. From the original
parent workspace, `node scripts/integration-test.mjs --access-only` uses a
disposable local database to verify custom roles, direct API denials, automatic
KOTs, administrator protection, validation and session revocation. The full
`npm run test:integration` also checks existing restaurant workflows.
