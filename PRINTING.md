# Deploy and set up restaurant printing

Tavomint can queue KOTs and bills from a phone on mobile data. The restaurant's
Windows PC receives those jobs and sends them to its LAN printers. The Windows
PC must stay signed in, awake and online with the print service running.

Your printer assignments are:

| Purpose       | LAN IP          | Port   | Paper |
| ------------- | --------------- | ------ | ----- |
| Kitchen KOT   | `192.168.1.15`  | `9100` | 80 mm |
| Customer bill | `192.168.1.135` | `9100` | 80 mm |

Confirm the bill printer also accepts Epson ESC/POS over LAN on port 9100.
The TM-T82X is supported. Reserve both IPs in the router to keep them stable.

## 1. Update the production database

Migration `db/migrations/014_printing.sql` adds printing settings, paired agents,
print jobs and queue indexes. It does not rewrite existing orders or invoices.
The backend's Vercel production build now applies pending migrations and verifies
their checksums before publishing the new deployment. Preview builds only check
the schema and fail if it needs an update. To repair an already deployed older
release, apply pending migrations manually using the command below. New order
transactions check the printing configuration. Multiple-kitchen routing also
requires migration **017**, which adds kitchen assignments, immutable KOT/job
routes and print-agent capabilities. Existing menu items and KOTs retain the
default `kot` printer route; customer bills retain `receipt`.

From the backend folder, use your private production environment file with the
working Neon connection. Keep that file out of Git. For an existing `.env.cloud`:

```sh
node --env-file=.env.cloud db/migrate.js
node --env-file=.env.cloud db/check.js
```

Use Neon's direct connection for schema migrations. This command applies pending
migrations once and verifies checksums of old migrations. Do not run the seed or
database reset commands against production. Back up the database using your
normal production backup process before applying schema changes.

## 2. Deploy the backend, then the frontend

Push this backend update and deploy it in the existing `tavomint-backend` Vercel
project. Then push/deploy the matching frontend in `tavomint-frontend`.

Keep the existing working backend `DATABASE_URL`, `SESSION_SECRET`,
`NODE_ENV=production`, `TRUST_PROXY=1` and
`CLIENT_ORIGIN=https://tavomint-frontend.vercel.app` configuration. The frontend
continues using `VITE_API_URL=/api` and its existing API proxy.

No printer IP, connection key or Windows service belongs in Vercel frontend
environment variables. The LAN print agent runs on the restaurant PC, outside
Vercel. Its separate dependencies are installed on that PC.

After deployment, check `/api/health` returns `schema: "ready"`, sign in and open **Settings**. The
**Receipts & kitchen printing** panel and **Print queue** header shortcut should
be available. If settings reports a missing printing table, check migration 014
was applied to the same Neon database used by the deployed backend.

## 3. Save the restaurant branding and print layout

KOT and receipt profiles have independent visibility checkboxes for restaurant,
order and customer details. KOT controls also cover cancellation reasons,
service type (Delivery/Takeaway/Dine-in), Updated KOT/removal headings, item
change labels and previous KOT/split-bill references. Removed items remain
crossed out even when labels are hidden. Sample, reprint and bill status markers
remain visible. Preview a layout before selecting **Save print settings**.

Item names, quantities, notes and footer text have separate switches. Receipts
also have controls for item prices, subtotal, discount, tax, total, coupon,
payment details and account balances. The **Show item change labels** master
controls the separate removed, new and prepare labels. **Show REMOVED — DO NOT
PREPARE** defaults off; strikeouts remain visible. Hide the Updated KOT/removal
heading separately with its notice switch.

These switches need no new migration or Print Agent update. Missing switches in
older saved settings default on except the removed-item label. KOT payment QR
defaults off, while receipt payment QR defaults on under the global UPI switch.
Older clients preserve stored switch values
when they omit them from a save. New jobs use the saved choices; queued jobs and
their copies preserve the original approved layout.

1. In **Settings → Restaurant details**, save your restaurant name and contact
   details.
2. Under **Receipts & kitchen printing**, upload an optional PNG or JPEG logo.
   The website converts it to a small black-and-white PNG for thermal output.
   Enable **Show restaurant logo** in both the KOT and receipt profiles, then
   choose **Save print settings**. Uploading alone does not save the logo.
   An administrator can remove the logo or hide it independently on either copy.
3. Keep both paper profiles at **80 mm**. Both default to **Standard — 14 px**.
   The other choices are **Compact — 12 px** and **Large — 16 px**. Each has
   separate text size, **Bold text**, **Bold item names**, visible fields and
   footer settings. Item names use the selected size without an extra KOT size
   increase. Clear **Bold text** for normal-weight surrounding text; clear
   **Bold item names** as well to make every item name normal weight. KOT item
   names default bold, while older receipt profiles inherit their body bold
   choice. Preview before saving.
   Existing saved 14/16 px selections are retained; older 18 px settings are
   read as 16 px. Choose Standard and save if you want to change a saved profile.
4. Save print settings. New jobs use them. Existing queued jobs keep the layout
   captured when the job was requested.

Issued invoices retain the original restaurant identity recorded when they were
settled. Updating the restaurant name applies to new documents; it does not
rewrite historical invoice issuers.

KOTs list the dish and selected size in the **Item** column and its quantity in
the right-hand **Qty.** column. Enable **Show customer details** in the KOT
profile to print the customer's name, phone and address above the items. Add or
select the customer on the order before sending it to the kitchen; missing
fields are omitted. Customer details come from the order's saved snapshot, so
editing a customer profile does not rewrite an earlier order or queued print.
Removed dishes and their quantities remain crossed out on updated tickets.
This layout is generated by the backend for browser printing and the restaurant
agent; an already installed agent does not need reinstalling for this change.

Items with size options require a selection before saving or sending an order.
There is no extra Standard choice: select **Qtr**, **Half** or **Full** for the
mandi portions, or the bottle size for a drink. The selected option is saved in
the item name and printed on the KOT, for example **Alfahm Mandi (Qtr)**. If an
older saved order has no size, use **Choose size & extras** on that line before
sending it. Existing KOTs keep their original order snapshot.

### UPI payment QR on bills and KOTs

In **Settings → Receipts & kitchen printing → Restaurant UPI payment details**,
enter the restaurant's real **UPI ID** and **Payee name**, enable **Enable UPI
payment QR**, then **Save print settings**. The example values in the fields are
placeholders, not configured recipients. The global QR switch starts disabled.
Within each profile, use **Show payment QR on KOT** or **Show payment QR on bill**
independently. Each has its own **QR size**, from 25 to 50 mm (default 30 mm),
and controls for the heading, amount, payee name and UPI ID below the code.

Customers can scan an unpaid bill with Google Pay, PhonePe, BHIM or another UPI
app. The code includes the bill's remaining amount and recipient, generated as
an embedded PNG for both browser and restaurant-agent printing. It also handles
the remaining balance on customer credit bills. A KOT requests its linked bill's
full remaining amount, including items from other kitchens; it never uses the
KOT number or kitchen subtotal as the payment reference. Tickets split across
multiple current bills and removal-only notices omit the QR. A ticket whose
items were merged into one bill uses that bill. Paid, cancelled, refunded,
merged-source and zero-balance bills omit the QR. Sample previews contain a
**SAMPLE — NOT FOR PAYMENT** QR that cannot initiate payment.

Confirm the received payment in your payment app before recording it in
Tavomint. A scan alone never marks a bill paid. Changes apply to newly requested
prints; queued jobs and their copies retain the payment amount and recipient
captured when queued. Request a new current document after a bill changes. No database migration,
new Vercel environment variable, or Windows agent reinstall is needed for this
feature. Deploy the backend before the matching frontend.

### Portrait layout and paper spacing

KOTs and receipts use compact section spacing. **Print on this device** waits for
the logo and fonts, then uses the driver's selected roll in **portrait** with no
CSS top/bottom page margin. It does not request a smaller, content-sized page:
Chrome may rotate or center such a page on the printer's longer sheet, creating
landscape KOTs or a large leading blank. Long documents continue onto additional
pages without scaling down or clipping.

In the browser print dialog, choose your **80 mm** roll, **Portrait**, **100%
scale**, **Margins: None**, and turn **Headers and footers** off. The driver
controls the final sheet length; use its roll-paper saving setting, if available,
to reduce trailing blank paper. A driver or printer's mechanical feed margin
cannot be removed by website CSS. The
restaurant print service sends only the rendered document plus the cutter feed,
so it does not use the browser's fixed page length. Existing queued jobs keep
their original snapshot; open the current order for a fresh preview and layout.

The layout/font fix alone needs the matching backend and frontend deployments.
The multiple-kitchen feature additionally needs migration **017** and the updated
Windows print agent as described below.

## 4. Install the print service on the Windows PC

Follow the [Windows installation guide](print-agent/README.md). In brief:

1. Install Node.js 22 or newer and download/extract the updated backend repository.
2. Open PowerShell in the `print-agent` folder and run `./Setup.ps1`.
3. In Tavomint Settings, create a connection key for the restaurant PC.
4. Paste the key into the agent's private `.env`. The example already contains
   your two printer IPs and the backend URL; confirm them before starting.
5. Run `./Start.ps1`. It starts in the background without a taskbar window.
   Wait for Tavomint to show the print service connected, then close PowerShell.
6. Send one test KOT and one test bill using **Print at restaurant**. Check the
   destination, text, logo, paper width and cutter on each printer.
7. Enable **Automatically print every new KOT** in Tavomint Settings and save.
8. Run `./Install-Startup.ps1` to start hidden at Windows sign-in. Run it again
   after upgrading to replace the old minimized startup entry.

Use `./Status.ps1 -Logs` to check the agent and read recent log messages, or
`./Stop.ps1` to finish the current job and stop safely. Logs are in the configured
state directory (normally `%LOCALAPPDATA%\Tavomint\PrintAgent`). To upgrade an
older visible version, stop it with Ctrl+C first, then update both the scripts
and `src` folder while preserving `.env` and the existing journal.

The service prints directly to each LAN printer. The browser's A4 paper setting
does not affect these jobs. No router port forwarding is needed.

### Food, juice and fast-food kitchens

1. Apply migration **017**, deploy backend/frontend, then stop and update the
   Windows print agent. Preserve `.env` and the local journal folder during the
   update. An older agent can only claim default KOT and bill jobs.
2. Open **Settings → Kitchens & KOT routing**. Rename **Main kitchen** to
   **Food kitchen** if appropriate. It retains the `kot` printer key, mapped to
   `KOT_PRINTER_HOST=192.168.1.15`. Choose **Add kitchen** for Juice and Fast food,
   with unique keys such as `juice` and `fast_food`.
3. Add the extra printers to `print-agent/.env` on the restaurant PC:

   ```dotenv
   KITCHEN_PRINTERS={"juice":{"host":"192.168.1.20","port":9100},"fast_food":{"host":"192.168.1.21","port":9100}}
   ```

   Keep the JSON on one line. **Replace these two example IPs with the actual
   printer IPs.** Keep the existing KOT/BILL host settings; bills still use
   `192.168.1.135`. The keys must exactly match Tavomint. A kitchen's key is
   permanent, while its display name can be changed. Up to 20 additional
   kitchen printers can be mapped. Never store these LAN IPs or the agent key
   in the frontend.

4. Restart the Windows print agent and check **Configured printers** in the
   connected service entry. Missing kitchen keys leave that kitchen's jobs
   queued; there is no fallback to another kitchen's printer.
5. In **Menu → Edit item → Kitchen**, assign biriyani to Food, juices to Juice,
   and burgers to Fast food. Existing items remain assigned to Main/Food until
   changed. Variants and extras follow the parent menu item's kitchen.
6. Enable **Automatically print every new KOT** and save. A mixed order now
   creates one ticket per kitchen, each containing only its assigned items.
   The bill still contains all items. Test a mixed order on the restaurant PC
   and check each physical printer before relying on the setup during service.

The **Kitchen** page can be filtered by kitchen. Order KOT history and the print
queue show the kitchen destination. Each kitchen progresses its own tickets;
an order is ready only after all its active kitchen tickets are ready.

Assignments are captured when a KOT is sent. Reassigning a dish later does not
move historical tickets, reprints or removal notices to another printer.
Removal notices go to the original kitchen; newly added dishes use their current
menu kitchen. Move all menu items out of a kitchen before deactivating it.
Keep its printer configured until its pending work is complete.

## 5. Print from inside or outside the restaurant

- **Send to kitchen** creates the order/KOT and its automatic print job in one
  database transaction. Appended items create a new KOT for that batch. Saving
  an order does not send it to the printer.
- For a bill, open the receipt and choose **Print at restaurant**. This works
  from a mobile network too. The bill goes to `192.168.1.135`.
- Use **Print queue** in the header to check status or cancel a job that has not
  started. An offline PC leaves jobs queued; after 12 hours they expire instead
  of unexpectedly printing stale orders. Queued KOTs containing cancelled
  items and queued merged source bills are cancelled automatically.
- **Sent to printer** means data transmission completed. It cannot confirm
  paper, ink density or cutting. **Uncertain** means the printer may already
  have received data; inspect the paper before requesting another copy.
- A retry requires a reason and confirmation, creates a new audited job, and
  marks the output **REPRINT**. The original job is never silently resent.
- Jobs capture totals and payment status at request time. After taking payment
  or changing an order, open the current receipt and make a new print request.
  Retrying an unchanged saved job preserves its original values for seven days. After old
  completed document payloads are cleared, a retry regenerates the current
  document with a REPRINT marker.
- Revoking the last print connection disables automatic KOT printing and
  cancels pending jobs. Reconnect and enable it again after replacing the PC.

**Print on this device** is the separate browser print option. It can only use
printers reachable by that device and needs its thermal driver/paper settings.

## Editing an existing KOT

Open an active, unpaid order and choose **Edit KOT**. Mark whole item lines for
removal, add any replacement dishes, and enter a removal reason before saving.
The save is atomic: the bill, ingredient allocation, audit history and print
queue change together. Save a removal and its replacement in the same change:
each affected kitchen receives one updated KOT with its removed dish crossed out
and its new dish marked **NEW — PREPARE** when that label is enabled. For example, replacing Chicken fry
with Chicken tikka fry in the food kitchen produces one update showing both.
The original KOT remains in the history. Bills contain only the active dishes.

When a replacement belongs to a different kitchen, the original kitchen receives
the removal and the destination kitchen receives the new dish. A kitchen never
receives another kitchen's food as a preparation instruction.

Unused ingredients can be returned to stock per removed line. This is off by
default: prepared food stays consumed and is not restored again if the remaining
order is later cancelled. To change a quantity, remove the original line and add
its replacement. Use **Cancel order** when removing the entire order.

With automatic KOT printing enabled:

- A replacement creates one change ticket per affected kitchen. If its original
  KOT was still waiting to print, the new ticket also preserves any remaining
  dishes that have not been sent, marked **PREPARE** when that label is enabled.
- If printing already started or a copy was sent, already-sent remaining dishes
  are not sent again as new kitchen work. The update contains the removed lines
  and new additions for that kitchen. A removal-only notice is clearly marked
  **REMOVAL NOTICE — DO NOT PREPARE** when the change-notice heading is enabled.
- Pending bills with old item totals are cancelled. Open the current receipt to
  request a new copy. Old item snapshots cannot be retried after an amendment.
- Removal notices remain printable even when their entire batch was removed.
  Their explicit reprints retain the original removal list for seven days;
  expired notices cannot be regenerated from a different, newer removal list.

Apply all migrations through **018**, which adds replacement-ticket history,
before serving the updated backend. The production Vercel build applies pending
migrations and verifies the schema before activation. Existing production data
is preserved; do not run
the sample seed on Neon. Older or split/merged coupon bills may reject removals
when the original coupon terms cannot safely be reapplied. The API explains the
restriction without partially saving changes.

## Verification commands

Backend unit tests: `npm test`. In `print-agent`, run `npm ci`,
`npm run install:browser`, `npm test` and `npm run test:render`.

The original parent workspace also provides `npm run test:print-system` after
installing the agent dependencies/browser. It creates a disposable local
database, runs the API workflows, then exercises the real renderer/agent against
three simulated kitchen TCP printers plus one bill printer on loopback, including
a lost cloud acknowledgement and checks that other kitchens' dishes are excluded.
It never connects to the restaurant printer IPs. Windows installation and actual
paper output still require the two test prints in step 4.

### Compact receipt layout

New print documents share rows for customer name/phone and order/date/time when
space permits. Long fields wrap without being cut off on either 58 or 80 mm
paper. Restaurant headings, logos and section spacing are compact. Body and item
names both use the selected 12/14/16 px size, with independent bold choices.
Updated KOT action labels are configurable; removed names and quantities retain
strikeouts. Hidden quantities let names use the full width, and quantities remain
right-aligned when names are hidden. Payment QR size is configurable per profile;
the four-module white quiet zone is preserved. Previously queued jobs retain
their original HTML. No Print
Agent reinstall is required for template-only changes.

Optional renderer regression check (requires print-agent dependencies and its
installed Chromium, or set TEST_CHROME_CHANNEL=chrome for local Chrome):
`node --test print-agent/test/compact-layout.integration.js`.
This checks 48 document combinations across 58/80 mm paper and all three font
sizes, including 25 mm receipt and 50 mm KOT QRs, plus 18 hidden-item-field layouts.
