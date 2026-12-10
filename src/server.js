// Entry point. No top-level await: Hostinger's LiteSpeed runner loads this file with require()
// and expects listen() within a few seconds, so the server listens first and migrates afterwards.
// Several app processes may run at once on Hostinger: start-up and background jobs use database locks.
import fs from 'node:fs';
import { config, IS_PRODUCTION } from './config.js';
import { openDatabase, migrate } from './db/index.js';
import { ensureReferenceData } from './db/common.js';
import { createApp } from './app.js';
import { bootstrapAdmin } from './services/users.js';
import { runWowgoaSync } from './integrations/wowgoa/sync.js';
import { dispatchOutbox, processWebhookInbox, runAutomationSweep } from './services/workers.js';

const log = (...a) => console.log(new Date().toISOString(), ...a);

function every(db, minutes, name, fn) {
  if (!minutes || minutes <= 0) return null;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await db.withLock(`job_${name}`, 0, fn); } catch (e) { log(`${name} failed:`, e.message); } finally { busy = false; }
  };
  setTimeout(tick, 8000 + Math.floor(Math.random() * 4000));
  return setInterval(tick, minutes * 60000);
}

async function main() {
  if (!config.jwtSecret || config.jwtSecret.length < 32) {
    console.error('FATAL: MIS_JWT_SECRET must be set to a random string of at least 32 characters.');
    process.exit(1);
  }
  const db = await openDatabase(config);
  const readiness = { ready: false, error: null };
  const app = createApp(db, { readiness });
  const server = app.listen(config.port, config.host, () => log(`listening on port ${config.port} (starting up)`));

  try {
    await db.withLock('startup', 120, async () => {
      await migrate(db, log);
      await ensureReferenceData(db);
      await bootstrapAdmin(db, log);
    });
  } catch (e) {
    readiness.error = e;
    log('FATAL: start-up failed:', e.message);
    throw e;
  }
  readiness.ready = true;
  log(`WOWGOA Sales MIS ready (db=${db.dialect}, booking_mode=${config.bookingMode}, env=${IS_PRODUCTION ? 'production' : 'development'})`);

  const timers = [];
  if (config.wowgoa.enabled) {
    timers.push(every(db, config.wowgoa.intervalMinutes, 'wowgoa_sync', () => runWowgoaSync(db, { log })));
    // Near-instant: when the portal database file (or its WAL) changes, sync immediately.
    const files = [config.wowgoa.sqlitePath, `${config.wowgoa.sqlitePath}-wal`];
    const stamp = () => files.map((f) => { try { const s = fs.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } }).join('|');
    let last = stamp();
    let watching = false;
    timers.push(setInterval(async () => {
      if (watching) return;
      const now = stamp();
      if (now === last) return;
      watching = true;
      try { await runWowgoaSync(db, { log }); last = now; } catch (e) { log('change-triggered sync failed:', e.message); } finally { watching = false; }
    }, 15000));
  }
  timers.push(every(db, 1, 'outbox_worker', async () => { await processWebhookInbox(db); await dispatchOutbox(db); }));
  timers.push(every(db, config.automationIntervalMinutes, 'automation_sweep', () => runAutomationSweep(db)));

  const shutdown = async (sig) => {
    log(`${sig} received, shutting down`);
    timers.filter(Boolean).forEach(clearInterval);
    server.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((e) => {
  console.error('FATAL: MIS failed to start:', e);
  setTimeout(() => process.exit(1), 2000);
});
