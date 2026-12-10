// Spec section 09 — mandatory acceptance tests (plus the section 05 worked example).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setup, lead, quote, sellPackage, tmpFile } from './helpers.js';
import { addStaffedMinutes, computeP3Multiplier, elapsedStaffedMinutes, signHmacSha256, toUtcIso } from '../src/utils.js';
import { DEFAULT_SLA_CONFIG } from '../src/config.js';
import { classifyLeadDivision } from '../src/services/ingestion.js';
import { postCostDeltaFact } from '../src/services/finance.js';
import { scoreMetric } from '../src/services/kpis.js';

let env;
before(async () => { env = await setup({ bookingMode: 'standalone' }); });
after(async () => { await env.close(); });

const ledgerSum = async (bookingId) => env.db.get(
  'SELECT COALESCE(SUM(net_gbv_paise),0) AS gbv, COALESCE(SUM(recognised_revenue_paise),0) AS rev, COALESCE(SUM(c1_paise),0) AS c1, COALESCE(SUM(c2_paise),0) AS c2 FROM financial_facts WHERE booking_id = ?', [bookingId]);

describe('1. Duplicate webhook creates one lead / one payment', () => {
  test('same (provider, external_event_id) is processed once', async () => {
    const payload = JSON.stringify({ external_event_id: 'evt-dup-1', event_type: 'lead.created', data: lead({ phone: '9800000001', email: 'dup1@example.com' }) });
    const sig = signHmacSha256('whsec_test_portal', Buffer.from(payload));
    const r1 = await env.call(null, 'POST', '/webhooks/portal', payload, { 'X-Signature': sig });
    const r2 = await env.call(null, 'POST', '/webhooks/portal', payload, { 'X-Signature': sig });
    assert.equal(r1.status, 202);
    assert.equal(r1.body.processing.processed, 1);
    assert.equal(r2.body.duplicate, true);
    const n = await env.db.scalar("SELECT COUNT(1) AS n FROM leads WHERE provider = 'portal' AND external_event_id = 'evt-dup-1'");
    assert.equal(Number(n), 1);
  });
  test('bad signature is rejected', async () => {
    const payload = JSON.stringify({ external_event_id: 'evt-bad', event_type: 'lead.created', data: lead() });
    const r = await env.call(null, 'POST', '/webhooks/portal', payload, { 'X-Signature': 'deadbeef' });
    assert.equal(r.status, 401);
  });
  test('duplicate payment reference records one payment', async () => {
    const { booking } = await sellPackage(env.call, 'exec1', { phone: '9800000002', email: 'dup2@example.com' });
    const body = { booking_id: booking.id, provider_reference: 'pay_dup_1', amount_paise: 1000000 };
    const p1 = await env.call('finance', 'POST', '/finance/payments', body);
    const p2 = await env.call('finance', 'POST', '/finance/payments', body);
    assert.equal(p1.body.duplicate, false);
    assert.equal(p2.body.duplicate, true);
    assert.equal(Number(await env.db.scalar("SELECT COUNT(1) AS n FROM payments WHERE provider_reference = 'pay_dup_1'")), 1);
  });
});

describe('2. Same customer with new dates creates a new opportunity', () => {
  test('compatible requirement matches, new dates do not', async () => {
    const base = lead({ phone: '9800000003', email: 'same@example.com' });
    const a = await env.call('headAssisted', 'POST', '/leads', base);
    const b = await env.call('headAssisted', 'POST', '/leads', base);
    const c = await env.call('headAssisted', 'POST', '/leads', { ...base, travel_start_date: '2027-05-01', travel_end_date: '2027-05-04' });
    assert.equal(b.body.matched_existing_opportunity, true);
    assert.equal(b.body.opportunity_id, a.body.opportunity_id);
    assert.equal(c.body.matched_existing_opportunity, false);
    assert.notEqual(c.body.opportunity_id, a.body.opportunity_id);
    assert.equal(c.body.customer_id, a.body.customer_id, 'same customer master record');
  });
});

describe('3. Concurrent assignment gives exactly one owner', () => {
  test('two simultaneous assignments: one succeeds, one gets 409', async () => {
    const l = await env.call('headAssisted', 'POST', '/leads', { ...lead({ phone: '9800000004', email: 'conc@example.com' }), auto_assign: false });
    const id = l.body.opportunity_id;
    const v = l.body.opportunity.version;
    const [r1, r2] = await Promise.all([
      env.call('headAssisted', 'POST', `/leads/${id}/assign`, { new_owner_user_id: env.staff.exec1.id, expected_version: v, reason: 'race A' }),
      env.call('headAssisted', 'POST', `/leads/${id}/assign`, { new_owner_user_id: env.staff.exec2.id, expected_version: v, reason: 'race B' }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    const n = await env.db.scalar('SELECT COUNT(1) AS n FROM lead_assignments WHERE opportunity_id = ?', [id]);
    assert.equal(Number(n), 1);
  });
});

describe('4. Attribution precedence: four cases + Tribe/agent edge cases', () => {
  test('Tribe > B2B > group > assisted > self-service > review', async () => {
    const now = toUtcIso(new Date());
    const verified = 'acc-verified'; const pending = 'acc-pending'; const corp = 'acc-corp';
    await env.db.tx(async (t) => {
      for (const [id, type, st] of [[verified, 'B2B_AGENCY', 'verified'], [pending, 'B2B_AGENCY', 'pending'], [corp, 'CORPORATE', 'verified']]) {
        await t.insert('accounts', { id, name: id, account_type: type, verification_status: st, contract_tier: 'STANDARD', credit_limit_paise: 0, credit_days: 0, source_system: 'MIS', version: 1, created_at_utc: now });
      }
    });
    const c = (args) => env.db.tx((t) => classifyLeadDivision(t, { productCategory: 'PACKAGE', sourceChannel: 'WHATSAPP', ...args }));
    assert.equal((await c({ isTribe: true, accountId: verified })).conversionMethod, 'TRIBE', 'Tribe wins even for a verified agent');
    assert.equal((await c({ productCategory: 'TRIBE', sourceChannel: 'PORTAL_CHECKOUT' })).departmentCode, 'GROUPS_MICE_TRIBE', 'Tribe regardless of channel');
    assert.equal((await c({ accountId: verified })).departmentCode, 'B2B');
    assert.equal((await c({ accountId: verified, productCategory: 'CORPORATE' })).departmentCode, 'B2B', 'agent-originated corporate group stays B2B');
    assert.equal((await c({ accountId: pending })).departmentCode, 'REVIEW', 'unverified agent goes to review');
    assert.equal((await c({ accountId: corp })).conversionMethod, 'DIRECT_GROUP');
    assert.equal((await c({ productCategory: 'MICE' })).departmentCode, 'GROUPS_MICE_TRIBE');
    assert.equal((await c({ sourceChannel: 'WHATSAPP' })).departmentCode, 'ASSISTED');
    assert.equal((await c({ selfService: true })).departmentCode, 'ONLINE');
    assert.equal((await c({ sourceChannel: 'MYSTERY' })).departmentCode, 'REVIEW');
  });
  test('attribution freezes at confirmation and changes need a different approver', async () => {
    const { booking } = await sellPackage(env.call, 'exec1', { phone: '9800000005', email: 'attr@example.com' });
    await env.call('finance', 'POST', '/finance/payments', { booking_id: booking.id, provider_reference: 'pay_attr', amount_paise: booking.gross_amount_paise });
    const a = await env.db.get('SELECT * FROM attribution WHERE booking_id = ?', [booking.id]);
    assert.equal(Number(a.is_locked), 1);
    const req = await env.call('headAssisted', 'POST', `/attribution/${booking.id}/request-change`, { requested_department_code: 'ONLINE', requested_conversion_method: 'SELF_SERVICE', reason: 'customer self-booked' });
    assert.equal(req.status, 200);
    const self = await env.call('headAssisted', 'POST', `/attribution/${booking.id}/decide`, { approve: true, decision_notes: 'self approve' });
    assert.equal(self.status, 403, 'maker cannot approve own change');
    const ok = await env.call('finance', 'POST', `/attribution/${booking.id}/decide`, { approve: true, decision_notes: 'checked evidence' });
    assert.equal(ok.status, 200);
    const byDept = await env.db.all('SELECT department_code, SUM(c1_paise) AS c1 FROM financial_facts WHERE booking_id = ? GROUP BY department_code', [booking.id]);
    const m = Object.fromEntries(byDept.map((r) => [r.department_code, Number(r.c1)]));
    assert.equal(m.ASSISTED, 0, 'old owner fully reversed');
    assert.equal(m.ONLINE, 300000, 'new owner holds the contribution');
  });
});

describe('5. Split (mixed) order counts once', () => {
  test('parent not counted, children counted', async () => {
    const l = await env.call('headAssisted', 'POST', '/leads', lead({ phone: '9800000006', email: 'split@example.com' }));
    const q = await env.call('headAssisted', 'POST', `/opportunities/${l.body.opportunity_id}/quotes`, quote({ items: [{ product_code: 'MIX', product_name: 'Mixed', unit_rate_paise: 3000000, vendor_cost_paise: 2500000 }] }));
    const a = await env.call('headAssisted', 'POST', `/quotes/${q.body.id}/accept`, { split_children: [
      { department_code: 'ASSISTED', product_code: 'STAY', ex_tax_gbv_paise: 2000000, vendor_cost_paise: 1700000 },
      { department_code: 'GROUPS_MICE_TRIBE', product_code: 'TRIBE', product_category: 'TRIBE', ex_tax_gbv_paise: 1000000, vendor_cost_paise: 800000 },
    ] });
    assert.equal(a.status, 201);
    const [parent, ...children] = a.body.bookings;
    assert.equal(Number(parent.is_split_parent), 1);
    assert.equal(Number(await env.db.scalar('SELECT COUNT(1) AS n FROM financial_facts WHERE booking_id = ?', [parent.id])), 0);
    const total = Number(await env.db.scalar(`SELECT SUM(ff.net_gbv_paise) AS s FROM financial_facts ff WHERE ff.booking_id IN (${children.map(() => '?').join(',')})`, children.map((c) => c.id)));
    assert.equal(total, 3000000);
    const opp = await env.db.get('SELECT stage FROM opportunities WHERE id = ?', [l.body.opportunity_id]);
    assert.equal(opp.stage, 'WON');
    const wins = Number(await env.db.scalar("SELECT COUNT(1) AS n FROM stage_history WHERE opportunity_id = ? AND to_stage = 'WON'", [l.body.opportunity_id]));
    assert.equal(wins, 1, 'opportunity won exactly once');
  });
});

describe('6. Payment / refund / chargeback reconcile', () => {
  test('full lifecycle', async () => {
    const { booking } = await sellPackage(env.call, 'exec1', { phone: '9800000007', email: 'recon@example.com' });
    const part = await env.call('finance', 'POST', '/finance/payments', { booking_id: booking.id, provider_reference: 'p1', amount_paise: 500000 });
    assert.equal(part.body.payment.reconciliation_status, 'matched');
    let b = await env.db.get('SELECT * FROM bookings WHERE id = ?', [booking.id]);
    assert.equal(b.payment_status, 'partial');
    assert.equal(b.fulfilment_status, 'held', 'not confirmed on partial payment');
    await env.call('finance', 'POST', '/finance/payments', { booking_id: booking.id, provider_reference: 'p2', amount_paise: 1500000, gateway_fee_paise: 40000 });
    b = await env.db.get('SELECT * FROM bookings WHERE id = ?', [booking.id]);
    assert.equal(b.payment_status, 'paid');
    assert.equal(b.fulfilment_status, 'confirmed');
    const over = await env.call('finance', 'POST', '/finance/payments', { booking_id: booking.id, provider_reference: 'p3', amount_paise: 100 });
    assert.equal(over.body.payment.reconciliation_status, 'exception', 'overpayment flagged for Finance');
    const usd = await env.call('finance', 'POST', '/finance/payments', { booking_id: booking.id, provider_reference: 'p4', amount_paise: 100, currency: 'USD' });
    assert.equal(usd.body.payment.reconciliation_status, 'exception');
    const ex = await env.call('finance', 'GET', '/finance/exceptions');
    assert.ok(ex.body.payment_exceptions.some((p) => p.provider_reference === 'p3'));
    const res = await env.call('finance', 'POST', `/finance/exceptions/${over.body.payment.id}/resolve`, { resolution_note: 'refunded to customer', new_status: 'closed' });
    assert.equal(res.status, 200);
    const before = await ledgerSum(booking.id);
    await env.call('finance', 'POST', '/finance/refunds', { booking_id: booking.id, provider_reference: 'r1', amount_paise: 1000000, reason: 'partial cancellation' });
    const afterRefund = await ledgerSum(booking.id);
    assert.equal(Number(afterRefund.gbv), Number(before.gbv) - 1000000);
    b = await env.db.get('SELECT payment_status FROM bookings WHERE id = ?', [booking.id]);
    assert.equal(b.payment_status, 'part-refunded');
    await env.call('finance', 'POST', '/finance/chargebacks', { booking_id: booking.id, provider_reference: 'cb1', amount_paise: 1000000, reason: 'dispute' });
    const afterCb = await ledgerSum(booking.id);
    assert.equal(Number(afterCb.c1), 0, 'chargeback reverses remaining contribution');
    b = await env.db.get('SELECT payment_status, reconciliation_status FROM bookings WHERE id = ?', [booking.id]);
    assert.equal(b.payment_status, 'chargeback');
    assert.equal(b.reconciliation_status, 'exception');
  });
});

describe('7. Cancelled booking reverses eligible contribution', () => {
  test('reversal keeps owner and nets to zero; later refund does not double-reverse', async () => {
    const { booking, owner } = await sellPackage(env.call, 'exec1', { phone: '9800000008', email: 'cancel@example.com' });
    await env.call('finance', 'POST', '/finance/payments', { booking_id: booking.id, provider_reference: 'pc1', amount_paise: booking.gross_amount_paise });
    await env.call('ops', 'POST', `/bookings/${booking.id}/fulfil`);
    const elig = Number(await env.db.scalar('SELECT MAX(eligible_for_incentive) AS m FROM financial_facts WHERE booking_id = ?', [booking.id]));
    assert.equal(elig, 1);
    const c = await env.call('headAssisted', 'POST', `/bookings/${booking.id}/cancel`, { reason: 'customer cancelled' });
    assert.equal(c.status, 200);
    const sum = await ledgerSum(booking.id);
    assert.equal(Number(sum.gbv), 0); assert.equal(Number(sum.c1), 0);
    const rev = await env.db.get("SELECT * FROM financial_facts WHERE booking_id = ? AND fact_type = 'CANCELLATION_REVERSAL'", [booking.id]);
    assert.equal(rev.owner_user_id, owner, 'booking owner preserved through reversal');
    await env.call('finance', 'POST', '/finance/refunds', { booking_id: booking.id, provider_reference: 'rc1', amount_paise: booking.gross_amount_paise, reason: 'cancellation refund' });
    const after = await ledgerSum(booking.id);
    assert.equal(Number(after.c1), 0, 'no double reversal after cancellation');
  });
  test('financial history cannot be hard deleted', async () => {
    await assert.rejects(env.db.run('DELETE FROM financial_facts'), /forbidden/);
    await assert.rejects(env.db.run('DELETE FROM audit_logs'), /forbidden/);
  });
});

describe('8. Dashboard totals tie to the source ledger', () => {
  test('ALL dashboard equals SUM(financial_facts) excluding split parents', async () => {
    const d = await env.call('founder', 'GET', '/dashboards/ALL?range_preset=all');
    const l = await env.db.get('SELECT SUM(ff.net_gbv_paise) AS gbv, SUM(ff.c1_paise) AS c1, SUM(ff.recognised_revenue_paise) AS rev FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id WHERE b.is_split_parent = 0');
    assert.equal(d.body.tiles.net_gbv_paise, Number(l.gbv));
    assert.equal(d.body.tiles.contribution_c1_paise, Number(l.c1));
    assert.equal(d.body.tiles.recognised_revenue_paise, Number(l.rev));
    const parts = await Promise.all(['ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE'].map((x) => env.call('founder', 'GET', `/dashboards/${x}?range_preset=all`)));
    const sumDiv = parts.reduce((s, p) => s + p.body.tiles.net_gbv_paise, 0);
    const review = Number(await env.db.scalar("SELECT COALESCE(SUM(ff.net_gbv_paise),0) AS s FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id WHERE b.is_split_parent = 0 AND b.department_code = 'REVIEW'"));
    assert.equal(sumDiv + review, d.body.tiles.net_gbv_paise, 'divisions add up to the consolidated total');
  });
});

describe('9. No cross-division unauthorized access or exports', () => {
  test('row scoping and export rules', async () => {
    const l = await env.call('headAssisted', 'POST', '/leads', lead({ phone: '9800000009', email: 'scope@example.com' }));
    const id = l.body.opportunity_id;
    assert.equal((await env.call('execB2b', 'GET', `/leads/${id}`)).status, 404);
    assert.equal((await env.call('headB2b', 'GET', `/leads/${id}`)).status, 404);
    assert.equal((await env.call('headB2b', 'POST', `/leads/${id}/transition`, { to_stage: 'CONTACTED' })).status, 403);
    assert.equal((await env.call('headB2b', 'GET', '/dashboards/ASSISTED')).status, 403);
    assert.equal((await env.call('exec1', 'GET', '/dashboards/ALL')).status, 403);
    assert.equal((await env.call('exec1', 'GET', '/reports/export?division=ASSISTED')).status, 403);
    assert.equal((await env.call('headAssisted', 'GET', '/reports/export?division=B2B')).status, 403);
    assert.equal((await env.call('headAssisted', 'GET', '/reports/export?division=ASSISTED')).status, 200);
    assert.equal((await env.call('exec1', 'GET', '/incentives/export')).status, 403);
    assert.equal((await env.call('marketing', 'GET', '/incentives')).status, 403);
    assert.equal((await env.call('hr', 'GET', '/leads')).status, 403);
    assert.equal((await env.call('exec1', 'GET', '/admin/users')).status, 403);
    const mk = await env.call('marketing', 'GET', '/leads?limit=200');
    const row = mk.body.items.find((x) => x.id === id);
    assert.ok(row && row.primary_phone_e164.includes('****'), 'marketing sees masked phone');
    const ex = await env.call('exec2', 'GET', '/leads?limit=200');
    assert.ok(ex.body.items.every((x) => x.owner_user_id === env.staff.exec2.id), 'executive sees only own leads');
  });
});

describe('10. SLA observes working hours (IST)', () => {
  const cfg = DEFAULT_SLA_CONFIG.ASSISTED; // Mon-Sat 09:00-21:00
  test('lead at 20:58 IST Friday is due 09:03 IST Saturday', () => {
    const due = addStaffedMinutes(new Date('2026-12-04T15:28:00Z'), 5, cfg); // 20:58 IST Fri
    assert.equal(toUtcIso(due), '2026-12-05T03:33:00Z'); // 09:03 IST Sat
  });
  test('Saturday 20:59 lead skips Sunday', () => {
    const due = addStaffedMinutes(new Date('2026-12-05T15:29:00Z'), 5, cfg); // Sat 20:59 IST
    assert.equal(toUtcIso(due), '2026-12-07T03:34:00Z'); // Mon 09:04 IST
  });
  test('overnight elapsed counts only staffed minutes', () => {
    assert.equal(elapsedStaffedMinutes(new Date('2026-12-04T15:25:00Z'), new Date('2026-12-05T03:40:00Z'), cfg), 15);
  });
  test('holiday is not staffed', () => {
    const c = { ...cfg, holidays: ['2026-12-07'] };
    const due = addStaffedMinutes(new Date('2026-12-05T15:29:00Z'), 5, c);
    assert.equal(toUtcIso(due), '2026-12-08T03:34:00Z');
  });
  test('auto-ack does not stop the clock; a call does', async () => {
    const l = await env.call('headAssisted', 'POST', '/leads', lead({ phone: '9800000010', email: 'sla@example.com' }));
    const acts = await env.db.all('SELECT * FROM activities WHERE opportunity_id = ?', [l.body.opportunity_id]);
    assert.ok(acts.some((a) => a.activity_type === 'AUTO_ACK' && Number(a.counts_as_human_response) === 0));
    assert.equal(l.body.opportunity.first_human_response_at_utc, null);
    await env.call('headAssisted', 'POST', `/leads/${l.body.opportunity_id}/activities`, { activity_type: 'CALL', summary: 'spoke' });
    const o = await env.db.get('SELECT * FROM opportunities WHERE id = ?', [l.body.opportunity_id]);
    assert.ok(o.first_human_response_at_utc);
    assert.equal(o.stage, 'CONTACTED');
  });
});

describe('11-12. Scoring, month close reproducibility, P3 multiplier', () => {
  test('P3 multiplier exact at 60/80/100/120 and capped', () => {
    assert.equal(computeP3Multiplier(60), 0);
    assert.equal(computeP3Multiplier(70), 0.4);
    assert.equal(computeP3Multiplier(80), 0.8);
    assert.equal(computeP3Multiplier(100), 1);
    assert.equal(computeP3Multiplier(120), 1.2);
    assert.equal(computeP3Multiplier(150), 1.2);
    assert.equal(computeP3Multiplier(40), 0);
  });
  test('metric scoring: higher/lower is better, cap 120, zero rule', () => {
    assert.equal(scoreMetric({ actual: 50, target: 100, direction: 'HIGHER_IS_BETTER' }), 50);
    assert.equal(scoreMetric({ actual: 200, target: 100, direction: 'HIGHER_IS_BETTER' }), 120);
    assert.equal(scoreMetric({ actual: 500, target: 400, direction: 'LOWER_IS_BETTER' }), 80);
    assert.equal(scoreMetric({ actual: 0, target: 400, direction: 'LOWER_IS_BETTER' }), 120);
  });
  test('month close is reproducible and missing data is pending', async () => {
    const period = toUtcIso(new Date()).slice(0, 7);
    await env.call('finance', 'POST', '/targets', { period, department_code: 'ASSISTED', metric_code: 'BOOKINGS', target_value: 2, weight_pct: 50, effective_date: `${period}-01` });
    await env.call('finance', 'POST', '/targets', { period, department_code: 'ASSISTED', metric_code: 'SATISFACTION', target_value: 90, weight_pct: 50, effective_date: `${period}-01` });
    const body = { period, department_code: 'ASSISTED', user_id: env.staff.exec1.id, company_score: 100, cooperation_score: 100 };
    const a = await env.call('finance', 'POST', '/scorecards/close', body);
    const b = await env.call('finance', 'POST', '/scorecards/close', body);
    assert.equal(a.status, 201);
    assert.equal(a.body.final_score, b.body.final_score);
    assert.equal(a.body.p3_multiplier, b.body.p3_multiplier);
    assert.equal(b.body.version, a.body.version + 1, 're-close creates a new version, never overwrites');
    const sat = a.body.metrics_snapshot.find((m) => m.metric_code === 'SATISFACTION');
    assert.equal(sat.status, 'PENDING');
    assert.equal(sat.score, null);
    const withManual = await env.call('finance', 'POST', '/scorecards/close', { ...body, manual_actuals: { SATISFACTION: 99 } });
    assert.equal(withManual.body.metrics_snapshot.find((m) => m.metric_code === 'SATISFACTION').score, 110);
  });
  test('incentive approval chain Finance -> HR -> Founder -> export, with versioned adjustment', async () => {
    const period = toUtcIso(new Date()).slice(0, 7);
    const sc = await env.call('finance', 'POST', '/scorecards/close', { period, department_code: 'ASSISTED', user_id: env.staff.exec2.id, manual_actuals: { BOOKINGS: 2, SATISFACTION: 90 } });
    const id = sc.body.incentive_run.id;
    assert.equal(sc.body.incentive_run.computed_payout_paise, 1500000, 'score 100 -> 1.00 x ₹15,000');
    assert.equal((await env.call('hr', 'POST', `/incentives/${id}/approve`, { action: 'HR_PREPARE' })).status, 409, 'HR cannot skip Finance');
    assert.equal((await env.call('finance', 'POST', `/incentives/${id}/approve`, { action: 'FINANCE_VERIFY' })).status, 200);
    assert.equal((await env.call('hr', 'POST', `/incentives/${id}/approve`, { action: 'HR_PREPARE' })).status, 200);
    assert.equal((await env.call('hr', 'POST', `/incentives/${id}/approve`, { action: 'APPROVE' })).status, 403);
    assert.equal((await env.call('founder', 'POST', `/incentives/${id}/approve`, { action: 'APPROVE' })).status, 200);
    assert.equal((await env.call('hr', 'POST', `/incentives/${id}/approve`, { action: 'EXPORT' })).status, 200);
    const adj = await env.call('finance', 'POST', `/incentives/${id}/approve`, { action: 'ADJUST', delta_paise: -100000, reason: 'late cancellation' });
    assert.equal(adj.body.net_payable_paise, 1400000);
    assert.equal(adj.body.computed_payout_paise, 1500000, 'paid payroll never edited in place');
  });
});

describe('13. Audit trail and backup/restore', () => {
  test('audit rows exist for key actions; backup restores with integrity', async () => {
    const actions = (await env.db.all('SELECT DISTINCT action FROM audit_logs')).map((r) => r.action);
    for (const a of ['LEAD_CREATED', 'LEAD_ASSIGNED', 'QUOTE_ACCEPTED', 'PAYMENT_INGESTED', 'ATTRIBUTION_CHANGE_APPROVED', 'PERIOD_CLOSED']) assert.ok(actions.includes(a), a);
    const file = tmpFile('backup.db');
    const r = await env.db.backup(file);
    assert.equal(r.integrity, 'ok');
    const copy = new DatabaseSync(file, { readOnly: true });
    const n = Number(copy.prepare('SELECT COUNT(1) AS n FROM financial_facts').get().n);
    copy.close();
    assert.equal(n, Number(await env.db.scalar('SELECT COUNT(1) AS n FROM financial_facts')));
  });
});

describe('Spec section 05 worked example', () => {
  test('₹20,000 booking, ₹3,000 commission, ₹400 gateway, ₹200 variable -> C1 ₹2,400; ₹500 ads -> C2 ₹1,900; Assisted owns it', async () => {
    const { booking } = await sellPackage(env.call, 'exec1', { phone: '9800000011', email: 'example05@example.com', source_channel: 'GOOGLE_ADS', utm_source: 'google' });
    await env.call('finance', 'POST', '/finance/payments', { booking_id: booking.id, provider_reference: 'ex05', amount_paise: 2000000, gateway_fee_paise: 40000 });
    await env.call('finance', 'POST', '/finance/supplier-costs', { booking_id: booking.id, cost_type: 'VARIABLE_COST', amount_paise: 20000, accounting_period: '2026-12' });
    await env.call('finance', 'POST', '/finance/supplier-costs', { booking_id: booking.id, cost_type: 'VENDOR_PAYOUT', amount_paise: 1700000, accounting_period: '2026-12' });
    await env.db.tx((t) => postCostDeltaFact(t, { bookingId: booking.id, adDelta: 50000 }));
    const s = await ledgerSum(booking.id);
    assert.equal(Number(s.gbv), 2000000);
    assert.equal(Number(s.rev), 300000);
    assert.equal(Number(s.c1), 240000);
    assert.equal(Number(s.c2), 190000);
    const a = await env.db.get('SELECT department_code, acquisition_source FROM attribution WHERE booking_id = ?', [booking.id]);
    assert.equal(a.department_code, 'ASSISTED');
    assert.equal(a.acquisition_source, 'google', 'Google keeps acquisition reporting');
  });
});
