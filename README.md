# WOWGOA Sales MIS & CRM Command Centre

One sales command centre for WOWGOA.in and WOWGOA Tribe, implementing the *Sales MIS & CRM Architecture – Developer Handover v1.0*. It runs on **Node.js** and is deployed to **Hostinger** next to wowgoa.in. It uses real data: it reads leads, bookings, payments, cancellations and B2B agents from the wowgoa.in database and never writes to it.

- **Four revenue divisions:** Online, Direct & Assisted, B2B & Channel, and Groups/MICE/Tribe. Each lead and booking has one owner, following the spec's precedence order: Tribe, then B2B agent, then group, then human-assisted, then self-service, then the review queue.
- **CRM:** routing and round-robin assignment, working-hours SLAs, a pipeline board, tasks, versioned quotes with approval rules, and an approval step whenever a sale's credit moves between people or divisions.
- **Append-only ledger:** amounts are stored as integer paise; Net GBV, revenue, C1 and C2 follow the spec; margins are marked provisional or final; cancellations, refunds and chargebacks are posted as reversals. The dashboards reconcile to the ledger.
- **Targets, KPI scorecards and P3 incentives:** the monthly close goes Finance → HR → Founder → payroll CSV, with corrections stored as new versions.
- **Role and row-level security:** 8 roles, PII masked for Marketing, a full audit trail, and signed webhooks.

## Run locally

```bash
npm install
cp .env.example .env          # then set DB_DRIVER=sqlite and a MIS_JWT_SECRET
npm run create-user -- --email you@wowgoa.in --name "Your Name" --role FOUNDER --dept ONLINE
npm start                      # http://localhost:8088
```

To load real data from a copy of the portal database:

```bash
npm run sync:wowgoa -- "E:/company/wow_goa/wow-goa/backend/database.sqlite"
```

## Commands

| Command | What it does |
|---|---|
| `npm start` | Start the web app, API and background jobs (sync, SLA alerts, outbox) |
| `npm test` | 34 tests: all section 09 acceptance tests, plus the wowgoa.in sync |
| `npm run create-user -- --email … --name … --role … --dept …` | Create a staff account (prints a one-time password) |
| `npm run sync:wowgoa` | Run the wowgoa.in import/sync once |
| `npm run check:db` | Self-check the configured database (SQLite or MySQL) |

## Layout

```
src/
  server.js            entry point: migrate, bootstrap Founder, start jobs
  app.js, routes.js    Express app and /api/v1/mis routes
  auth.js              passwords (scrypt), JWT, rate limits, row scoping, PII masking
  db/                  schema (SQLite + MySQL from one definition), migrations, audit/outbox helpers
  services/            ingestion & routing, quotes & bookings, finance, attribution, KPIs, workers, users
  integrations/wowgoa/ read-only portal reader + sync engine
public/                web UI (plain JavaScript, no build step)
integrations/wowgoa-php/MisNotifier.php   optional instant-update hook for wowgoa.in
test/                  acceptance + sync tests (node:test)
legacy-python/         previous Python prototype (reference only)
```

## Documentation

- [Deploying to Hostinger](docs/DEPLOY_HOSTINGER.md)
- [How wowgoa.in is connected](docs/WOWGOA_INTEGRATION.md)
- [Metric definitions and business rules](docs/BUSINESS_RULES.md)
