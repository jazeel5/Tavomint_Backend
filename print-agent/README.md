# Tavomint restaurant print service

This small program runs on the **Windows PC inside the restaurant**. A phone outside the restaurant sends a print job to Tavomint; this program receives the job over HTTPS and sends it to the correct LAN printer. It works independently of an open browser tab. There is no inbound web server and no router port forwarding.

**The PC must be on, signed in, awake and online. All configured printers must be powered on and reachable from this PC.** When the PC is offline, jobs wait in the cloud. An expired or cancelled job is not printed. Enabling automatic KOT printing in Tavomint creates a job for each kitchen receiving items in the order; bill printing is requested from the receipt screen.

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

   The agent starts **in the background, without a window or taskbar button**.
   Once it says it started, you can close PowerShell. Messages are saved in
   `agent.log` inside your agent state directory, normally
   `%LOCALAPPDATA%\Tavomint\PrintAgent`. The current and previous logs are kept
   (approximately 2 MB each); the print journal is retained separately.

7. Confirm the service shows connected in Tavomint. Use a **test KOT and a test receipt**, check which printer receives each, and check the 80 mm layout before turning on automatic KOT printing. The first test uses real paper. Do not press Print again while a job is pending.
8. Run `.\Install-Startup.ps1` to start automatically **hidden** at the next
   sign-in for this Windows user. This replaces the previous minimized startup
   entry. It is **not a Windows system service** and cannot run while that user
   is signed out. Keep the PC awake during opening hours.
   `.\Remove-Startup.ps1` removes automatic startup; it does not stop the
   currently running agent.

## Updating an existing visible agent

1. In its old PowerShell window, press **Ctrl+C** once and wait for it to finish
   the current job and return to the prompt. Close that window.
2. Download the updated backend and replace the agent's program files in the
   same permanent folder. **Keep your existing `.env` and state/journal folder.**
   Include the updated `src` folder as well as all `.ps1` files. Run `Setup.ps1`
   if dependencies have changed; it preserves the existing `.env`.
3. Open PowerShell in that `print-agent` folder and run:

   ```powershell
   .\Install-Startup.ps1
   .\Start.ps1
   .\Status.ps1
   ```

4. Confirm **Connected** in Tavomint, then close PowerShell. The agent continues
   running without a taskbar button. The PC must stay awake, online and signed in.

For later maintenance:

| Command | Purpose |
| --- | --- |
| `.\Status.ps1` | Check the local process and find its log. |
| `.\Status.ps1 -Logs` | Also show the last 30 log lines and startup errors. |
| `.\Stop.ps1` | Ask the agent to finish its current job and stop safely. |
| `.\Start.ps1` | Start it in the background again. |
| `.\Start.ps1 -Foreground` | After stopping it, run visibly for troubleshooting. |

The stop command may report that work is still finishing. Check status again
before updating or restarting. It does not force-kill Node processes or interrupt
printer transmission. Starting twice cannot create two workers for the same
journal. Local **running** status does not prove cloud connectivity or physical
printer output; check the website's connection and job status too.

After changing `.env`, stop and restart the agent. Do not delete its journal.
Background mode prevents an accidental close from the taskbar; administrators
can still stop it deliberately using `Stop.ps1` or Windows Task Manager.

## Separate companies on one Windows PC

Each company has its own print connection key, settings and job queue. Run one
agent installation per company. A profile identifies that installation on the PC;
the **connection key determines which company's jobs it receives**. The API URL
stays the same. Kitchen printer keys belong to their company, so both companies
can have a `kot` printer without mixing their jobs.

1. Keep separate permanent program folders, for example
   `C:\Tavomint\Food\print-agent` and `C:\Tavomint\Juice\print-agent`.
   Run `Setup.ps1` in each folder.
2. Select the correct company in Tavomint, create its connection key in printer
   settings and paste it into that installation's `.env`. Configure that
   company's KOT, bill and additional kitchen printer IPs there.
3. For **new installations**, add a unique stable profile and its own absolute
   local state path in each `.env`:

   Food company:

   ```dotenv
   PRINT_AGENT_PROFILE=food
   PRINT_AGENT_STATE_DIR=C:\TavomintState\Food
   ```

   Juice company:

   ```dotenv
   PRINT_AGENT_PROFILE=juice
   PRINT_AGENT_STATE_DIR=C:\TavomintState\Juice
   ```

   Profiles start with a lowercase letter, contain lowercase letters, numbers
   or hyphens, and are at most 32 characters. Named profiles require different
   state folders. Use full paths: `.env` does not expand `%LOCALAPPDATA%` or other
   variables. Keep state on the PC's local disk, outside shared or cloud-synced
   folders. After editing, save and close Notepad so Setup can restrict access
   to the configured state directory. If you change the state path after setup,
   rerun Setup before starting.

4. Run `Start.ps1`, then `Install-Startup.ps1` **from each company's folder**.
   The entries `TavomintPrintAgent-food` and `TavomintPrintAgent-juice` start
   independently after Windows sign-in, without taskbar windows. Confirm the
   corresponding service is connected in each company and check a test ticket
   at each physical printer.
5. Run `Status.ps1 -Logs`, `Stop.ps1` or `Remove-Startup.ps1` from the relevant
   folder. They affect only that profile. Removing startup does not stop a
   running agent. Assign separate physical printers to the agents; one active
   agent must own each printer to prevent overlapping transmissions.

**For an existing working restaurant agent, leave its profile unset and keep
its current state folder.** Its `TavomintPrintAgent` startup entry remains
compatible. Give only the additional company's installation a new named
profile and new state folder. Do not rename an established profile, change its
state path, or copy its journal into another company. Its journal preserves
pending acknowledgements and protection against duplicate printing. An agent
refuses a state folder already bound to another profile, and startup
installation refuses to overwrite the same profile from another program folder.

## Separate KOT printers for multiple kitchens

One Windows PC can send tickets to the food, juice and fast-food printers. Each
menu item belongs to one kitchen. A mixed order produces a separate KOT for each
assigned kitchen, containing only that kitchen's dishes. The customer bill still
contains every ordered item and goes to the billing printer.

1. Deploy the matching backend/frontend and apply migration **017** before using
   multiple kitchens. Update this print-agent folder on the restaurant PC while
   the agent is stopped. Preserve the existing private `.env` and journal folder.
2. In **Settings → Kitchens & KOT routing**, rename the existing **Main kitchen** to **Food kitchen** if that
   is its purpose. It keeps printer key `kot` and uses `KOT_PRINTER_HOST`.
   Create **Juice kitchen** with key `juice` and **Fast food kitchen** with key
   `fast_food`. The printer key is a permanent identifier; renaming a kitchen
   does not change its key.
3. Edit `.env` and add the other printers as a **single line of JSON**:

   ```dotenv
   KOT_PRINTER_HOST=192.168.1.15
   KOT_PRINTER_PORT=9100
   BILL_PRINTER_HOST=192.168.1.135
   BILL_PRINTER_PORT=9100
   KITCHEN_PRINTERS={"juice":{"host":"192.168.1.20","port":9100},"fast_food":{"host":"192.168.1.21","port":9100}}
   ```

   **The `.20` and `.21` addresses are examples.** Replace them with the actual
   juice and fast-food printer addresses. Do not copy the same IP to different
   kitchens unless they deliberately share a physical printer. Printer hosts
   must be private LAN IPv4 addresses; `port` is an optional number, defaulting
   to 9100. Up to 20 additional kitchen mappings are supported. Keys use a
   lowercase letter followed by lowercase letters, numbers, `_` or `-`, up to
   40 characters. `kot` and `receipt` are reserved and cannot appear in this map.

4. Restart the print agent. Its startup message lists each configured key and
   local destination. Tavomint receives only these keys, never the printer IPs.
   Confirm every desired kitchen key appears under the connected print service.
5. In **Menu → Edit item → Kitchen**, assign each menu item to its preparation kitchen: for example, orange juice
   to Juice kitchen, biriyani to Food kitchen and a burger to Fast food kitchen.
   Existing items remain in Main/Food kitchen until reassigned. Assignments
   apply to future KOTs; previously sent tickets and removal notices keep the
   original kitchen.
6. Enable **Automatically print every new KOT** in Settings and save. Send a
   small mixed test order and check the three physical tickets. A new KOT
   is queued only for kitchens that have items in that send.

If a kitchen key is not configured on an online agent, that kitchen's jobs stay
queued. They are **never redirected to the default kitchen or bill printer**.
Older agents only claim `kot` and `receipt` jobs, so updating just the website is
not enough to print other kitchens. Keep the existing agent state when upgrading
so pending acknowledgements and duplicate-output protection are preserved.

When adding or removing kitchen mappings, stop the agent, update `.env`, then
restart. Do not remove a mapping while that kitchen still has pending tickets.
Keep one active agent responsible for each physical printer; do not duplicate
the same keys across multiple restaurant PCs.

## Paper, text and logos

Tavomint's KOT/receipt settings control restaurant name, optional logo, font sizes and displayed details. The server creates the print document; Chromium renders it at the printer's resolution so Unicode text and embedded logos do not depend on a printer character encoding. This service supports Epson TM-T82X-compatible ESC/POS LAN printing on TCP 9100, with **576 printable dots for 80 mm paper** or **420 dots for 58 mm paper**. Paper width comes from each document's print settings. Use 80 mm for your current rolls.

The service sends the receipt directly to the printer, so the browser's A4 print settings and Windows printer driver do not affect these remote jobs. Browser “Print on this device” remains a separate manual option. It must still have the correct thermal printer driver and paper settings.

## Job safety and what “Sent” means

- Jobs are claimed one at a time. The agent renders the document, obtains permission to start, and flushes a local journal to disk **before** sending any bytes to a printer.
- “Sent” means the network transmission completed. It does **not** prove paper came out, that the roll was present, or that the cutter worked. Check the physical output, especially during setup.
- A refused connection before any bytes were sent is **Failed**. A disconnect after transmission starts, or a crash during transmission, is **Uncertain**. Uncertain jobs are never automatically printed again. Check the paper first, then request a deliberate reprint in Tavomint if needed; a reprint can produce a duplicate.
- A lost cloud acknowledgement is retried without resending the document. After restart, outcomes are recovered from the journal. The service stops rather than guessing if a duplicate job ID, invalid key or lease conflict is found.
- Keep the state directory (`%LOCALAPPDATA%\Tavomint\PrintAgent` by default). Do not delete it to clear an error: it records which jobs might already have printed. Do not use a network share or OneDrive-synced folder for state. For PC replacement, stop the old agent, revoke its key, review pending/uncertain jobs, then create a new key on the new PC.
- Only one instance can use a local state directory. After an unclean crash, wait at least **60 seconds** before restarting so its lock can expire. Keep one active service key/PC for these printers; do not clone its `.env` or state directory onto another PC.

## Troubleshooting

| Symptom                               | Check                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No jobs print                         | PC is awake and signed in; run `Status.ps1 -Logs`; check internet, service key and backend URL ending in `/api/print-agent`.                           |
| Connection refused / failed           | Correct printer IP, printer power and LAN, port 9100 enabled. The PC and printers must be able to communicate; guest Wi-Fi often blocks local devices. |
| KOT goes to bill printer              | Correct the two `.env` IP assignments and restart the service.                                                                                         |
| One kitchen stays queued              | Match its printer key in Tavomint with `KITCHEN_PRINTERS`, install the updated agent, and restart. Confirm the key appears on the connected service.   |
| Kitchen receives the wrong dishes     | Check each menu item's kitchen assignment. Historical tickets keep the kitchen selected when they were sent.                                           |
| Printer key missing or incompatible   | Check the agent's kitchen mappings before an explicit retry. The agent never falls back to another printer for an unknown key.                         |
| Sent, but no paper                    | Check roll, cover/error lights and printer queue. Check for delayed output before requesting a reprint.                                                |
| Uncertain                             | Inspect the physical printer output first. Use the website's explicit reprint action only if needed.                                                   |
| Key/lease error                       | Stop extra service copies; check the key in settings. If revoked, create a new key and replace `.env`, then restart. Keep the journal.                 |
| Browser not installed                 | From this folder run `npm run install:browser`, then restart.                                                                                          |
| Printer still offline after IP change | Update `.env` and restart; reserve the new IP in the router.                                                                                           |

Setup restricts `.env` and the configured journal folder to your Windows user and SYSTEM. Do not commit `.env`, share the service key, expose port 9100 to the internet, or put the key in frontend environment variables. Rotate the key in Tavomint if it is exposed.

## Development and verification

```sh
npm ci
npm run install:browser
npm test
npm run test:render
```

Unit tests use simulated printer transports and cloud clients. The render test starts local Chromium, but **never prints** and never contacts production. The program only permits private LAN IPv4 printer addresses. The API must be HTTPS; development-only HTTP is permitted only for `localhost`/`127.0.0.1`/`::1` with `ALLOW_INSECURE_LOCAL_API=true`.

The background-agent tests use a separate temporary installation, test key and
fake local cloud. On Windows they also run the actual `Start.ps1` launcher, check
that its Node process has no main window and continues after the launcher exits,
and verify a second launch cannot start another worker. The Windows print agent
GitHub Actions workflow runs these tests and checks PowerShell syntax. No real
printer, service key or production records are used.

Profile tests run two isolated agents concurrently and verify that stopping one
leaves the other running. A mismatched state path cannot inspect or stop the
other profile. On Windows CI only, unique temporary startup entries are installed,
checked and removed; existing startup entries are untouched.

Windows launcher references: [CreateNoWindow](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.processstartinfo.createnowindow?view=netframework-4.8.1),
[user sign-in startup entries](https://learn.microsoft.com/en-us/windows/win32/setupapi/run-and-runonce-registry-keys).

The source uses bounded 48-row Epson raster strips, a 60-second send deadline, no scripts or external resources in render documents, and a 3-metre maximum receipt length. Keep Playwright/Chromium updated. Install the fonts required for any non-Latin menu text on the restaurant PC.

References: [Epson TM-T82X command list](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/tmt82x.html), [Epson raster graphics](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/gs_lparen_cl_fn112.html), [Epson graphics printing](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/gs_lparen_cl_fn50.html), [Playwright browser contexts](https://playwright.dev/docs/api/class-browser).
