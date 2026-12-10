// wowgoa.in -> MIS sync: idempotence, incremental changes, attribution matching, package folding, split parents.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setup, tmpFile, lead } from './helpers.js';
import { WowgoaSqliteSource } from '../src/integrations/wowgoa/source.js';
import { runWowgoaSync } from '../src/integrations/wowgoa/sync.js';
import { config } from '../src/config.js';

let env; let portalFile; let portal;
const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

function makePortal() {
  portalFile = tmpFile('portal.sqlite');
  portal = new DatabaseSync(portalFile);
  portal.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, city TEXT, role TEXT, status TEXT, kyc_status TEXT, company_name TEXT,
      gst_number TEXT, credit_limit REAL, default_commission_rate REAL, approved_at TEXT, created_at TEXT, plain_password TEXT);
    CREATE TABLE leads (id TEXT PRIMARY KEY, name TEXT, phone TEXT, email TEXT, source TEXT, service TEXT, status TEXT, budget TEXT, notes TEXT, pax INTEGER, created_at TEXT, updated_at TEXT);
    CREATE TABLE bookings (id TEXT PRIMARY KEY, name TEXT, phone TEXT, email TEXT, item_name TEXT, type TEXT, package_type TEXT, total_amount REAL, customer_price REAL,
      amount_paid REAL, total_paid REAL, status TEXT, payment_status TEXT, payment_method TEXT, created_at TEXT, pickup_date TEXT, drop_date TEXT,
      booking_channel TEXT, b2b_partner_id TEXT, b2b_commission_amount REAL, parent_booking_id TEXT, wow_goa_platform_fee REAL, vendor_service_amount REAL,
      vendor_payout_status TEXT, vendor_payout_amount REAL, cancellation_status TEXT, cancellation_refund_amount REAL);
  `);
  portal.prepare('INSERT INTO users (id,name,email,phone,role,status,kyc_status,company_name,default_commission_rate,approved_at,created_at,plain_password) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('agent-1', 'Ravi', 'ravi@agency.in', '9812345678', 'b2b', 'active', 'verified', 'Konkan Trips', 12, now, now, 'secret-should-never-be-read');
  const L = portal.prepare('INSERT INTO leads (id,name,phone,email,source,service,status,budget,pax,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  L.run('L1', 'Meera Lead', '9876500001', null, 'Vehicle Rental', 'Mahindra Thar Rental Inquiry', 'New', '₹5,000', 2, now);
  L.run('L2', 'Old Lead', '9876500002', null, 'AI Planner', 'Hotel / Stay Inquiry', 'Booked', '', 2, '2026-09-01 10:00:00');
  const B = portal.prepare(`INSERT INTO bookings (id,name,phone,email,item_name,type,total_amount,customer_price,amount_paid,total_paid,status,payment_status,payment_method,
    created_at,pickup_date,drop_date,booking_channel,b2b_partner_id,parent_booking_id,wow_goa_platform_fee,vendor_service_amount) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  B.run('B1', 'Self Service', '9876511111', null, 'Swift', 'vehicle', 2610, 2610, 2610, 2610, 'Confirmed', 'Paid', 'UPI', now, '2027-01-02', '2027-01-04', 'D2C', null, null, 261, 2349);
  B.run('B2', 'Part Payer', '9876522222', null, 'Casa Baga', 'hotel', 10000, 0, 2500, 2500, 'Pending', 'Partial', 'Cash', now, '2027-01-05', '2027-01-07', 'D2C', null, null, 0, 0);
  B.run('B3', 'Agent Customer', '9876533333', null, 'Package', 'package', 20000, 20000, 20000, 20000, 'Confirmed', 'Paid', 'Wallet', now, '2027-01-10', '2027-01-13', 'B2B', 'agent-1', null, 2000, 18000);
  B.run('P1', 'Package Buyer', '9876544444', null, 'Goa 3N', 'package', 24999, 0, 24999, 24999, 'Confirmed', 'Paid', 'UPI', now, '2027-02-01', '2027-02-04', 'D2C', null, null, 0, 0);
  B.run('P1-c1', 'Package Buyer', '9876544444', null, 'Hotel part', 'hotel', 0, 0, 0, 0, 'Confirmed', 'Paid', 'Package Included', now, null, null, 'D2C', null, 'P1', 0, 0);
  B.run('S1', 'Split Buyer', '9876555555', null, 'Combo', null, 15000, 0, 0, 0, 'Confirmed', 'Pending', 'Cash', now, null, null, 'D2C', null, null, 0, 0);
  B.run('S1-a', 'Split Buyer', '9876555555', null, 'Bike', 'bike', 5000, 0, 5000, 5000, 'Confirmed', 'Paid', 'Cash', now, null, null, 'D2C', null, 'S1', 500, 0);
  B.run('S1-b', 'Split Buyer', '9876555555', null, 'Car', 'car', 10000, 0, 10000, 10000, 'Confirmed', 'Paid', 'Cash', now, null, null, 'D2C', null, 'S1', 1000, 0);
}

const sync = () => runWowgoaSync(env.db, { source: new WowgoaSqliteSource(portalFile).open() });
const bk = (id) => env.db.get('SELECT * FROM bookings WHERE external_booking_id = ?', [`WOWGOA-${id}`]);
const ledger = async (bookingId) => env.db.get('SELECT COALESCE(SUM(net_gbv_paise),0) AS gbv, COALESCE(SUM(recognised_revenue_paise),0) AS rev, COALESCE(SUM(c1_paise),0) AS c1 FROM financial_facts WHERE booking_id = ?', [bookingId]);

before(async () => {
  config.wowgoa.defaultCommissionPct = 10;
  config.wowgoa.historicalLeadHours = 24;
  env = await setup({ bookingMode: 'portal_sync' });
  makePortal();
});
after(async () => { portal.close(); await env.close(); });

describe('wowgoa.in sync', () => {
  test('first run imports agents, leads and bookings; second run changes nothing', async () => {
    const r1 = await sync();
    assert.equal(r1.status, 'SUCCESS', JSON.stringify(r1));
    assert.equal(r1.counts.agent.created, 1);
    assert.equal(r1.counts.lead.created, 2);
    assert.equal(r1.counts.booking.created, 7, 'B1,B2,B3,P1,S1 (split parent),S1-a,S1-b');
    assert.equal(r1.counts.booking.folded_into_parent, 1);
    const r2 = await sync();
    assert.equal(r2.counts.booking.unchanged, 7);
    assert.equal(r2.counts.lead.unchanged, 2);
    assert.equal(Number(await env.db.scalar('SELECT COUNT(1) AS n FROM payments')), 6);
  });

  test('portal passwords are never copied', async () => {
    const dump = JSON.stringify(await env.db.all('SELECT * FROM accounts')) + JSON.stringify(await env.db.all('SELECT * FROM partners'));
    assert.ok(!dump.includes('secret-should-never-be-read'));
  });

  test('agency revenue uses platform fee; never full collections', async () => {
    const b1 = await bk('B1');
    const l = await ledger(b1.id);
    assert.equal(Number(l.gbv), 261000);
    assert.equal(Number(l.rev), 26100);
    assert.equal(b1.fulfilment_status, 'confirmed');
    assert.equal(b1.payment_status, 'paid');
    assert.equal(b1.department_code, 'ONLINE');
    const b2 = await bk('B2');
    const f = await env.db.get("SELECT margin_status, note FROM financial_facts WHERE booking_id = ? AND fact_type = 'BOOKING_CONFIRMED'", [b2.id]);
    assert.equal(Number((await ledger(b2.id)).rev), 100000, '10% estimate when no fee data');
    assert.equal(f.margin_status, 'provisional');
    assert.match(f.note, /estimated/);
    assert.equal(b2.payment_status, 'partial');
  });

  test('verified agent booking goes to B2B with the agent account', async () => {
    const b3 = await bk('B3');
    assert.equal(b3.department_code, 'B2B');
    const acc = await env.db.get('SELECT name, verification_status FROM accounts WHERE id = ?', [b3.account_id]);
    assert.equal(acc.name, 'Konkan Trips');
    assert.equal(acc.verification_status, 'verified');
  });

  test('package components are folded; split parents never counted', async () => {
    const p1 = await bk('P1');
    assert.equal(Number(p1.is_split_parent), 0);
    assert.equal(Number(await env.db.scalar('SELECT COUNT(1) AS n FROM booking_items WHERE booking_id = ?', [p1.id])), 2);
    assert.equal(await bk('P1-c1'), undefined);
    const s1 = await bk('S1');
    assert.equal(Number(s1.is_split_parent), 1);
    assert.equal(Number((await ledger(s1.id)).gbv), 0);
    const kids = await env.db.all('SELECT id FROM bookings WHERE parent_booking_id = ?', [s1.id]);
    assert.equal(kids.length, 2);
    let gbv = 0; for (const k of kids) gbv += Number((await ledger(k.id)).gbv);
    assert.equal(gbv, 1500000);
  });

  test('leads: historical leads do not start an SLA clock; status maps to stage', async () => {
    const old = await env.db.get("SELECT * FROM opportunities WHERE source_ref = 'leads:L2'");
    assert.equal(old.stage, 'WON');
    assert.equal(Number(old.sla_paused), 1);
    const fresh = await env.db.get("SELECT * FROM opportunities WHERE source_ref = 'leads:L1'");
    assert.equal(fresh.department_code, 'ASSISTED');
    assert.equal(fresh.product_category, 'TRANSFER');
    assert.ok(fresh.owner_user_id, 'new lead auto-assigned');
    assert.equal(Number(fresh.budget_paise), 500000);
  });

  test('incremental: more payment, cancellation + refund, completion', async () => {
    portal.prepare("UPDATE bookings SET amount_paid = 10000, total_paid = 10000, payment_status = 'Paid', status = 'Confirmed' WHERE id = 'B2'").run();
    portal.prepare("UPDATE bookings SET status = 'Cancelled', cancellation_status = 'Cancelled', cancellation_refund_amount = 2000 WHERE id = 'B3'").run();
    portal.prepare("UPDATE bookings SET status = 'Completed' WHERE id = 'B1'").run();
    const r = await sync();
    assert.equal(r.counts.booking.updated, 3, JSON.stringify(r));
    const b2 = await bk('B2');
    assert.equal(b2.payment_status, 'paid');
    assert.equal(b2.fulfilment_status, 'confirmed');
    assert.equal(Number(await env.db.scalar('SELECT SUM(amount_paise) AS s FROM payments WHERE booking_id = ?', [b2.id])), 1000000);
    const b3 = await bk('B3');
    assert.equal(b3.fulfilment_status, 'cancelled');
    assert.equal(Number((await ledger(b3.id)).c1), 0, 'cancellation reversed, refund not double-counted');
    assert.equal(Number(await env.db.scalar('SELECT SUM(amount_paise) AS s FROM refunds WHERE booking_id = ?', [b3.id])), 200000);
    assert.equal((await bk('B1')).fulfilment_status, 'fulfilled');
    assert.equal((await sync()).counts.booking.unchanged, 7, 'stable again');
  });

  test('a booking by a customer worked by an executive is credited to Assisted', async () => {
    const l = await env.call('headAssisted', 'POST', '/leads', lead({ full_name: 'Worked Customer', phone: '9876566666', email: 'worked@example.com' }));
    const oppId = l.body.opportunity_id;
    await env.call('headAssisted', 'POST', `/leads/${oppId}/activities`, { activity_type: 'CALL', summary: 'pitched villa' });
    const q = await env.call('headAssisted', 'POST', `/opportunities/${oppId}/quotes`, { items: [{ product_code: 'X', product_name: 'Villa', unit_rate_paise: 3000000, vendor_cost_paise: 2600000 }], valid_until_utc: '2099-01-01T00:00:00Z' });
    const acc = await env.call('headAssisted', 'POST', `/quotes/${q.body.id}/accept`, {});
    assert.equal(acc.body.booking_mode, 'portal_sync');
    assert.equal(acc.body.bookings.length, 0, 'no MIS booking in portal mode (no double count)');
    portal.prepare(`INSERT INTO bookings (id,name,phone,item_name,type,total_amount,customer_price,amount_paid,total_paid,status,payment_status,payment_method,created_at,booking_channel,wow_goa_platform_fee)
      VALUES ('B9','Worked Customer','+91 98765 66666','Villa','hotel',30000,30000,30000,30000,'Confirmed','Paid','UPI',?, 'D2C', 3000)`).run(new Date(Date.now() + 60000).toISOString().slice(0, 19).replace('T', ' '));
    await sync();
    const b9 = await bk('B9');
    assert.equal(b9.department_code, 'ASSISTED');
    assert.equal(b9.opportunity_id, oppId);
    const attr = await env.db.get('SELECT * FROM attribution WHERE booking_id = ?', [b9.id]);
    assert.equal(attr.conversion_method, 'VERIFIED_ASSISTED');
    assert.equal(attr.primary_owner_user_id, l.body.opportunity.owner_user_id);
    assert.equal((await env.db.get('SELECT stage FROM opportunities WHERE id = ?', [oppId])).stage, 'WON');
  });

  test('signed "changed" ping from wowgoa.in triggers a sync; unsigned ping is rejected', async () => {
    config.webhookSecrets.wowgoa = 'whsec_test_wowgoa';
    config.wowgoa.sqlitePath = portalFile;
    portal.prepare("UPDATE bookings SET status = 'Completed' WHERE id = 'B2'").run();
    const body = JSON.stringify({ external_event_id: 'wg-ping-1', event_type: 'wowgoa.changed', data: { action: 'update_booking' } });
    const { signHmacSha256 } = await import('../src/utils.js');
    const bad = await env.call(null, 'POST', '/webhooks/wowgoa', body, { 'X-Signature': 'sha256=00' });
    assert.equal(bad.status, 401);
    const ok = await env.call(null, 'POST', '/webhooks/wowgoa', body, { 'X-Signature': `sha256=${signHmacSha256('whsec_test_wowgoa', Buffer.from(body))}` });
    assert.equal(ok.status, 202);
    assert.equal(ok.body.processing.processed, 1);
    assert.equal((await bk('B2')).fulfilment_status, 'fulfilled');
  });

  test('missing portal database fails cleanly and raises an alert', async () => {
    const r = await runWowgoaSync(env.db, { source: { agents() { throw new Error('disk gone'); }, close() {} } });
    assert.equal(r.status, 'FAILED');
    assert.ok(await env.db.get("SELECT 1 AS x FROM automation_alerts WHERE alert_type = 'SYNC_FAILURE' AND status = 'ACTIVE'"));
    await sync();
    assert.equal(await env.db.get("SELECT 1 AS x FROM automation_alerts WHERE alert_type = 'SYNC_FAILURE' AND status = 'ACTIVE'"), undefined, 'resolved after a good run');
  });
});
