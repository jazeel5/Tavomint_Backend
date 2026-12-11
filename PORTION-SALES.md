# Portion sales and full-equivalent totals

Open **Portion sales** (`/reports/portions`) to see how many Qtr, Half and Full
portions were sold for each dish and their equivalent number of full portions.
Access requires the existing `reports.view` permission. In a multi-company
installation, this report belongs to the currently selected company.

| Portions sold           | Conversion | Full equivalents |
| ----------------------- | ---------- | ---------------- |
| 20 Qtr                  | 20 ÷ 4     | 5                |
| 16 Half                 | 16 ÷ 2     | 8                |
| 3 Full                  | 3 × 1      | 3                |
| All three rows combined | 5 + 8 + 3  | 16               |

The formula is **Qtr ÷ 4 + Half ÷ 2 + Full**. These are menu portion equivalents,
not an estimate of meat weight or whole chickens used. For example, converting a
full mutton dish does not imply a full animal. Different dishes remain separate
rows so the food categories can be reviewed independently.

## Which sales are included

The report uses **paid sales only**, as requested: completed orders whose current
payment status is paid. The selected dates use bill settlement time and inclusive
India calendar days (`Asia/Kolkata`). Unpaid, cancelled, refunded and merged-away
bills are excluded, as are removed order lines. Split and merged bill contents
are counted once under their current bill.

Portions come from the variant name saved on each sold order line. `Qtr` and
`Quarter` both convert to one quarter; `Half` and `Full` convert directly. Matching
ignores letter case and surrounding spaces. Renaming today's menu item or variant
does not change a historical line's saved portion.

Other sizes, such as `750 ml`, `Standard`, or a missing portion, are listed as
**not converted**. The report does not guess a portion from the price, dish name
or current menu configuration. These quantities are visible separately, so an
older order with no saved size does not silently become a full portion.

Combo sales count their actual selected dishes and portions once. An offer such
as two Full dishes contributes two full equivalents, not an additional parent
combo portion. Complimentary dishes appear as separate free quantities and are
excluded from sold portion counts and full equivalents.

The table shows the current menu name/category, with historical names where
available. Nonarchived menu items appear even with zero sales. Archived items
appear when they have eligible sales during the selected period.

## Filtering and export

Choose a date preset or From/To dates, then optionally filter by dish name or
short code, category and service type. Press **Apply filters** after editing the
filters. Summary totals cover all matching items, including other pages of the
table. CSV export includes all matching rows rather than only the current page.
Exports are disabled until edited filters have been applied successfully.

The API endpoints are:

- `GET /api/reports/portion-sales`
- `GET /api/reports/portion-sales.csv`

Both use the sales report filters: `from`, `to`, `q`, `categoryId`, `serviceType`,
`page` and `pageSize`. JSON returns `basis: "paid"`, `timeZone: "Asia/Kolkata"`,
the applied filters, a summary, item rows and pagination. Each item includes
`qtrQuantity`, `halfQuantity`, `fullQuantity`, `fullEquivalent`,
`unconvertedQuantity`, `unconvertedPortions`, `complimentaryQuantity` and
`ordersCount`. CSV includes per-size full equivalents and unconverted details.

No new database column is required for this report: it reads the immutable order
line snapshots already saved by the ordering system. Focused integration tests
cover paid-only filtering, snapshot preservation, unknown sizes, combo/free
components, split/merged bills, India date boundaries, CSV and permissions.
