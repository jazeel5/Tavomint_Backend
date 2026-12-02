# Tavomint Backend

Node.js, Express and PostgreSQL API for the Tavomint restaurant POS.

Frontend: [Tavomint_Frontend](https://github.com/jazeel5/Tavomint_Frontend).

For customizable 80 mm KOTs/receipts and printing from mobile data, see the
[deployment and printer setup guide](PRINTING.md). The Windows restaurant print
service is in [print-agent](print-agent/README.md). Apply migration 014 before
deploying this backend update; the service itself runs on the restaurant PC.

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
`GET /api/health` checks connectivity to the database.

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
