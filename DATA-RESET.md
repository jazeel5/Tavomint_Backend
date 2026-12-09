# Delete restaurant data

Administrators can open **Settings → Delete restaurant data → Delete all data**.
Opening the button only loads a review. Actual deletion requires the exact phrase
`DELETE ALL DATA`, the current administrator password, and confirmation that the
review was understood. Save any reports needed before continuing and pause staff
ordering. There is no undo in the app. Deploying this feature does not delete data.

## Scope

Deleted: orders, line items, KOTs, saved orders, print queue/history, customer
records, credit accounts, loyalty, feedback, reservations, coupons, guest QR
links/requests, suppliers, purchases/returns, stock movements, payments, expenses,
cash shifts, salary postings, employee payment/advance balances, attendance
overrides/history, and previous activity history. Reports consequently start empty.

Kept: all menu categories, dishes, variations, add-ons, combo/complimentary
definitions and recipes; ingredient definitions; employee profiles and salary
rates; all staff/admin login accounts, passwords and custom roles/permissions; restaurant settings, logos,
UPI/printing preferences, printer keys, kitchens/routing, and dining-table setup.
Stock quantities become zero and table staff assignments clear. Existing tracked
employees restart automatic attendance at the later of today (India time) or
their future start date; inactive/finished employment periods stop tracking.
This prevents deleted leave history from turning into historical automatic Present.
Review stock and attendance setup before resuming service.

Order/KOT/invoice sequences continue, avoiding reuse of numbers on previously
issued paper copies. Schema migration history and a minimal reset receipt (actor,
time and aggregate deleted counts) remain. No original business record is kept in
the receipt. Everyone is signed out after a successful reset; printer credentials
remain valid. Paper already printed cannot be recalled.

## API and safeguards

- `GET /api/data-reset/preview`: administrator only. Returns grouped record counts,
  active print-job count and a signed review/request ID, valid for five minutes.
- `POST /api/data-reset`: administrator only; CSRF protected and rate limited.
  Body: `requestId`, `reviewToken`, `confirmation`, `currentPassword`.
- Review is tied to the admin/session, current counts and previous reset. Changed
  data requires a new review. Active claimed/printing jobs block deletion.
- All business transactions share a PostgreSQL advisory lock; reset takes it
  exclusively. Waiting mutations recheck the session version after the lock, so
  a request authenticated before reset cannot write afterward. All logins are
  preserved while sessions are invalidated.
- Deletion uses one atomic transaction with an explicit TRUNCATE allowlist,
  `CONTINUE IDENTITY RESTRICT` and table locks. It never uses `CASCADE` or accepts
  table names from the client. Unknown public tables block the feature until its
  scope is reviewed. Adding a migration requires updating this classification.
- Any failure rolls back the complete reset. Repeating a completed request ID
  after signing in returns its receipt without deleting new records. After an
  uncertain network response, retry the same request rather than opening a new
  deletion review.

Validation lives in `test/data-reset.test.js` and `test/verify-data-reset.mjs`.
The destructive integration tests refuse any database name other than the
random disposable database created by the root integration harness. Never run
these tests against a restaurant database.
