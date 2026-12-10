// Verifies the configured database (SQLite or MySQL) end to end without leaving data behind.
// Usage: npm run check:db
import { config } from '../src/config.js';
import { openDatabase, migrate } from '../src/db/index.js';
import { ensureReferenceData } from '../src/db/common.js';
import { newUuid, nowIso } from '../src/utils.js';

const db = await openDatabase(config);
const log = (...a) => console.log('•', ...a);
try {
  await migrate(db, log);
  await ensureReferenceData(db);
  log(`connected (${db.dialect}); schema ok`);
  log(`departments: ${await db.scalar('SELECT COUNT(1) AS n FROM departments')}, metrics: ${await db.scalar('SELECT COUNT(1) AS n FROM metric_definitions')}`);
  const sentinel = new Error('rollback-selfcheck');
  try {
    await db.tx(async (t) => {
      const id = newUuid();
      await t.insert('sync_runs', { id, source_name: 'selfcheck', status: 'RUNNING', records_synced: 0, error_count: 0, started_at_utc: nowIso() });
      await t.insertIgnore('sync_runs', { id, source_name: 'selfcheck', status: 'RUNNING', records_synced: 0, error_count: 0, started_at_utc: nowIso() });
      const n = Number(await t.scalar('SELECT COUNT(1) AS n FROM sync_runs WHERE id = ?', [id]));
      if (n !== 1) throw new Error(`insertIgnore produced ${n} rows`);
      const sum = await t.scalar('SELECT COALESCE(SUM(records_synced),0) + 0 AS s FROM sync_runs WHERE id = ?', [id]);
      if (typeof sum !== 'number') throw new Error(`numeric aggregate returned ${typeof sum}`);
      throw sentinel;
    });
  } catch (e) { if (e !== sentinel) throw e; }
  log('transactions, insert-ignore and numeric aggregates ok (test row rolled back)');
  const triggers = Number(db.dialect === 'mysql'
    ? await db.scalar("SELECT COUNT(1) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE 'prevent\\_%'")
    : await db.scalar("SELECT COUNT(1) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'prevent_%'"));
  log(triggers >= 6 ? `delete-guard triggers active (${triggers})`
    : `note: only ${triggers} delete-guard triggers (host may not allow triggers); the app itself never deletes financial history`);
  console.log('SELF-CHECK PASSED');
} catch (e) {
  console.error('SELF-CHECK FAILED:', e.message);
  process.exitCode = 1;
} finally {
  await db.close();
}
