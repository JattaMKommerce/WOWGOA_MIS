# Deploying the MIS to Hostinger

The MIS runs as a **Node.js web app** on the same Hostinger account and server as wowgoa.in (`u605028047`, srv683), using its own new **MySQL** database.

## One-time setup

1. **Subdomain / website.** Create `mis.wowgoa.in` (or another name you choose) as a **Node.js** website in hPanel. Turn on SSL.
2. **Database.** Create a MySQL database and user, for example `u605028047_mis`, with a strong password. The app connects through `127.0.0.1`, not `srv683.hstgr.io`.
3. **Environment variables.** Set these under hPanel → the website → Node.js → Environment variables (see `.env.example` for the full list):
   ```
   NODE_ENV=production
   DB_DRIVER=mysql
   DB_HOST=127.0.0.1
   DB_NAME=u605028047_mis
   DB_USER=u605028047_mis
   DB_PASSWORD=<db password>
   MIS_JWT_SECRET=<random 48+ chars>
   MIS_BOOTSTRAP_ADMIN_EMAIL=<founder email>
   MIS_BOOKING_MODE=portal_sync
   WOWGOA_SYNC_ENABLED=true
   WOWGOA_SQLITE_PATH=/home/u605028047/domains/wowgoa.in/public_html/backend/database.sqlite
   ```
4. **Deploy.** Run `node scripts/build-deploy.js`, then upload the `deploy-build/` folder as a Node.js app with these settings:
   - Node **22.13 or newer**, or 24. The built-in SQLite reader needs 22.13+.
   - Framework: **Express**.
   - Entry file: `src/server.js`.
   - Install command: `npm install --omit=dev`.
5. **First start.** The app creates all tables and the reference data (departments, KPI dictionary). It then creates the Founder account from `MIS_BOOTSTRAP_ADMIN_EMAIL` and prints a **one-time password** in the app log. Sign in with it and set your own password.
6. **Verify.**
   - `https://mis.wowgoa.in/health` returns `{"status":"ok","db":"mysql"}`.
   - Admin → wowgoa.in sync shows a successful first import.
   - Optionally run `npm run check:db` in the app's terminal.

## Every release

1. Run `npm test`. It must report 34 passing.
2. Run `node scripts/build-deploy.js`, then upload `deploy-build/` to the same website.
3. Database changes apply automatically at start-up. New tables and columns are added; nothing is dropped.

## Backups and rollback

- **Database.** Hostinger keeps daily MySQL backups (hPanel → Databases → Backups). Admin → System → *Create backup* also writes a JSON snapshot to `MIS_BACKUP_DIR`.
- **Code rollback.** Redeploy the previous `deploy-build` folder. The schema only ever adds tables and columns, so older code keeps working.
- **Restore test (spec section 09).** Restore a Hostinger backup into a spare database, point a local copy of the app at it, run `npm run check:db`, and compare the dashboard totals.

## Security checklist before giving staff access

- `MIS_JWT_SECRET` is random and not shared. The database password exists only in hPanel.
- Every staff member has their own account (Admin → Staff accounts) and changes their one-time password at first sign-in.
- Leavers are disabled the same day. Untick "Active"; their access ends immediately.
- HTTPS is on for the subdomain.
