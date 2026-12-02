# Tavomint restaurant print service

This small program runs on the **Windows PC inside the restaurant**. A phone outside the restaurant sends a print job to Tavomint; this program receives the job over HTTPS and sends it to the correct LAN printer. It works independently of an open browser tab. There is no inbound web server and no router port forwarding.

**The PC must be on, signed in, awake and online. Both printers must be powered on and reachable from this PC.** When the PC is offline, jobs wait in the cloud. An expired or cancelled job is not printed. Enabling automatic KOT printing in Tavomint creates a job when an order is sent to the kitchen; bill printing is requested from the receipt screen.

## First installation on Windows

1. Install a currently supported **Node.js 22 or newer** from [nodejs.org](https://nodejs.org/). Reopen PowerShell afterwards.
2. Download the backend repository from GitHub (Code → Download ZIP) and extract it to a permanent folder, for example `C:\Tavomint`. This program is in the backend's `print-agent` folder. Do not run it inside the ZIP or move the folder after installing startup.
3. Find the **actual IP address of each printer** on its network status sheet or router. Reserve each printer's IP in the restaurant router so it does not change. Use the KOT printer's IP for KOT and the separate billing printer's IP for bills. `TM-T82X` is a model name, not a usable IP address.
4. In PowerShell, open the folder and run:

   ```powershell
   cd C:\Tavomint\print-agent
   .\Setup.ps1
   ```

   If Windows blocks a downloaded script, inspect the scripts first, then right-click each `.ps1` file → Properties → **Unblock**, or run `Get-ChildItem *.ps1 | Unblock-File`. If the current user's PowerShell policy blocks local scripts, use `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` if permitted by your organisation. Administrator access is not required.

5. In Tavomint's printer settings, create a restaurant print service key. Copy the one-time key into the `.env` file opened by Setup. Complete:

   ```dotenv
   PRINT_AGENT_API_URL=https://tavomint-backend.vercel.app/api/print-agent
   PRINT_AGENT_TOKEN=PASTE_THE_KEY_FROM_TAVOMINT
   KOT_PRINTER_HOST=192.168.1.15
   KOT_PRINTER_PORT=9100
   BILL_PRINTER_HOST=192.168.1.135
   BILL_PRINTER_PORT=9100
   ```

   These are your supplied restaurant IPs: **KOT 192.168.1.15** and **bill 192.168.1.135**. Confirm they still match each printer before the first test. Both are required; bills never silently fall back to the kitchen printer. If you intentionally use one printer for both roles, enter the same IP twice. Keep this key private; it is unrelated to your sign-in password or database connection string.

6. Save `.env`, close Notepad and run:

   ```powershell
   .\Start.ps1
   ```

7. Confirm the service shows connected in Tavomint. Use a **test KOT and a test receipt**, check which printer receives each, and check the 80 mm layout before turning on automatic KOT printing. The first test uses real paper. Do not press Print again while a job is pending.
8. Optionally run `.\Install-Startup.ps1`. The program starts in a minimized window at the next sign-in for this Windows user. It is **not a Windows system service** and cannot run while that user is signed out. Set Windows power settings to keep the restaurant PC awake during opening hours. `.\Remove-Startup.ps1` removes this startup entry.

## Paper, text and logos

Tavomint's KOT/receipt settings control restaurant name, optional logo, font sizes and displayed details. The server creates the print document; Chromium renders it at the printer's resolution so Unicode text and embedded logos do not depend on a printer character encoding. This service supports Epson TM-T82X-compatible ESC/POS LAN printing on TCP 9100, with **576 printable dots for 80 mm paper** or **420 dots for 58 mm paper**. Paper width comes from each document's print settings. Use 80 mm for your current rolls.

The service sends the receipt directly to the printer, so the browser's A4 print settings and Windows printer driver do not affect these remote jobs. Browser “Print on this device” remains a separate manual option. It must still have the correct thermal printer driver and paper settings.

## Job safety and what “Sent” means

- Jobs are claimed one at a time. The agent renders the document, obtains permission to start, and flushes a local journal to disk **before** sending any bytes to a printer.
- “Sent” means the network transmission completed. It does **not** prove paper came out, that the roll was present, or that the cutter worked. Check the physical output, especially during setup.
- A refused connection before any bytes were sent is **Failed**. A disconnect after transmission starts, or a crash during transmission, is **Uncertain**. Uncertain jobs are never automatically printed again. Check the paper first, then request a deliberate reprint in Tavomint if needed; a reprint can produce a duplicate.
- A lost cloud acknowledgement is retried without resending the document. After restart, outcomes are recovered from the journal. The service stops rather than guessing if a duplicate job ID, invalid key or lease conflict is found.
- Keep the state directory (`%LOCALAPPDATA%\Tavomint\PrintAgent` by default). Do not delete it to clear an error: it records which jobs might already have printed. Do not use a network share or OneDrive-synced folder for state. For PC replacement, stop the old agent, revoke its key, review pending/uncertain jobs, then create a new key on the new PC.
- Only one instance can use a local state directory. After an unclean crash, wait at least **60 seconds** before restarting so its lock can expire. Keep one active service key/PC for this printer pair; do not clone its `.env` or state directory onto another PC.

## Troubleshooting

| Symptom                               | Check                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No jobs print                         | PC is awake and signed in; Start.ps1 is running; internet connection; service key enabled; backend URL ends in `/api/print-agent`.                     |
| Connection refused / failed           | Correct printer IP, printer power and LAN, port 9100 enabled. The PC and printers must be able to communicate; guest Wi-Fi often blocks local devices. |
| KOT goes to bill printer              | Correct the two `.env` IP assignments and restart the service.                                                                                         |
| Sent, but no paper                    | Check roll, cover/error lights and printer queue. Check for delayed output before requesting a reprint.                                                |
| Uncertain                             | Inspect the physical printer output first. Use the website's explicit reprint action only if needed.                                                   |
| Key/lease error                       | Stop extra service copies; check the key in settings. If revoked, create a new key and replace `.env`, then restart. Keep the journal.                 |
| Browser not installed                 | From this folder run `npm run install:browser`, then restart.                                                                                          |
| Printer still offline after IP change | Update `.env` and restart; reserve the new IP in the router.                                                                                           |

Setup restricts `.env` and the default journal folder to your Windows user and SYSTEM. Do not commit `.env`, share the service key, expose port 9100 to the internet, or put the key in frontend environment variables. Rotate the key in Tavomint if it is exposed.

## Development and verification

```sh
npm ci
npm run install:browser
npm test
npm run test:render
```

Unit tests use simulated printer transports and cloud clients. The render test starts local Chromium, but **never prints** and never contacts production. The program only permits private LAN IPv4 printer addresses. The API must be HTTPS; development-only HTTP is permitted only for `localhost`/`127.0.0.1`/`::1` with `ALLOW_INSECURE_LOCAL_API=true`.

The source uses bounded 48-row Epson raster strips, a 60-second send deadline, no scripts or external resources in render documents, and a 3-metre maximum receipt length. Keep Playwright/Chromium updated. Install the fonts required for any non-Latin menu text on the restaurant PC.

References: [Epson TM-T82X command list](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/tmt82x.html), [Epson raster graphics](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/gs_lparen_cl_fn112.html), [Epson graphics printing](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/gs_lparen_cl_fn50.html), [Playwright browser contexts](https://playwright.dev/docs/api/class-browser).
