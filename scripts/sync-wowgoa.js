// One-off wowgoa.in -> MIS sync (same code path as the scheduled job).
// Usage: npm run sync:wowgoa            (uses WOWGOA_SQLITE_PATH)
//        npm run sync:wowgoa -- <path-to-database.sqlite>
import { config } from '../src/config.js';
import { openDatabase, migrate } from '../src/db/index.js';
import { ensureReferenceData } from '../src/db/common.js';
import { runWowgoaSync, getSyncStatus } from '../src/integrations/wowgoa/sync.js';

if (process.argv[2]) config.wowgoa.sqlitePath = process.argv[2];
const db = await openDatabase(config);
await migrate(db);
await ensureReferenceData(db);
const res = await runWowgoaSync(db, { log: console.log });
const status = await getSyncStatus(db);
console.log(JSON.stringify({ result: res, imported: status.imported, errors: status.recent_errors.slice(0, 15).map((e) => `${e.entity} ${e.external_id}: ${e.error_message}`) }, null, 2));
await db.close();
