# Live orders and delivery fulfillment

Migration `020_order_fulfillment.sql` separates food preparation and handover
from payment. `orders.status = completed` still means a paid bill or a bill
posted to a customer account; it does not mean the food has been handed over.
Sales, receipts, tax, stock consumption and account collections keep their
existing financial behavior.

## Order fields and lifecycle

Every order response includes `fulfillmentStatus`, `fulfillmentRevision`,
`fulfillmentUpdatedAt`, `fulfillmentCompletedAt`, `preparingStartedAt`,
`readyAt`, `deliveryEmployeeId`, `deliveryEmployeeName`, `deliveryAssignedAt`,
`outForDeliveryAt` and `fulfillmentImported`.

- All service types start `new`, then `preparing`, then `ready`.
- Delivery continues to `out_for_delivery`, then `delivered`.
- Takeaway continues from `ready` to `collected`.
- Dine-in continues from `ready` to `served`.
- Cancelling a bill, merging it into another bill, or refunding unfinished food
  changes its fulfillment to `cancelled`. A refund after delivery, collection or
  service preserves the actual handover state and timestamps.

Paying early does not remove food from the live board. Handover may precede
payment; it never records a payment. An unpaid handed-over bill can still be
settled normally or through customer accounts, but items, customer/destination,
table, split/merge allocation and stock-restoring cancellation are blocked.

Kitchen progress follows all non-void item lines and their current bill ownership.
A partially ready order remains `preparing`. Adding food clears `readyAt` and
returns the order to its derived preparation phase. Its first preparation time
is retained. Split bills retain delivery assignment and share their existing
kitchen tickets; shared tickets must be advanced from the kitchen display.

## Authenticated endpoints

`GET /api/fulfillment/orders` accepts:

| Parameter            | Values                                                         |
| -------------------- | -------------------------------------------------------------- |
| `view`               | `live` (default), `history`                                    |
| `type`               | `dine_in`, `takeaway`, `delivery`                              |
| `status`             | Any fulfillment state, or `all`                                |
| `deliveryEmployeeId` | Employee UUID, or `unassigned`                                 |
| `from`, `to`         | Inclusive local dates, `YYYY-MM-DD`, Asia/Kolkata              |
| `search`             | Bill number, customer/phone, table, delivery employee or notes |
| `page`, `pageSize`   | Positive integers; page size defaults to 30, maximum 100       |

The response is `{items, page, pageSize, total, totalPages, summary}`.
`items` are complete order DTOs. `summary` covers the same filters before
pagination and includes `totalOrders`, `totalValueCents`, `byStatus` (all eight
states) and `byDeliveryStaff`. Each staff row contains `employeeId`,
`employeeName`, `assigned`, `outForDelivery`, `delivered`, `totalOrders` and
`totalValueCents`. These are order values, including cancelled/refunded history
when selected; they are not revenue or a replacement for financial reports.
History has no implicit date cutoff. The live view includes only the four
unfinished states and excludes financially cancelled, merged and refunded bills.

`PATCH /api/fulfillment/orders/:id` requires the current `expectedRevision` and
at least one of `status` or `deliveryEmployeeId` (UUID or `null`). It returns the
updated order. A stale revision returns 409. Item changes, kitchen changes,
split/merge allocation and destination changes also advance the revision even
if the displayed phase is unchanged. Dispatch requires an active assigned
employee and all kitchen tickets ready. Status skipping and reopening are not
supported. Kitchen users may only advance preparation/readiness; other
operational staff may assign and complete handovers.

`GET /api/fulfillment/staff` returns `{items}` containing only
`{id,name,phone,jobTitle,active,linkedUserId}`. It lists all active employees;
`?includeInactive=1` adds archived employees for historical filters. No salary,
advance, account or payroll details are exposed.

`POST /api/fulfillment/staff` is restricted to admins/managers. Its strict body
is `{name,phone?,idempotencyKey}`. It creates a no-login employee with job title
`Delivery` and salary zero, returning the sanitized profile (201, or 200 on an
identical retry). Reusing a key for different data returns 409. No user login or
role is created.

`GET /api/service-summary` also returns `liveOrders`, separately from existing
unpaid-bill and kitchen counts. The legacy pickup-token collection endpoint
uses the same handover rules, including collection before payment.

## Existing data and audit

All existing orders are marked `fulfillmentImported = true`. Old completed
bills are inferred to have finished so they do not flood the live board.
Completed bills with kitchen activity in the last 24 hours keep their derived
live phase. Old unpaid kitchen work remains live. No preparation, readiness,
dispatch or completion time is invented. A recorded pickup collection timestamp
is retained, including after refund. New orders are not marked imported.

Status changes and delivery assignments record the actor, time and details in
order activity. Delivery employee names are snapshotted on the order. Reporting
may label the current employee name while order history retains its snapshot.

## Verification

Focused rules and input-boundary tests are in `test/fulfillment.test.js` and
`test/fulfillment-staff.test.js`. `test/verify-fulfillment.mjs` exports
`verifyFulfillment({test,admin,kitchen,cashier,menu,appPool})` for the disposable
integration harness. It refuses non-`poss_test_*` databases and covers historical
migration backfill, no-login staff privacy/permissions/retries, paid kitchen
work, multi-kitchen readiness, concurrent assignment, stale actions, unpaid
handover, account cancellation guards, split/merge ownership, refund semantics
and paginated report totals.
