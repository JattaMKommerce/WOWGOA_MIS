import { config, MAX_DISCOUNT_PCT_EXEC, MIN_MARGIN_BPS_NO_APPROVAL, VALID_STAGE_TRANSITIONS } from '../config.js';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { enqueueOutbox, recordAudit } from '../db/common.js';
import { classifyLeadDivision } from './ingestion.js';
import { istDateStr, istPeriod, newUuid, nowIso, parseUtc, toUtcIso, utcNow } from '../utils.js';

const actorId = (a) => (a && a.userId) || null;
const actorRole = (a) => (a && a.role) || 'SYSTEM';

export async function createQuoteVersion(t, {
  opportunityId, quoteId, availabilityStatus, items, discountPaise = 0, paymentMode = 'PREPAID', cancellationTerms, validUntilUtc, actor, correlationId,
}) {
  const opp = await t.get('SELECT * FROM opportunities WHERE id = ?', [opportunityId]);
  if (!opp) throw notFound('Opportunity not found');
  if (!items || !items.length) throw unprocessable('Quote must include at least one item');

  let subtotal = 0; let tax = 0; let cost = 0;
  for (const it of items) {
    subtotal += Number(it.quantity) * Number(it.unit_rate_paise);
    tax += Number(it.tax_paise || 0);
    cost += Number(it.quantity) * Number(it.vendor_cost_paise || 0);
  }
  const netExTax = Math.max(0, subtotal - Number(discountPaise));
  const total = netExTax + tax;
  const marginBps = netExTax > 0 ? Math.round(((netExTax - cost) / netExTax) * 10000) : 0;
  const discountPct = subtotal > 0 ? (Number(discountPaise) / subtotal) * 100 : 0;

  const reasons = [];
  if (marginBps < MIN_MARGIN_BPS_NO_APPROVAL) reasons.push(`Below-margin pricing (${(marginBps / 100).toFixed(2)}% < ${(MIN_MARGIN_BPS_NO_APPROVAL / 100).toFixed(2)}%)`);
  if (discountPct > MAX_DISCOUNT_PCT_EXEC) reasons.push(`Discount outside authority (${discountPct.toFixed(2)}% > ${MAX_DISCOUNT_PCT_EXEC.toFixed(2)}%)`);
  if (String(paymentMode).toUpperCase() === 'CREDIT') reasons.push('Credit payment terms requested');
  const requiresApproval = reasons.length ? 1 : 0;
  const now = nowIso();
  const status = requiresApproval ? 'APPROVAL_REQUIRED' : 'SENT';

  let newVer;
  if (quoteId) {
    const q = await t.get('SELECT * FROM quotes WHERE id = ? AND opportunity_id = ?', [quoteId, opportunityId]);
    if (!q) throw notFound('Quote not found for opportunity');
    if (q.status === 'ACCEPTED') throw conflict('Cannot revise an already accepted quote');
    newVer = Number(q.current_version) + 1;
    await t.run('UPDATE quotes SET current_version = ?, status = ?, version = version + 1 WHERE id = ?', [newVer, status, quoteId]);
  } else {
    quoteId = newUuid();
    newVer = 1;
    const ymd = now.slice(0, 10).replace(/-/g, '');
    await t.insert('quotes', {
      id: quoteId, opportunity_id: opportunityId, quote_number: `WG-Q-${ymd}-${quoteId.slice(0, 6).toUpperCase()}`, current_version: 1,
      status, version: 1, created_by_user_id: actorId(actor), created_at_utc: now,
    });
  }

  const qvId = newUuid();
  await t.insert('quote_versions', {
    id: qvId, quote_id: quoteId, version_number: newVer, availability_status: availabilityStatus, currency: 'INR', subtotal_paise: subtotal,
    discount_paise: Number(discountPaise), tax_paise: tax, total_paise: total, estimated_cost_paise: cost, margin_bps: marginBps,
    payment_mode: String(paymentMode).toUpperCase(), requires_approval: requiresApproval, approval_reason: reasons.join('; ') || null,
    cancellation_terms: cancellationTerms, valid_until_utc: toUtcIso(parseUtc(validUntilUtc)), is_immutable: 1, created_at_utc: now,
  });
  for (const it of items) {
    const qty = Number(it.quantity); const rate = Number(it.unit_rate_paise); const itTax = Number(it.tax_paise || 0);
    await t.insert('quote_items', {
      id: newUuid(), quote_version_id: qvId, product_code: it.product_code, product_name: it.product_name, vendor_code: it.vendor_code || null,
      accounting_model: String(it.accounting_model || 'AGENCY').toUpperCase(), quantity: qty, unit_rate_paise: rate, tax_paise: itTax,
      line_total_paise: qty * rate + itTax, vendor_cost_paise: Number(it.vendor_cost_paise || 0) * qty,
    });
  }
  if (['NEW', 'ASSIGNED', 'CONTACTED', 'QUALIFIED'].includes(opp.stage)) {
    await t.run("UPDATE opportunities SET stage = 'QUOTED', estimated_value_paise = ?, version = version + 1, updated_at_utc = ? WHERE id = ?", [netExTax, now, opportunityId]);
    await t.insert('stage_history', { id: newUuid(), opportunity_id: opportunityId, from_stage: opp.stage, to_stage: 'QUOTED', reason: 'Quote version created', actor_user_id: actorId(actor), changed_at_utc: now });
  } else {
    await t.run('UPDATE opportunities SET estimated_value_paise = ?, updated_at_utc = ? WHERE id = ?', [netExTax, now, opportunityId]);
  }
  await recordAudit(t, {
    actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'QUOTE_VERSION_CREATED', entityType: 'quote', entityId: quoteId,
    after: { version: newVer, total_paise: total, requires_approval: Boolean(requiresApproval) }, correlationId,
  });
  const q = await t.get('SELECT * FROM quotes WHERE id = ?', [quoteId]);
  q.latest_version = await t.get('SELECT * FROM quote_versions WHERE id = ?', [qvId]);
  return q;
}

export async function approveQuote(t, { quoteId, versionNumber, actor, correlationId }) {
  if (!['FOUNDER', 'SALES_HEAD'].includes(actor.role)) throw forbidden('Only Sales Head or Founder can approve restricted quotes');
  const q = await t.get('SELECT * FROM quotes WHERE id = ?', [quoteId]);
  if (!q) throw notFound('Quote not found');
  if (actor.role === 'SALES_HEAD') {
    const opp = await t.get('SELECT department_code FROM opportunities WHERE id = ?', [q.opportunity_id]);
    if (opp.department_code !== actor.departmentCode) throw forbidden('Sales Head can only approve quotes in own division');
  }
  const ver = versionNumber || q.current_version;
  const qv = await t.get('SELECT * FROM quote_versions WHERE quote_id = ? AND version_number = ?', [quoteId, ver]);
  if (!qv) throw notFound('Quote version not found');
  const now = nowIso();
  await t.run('UPDATE quote_versions SET approved_by_user_id = ?, approved_at_utc = ? WHERE id = ?', [actor.userId, now, qv.id]);
  await t.run("UPDATE quotes SET status = 'APPROVED', version = version + 1 WHERE id = ?", [quoteId]);
  await recordAudit(t, {
    actorUserId: actor.userId, actorRole: actor.role, action: 'QUOTE_APPROVED', entityType: 'quote_version', entityId: qv.id,
    after: { quote_id: quoteId, version_number: ver, approval_reason: qv.approval_reason }, correlationId,
  });
  return t.get('SELECT * FROM quotes WHERE id = ?', [quoteId]);
}

/**
 * Core booking writer shared by MIS quote acceptance (standalone mode) and the wowgoa.in sync.
 * A split parent never owns attribution or financial facts (never count parent + children).
 */
export async function createBookingWithFact(t, b) {
  const id = newUuid();
  const bookedAt = b.bookedAtIso || nowIso();
  await t.insert('bookings', {
    id, external_booking_id: b.externalBookingId, parent_booking_id: b.parentBookingId || null, is_split_parent: b.isSplitParent ? 1 : 0,
    opportunity_id: b.opportunityId || null, customer_id: b.customerId, account_id: b.accountId || null, quote_version_id: b.quoteVersionId || null,
    departure_id: b.departureId || null, department_code: b.departmentCode, city: b.city || 'Goa', product_code: b.productCode,
    product_name: b.productName || null, accounting_model: b.accountingModel || 'AGENCY',
    fulfilment_status: b.fulfilmentStatus || 'held', payment_status: b.paymentStatus || 'unpaid', reconciliation_status: 'pending', currency: 'INR',
    gross_amount_paise: b.grossAmountPaise, tax_amount_paise: b.taxAmountPaise || 0, ex_tax_gbv_paise: b.exTaxGbvPaise,
    booked_at_utc: bookedAt, travel_start_date: b.travelStartDate, travel_end_date: b.travelEndDate || b.travelStartDate, seat_count: b.seatCount || 1,
    payment_link_url: b.paymentLinkUrl || null, payment_method: b.paymentMethod || null, source_system: b.sourceSystem || 'MIS',
    source_status: b.sourceStatus || null, source_payment_status: b.sourcePaymentStatus || null, version: 1, created_at_utc: bookedAt,
  });
  for (const it of b.items || []) {
    await t.insert('booking_items', {
      id: newUuid(), booking_id: id, product_code: it.product_code, description: it.description || it.product_code, division_hint: it.division_hint || b.departmentCode,
      accounting_model: it.accounting_model || b.accountingModel || 'AGENCY', quantity: Number(it.quantity || 1), ex_tax_amount_paise: Number(it.ex_tax_amount_paise),
      tax_amount_paise: Number(it.tax_amount_paise || 0), recognised_revenue_paise: Number(it.recognised_revenue_paise ?? 0),
    });
  }
  if (!b.isSplitParent) {
    await t.insert('attribution', {
      id: newUuid(), booking_id: id, department_code: b.departmentCode, primary_owner_user_id: b.ownerUserId || null, assisting_team_json: '[]',
      acquisition_source: b.acquisitionSource || 'direct', conversion_method: b.conversionMethod || 'REVIEW', rule_version: 'v1.0', is_locked: 0, version: 1, updated_at_utc: bookedAt,
    });
    const booked = parseUtc(bookedAt);
    const rev = Number(b.recognisedRevenuePaise || 0);
    const c1 = rev - Number(b.directCostPaise || 0) - Number(b.gatewayFeePaise || 0) - Number(b.discountPaise || 0) - Number(b.variableCostPaise || 0);
    const c2 = c1 - Number(b.allocatedAdCostPaise || 0);
    await t.insert('financial_facts', {
      id: newUuid(), booking_id: id, department_code: b.departmentCode, owner_user_id: b.ownerUserId || null, fact_type: 'BOOKING_CONFIRMED',
      margin_status: b.marginStatus || 'provisional', accounting_period: istPeriod(booked), booked_date_ist: istDateStr(booked),
      travel_date_ist: b.travelStartDate, cash_date_ist: null, net_gbv_paise: b.exTaxGbvPaise, recognised_revenue_paise: rev,
      direct_cost_paise: Number(b.directCostPaise || 0), gateway_fee_paise: Number(b.gatewayFeePaise || 0), discount_paise: Number(b.discountPaise || 0),
      variable_cost_paise: Number(b.variableCostPaise || 0), c1_paise: c1, allocated_ad_cost_paise: Number(b.allocatedAdCostPaise || 0), c2_paise: c2,
      eligible_for_incentive: 0, is_reversal: 0, note: b.factNote || null, created_at_utc: bookedAt,
    });
  }
  return t.get('SELECT * FROM bookings WHERE id = ?', [id]);
}

export async function acceptQuote(t, { quoteId, versionNumber, externalBookingId, splitChildren, actor, correlationId, bookingMode = config.bookingMode }) {
  const q = await t.get('SELECT * FROM quotes WHERE id = ?', [quoteId]);
  if (!q) throw notFound('Quote not found');
  const ver = versionNumber || q.current_version;
  const qv = await t.get('SELECT * FROM quote_versions WHERE quote_id = ? AND version_number = ?', [quoteId, ver]);
  if (!qv) throw notFound('Quote version not found');
  if (q.status === 'ACCEPTED') throw conflict('Quote has already been accepted');
  if (Number(qv.requires_approval) && !qv.approved_by_user_id) throw conflict('Quote version requires management approval before acceptance');
  if (qv.availability_status !== 'CONFIRMED_AVAILABILITY') throw conflict('Cannot create portal booking from ESTIMATE; confirm inventory availability first');
  const nowDt = utcNow();
  const now = toUtcIso(nowDt);
  if (parseUtc(qv.valid_until_utc) < nowDt) throw conflict('Quote version has expired');

  const opp = await t.get('SELECT * FROM opportunities WHERE id = ?', [q.opportunity_id]);
  if (actor && actor.role === 'EXECUTIVE' && opp.owner_user_id !== actor.userId) throw forbidden('Executive can only accept quotes on own opportunities');
  await t.run("UPDATE quotes SET status = 'ACCEPTED', accepted_version_id = ?, version = version + 1 WHERE id = ?", [qv.id, quoteId]);

  // Portal-linked mode: the booking is created in wowgoa.in and arrives through the sync, where it is matched
  // back to this opportunity (verified human-assisted attribution). MIS does not create a second booking.
  if (bookingMode === 'portal_sync') {
    if (opp.stage !== 'PAYMENT_PENDING' && (VALID_STAGE_TRANSITIONS[opp.stage] || []).includes('PAYMENT_PENDING')) {
      await t.run("UPDATE opportunities SET stage = 'PAYMENT_PENDING', version = version + 1, updated_at_utc = ? WHERE id = ?", [now, opp.id]);
      await t.insert('stage_history', { id: newUuid(), opportunity_id: opp.id, from_stage: opp.stage, to_stage: 'PAYMENT_PENDING', reason: 'Quote accepted; awaiting wowgoa.in booking & payment', actor_user_id: actorId(actor), changed_at_utc: now });
    }
    await enqueueOutbox(t, { eventType: 'quote.accepted', aggregateType: 'quote', aggregateId: quoteId, payload: { quote_id: quoteId, quote_version_id: qv.id, booking_ids: [] }, correlationId });
    await recordAudit(t, { actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'QUOTE_ACCEPTED', entityType: 'quote', entityId: quoteId, after: { quote_version_id: qv.id, booking_mode: 'portal_sync' }, correlationId });
    return {
      quote_id: quoteId, quote_version_id: qv.id, bookings: [], booking_mode: 'portal_sync',
      message: 'Quote accepted. Create the booking in wowgoa.in for this customer; the MIS will match it to this lead automatically when it syncs.',
    };
  }

  const items = await t.all('SELECT * FROM quote_items WHERE quote_version_id = ?', [qv.id]);
  const grp = await t.get('SELECT * FROM group_opportunities WHERE opportunity_id = ?', [opp.id]);
  const departureId = grp ? grp.departure_id : null;
  const extId = externalBookingId || `WG-BK-${now.slice(0, 10).replace(/-/g, '')}-${newUuid().slice(0, 6).toUpperCase()}`;
  const cls = await classifyLeadDivision(t, {
    productCategory: opp.product_category, sourceChannel: opp.source_channel, accountId: opp.account_id, departureId,
    isTribe: opp.product_category === 'TRIBE' || Boolean(departureId), isGroup: ['MICE', 'CORPORATE'].includes(opp.product_category),
    selfService: opp.department_code === 'ONLINE',
  });
  const dept = ['ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE'].includes(opp.department_code) ? opp.department_code : cls.departmentCode;
  const conv = cls.conversionMethod;
  const common = {
    opportunityId: opp.id, customerId: opp.customer_id, accountId: opp.account_id, quoteVersionId: qv.id, ownerUserId: opp.owner_user_id,
    acquisitionSource: opp.acquisition_source, city: opp.city, travelStartDate: opp.travel_start_date, travelEndDate: opp.travel_end_date, bookedAtIso: now,
  };
  const created = [];
  if (splitChildren && splitChildren.length) {
    const parent = await createBookingWithFact(t, {
      ...common, externalBookingId: extId, isSplitParent: true, departureId, departmentCode: dept, conversionMethod: conv, productCode: opp.product_code,
      accountingModel: 'AGENCY', grossAmountPaise: Number(qv.total_paise), taxAmountPaise: Number(qv.tax_paise),
      exTaxGbvPaise: Number(qv.subtotal_paise) - Number(qv.discount_paise), seatCount: Number(opp.pax_count),
      paymentLinkUrl: `https://pay.wowgoa.in/hosted/${extId}`,
    });
    created.push(parent);
    let idx = 0;
    for (const ch of splitChildren) {
      idx += 1;
      const ex = Number(ch.ex_tax_gbv_paise); const chTax = Number(ch.tax_amount_paise || 0);
      const model = String(ch.accounting_model || 'AGENCY').toUpperCase(); const vendor = Number(ch.vendor_cost_paise || 0);
      const rev = model === 'AGENCY' ? ex - vendor : ex;
      created.push(await createBookingWithFact(t, {
        ...common, externalBookingId: `${extId}-C${idx}`, parentBookingId: parent.id,
        departureId: ch.departure_id || (ch.product_category === 'TRIBE' ? departureId : null), departmentCode: ch.department_code,
        ownerUserId: ch.owner_user_id || opp.owner_user_id, conversionMethod: ch.conversion_method || conv, city: ch.city || opp.city, productCode: ch.product_code,
        accountingModel: model, grossAmountPaise: ex + chTax, taxAmountPaise: chTax, exTaxGbvPaise: ex, recognisedRevenuePaise: rev,
        directCostPaise: model === 'AGENCY' ? 0 : vendor, gatewayFeePaise: Number(ch.gateway_fee_paise || 0), discountPaise: Number(ch.discount_paise || 0),
        variableCostPaise: Number(ch.variable_cost_paise || 0), allocatedAdCostPaise: Number(ch.allocated_ad_cost_paise || 0), seatCount: Number(ch.seat_count || opp.pax_count),
        items: [{ product_code: ch.product_code, description: ch.description || ch.product_code, division_hint: ch.department_code, accounting_model: model, quantity: Number(ch.quantity || 1), ex_tax_amount_paise: ex, tax_amount_paise: chTax, recognised_revenue_paise: rev }],
      }));
    }
  } else {
    const exTax = Math.max(0, Number(qv.subtotal_paise) - Number(qv.discount_paise));
    const model = items.length ? items[0].accounting_model : 'AGENCY';
    const vendorTotal = Number(qv.estimated_cost_paise);
    created.push(await createBookingWithFact(t, {
      ...common, externalBookingId: extId, departureId, departmentCode: dept, conversionMethod: conv, productCode: opp.product_code, accountingModel: model,
      grossAmountPaise: Number(qv.total_paise), taxAmountPaise: Number(qv.tax_paise), exTaxGbvPaise: exTax,
      recognisedRevenuePaise: model === 'AGENCY' ? exTax - vendorTotal : exTax, directCostPaise: model === 'AGENCY' ? 0 : vendorTotal,
      seatCount: Number(opp.pax_count), paymentLinkUrl: `https://pay.wowgoa.in/hosted/${extId}`,
      items: items.map((it) => {
        const line = Number(it.quantity) * Number(it.unit_rate_paise);
        return {
          product_code: it.product_code, description: it.product_name, division_hint: dept, accounting_model: it.accounting_model, quantity: it.quantity,
          ex_tax_amount_paise: line, tax_amount_paise: it.tax_paise, recognised_revenue_paise: it.accounting_model === 'AGENCY' ? line - Number(it.vendor_cost_paise) : line,
        };
      }),
    }));
  }
  if (opp.stage !== 'WON') {
    await t.run("UPDATE opportunities SET stage = 'WON', version = version + 1, updated_at_utc = ? WHERE id = ?", [now, opp.id]);
    await t.insert('stage_history', { id: newUuid(), opportunity_id: opp.id, from_stage: opp.stage, to_stage: 'WON', reason: 'Quote accepted and booking created', actor_user_id: actorId(actor), changed_at_utc: now });
  }
  await enqueueOutbox(t, { eventType: 'quote.accepted', aggregateType: 'quote', aggregateId: quoteId, payload: { quote_id: quoteId, quote_version_id: qv.id, booking_ids: created.map((b) => b.id) }, correlationId });
  await recordAudit(t, { actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'QUOTE_ACCEPTED', entityType: 'quote', entityId: quoteId, after: { quote_version_id: qv.id, bookings: created.map((b) => b.external_booking_id) }, correlationId });
  return { quote_id: quoteId, quote_version_id: qv.id, bookings: created, booking_mode: 'standalone' };
}
