import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { openDatabase, migrate } from '../src/db/index.js';
import { ensureReferenceData } from '../src/db/common.js';
import { createApp } from '../src/app.js';
import { createUser } from '../src/services/users.js';

config.jwtSecret = 'test-secret-test-secret-test-secret-0123456789';
config.rateLimitPerMin = 100000;
config.loginRateLimitPerMin = 100000;
config.webhookSecrets.portal = 'whsec_test_portal';
config.webhookSecrets.razorpay = 'whsec_test_razorpay';

export const PASSWORD = 'TestPassword123';

export function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgmis-'));
  return path.join(dir, name);
}

/** Fresh SQLite DB + running app + standard staff. */
export async function setup({ bookingMode = 'standalone' } = {}) {
  config.bookingMode = bookingMode;
  const file = tmpFile('mis.db');
  const db = await openDatabase({ dbDriver: 'sqlite', sqlitePath: file });
  await migrate(db);
  await ensureReferenceData(db);
  const staff = {};
  const mk = async (key, role, dept, skills = []) => {
    const r = await db.tx((t) => createUser(t, { email: `${key}@test.wowgoa.in`, fullName: key, departmentCode: dept, role, skills, password: PASSWORD, actor: null }));
    await db.run('UPDATE users SET must_change_password = 0 WHERE id = ?', [r.user.id]);
    staff[key] = r.user;
  };
  await mk('founder', 'FOUNDER', 'ONLINE');
  await mk('finance', 'FINANCE', 'FINANCE');
  await mk('hr', 'HR', 'HR');
  await mk('ops', 'OPERATIONS', 'OPERATIONS');
  await mk('marketing', 'MARKETING', 'MARKETING');
  await mk('headAssisted', 'SALES_HEAD', 'ASSISTED');
  await mk('exec1', 'EXECUTIVE', 'ASSISTED', ['PACKAGE']);
  await mk('exec2', 'EXECUTIVE', 'ASSISTED', ['STAY']);
  await mk('headB2b', 'SALES_HEAD', 'B2B');
  await mk('execB2b', 'EXECUTIVE', 'B2B');
  await mk('headGroups', 'SALES_HEAD', 'GROUPS_MICE_TRIBE');
  await mk('execGroups', 'EXECUTIVE', 'GROUPS_MICE_TRIBE', ['TRIBE']);

  const app = createApp(db, { log: { error: () => {} } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokens = {};

  async function call(who, method, p, body, headers = {}) {
    if (who && !tokens[who]) {
      const r = await fetch(`${base}/api/v1/mis/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${who}@test.wowgoa.in`, password: PASSWORD }) });
      tokens[who] = (await r.json()).access_token;
    }
    const res = await fetch(`${base}/api/v1/mis${p}`, {
      method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  async function close() { await new Promise((r) => server.close(r)); await db.close(); }
  return { db, staff, call, base, close, file };
}

export const lead = (over = {}) => ({
  full_name: 'Aditi Sharma', phone: '9820112233', email: 'aditi@example.com', product_code: 'GOA-LUX-3N', product_category: 'PACKAGE',
  requirement_summary: '3N North Goa villa', travel_start_date: '2027-02-10', travel_end_date: '2027-02-13', pax_count: 2, budget_paise: 2000000,
  source_channel: 'WHATSAPP', ...over,
});

export const quote = (over = {}) => ({
  items: [{ product_code: 'GOA-LUX-3N', product_name: '3N villa (agency)', unit_rate_paise: 2000000, vendor_cost_paise: 1700000 }],
  valid_until_utc: '2099-01-01T00:00:00Z', ...over,
});

/** Lead -> quote -> accept (standalone mode). Returns { opp, quote, booking }. */
export async function sellPackage(call, who = 'exec1', leadOver = {}, quoteOver = {}) {
  const l = await call('headAssisted', 'POST', '/leads', lead(leadOver));
  const oppId = l.body.opportunity_id;
  const owner = l.body.opportunity.owner_user_id;
  const q = await call('headAssisted', 'POST', `/opportunities/${oppId}/quotes`, quote(quoteOver));
  const a = await call('headAssisted', 'POST', `/quotes/${q.body.id}/accept`, {});
  void who;
  return { oppId, owner, quoteId: q.body.id, accept: a, booking: a.body.bookings ? a.body.bookings[0] : null };
}
