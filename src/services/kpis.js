import { TARGET_P3_PAISE } from '../config.js';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { enqueueOutbox, recordAudit } from '../db/common.js';
import { assertDivisionAccess, sanitizePii, scopeBookings, scopeOpportunities } from '../auth.js';
import { getSlaConfig } from './ingestion.js';
import {
  computeP3Multiplier, elapsedStaffedMinutes, istDateStr, istRangeToUtcBounds, newUuid, nowIso, num, parseUtc,
  periodDateBounds, periodUtcBounds, round, utcNow,
} from '../utils.js';

export function resolveDateWindow(preset = 'mtd', start, end) {
  if (start && end) return [start, end];
  const today = istDateStr(utcNow());
  const [y, m] = today.split('-').map(Number);
  switch (String(preset).toLowerCase()) {
    case 'today': return [today, today];
    case 'qtd': { const qm = Math.floor((m - 1) / 3) * 3 + 1; return [`${y}-${String(qm).padStart(2, '0')}-01`, today]; }
    case 'ytd': { const fy = m >= 4 ? y : y - 1; return [`${fy}-04-01`, today]; } // Indian financial year
    case 'all': return ['2020-01-01', '2099-12-31'];
    case 'mtd': default: return [`${today.slice(0, 7)}-01`, today];
  }
}

export async function queryDashboard(db, { principal, division = 'ALL', rangePreset = 'mtd', dateBasis = 'booked_date', startDateIst, endDateIst, channel, city, productCode, ownerUserId, accountId }) {
  const div = String(division).toUpperCase();
  assertDivisionAccess(principal, div);
  const [winStart, winEnd] = resolveDateWindow(rangePreset, startDateIst, endDateIst);
  const [utcStart, utcEnd] = istRangeToUtcBounds(winStart, winEnd);
  const basisCol = { booked_date: 'ff.booked_date_ist', travel_date: 'ff.travel_date_ist', cash_date: 'COALESCE(ff.cash_date_ist, ff.booked_date_ist)' }[dateBasis] || 'ff.booked_date_ist';

  const os = scopeOpportunities(principal, 'o');
  const bs = scopeBookings(principal, 'b');
  const oF = [os.sql]; const oP = [...os.params];
  const bF = ['b.is_split_parent = 0', bs.sql]; const bP = [...bs.params];
  if (div !== 'ALL') { oF.push('o.department_code = ?'); oP.push(div); bF.push('b.department_code = ?'); bP.push(div); }
  if (channel) { oF.push('o.acquisition_source = ?'); oP.push(channel); bF.push('EXISTS (SELECT 1 FROM attribution fa WHERE fa.booking_id = b.id AND fa.acquisition_source = ?)'); bP.push(channel); }
  if (city) { oF.push('o.city = ?'); oP.push(city); bF.push('b.city = ?'); bP.push(city); }
  if (productCode) { oF.push('o.product_code = ?'); oP.push(productCode); bF.push('b.product_code = ?'); bP.push(productCode); }
  if (ownerUserId) { oF.push('o.owner_user_id = ?'); oP.push(ownerUserId); bF.push('EXISTS (SELECT 1 FROM attribution fa WHERE fa.booking_id = b.id AND fa.primary_owner_user_id = ?)'); bP.push(ownerUserId); }
  if (accountId) { oF.push('o.account_id = ?'); oP.push(accountId); bF.push('b.account_id = ?'); bP.push(accountId); }
  const oW = oF.join(' AND '); const bW = bF.join(' AND ');

  const opp = await db.get(
    `SELECT COUNT(1) AS total_leads,
       SUM(CASE WHEN o.stage IN ('QUALIFIED','QUOTED','NEGOTIATION','PAYMENT_PENDING','WON') THEN 1 ELSE 0 END) AS qualified_opps,
       SUM(CASE WHEN o.stage = 'WON' THEN 1 ELSE 0 END) AS won_opps,
       COALESCE(SUM(CASE WHEN o.stage IN ('QUALIFIED','QUOTED','NEGOTIATION','PAYMENT_PENDING') THEN o.estimated_value_paise ELSE 0 END),0) AS pipeline_value_paise,
       COALESCE(SUM(CASE WHEN o.stage IN ('QUALIFIED','QUOTED','NEGOTIATION','PAYMENT_PENDING') THEN ROUND(o.estimated_contribution_paise * (o.score / 100.0)) ELSE 0 END),0) AS forecast_contribution_paise
     FROM opportunities o WHERE ${oW} AND o.created_at_utc >= ? AND o.created_at_utc < ?`, [...oP, utcStart, utcEnd]);
  const bk = await db.get(
    `SELECT SUM(CASE WHEN b.fulfilment_status IN ('confirmed','fulfilled') THEN 1 ELSE 0 END) AS confirmed_bookings,
       SUM(CASE WHEN b.fulfilment_status = 'fulfilled' THEN 1 ELSE 0 END) AS fulfilled_bookings,
       SUM(CASE WHEN b.fulfilment_status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_bookings,
       COALESCE(SUM(CASE WHEN b.fulfilment_status <> 'cancelled' THEN b.gross_amount_paise ELSE 0 END),0) AS contractual_gross_paise
     FROM bookings b WHERE ${bW} AND b.booked_at_utc >= ? AND b.booked_at_utc < ?`, [...bP, utcStart, utcEnd]);
  const ff = await db.get(
    `SELECT COALESCE(SUM(ff.net_gbv_paise),0) AS net_gbv_paise, COALESCE(SUM(ff.recognised_revenue_paise),0) AS recognised_revenue_paise,
       COALESCE(SUM(ff.c1_paise),0) AS c1_paise, COALESCE(SUM(ff.c2_paise),0) AS c2_paise, COALESCE(SUM(ff.allocated_ad_cost_paise),0) AS allocated_ad_paise,
       SUM(CASE WHEN ff.margin_status = 'provisional' THEN 1 ELSE 0 END) AS provisional_facts,
       SUM(CASE WHEN ff.margin_status = 'final' THEN 1 ELSE 0 END) AS final_facts
     FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id WHERE ${bW} AND ${basisCol} >= ? AND ${basisCol} <= ?`, [...bP, winStart, winEnd]);
  const receipts = num(await db.scalar(`SELECT COALESCE(SUM(p.amount_paise),0) AS s FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE ${bW} AND p.status = 'paid' AND p.cash_date_utc >= ? AND p.cash_date_utc < ?`, [...bP, utcStart, utcEnd]));
  const refunds = num(await db.scalar(`SELECT COALESCE(SUM(r.amount_paise),0) AS s FROM refunds r JOIN bookings b ON b.id = r.booking_id WHERE ${bW} AND r.status = 'completed' AND r.refunded_at_utc >= ? AND r.refunded_at_utc < ?`, [...bP, utcStart, utcEnd]));
  const chargebacks = num(await db.scalar(`SELECT COALESCE(SUM(cb.amount_paise),0) AS s FROM chargebacks cb JOIN bookings b ON b.id = cb.booking_id WHERE ${bW} AND cb.status <> 'won' AND cb.opened_at_utc >= ? AND cb.opened_at_utc < ?`, [...bP, utcStart, utcEnd]));
  // Receivables: contractual amount due (bookings in window) less receipts applied to those same bookings.
  const appliedToWindow = num(await db.scalar(
    `SELECT COALESCE(SUM(p.amount_paise),0) AS s FROM payments p JOIN bookings b ON b.id = p.booking_id
     WHERE ${bW} AND p.status = 'paid' AND b.fulfilment_status <> 'cancelled' AND b.booked_at_utc >= ? AND b.booked_at_utc < ?`, [...bP, utcStart, utcEnd]));
  const overhead = num(await db.scalar(
    `SELECT COALESCE(SUM(al.amount_paise),0) AS s FROM allocations al JOIN bookings b ON b.id = al.booking_id
     WHERE ${bW} AND al.allocation_type IN ('SALES_COST','OVERHEAD') AND b.booked_at_utc >= ? AND b.booked_at_utc < ?`, [...bP, utcStart, utcEnd]));
  const totalAdSpend = num(await db.scalar('SELECT COALESCE(SUM(amount_paise),0) AS s FROM ad_spend WHERE spend_date_ist >= ? AND spend_date_ist <= ?', [winStart, winEnd]));
  const lastSync = await db.get("SELECT source_name, status, finished_at_utc, started_at_utc FROM sync_runs WHERE source_name = 'wowgoa' ORDER BY started_at_utc DESC LIMIT 1");
  const lastAnySync = await db.scalar('SELECT MAX(COALESCE(finished_at_utc, started_at_utc)) AS m FROM sync_runs');

  const divisionBreakdown = await db.all(
    `SELECT ff.department_code, COUNT(DISTINCT ff.booking_id) AS bookings_count, COALESCE(SUM(ff.net_gbv_paise),0) AS net_gbv_paise,
       COALESCE(SUM(ff.recognised_revenue_paise),0) AS recognised_revenue_paise, COALESCE(SUM(ff.c1_paise),0) AS c1_paise, COALESCE(SUM(ff.c2_paise),0) AS c2_paise
     FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id WHERE ${bW} AND ${basisCol} >= ? AND ${basisCol} <= ?
     GROUP BY ff.department_code ORDER BY ff.department_code`, [...bP, winStart, winEnd]);
  const drill = await db.all(
    `SELECT b.id AS booking_id, b.external_booking_id, b.department_code, b.product_code, b.product_name, b.city, b.fulfilment_status,
       b.payment_status, b.reconciliation_status, b.booked_at_utc, b.travel_start_date, b.source_system,
       c.full_name AS customer_name, c.primary_phone_e164, c.primary_email,
       (SELECT COALESCE(SUM(x.net_gbv_paise),0) FROM financial_facts x WHERE x.booking_id = b.id) AS net_gbv_paise,
       (SELECT COALESCE(SUM(x.recognised_revenue_paise),0) FROM financial_facts x WHERE x.booking_id = b.id) AS recognised_revenue_paise,
       (SELECT COALESCE(SUM(x.c1_paise),0) FROM financial_facts x WHERE x.booking_id = b.id) AS c1_paise,
       (SELECT COALESCE(SUM(x.c2_paise),0) FROM financial_facts x WHERE x.booking_id = b.id) AS c2_paise
     FROM bookings b JOIN customers c ON c.id = b.customer_id
     WHERE ${bW} AND b.booked_at_utc >= ? AND b.booked_at_utc < ? ORDER BY b.booked_at_utc DESC LIMIT 200`, [...bP, utcStart, utcEnd]);

  const c2 = num(ff.c2_paise);
  return {
    division: div, range_preset: rangePreset, date_basis: dateBasis, window_ist: { start: winStart, end: winEnd },
    last_sync_at_utc: lastAnySync || null,
    wowgoa_sync: lastSync || null,
    tiles: {
      leads: num(opp.total_leads), qualified_opportunities: num(opp.qualified_opps), won_opportunities: num(opp.won_opps),
      confirmed_bookings: num(bk.confirmed_bookings), fulfilled_bookings: num(bk.fulfilled_bookings), cancellations: num(bk.cancelled_bookings),
      net_gbv_paise: num(ff.net_gbv_paise), recognised_revenue_paise: num(ff.recognised_revenue_paise),
      contribution_c1_paise: num(ff.c1_paise), contribution_c2_paise: c2,
      collected_cash_paise: receipts - refunds - chargebacks, receivables_paise: Math.max(0, num(bk.contractual_gross_paise) - appliedToWindow),
      refunds_paise: refunds, chargebacks_paise: chargebacks, operating_profit_paise: c2 - overhead,
      forecast_contribution_paise: num(opp.forecast_contribution_paise), pipeline_value_paise: num(opp.pipeline_value_paise),
      total_ad_spend_paise: totalAdSpend, unattributed_ad_spend_paise: Math.max(0, totalAdSpend - num(ff.allocated_ad_paise)),
      provisional_facts_count: num(ff.provisional_facts), final_facts_count: num(ff.final_facts),
    },
    division_breakdown: divisionBreakdown.map((r) => ({ ...r, bookings_count: num(r.bookings_count), net_gbv_paise: num(r.net_gbv_paise), recognised_revenue_paise: num(r.recognised_revenue_paise), c1_paise: num(r.c1_paise), c2_paise: num(r.c2_paise) })),
    drilldown: drill.map((r) => sanitizePii({ ...r, net_gbv_paise: num(r.net_gbv_paise), recognised_revenue_paise: num(r.recognised_revenue_paise), c1_paise: num(r.c1_paise), c2_paise: num(r.c2_paise) }, principal.role)),
  };
}

// ---------------------------------------------------------------------------
// Targets, measurement, month close, incentives (section 06)
// ---------------------------------------------------------------------------
export async function upsertTarget(t, { period, departmentCode, ownerUserId, metricCode, targetValue, weightPct, effectiveDate, actor, correlationId }) {
  if (!['FOUNDER', 'SALES_HEAD', 'FINANCE'].includes(actor.role)) throw forbidden('Only Founder, Sales Head, or Finance can configure targets');
  if (actor.role === 'SALES_HEAD' && actor.departmentCode !== departmentCode) throw forbidden('Sales Head can only set targets for own division');
  if (!/^\d{4}-\d{2}$/.test(period)) throw unprocessable('Period must be YYYY-MM');
  const md = await t.get('SELECT * FROM metric_definitions WHERE code = ?', [metricCode]);
  if (!md) throw notFound(`Metric definition '${metricCode}' not found`);
  const prev = num(await t.scalar(
    "SELECT COALESCE(MAX(version),0) AS v FROM targets WHERE period = ? AND department_code = ? AND COALESCE(owner_user_id,'') = COALESCE(?,'') AND metric_code = ?",
    [period, departmentCode, ownerUserId || null, metricCode]));
  if (prev > 0) {
    await t.run("UPDATE targets SET active = 0 WHERE period = ? AND department_code = ? AND COALESCE(owner_user_id,'') = COALESCE(?,'') AND metric_code = ?",
      [period, departmentCode, ownerUserId || null, metricCode]);
  }
  const id = newUuid();
  await t.insert('targets', {
    id, period, department_code: departmentCode, owner_user_id: ownerUserId || null, metric_code: metricCode, version: prev + 1,
    target_value: Number(targetValue), weight_pct: Number(weightPct), effective_date: effectiveDate, active: 1, created_by_user_id: actor.userId, created_at_utc: nowIso(),
  });
  await recordAudit(t, {
    actorUserId: actor.userId, actorRole: actor.role, action: 'TARGET_SET', entityType: 'target', entityId: id,
    after: { period, department_code: departmentCode, metric: metricCode, target_value: Number(targetValue), weight_pct: Number(weightPct), version: prev + 1 }, correlationId,
  });
  return t.get('SELECT * FROM targets WHERE id = ?', [id]);
}

/** Actual value & sample size from ledger/CRM. Returns {value: null} when not measurable -> PENDING (never auto 0 or 100). */
export async function measureMetric(t, { metricCode, period, departmentCode, userId }) {
  const [uS, uE] = periodUtcBounds(period);
  const [dS, dE] = periodDateBounds(period);
  const ffOwner = userId ? 'AND ff.owner_user_id = ?' : '';
  const oOwner = userId ? 'AND o.owner_user_id = ?' : '';
  const aOwner = userId ? 'AND a.primary_owner_user_id = ?' : '';
  const u = userId ? [userId] : [];

  switch (metricCode) {
    case 'CONTRIBUTION': {
      const r = await t.get(`SELECT COUNT(1) AS cnt, COALESCE(SUM(ff.c1_paise),0) AS val FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id
        WHERE ff.accounting_period = ? AND ff.department_code = ? AND ff.eligible_for_incentive = 1 AND b.is_split_parent = 0 ${ffOwner}`, [period, departmentCode, ...u]);
      return num(r.cnt) ? { value: round(num(r.val) / 100, 2), sample: num(r.cnt) } : { value: null, sample: 0 };
    }
    case 'BOOKINGS': {
      const n = num(await t.scalar(`SELECT COUNT(DISTINCT b.id) AS n FROM bookings b LEFT JOIN attribution a ON a.booking_id = b.id
        WHERE b.booked_at_utc >= ? AND b.booked_at_utc < ? AND b.department_code = ? AND b.is_split_parent = 0 AND b.fulfilment_status IN ('confirmed','fulfilled') ${aOwner}`,
      [uS, uE, departmentCode, ...u]));
      return { value: n, sample: n };
    }
    case 'CONVERSION': case 'PORTAL_CONVERSION': case 'PROPOSAL_CONVERSION': {
      const r = await t.get(`SELECT COUNT(1) AS total, SUM(CASE WHEN o.stage = 'WON' THEN 1 ELSE 0 END) AS won FROM opportunities o
        WHERE o.created_at_utc >= ? AND o.created_at_utc < ? AND o.department_code = ? AND o.stage NOT IN ('INVALID','DUPLICATE') ${oOwner}
        ${metricCode === 'PROPOSAL_CONVERSION' ? 'AND EXISTS (SELECT 1 FROM quotes q WHERE q.opportunity_id = o.id)' : ''}`, [uS, uE, departmentCode, ...u]);
      const total = num(r.total);
      return total ? { value: round((num(r.won) / total) * 100, 2), sample: total } : { value: null, sample: 0 };
    }
    case 'COMPLETED_GBV': case 'CONFIRMED_GBV': {
      const cond = metricCode === 'COMPLETED_GBV' ? "b.fulfilment_status = 'fulfilled'" : "b.fulfilment_status IN ('confirmed','fulfilled')";
      const r = await t.get(`SELECT COUNT(1) AS cnt, COALESCE(SUM(ff.net_gbv_paise),0) AS gbv FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id
        WHERE ff.accounting_period = ? AND ff.department_code = ? AND ${cond} AND b.is_split_parent = 0 ${ffOwner}`, [period, departmentCode, ...u]);
      return num(r.cnt) ? { value: round(num(r.gbv) / 100, 2), sample: num(r.cnt) } : { value: null, sample: 0 };
    }
    case 'CAC': {
      const spend = num(await t.scalar('SELECT COALESCE(SUM(amount_paise),0) AS s FROM ad_spend WHERE spend_date_ist >= ? AND spend_date_ist <= ?', [dS, dE]));
      const custs = num(await t.scalar(`SELECT COUNT(DISTINCT b.customer_id) AS n FROM bookings b WHERE b.booked_at_utc >= ? AND b.booked_at_utc < ?
        AND b.is_split_parent = 0 AND b.fulfilment_status IN ('confirmed','fulfilled')
        AND NOT EXISTS (SELECT 1 FROM bookings pb WHERE pb.customer_id = b.customer_id AND pb.booked_at_utc < ? AND pb.is_split_parent = 0)`, [uS, uE, uS]));
      return custs && spend ? { value: round(spend / 100 / custs, 2), sample: custs } : { value: null, sample: 0 };
    }
    case 'MARKETING_RETURN': {
      const spend = num(await t.scalar('SELECT COALESCE(SUM(amount_paise),0) AS s FROM ad_spend WHERE spend_date_ist >= ? AND spend_date_ist <= ?', [dS, dE]));
      const c1 = num(await t.scalar('SELECT COALESCE(SUM(c1_paise),0) AS s FROM financial_facts WHERE accounting_period = ? AND department_code = ?', [period, departmentCode]));
      return spend ? { value: round(c1 / spend, 2), sample: 1 } : { value: null, sample: 0 };
    }
    case 'TRIBE_OCCUPANCY': {
      const r = await t.get("SELECT COUNT(1) AS cnt, COALESCE(SUM(paid_confirmed_seats),0) AS paid, COALESCE(SUM(sellable_capacity),0) AS cap FROM departures WHERE departure_date >= ? AND departure_date <= ? AND status <> 'CANCELLED'", [dS, dE]);
      return num(r.cnt) && num(r.cap) ? { value: round((num(r.paid) / num(r.cap)) * 100, 2), sample: num(r.cnt) } : { value: null, sample: 0 };
    }
    case 'RESPONSE_SLA': {
      const opps = await t.all(`SELECT o.* FROM opportunities o WHERE o.created_at_utc >= ? AND o.created_at_utc < ? AND o.department_code = ? AND o.sla_paused = 0 ${oOwner}`, [uS, uE, departmentCode, ...u]);
      if (!opps.length) return { value: null, sample: 0 };
      const cfg = await getSlaConfig(t, departmentCode);
      const limit = Number(cfg.first_response_staffed_minutes ?? 5);
      let ok = 0;
      for (const o of opps) {
        if (o.first_human_response_at_utc && elapsedStaffedMinutes(parseUtc(o.created_at_utc), parseUtc(o.first_human_response_at_utc), cfg) <= limit) ok += 1;
      }
      return { value: round((ok / opps.length) * 100, 2), sample: opps.length };
    }
    case 'PIPELINE': {
      const r = await t.get(`SELECT COUNT(1) AS cnt, COALESCE(SUM(o.estimated_value_paise),0) AS v FROM opportunities o WHERE o.created_at_utc >= ? AND o.created_at_utc < ?
        AND o.department_code = ? AND o.stage IN ('QUALIFIED','QUOTED','NEGOTIATION','PAYMENT_PENDING','WON') ${oOwner}`, [uS, uE, departmentCode, ...u]);
      return num(r.cnt) ? { value: round(num(r.v) / 100, 2), sample: num(r.cnt) } : { value: null, sample: 0 };
    }
    case 'ACTIVATED_AGENTS': case 'PRODUCTIVE_AGENTS': case 'CORPORATE_ACCOUNTS': {
      const type = metricCode === 'CORPORATE_ACCOUNTS' ? 'CORPORATE' : 'B2B_AGENCY';
      const rows = await t.all(`SELECT b.account_id, COUNT(1) AS n,
          (SELECT COUNT(1) FROM bookings pb WHERE pb.account_id = b.account_id AND pb.booked_at_utc < ? AND pb.is_split_parent = 0 AND pb.fulfilment_status IN ('confirmed','fulfilled')) AS prior
        FROM bookings b JOIN accounts acc ON acc.id = b.account_id
        WHERE acc.account_type = ? AND b.booked_at_utc >= ? AND b.booked_at_utc < ? AND b.is_split_parent = 0 AND b.fulfilment_status IN ('confirmed','fulfilled')
        GROUP BY b.account_id`, [uS, type, uS, uE]);
      let v;
      if (metricCode === 'ACTIVATED_AGENTS') v = rows.filter((r) => num(r.prior) === 0).length;
      else if (metricCode === 'PRODUCTIVE_AGENTS') v = rows.filter((r) => num(r.n) >= 2).length;
      else v = rows.length;
      return { value: v, sample: Math.max(1, rows.length) };
    }
    case 'COLLECTION': {
      const r = await t.get(`SELECT COALESCE(SUM(b.gross_amount_paise),0) AS due,
          COALESCE(SUM((SELECT COALESCE(SUM(p.amount_paise),0) FROM payments p WHERE p.booking_id = b.id AND p.status = 'paid')),0) AS got, COUNT(1) AS cnt
        FROM bookings b WHERE b.booked_at_utc >= ? AND b.booked_at_utc < ? AND b.department_code = ? AND b.is_split_parent = 0 AND b.fulfilment_status <> 'cancelled'`, [uS, uE, departmentCode]);
      return num(r.due) ? { value: round(Math.min(100, (num(r.got) / num(r.due)) * 100), 2), sample: num(r.cnt) } : { value: null, sample: 0 };
    }
    case 'REPEAT_RECOVERY': case 'REPEATS': {
      const r = await t.get(`SELECT COUNT(1) AS cnt, SUM(CASE WHEN EXISTS (SELECT 1 FROM bookings pb WHERE pb.customer_id = b.customer_id AND pb.booked_at_utc < b.booked_at_utc AND pb.is_split_parent = 0) THEN 1 ELSE 0 END) AS rep
        FROM bookings b WHERE b.booked_at_utc >= ? AND b.booked_at_utc < ? AND b.department_code = ? AND b.is_split_parent = 0 AND b.fulfilment_status IN ('confirmed','fulfilled')`, [uS, uE, departmentCode]);
      return num(r.cnt) ? { value: round((num(r.rep) / num(r.cnt)) * 100, 2), sample: num(r.cnt) } : { value: null, sample: 0 };
    }
    default:
      return { value: null, sample: 0 }; // e.g. CSAT: needs manual_actuals until a review feed is connected
  }
}

export function scoreMetric({ actual, target, direction, cap = 120, zeroRuleScore = 120 }) {
  let raw;
  if (direction === 'HIGHER_IS_BETTER') raw = target > 0 ? (actual / target) * 100 : 0;
  else raw = actual === 0 ? zeroRuleScore : (target / actual) * 100;
  return round(Math.min(raw, cap), 4);
}

export async function closeMonthScorecard(t, { period, departmentCode, userId, companyScore = 100, cooperationScore = 100, manualActuals, actor, correlationId }) {
  if (!['FOUNDER', 'FINANCE'].includes(actor.role)) throw forbidden('Month close restricted to Finance or Founder');
  const targets = await t.all(
    `SELECT t.*, m.name AS metric_name, m.unit, m.direction, m.min_sample_size, m.zero_rule_score, m.cap_score, m.data_source
     FROM targets t JOIN metric_definitions m ON m.code = t.metric_code
     WHERE t.period = ? AND t.department_code = ? AND t.active = 1 AND (t.owner_user_id = ? OR t.owner_user_id IS NULL)
     ORDER BY CASE WHEN t.owner_user_id IS NOT NULL THEN 0 ELSE 1 END, t.metric_code`, [period, departmentCode, userId || null]);
  const byMetric = new Map();
  for (const tg of targets) if (!byMetric.has(tg.metric_code)) byMetric.set(tg.metric_code, tg);
  if (!byMetric.size) throw notFound(`No active targets configured for ${departmentCode} in ${period}`);

  const manual = manualActuals || {};
  const snapshot = []; let weighted = 0; let measuredWeight = 0;
  for (const [code, tg] of byMetric) {
    let actual; let sample;
    if (Object.prototype.hasOwnProperty.call(manual, code)) { actual = Number(manual[code]); sample = Math.max(1, num(tg.min_sample_size)); }
    else ({ value: actual, sample } = await measureMetric(t, { metricCode: code, period, departmentCode, userId }));
    let status = 'PENDING'; let score = null;
    if (actual !== null && actual !== undefined && sample >= num(tg.min_sample_size)) {
      status = 'MEASURED';
      score = scoreMetric({ actual, target: num(tg.target_value), direction: tg.direction, cap: num(tg.cap_score), zeroRuleScore: num(tg.zero_rule_score) });
      weighted += score * num(tg.weight_pct);
      measuredWeight += num(tg.weight_pct);
    }
    snapshot.push({
      metric_code: code, metric_name: tg.metric_name, unit: tg.unit, direction: tg.direction, weight_pct: num(tg.weight_pct), target_value: num(tg.target_value),
      actual_value: actual ?? null, sample_size: sample, min_sample_size: num(tg.min_sample_size), status, score, source: Object.prototype.hasOwnProperty.call(manual, code) ? 'manual' : tg.data_source,
    });
  }
  const divScore = measuredWeight > 0 ? round(weighted / measuredWeight, 4) : 0;
  const finalScore = round(0.7 * divScore + 0.2 * Number(companyScore) + 0.1 * Number(cooperationScore), 4);
  const multiplier = computeP3Multiplier(finalScore);
  const prevVer = num(await t.scalar("SELECT COALESCE(MAX(version),0) AS v FROM scorecards WHERE period = ? AND department_code = ? AND COALESCE(user_id,'') = COALESCE(?,'')", [period, departmentCode, userId || null]));
  const id = newUuid(); const now = nowIso();
  await t.insert('scorecards', {
    id, period, department_code: departmentCode, user_id: userId || null, version: prevVer + 1, division_score: divScore, company_score: Number(companyScore),
    cooperation_score: Number(cooperationScore), final_score: finalScore, p3_multiplier: multiplier, metrics_snapshot_json: JSON.stringify(snapshot),
    status: 'CLOSED', closed_at_utc: now, closed_by_user_id: actor.userId,
  });
  let incentiveRun = null;
  if (userId) {
    const targetP3 = TARGET_P3_PAISE[departmentCode] || 1500000;
    const runId = newUuid();
    await t.insert('incentive_runs', {
      id: runId, scorecard_id: id, period, user_id: userId, department_code: departmentCode, target_p3_paise: targetP3, multiplier,
      computed_payout_paise: Math.round(targetP3 * multiplier), payroll_status: 'FINANCE_PENDING', created_at_utc: now,
    });
    incentiveRun = await t.get('SELECT * FROM incentive_runs WHERE id = ?', [runId]);
  }
  await enqueueOutbox(t, { eventType: 'period.closed', aggregateType: 'scorecard', aggregateId: id, payload: { period, department_code: departmentCode, user_id: userId || null, final_score: finalScore, multiplier }, correlationId });
  await recordAudit(t, { actorUserId: actor.userId, actorRole: actor.role, action: 'PERIOD_CLOSED', entityType: 'scorecard', entityId: id, after: { period, department_code: departmentCode, final_score: finalScore, p3_multiplier: multiplier }, correlationId });
  const sc = await t.get('SELECT * FROM scorecards WHERE id = ?', [id]);
  return { ...sc, metrics_snapshot: snapshot, incentive_run: incentiveRun };
}

export async function incentiveWithAdjustments(t, id) {
  const row = await t.get('SELECT * FROM incentive_runs WHERE id = ?', [id]);
  const adjs = await t.all('SELECT * FROM adjustments WHERE incentive_run_id = ? ORDER BY version', [id]);
  return { ...row, adjustments: adjs, net_payable_paise: num(row.computed_payout_paise) + adjs.reduce((s, a) => s + num(a.delta_paise), 0) };
}

export async function advanceIncentive(t, { incentiveRunId, action, deltaPaise = 0, reason, actor, correlationId }) {
  const run = await t.get('SELECT * FROM incentive_runs WHERE id = ?', [incentiveRunId]);
  if (!run) throw notFound('Incentive run not found');
  const now = nowIso();
  const act = String(action).toUpperCase();
  const st = run.payroll_status;
  switch (act) {
    case 'FINANCE_VERIFY':
      if (!['FINANCE', 'FOUNDER'].includes(actor.role)) throw forbidden('Only Finance or Founder can verify incentive run');
      if (!['FINANCE_PENDING', 'DISPUTED'].includes(st)) throw conflict(`Cannot verify from status ${st}`);
      await t.run("UPDATE incentive_runs SET payroll_status = 'FINANCE_VERIFIED' WHERE id = ?", [incentiveRunId]); break;
    case 'HR_PREPARE':
      if (!['HR', 'FOUNDER'].includes(actor.role)) throw forbidden('Only HR or Founder can prepare payroll');
      if (st !== 'FINANCE_VERIFIED') throw conflict('Finance verification required before HR preparation');
      await t.run("UPDATE incentive_runs SET payroll_status = 'HR_PREPARED' WHERE id = ?", [incentiveRunId]); break;
    case 'APPROVE':
      if (actor.role !== 'FOUNDER') throw forbidden('Management (Founder) approval required');
      if (st !== 'HR_PREPARED') throw conflict('HR preparation required before management approval');
      await t.run("UPDATE incentive_runs SET payroll_status = 'APPROVED', approved_by_user_id = ?, approved_at_utc = ? WHERE id = ?", [actor.userId, now, incentiveRunId]); break;
    case 'EXPORT':
      if (!['HR', 'FOUNDER'].includes(actor.role)) throw forbidden('Only HR or Founder can export payroll');
      if (st !== 'APPROVED') throw conflict('Incentive run must be APPROVED before payroll export');
      await t.run("UPDATE incentive_runs SET payroll_status = 'EXPORTED', exported_at_utc = ? WHERE id = ?", [now, incentiveRunId]); break;
    case 'DISPUTE':
      if (actor.userId !== run.user_id && !['FOUNDER', 'HR'].includes(actor.role)) throw forbidden('Only the incentive owner, HR, or Founder can raise a dispute');
      if (st === 'EXPORTED') throw conflict('Exported payroll cannot be disputed in place; post an ADJUST correction');
      await t.run("UPDATE incentive_runs SET payroll_status = 'DISPUTED', dispute_reason = ? WHERE id = ?", [reason || 'Employee disputed payout computation', incentiveRunId]); break;
    case 'ADJUST': {
      if (!['FINANCE', 'HR', 'FOUNDER'].includes(actor.role)) throw forbidden('Only Finance, HR, or Founder can post versioned adjustments');
      if (!reason) throw unprocessable('Adjustment reason is required');
      const prev = num(await t.scalar('SELECT COALESCE(MAX(version),0) AS v FROM adjustments WHERE incentive_run_id = ?', [incentiveRunId]));
      await t.insert('adjustments', { id: newUuid(), incentive_run_id: incentiveRunId, version: prev + 1, delta_paise: Number(deltaPaise), reason, actor_user_id: actor.userId, created_at_utc: now });
      break;
    }
    default: throw unprocessable(`Unsupported incentive action '${action}'`);
  }
  await recordAudit(t, { actorUserId: actor.userId, actorRole: actor.role, action: `INCENTIVE_${act}`, entityType: 'incentive_run', entityId: incentiveRunId, after: { action: act, delta_paise: Number(deltaPaise), reason: reason || null }, reason, correlationId });
  return incentiveWithAdjustments(t, incentiveRunId);
}
