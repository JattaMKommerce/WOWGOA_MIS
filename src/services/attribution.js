import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { enqueueOutbox, recordAudit } from '../db/common.js';
import { REVENUE_DIVISIONS } from '../config.js';
import { istDateStr, istPeriod, newUuid, nowIso, num, parseUtc } from '../utils.js';

export async function requestAttributionChange(t, { bookingId, requestedDepartmentCode, requestedOwnerUserId, requestedConversionMethod, reason, actor, correlationId }) {
  if (!REVENUE_DIVISIONS.includes(requestedDepartmentCode)) throw unprocessable('Requested department must be a revenue division');
  const attr = await t.get('SELECT * FROM attribution WHERE booking_id = ?', [bookingId]);
  if (!attr) throw notFound('Attribution record not found for booking');
  if (attr.pending_change_json) throw conflict('An attribution change request is already pending approval');
  if (actor.role === 'SALES_HEAD' && ![attr.department_code, requestedDepartmentCode].includes(actor.departmentCode)) {
    throw forbidden('Sales Head can only request changes involving own division');
  }
  if (actor.role === 'EXECUTIVE' && attr.primary_owner_user_id !== actor.userId && requestedOwnerUserId !== actor.userId) {
    throw forbidden('Executive can only request changes on bookings they own or claim');
  }
  const now = nowIso();
  const pending = {
    requested_department_code: requestedDepartmentCode, requested_owner_user_id: requestedOwnerUserId || null,
    requested_conversion_method: requestedConversionMethod, reason, maker_user_id: actor.userId, maker_role: actor.role, requested_at_utc: now,
  };
  await t.run('UPDATE attribution SET pending_change_json = ?, updated_at_utc = ? WHERE id = ?', [JSON.stringify(pending), now, attr.id]);
  await recordAudit(t, {
    actorUserId: actor.userId, actorRole: actor.role, action: 'ATTRIBUTION_CHANGE_REQUESTED', entityType: 'attribution', entityId: attr.id,
    before: { department_code: attr.department_code, owner_user_id: attr.primary_owner_user_id }, after: pending, reason, correlationId,
  });
  return t.get('SELECT * FROM attribution WHERE id = ?', [attr.id]);
}

export async function decideAttributionChange(t, { bookingId, approve, decisionNotes, expectedVersion, actor, correlationId }) {
  if (!['FOUNDER', 'FINANCE', 'SALES_HEAD'].includes(actor.role)) throw forbidden('Only Founder, Finance, or Sales Head can decide attribution changes');
  const attr = await t.get('SELECT * FROM attribution WHERE booking_id = ?', [bookingId]);
  if (!attr) throw notFound('Attribution record not found');
  if (expectedVersion !== null && expectedVersion !== undefined && Number(attr.version) !== Number(expectedVersion)) throw conflict('Optimistic concurrency conflict on attribution record');
  if (!attr.pending_change_json) throw conflict('No pending attribution change request exists');
  const pending = JSON.parse(attr.pending_change_json);
  if (pending.maker_user_id === actor.userId && actor.role !== 'FOUNDER') throw forbidden('Maker cannot self-approve their own attribution change request');
  if (actor.role === 'SALES_HEAD' && ![attr.department_code, pending.requested_department_code].includes(actor.departmentCode)) {
    throw forbidden('Sales Head can only decide changes involving own division');
  }
  const now = nowIso();
  if (!approve) {
    await t.run('UPDATE attribution SET pending_change_json = NULL, version = version + 1, updated_at_utc = ? WHERE id = ?', [now, attr.id]);
    await recordAudit(t, { actorUserId: actor.userId, actorRole: actor.role, action: 'ATTRIBUTION_CHANGE_REJECTED', entityType: 'attribution', entityId: attr.id, before: pending, reason: decisionNotes, correlationId });
    return t.get('SELECT * FROM attribution WHERE id = ?', [attr.id]);
  }
  const newDept = pending.requested_department_code; const newOwner = pending.requested_owner_user_id; const newConv = pending.requested_conversion_method;
  const oldDept = attr.department_code; const oldOwner = attr.primary_owner_user_id;
  const r = await t.run(
    `UPDATE attribution SET department_code = ?, primary_owner_user_id = ?, conversion_method = ?, pending_change_json = NULL,
       version = version + 1, updated_at_utc = ? WHERE id = ? AND version = ?`,
    [newDept, newOwner, newConv, now, attr.id, attr.version],
  );
  if (r.changes !== 1) throw conflict('Concurrent attribution update');
  await t.run('UPDATE bookings SET department_code = ?, version = version + 1 WHERE id = ?', [newDept, bookingId]);

  if (oldDept !== newDept || oldOwner !== newOwner) {
    // Move the ledger with an immutable reversal (old owner) + adjustment (new owner); history is never edited.
    const tot = await t.get(
      `SELECT COALESCE(SUM(net_gbv_paise),0) AS gbv, COALESCE(SUM(recognised_revenue_paise),0) AS rev, COALESCE(SUM(c1_paise),0) AS c1,
              COALESCE(SUM(c2_paise),0) AS c2, COALESCE(MAX(eligible_for_incentive),0) AS elig FROM financial_facts WHERE booking_id = ?`, [bookingId]);
    const b = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
    const booked = parseUtc(b.booked_at_utc);
    for (const [sign, d, u] of [[-1, oldDept, oldOwner], [1, newDept, newOwner]]) {
      await t.insert('financial_facts', {
        id: newUuid(), booking_id: bookingId, department_code: d, owner_user_id: u, fact_type: 'ADJUSTMENT', margin_status: 'final',
        accounting_period: istPeriod(booked), booked_date_ist: istDateStr(booked), travel_date_ist: b.travel_start_date, cash_date_ist: null,
        net_gbv_paise: sign * num(tot.gbv), recognised_revenue_paise: sign * num(tot.rev), direct_cost_paise: 0, gateway_fee_paise: 0, discount_paise: 0,
        variable_cost_paise: 0, c1_paise: sign * num(tot.c1), allocated_ad_cost_paise: 0, c2_paise: sign * num(tot.c2), eligible_for_incentive: num(tot.elig),
        is_reversal: sign < 0 ? 1 : 0, note: `Attribution change approved: ${decisionNotes}`.slice(0, 250), created_at_utc: now,
      });
    }
  }
  await enqueueOutbox(t, { eventType: 'attribution.changed', aggregateType: 'booking', aggregateId: bookingId, payload: { booking_id: bookingId, old_department: oldDept, new_department: newDept, new_owner: newOwner }, correlationId });
  await recordAudit(t, {
    actorUserId: actor.userId, actorRole: actor.role, action: 'ATTRIBUTION_CHANGE_APPROVED', entityType: 'attribution', entityId: attr.id,
    before: { department_code: oldDept, owner_user_id: oldOwner }, after: { department_code: newDept, owner_user_id: newOwner, conversion_method: newConv, maker: pending.maker_user_id },
    reason: decisionNotes, correlationId,
  });
  return t.get('SELECT * FROM attribution WHERE id = ?', [attr.id]);
}
