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
Apply it **before deploying the new backend**; new order transactions now check
the printing configuration.

From the backend folder, use your private production environment file with the
working Neon connection. Keep that file out of Git. For an existing `.env.cloud`:

```sh
node --env-file=.env.cloud db/migrate.js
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

After deployment, check `/api/health`, sign in and open **Settings**. The
**Receipts & kitchen printing** panel and **Print queue** header shortcut should
be available. If settings reports a missing printing table, check migration 014
was applied to the same Neon database used by the deployed backend.

## 3. Save the restaurant branding and print layout

1. In **Settings → Restaurant details**, save your restaurant name and contact
   details.
2. Under **Receipts & kitchen printing**, upload an optional PNG or JPEG logo.
   The website converts it to a small black-and-white PNG for thermal output.
   Enable **Show restaurant logo** in both the KOT and receipt profiles, then
   choose **Save print settings**. Uploading alone does not save the logo.
   An administrator can remove the logo or hide it independently on either copy.
3. Keep both paper profiles at **80 mm**. KOT text defaults to **Large** and
   receipt text to **Standard**. Each has separate text size, visible fields and
   footer settings. Preview each before saving.
4. Save print settings. New jobs use them. Existing queued jobs keep the layout
   captured when the job was requested.

Issued invoices retain the original restaurant identity recorded when they were
settled. Updating the restaurant name applies to new documents; it does not
rewrite historical invoice issuers.

### Compact paper length

KOTs and receipts use compact section spacing without reducing their text size.
**Print on this device** waits for the logo and fonts, measures the actual receipt
width and requests a page length fitted to its contents. Short receipts do not
request a fixed A4 or long roll page. Very long documents continue onto additional
pages; they are not scaled down or clipped.

In the browser print dialog, choose your **80 mm** roll, **100% scale**, and turn
**Headers and footers** off. The printer driver can still control the final sheet
length; select its roll/receipt option if it keeps feeding blank paper. The
restaurant print service sends only the rendered document plus the cutter feed,
so it does not use the browser's fixed page length. Existing queued jobs keep
their original snapshot; open the current order for a fresh preview and layout.

## 4. Install the print service on the Windows PC

Follow the [Windows installation guide](print-agent/README.md). In brief:

1. Install Node.js 22 or newer and download/extract the updated backend repository.
2. Open PowerShell in the `print-agent` folder and run `./Setup.ps1`.
3. In Tavomint Settings, create a connection key for the restaurant PC.
4. Paste the key into the agent's private `.env`. The example already contains
   your two printer IPs and the backend URL; confirm them before starting.
5. Run `./Start.ps1` and wait for Tavomint to show the print service connected.
6. Send one test KOT and one test bill using **Print at restaurant**. Check the
   destination, text, logo, paper width and cutter on each printer.
7. Enable **Automatically print every new KOT** in Tavomint Settings and save.
8. Run `./Install-Startup.ps1` if you want it to start at Windows sign-in.

The service prints directly to each LAN printer. The browser's A4 paper setting
does not affect these jobs. No router port forwarding is needed.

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
queue change together. Removed lines stay crossed out on their original KOT;
new dishes receive a new batch ticket.

Unused ingredients can be returned to stock per removed line. This is off by
default: prepared food stays consumed and is not restored again if the remaining
order is later cancelled. To change a quantity, remove the original line and add
its replacement. Use **Cancel order** when removing the entire order.

With automatic KOT printing enabled:

- An original KOT that was waiting to print is cancelled and replaced with an
  updated KOT when no earlier copy may have printed.
- If printing already started or a copy was sent, a separate **REMOVAL NOTICE —
  DO NOT PREPARE** contains only the newly removed dishes. Remaining dishes are
  not sent again as new kitchen work.
- Pending bills with old item totals are cancelled. Open the current receipt to
  request a new copy. Old item snapshots cannot be retried after an amendment.
- Removal notices remain printable even when their entire batch was removed.
  Their explicit reprints retain the original removal list for seven days;
  expired notices cannot be regenerated from a different, newer removal list.

Apply migrations **015 and 016**, as well as printing migration **014**, before
deploying the updated backend. Existing production data is preserved; do not run
the sample seed on Neon. Older or split/merged coupon bills may reject removals
when the original coupon terms cannot safely be reapplied. The API explains the
restriction without partially saving changes.

## Verification commands

Backend unit tests: `npm test`. In `print-agent`, run `npm ci`,
`npm run install:browser`, `npm test` and `npm run test:render`.

The original parent workspace also provides `npm run test:print-system` after
installing the agent dependencies/browser. It creates a disposable local
database, runs the API workflows, then exercises the real renderer/agent against
two simulated TCP printers on loopback, including a lost cloud acknowledgement.
It never connects to the restaurant printer IPs. Windows installation and actual
paper output still require the two test prints in step 4.
