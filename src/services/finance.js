import { conflict, notFound } from '../errors.js';
import { enqueueOutbox, recordAudit } from '../db/common.js';
import { istDateStr, istPeriod, newUuid, nowIso, num, parseUtc, toUtcIso } from '../utils.js';

const actorId = (a) => (a && a.userId) || null;
const actorRole = (a, d = 'WEBHOOK') => (a && a.role) || d;

async function updateDepartureSeats(t, departureId, delta) {
  if (!departureId || !delta) return;
  const dep = await t.get('SELECT id, sellable_capacity, paid_confirmed_seats, status FROM departures WHERE id = ?', [departureId]);
  if (!dep) return;
  const seats = Math.max(0, Number(dep.paid_confirmed_seats) + delta);
  const status = dep.status === 'COMPLETED' || dep.status === 'CANCELLED' ? dep.status
    : (seats >= Math.max(1, Math.floor(Number(dep.sellable_capacity) * 0.5)) ? 'GUARANTEED' : 'OPEN');
  await t.run('UPDATE departures SET paid_confirmed_seats = ?, status = ? WHERE id = ?', [seats, status, departureId]);
}

async function ownerOf(t, booking) {
  const attr = await t.get('SELECT department_code, primary_owner_user_id FROM attribution WHERE booking_id = ?', [booking.id]);
  return { dept: attr ? attr.department_code : booking.department_code, owner: attr ? attr.primary_owner_user_id : null };
}

async function ledgerTotals(t, bookingId) {
  const r = await t.get(
    `SELECT COALESCE(SUM(net_gbv_paise),0) AS gbv, COALESCE(SUM(recognised_revenue_paise),0) AS rev,
            COALESCE(SUM(c1_paise),0) AS c1, COALESCE(SUM(c2_paise),0) AS c2, COALESCE(MAX(eligible_for_incentive),0) AS elig
     FROM financial_facts WHERE booking_id = ?`, [bookingId]);
  return { gbv: num(r.gbv), rev: num(r.rev), c1: num(r.c1), c2: num(r.c2), elig: num(r.elig) };
}

async function insertFact(t, f) {
  await t.insert('financial_facts', {
    id: newUuid(), booking_id: f.bookingId, department_code: f.dept, owner_user_id: f.owner || null, fact_type: f.factType, margin_status: f.marginStatus || 'final',
    accounting_period: f.period, booked_date_ist: f.bookedIst, travel_date_ist: f.travelIst, cash_date_ist: f.cashIst || null,
    net_gbv_paise: f.gbv || 0, recognised_revenue_paise: f.rev || 0, direct_cost_paise: f.direct || 0, gateway_fee_paise: f.gw || 0,
    discount_paise: f.disc || 0, variable_cost_paise: f.variable || 0, c1_paise: f.c1 || 0, allocated_ad_cost_paise: f.ad || 0, c2_paise: f.c2 || 0,
    eligible_for_incentive: f.elig ? 1 : 0, is_reversal: f.isReversal ? 1 : 0, note: f.note || null, created_at_utc: f.now || nowIso(),
  });
}

export async function postCostDeltaFact(t, { bookingId, cashDateIst = null, directDelta = 0, gatewayDelta = 0, discountDelta = 0, variableDelta = 0, adDelta = 0, marginStatus = 'provisional', now = nowIso(), note = null }) {
  const b = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  const { dept, owner } = await ownerOf(t, b);
  const c1 = -(directDelta + gatewayDelta + discountDelta + variableDelta);
  const booked = parseUtc(b.booked_at_utc);
  await insertFact(t, {
    bookingId, dept, owner, factType: 'COST_ACTUALIZED', marginStatus, period: istPeriod(booked), bookedIst: istDateStr(booked), travelIst: b.travel_start_date,
    cashIst: cashDateIst, direct: directDelta, gw: gatewayDelta, disc: discountDelta, variable: variableDelta, c1, ad: adDelta, c2: c1 - adDelta,
    elig: b.fulfilment_status === 'fulfilled' && b.reconciliation_status === 'matched', now, note,
  });
}

async function lockAttribution(t, bookingId, now) {
  await t.run('UPDATE attribution SET is_locked = 1, locked_at_utc = COALESCE(locked_at_utc, ?), version = version + 1, updated_at_utc = ? WHERE booking_id = ?', [now, now, bookingId]);
}

/** Signed payment event / manual receipt. Verifies booking, currency and amount; idempotent on provider_reference. */
export async function ingestPayment(t, {
  bookingId, externalBookingId, provider, providerReference, amountPaise, gatewayFeePaise = 0, currency = 'INR', status = 'paid', cashDateUtc, actor = null, correlationId = null,
}) {
  const existing = await t.get('SELECT * FROM payments WHERE provider_reference = ?', [providerReference]);
  if (existing) return { duplicate: true, payment: existing };

  let booking = null;
  if (bookingId) booking = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  else if (externalBookingId) booking = await t.get('SELECT * FROM bookings WHERE external_booking_id = ?', [externalBookingId]);
  if (!booking) throw notFound('Booking not found for payment event');

  const now = cashDateUtc ? toUtcIso(parseUtc(cashDateUtc)) : nowIso();
  const cashDt = parseUtc(now);
  const cashIst = istDateStr(cashDt);
  const paidSoFar = num(await t.scalar("SELECT COALESCE(SUM(amount_paise),0) AS s FROM payments WHERE booking_id = ? AND status = 'paid'", [booking.id]));

  let recon = 'matched'; let note = null;
  if (String(currency).toUpperCase() !== 'INR') { recon = 'exception'; note = `Currency mismatch: expected INR, got ${currency}`; }
  else if (status !== 'paid') recon = 'pending';
  else if (booking.fulfilment_status === 'cancelled') { recon = 'exception'; note = 'Late payment received on already cancelled booking'; }
  else if (paidSoFar + Number(amountPaise) > Number(booking.gross_amount_paise)) {
    recon = 'exception'; note = `Overpayment mismatch: total paid ${paidSoFar + Number(amountPaise)} > gross ${booking.gross_amount_paise}`;
  }

  const payId = newUuid();
  await t.insert('payments', {
    id: payId, booking_id: booking.id, provider, provider_reference: providerReference, currency: String(currency).toUpperCase(), amount_paise: Number(amountPaise),
    gateway_fee_paise: Number(gatewayFeePaise), status, reconciliation_status: recon, reconciliation_note: note, cash_date_utc: now,
    reconciled_at_utc: recon === 'matched' ? now : null,
  });

  if (status === 'paid') {
    const newTotal = paidSoFar + Number(amountPaise);
    const payStatus = newTotal >= Number(booking.gross_amount_paise) ? 'paid' : 'partial';
    const wasConfirmed = ['confirmed', 'fulfilled'].includes(booking.fulfilment_status);
    let fulfil = booking.fulfilment_status;
    if (recon === 'matched' && ['requested', 'held'].includes(fulfil) && payStatus === 'paid') fulfil = 'confirmed';
    // A partial receipt keeps the booking open for reconciliation; only a full matched payment reconciles it.
    const bookingRecon = recon === 'exception' ? 'exception' : (payStatus === 'paid' ? 'matched' : 'pending');
    await t.run('UPDATE bookings SET payment_status = ?, fulfilment_status = ?, reconciliation_status = ?, version = version + 1 WHERE id = ?',
      [payStatus, fulfil, bookingRecon, booking.id]);

    if (Number(booking.is_split_parent) && fulfil === 'confirmed') {
      const children = await t.all('SELECT * FROM bookings WHERE parent_booking_id = ?', [booking.id]);
      const parentGross = Math.max(1, Number(booking.gross_amount_paise));
      let remGw = Number(gatewayFeePaise);
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        await t.run("UPDATE bookings SET payment_status = 'paid', fulfilment_status = 'confirmed', reconciliation_status = 'matched', version = version + 1 WHERE id = ?", [ch.id]);
        await lockAttribution(t, ch.id, now);
        await updateDepartureSeats(t, ch.departure_id, Number(ch.seat_count));
        const chGw = i === children.length - 1 ? remGw : Math.round(Number(gatewayFeePaise) * (Number(ch.gross_amount_paise) / parentGross));
        remGw -= chGw;
        if (chGw > 0) await postCostDeltaFact(t, { bookingId: ch.id, cashDateIst: cashIst, gatewayDelta: chGw, now });
        await t.run("UPDATE financial_facts SET cash_date_ist = COALESCE(cash_date_ist, ?) WHERE booking_id = ? AND fact_type = 'BOOKING_CONFIRMED'", [cashIst, ch.id]);
      }
    } else if (!Number(booking.is_split_parent)) {
      if (fulfil === 'confirmed' && !wasConfirmed) {
        await lockAttribution(t, booking.id, now);
        await updateDepartureSeats(t, booking.departure_id, Number(booking.seat_count));
        await enqueueOutbox(t, { eventType: 'booking.confirmed', aggregateType: 'booking', aggregateId: booking.id, payload: { booking_id: booking.id, department_code: booking.department_code }, correlationId });
      }
      if (Number(gatewayFeePaise) > 0) {
        await t.insert('supplier_costs', {
          id: newUuid(), booking_id: booking.id, booking_item_id: null, invoice_id: null, cost_type: 'GATEWAY_FEE', cost_status: 'final', cost_version: 1,
          amount_paise: Number(gatewayFeePaise), accounting_period: istPeriod(cashDt), verified_by_user_id: actorId(actor), recorded_at_utc: now,
        });
        await postCostDeltaFact(t, { bookingId: booking.id, cashDateIst: cashIst, gatewayDelta: Number(gatewayFeePaise), now });
      }
      await t.run("UPDATE financial_facts SET cash_date_ist = COALESCE(cash_date_ist, ?) WHERE booking_id = ? AND fact_type = 'BOOKING_CONFIRMED'", [cashIst, booking.id]);
    }
    if (recon === 'matched') {
      await enqueueOutbox(t, { eventType: 'payment.reconciled', aggregateType: 'payment', aggregateId: payId, payload: { payment_id: payId, booking_id: booking.id, amount_paise: Number(amountPaise) }, correlationId });
    }
  }
  await recordAudit(t, {
    actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'PAYMENT_INGESTED', entityType: 'payment', entityId: payId,
    after: { booking_id: booking.id, amount_paise: Number(amountPaise), reconciliation_status: recon }, correlationId,
  });
  return { duplicate: false, payment: await t.get('SELECT * FROM payments WHERE id = ?', [payId]) };
}

export async function recordSupplierCost(t, { bookingId, invoiceId, costType, costStatus = 'final', amountPaise, accountingPeriod, actor, correlationId }) {
  const booking = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  if (!booking) throw notFound('Booking not found');
  const ct = String(costType).toUpperCase(); const cs = String(costStatus).toLowerCase();
  const now = nowIso();
  const maxVer = num(await t.scalar('SELECT COALESCE(MAX(cost_version),0) AS v FROM supplier_costs WHERE booking_id = ? AND cost_type = ?', [bookingId, ct]));
  const prior = await t.get('SELECT amount_paise FROM supplier_costs WHERE booking_id = ? AND cost_type = ? ORDER BY cost_version DESC LIMIT 1', [bookingId, ct]);
  const priorAmt = prior ? num(prior.amount_paise) : 0;
  const id = newUuid();
  await t.insert('supplier_costs', {
    id, booking_id: bookingId, booking_item_id: null, invoice_id: invoiceId || null, cost_type: ct, cost_status: cs, cost_version: maxVer + 1,
    amount_paise: Number(amountPaise), accounting_period: accountingPeriod, verified_by_user_id: actorId(actor), recorded_at_utc: now,
  });
  if (cs === 'final') await t.run("UPDATE financial_facts SET margin_status = 'final' WHERE booking_id = ? AND margin_status = 'provisional'", [bookingId]);
  // A new version replaces the previous figure for that cost type: post only the delta.
  const delta = maxVer > 0 ? Number(amountPaise) - priorAmt : Number(amountPaise);
  const d = { directDelta: 0, gatewayDelta: 0, discountDelta: 0, variableDelta: 0 };
  if (ct === 'FULFILMENT') d.directDelta = delta;
  else if (ct === 'GATEWAY_FEE') d.gatewayDelta = delta;
  else if (ct === 'DISCOUNT') d.discountDelta = delta;
  else if (ct === 'VARIABLE_COST') d.variableDelta = delta;
  else if (ct === 'VENDOR_PAYOUT' && booking.accounting_model === 'PRINCIPAL') d.directDelta = delta;
  // Agency model: vendor payout is NOT subtracted again from commission revenue (spec section 05).
  if (Object.values(d).some(Boolean) && !Number(booking.is_split_parent)) {
    await postCostDeltaFact(t, { bookingId, ...d, marginStatus: cs, now });
  }
  await recordAudit(t, {
    actorUserId: actorId(actor), actorRole: actorRole(actor, 'SYSTEM'), action: 'SUPPLIER_COST_RECORDED', entityType: 'supplier_cost', entityId: id,
    after: { booking_id: bookingId, cost_type: ct, amount_paise: Number(amountPaise), status: cs, version: maxVer + 1 }, correlationId,
  });
  return t.get('SELECT * FROM supplier_costs WHERE id = ?', [id]);
}

/** Confirm a booking without a (full) payment, e.g. pay-at-hotel / credit / cash-on-pickup confirmed in the portal. */
export async function confirmBooking(t, { bookingId, actor = null, correlationId = null, reason = 'Confirmed in source system' }) {
  const b = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  if (!b) throw notFound('Booking not found');
  if (!['requested', 'held'].includes(b.fulfilment_status)) return b;
  const now = nowIso();
  await t.run("UPDATE bookings SET fulfilment_status = 'confirmed', version = version + 1 WHERE id = ?", [bookingId]);
  await lockAttribution(t, bookingId, now);
  await updateDepartureSeats(t, b.departure_id, Number(b.seat_count));
  await enqueueOutbox(t, { eventType: 'booking.confirmed', aggregateType: 'booking', aggregateId: bookingId, payload: { booking_id: bookingId, department_code: b.department_code }, correlationId });
  await recordAudit(t, { actorUserId: actorId(actor), actorRole: actorRole(actor, 'SYNC'), action: 'BOOKING_CONFIRMED', entityType: 'booking', entityId: bookingId, reason, correlationId });
  return t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
}

export async function fulfilBooking(t, { bookingId, actor, correlationId }) {
  const b = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  if (!b) throw notFound('Booking not found');
  if (b.fulfilment_status === 'cancelled') throw conflict('Cannot fulfil a cancelled booking');
  if (b.fulfilment_status === 'fulfilled') return b;
  const now = nowIso();
  await t.run("UPDATE bookings SET fulfilment_status = 'fulfilled', version = version + 1 WHERE id = ?", [bookingId]);
  await lockAttribution(t, bookingId, now);
  if (b.reconciliation_status === 'matched') await t.run('UPDATE financial_facts SET eligible_for_incentive = 1 WHERE booking_id = ? AND is_reversal = 0', [bookingId]);
  if (b.account_id) await t.run('UPDATE partners SET verified_at_utc = COALESCE(verified_at_utc, ?) WHERE account_id = ?', [now, b.account_id]);
  await enqueueOutbox(t, { eventType: 'booking.fulfilled', aggregateType: 'booking', aggregateId: bookingId, payload: { booking_id: bookingId, department_code: b.department_code }, correlationId });
  await recordAudit(t, { actorUserId: actorId(actor), actorRole: actorRole(actor, 'SYSTEM'), action: 'BOOKING_FULFILLED', entityType: 'booking', entityId: bookingId, correlationId });
  return t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
}

export async function recordRefund(t, { bookingId, paymentId, providerReference, amountPaise, reason, actor = null, correlationId = null }) {
  const existing = await t.get('SELECT * FROM refunds WHERE provider_reference = ?', [providerReference]);
  if (existing) return { duplicate: true, refund: existing };
  const b = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  if (!b) throw notFound('Booking not found');
  if (!paymentId) {
    const p = await t.get("SELECT id FROM payments WHERE booking_id = ? AND status = 'paid' ORDER BY cash_date_utc LIMIT 1", [bookingId]);
    if (!p) throw conflict('No paid payment found for booking refund');
    paymentId = p.id;
  }
  const now = nowIso(); const nowDt = parseUtc(now);
  const id = newUuid();
  await t.insert('refunds', {
    id, payment_id: paymentId, booking_id: bookingId, provider_reference: providerReference, amount_paise: Number(amountPaise), reason,
    status: 'completed', reconciliation_status: 'matched', refunded_at_utc: now,
  });
  const totalPaid = num(await t.scalar("SELECT COALESCE(SUM(amount_paise),0) AS s FROM payments WHERE booking_id = ? AND status = 'paid'", [bookingId]));
  const totalRefunded = num(await t.scalar('SELECT COALESCE(SUM(amount_paise),0) AS s FROM refunds WHERE booking_id = ?', [bookingId]));
  await t.run('UPDATE bookings SET payment_status = ?, version = version + 1 WHERE id = ?', [totalRefunded >= totalPaid ? 'refunded' : 'part-refunded', bookingId]);

  // If the booking was already cancelled its contribution is already reversed: refund is cash only.
  const tot = await ledgerTotals(t, bookingId);
  if (b.fulfilment_status !== 'cancelled' && (tot.gbv || tot.c1)) {
    const ratio = Math.min(1, Number(amountPaise) / Math.max(1, Number(b.gross_amount_paise)));
    const { dept, owner } = await ownerOf(t, b);
    await insertFact(t, {
      bookingId, dept, owner, factType: 'REFUND_REVERSAL', period: istPeriod(nowDt), bookedIst: istDateStr(parseUtc(b.booked_at_utc)), travelIst: b.travel_start_date,
      cashIst: istDateStr(nowDt), gbv: -Math.round(tot.gbv * ratio), rev: -Math.round(tot.rev * ratio), c1: -Math.round(tot.c1 * ratio), c2: -Math.round(tot.c2 * ratio),
      elig: tot.elig, isReversal: true, now,
    });
  }
  await enqueueOutbox(t, { eventType: 'refund.completed', aggregateType: 'refund', aggregateId: id, payload: { refund_id: id, booking_id: bookingId, amount_paise: Number(amountPaise) }, correlationId });
  await recordAudit(t, { actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'REFUND_RECORDED', entityType: 'refund', entityId: id, after: { booking_id: bookingId, amount_paise: Number(amountPaise) }, reason, correlationId });
  return { duplicate: false, refund: await t.get('SELECT * FROM refunds WHERE id = ?', [id]) };
}

export async function recordChargeback(t, { bookingId, paymentId, providerReference, amountPaise, reason, actor = null, correlationId = null }) {
  const existing = await t.get('SELECT * FROM chargebacks WHERE provider_reference = ?', [providerReference]);
  if (existing) return { duplicate: true, chargeback: existing };
  const b = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  if (!b) throw notFound('Booking not found');
  if (!paymentId) {
    const p = await t.get('SELECT id FROM payments WHERE booking_id = ? ORDER BY cash_date_utc LIMIT 1', [bookingId]);
    if (!p) throw conflict('No payment found for chargeback');
    paymentId = p.id;
  }
  const now = nowIso(); const nowDt = parseUtc(now);
  const id = newUuid();
  await t.insert('chargebacks', {
    id, payment_id: paymentId, booking_id: bookingId, provider_reference: providerReference, amount_paise: Number(amountPaise), reason,
    status: 'open', reconciliation_status: 'exception', opened_at_utc: now,
  });
  await t.run("UPDATE bookings SET payment_status = 'chargeback', reconciliation_status = 'exception', version = version + 1 WHERE id = ?", [bookingId]);
  const tot = await ledgerTotals(t, bookingId);
  if (tot.gbv || tot.c1) {
    const { dept, owner } = await ownerOf(t, b);
    await insertFact(t, {
      bookingId, dept, owner, factType: 'CHARGEBACK_REVERSAL', period: istPeriod(nowDt), bookedIst: istDateStr(parseUtc(b.booked_at_utc)), travelIst: b.travel_start_date,
      cashIst: istDateStr(nowDt), gbv: -tot.gbv, rev: -tot.rev, c1: -tot.c1, c2: -tot.c2, elig: true, isReversal: true, now,
    });
  }
  await recordAudit(t, { actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'CHARGEBACK_RECORDED', entityType: 'chargeback', entityId: id, after: { booking_id: bookingId, amount_paise: Number(amountPaise) }, reason, correlationId });
  return { duplicate: false, chargeback: await t.get('SELECT * FROM chargebacks WHERE id = ?', [id]) };
}

export async function cancelBooking(t, { bookingId, reason, actor, correlationId }) {
  const b = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  if (!b) throw notFound('Booking not found');
  if (b.fulfilment_status === 'cancelled') throw conflict('Booking is already cancelled');
  const now = nowIso(); const nowDt = parseUtc(now);
  await t.run("UPDATE bookings SET fulfilment_status = 'cancelled', version = version + 1 WHERE id = ?", [bookingId]);
  if (['confirmed', 'fulfilled'].includes(b.fulfilment_status)) await updateDepartureSeats(t, b.departure_id, -Number(b.seat_count));
  const { dept, owner } = await ownerOf(t, b);
  const tot = await ledgerTotals(t, bookingId);
  if (tot.gbv || tot.c1 || tot.c2) {
    // Reversal keeps the original owner (spec: preserve booking owner through reversals).
    await insertFact(t, {
      bookingId, dept, owner, factType: 'CANCELLATION_REVERSAL', period: istPeriod(nowDt), bookedIst: istDateStr(parseUtc(b.booked_at_utc)), travelIst: b.travel_start_date,
      cashIst: istDateStr(nowDt), gbv: -tot.gbv, rev: -tot.rev, c1: -tot.c1, c2: -tot.c2, elig: tot.elig, isReversal: true, now,
    });
  }
  await recordAudit(t, {
    actorUserId: actorId(actor), actorRole: actorRole(actor, 'SYSTEM'), action: 'BOOKING_CANCELLED_REVERSAL', entityType: 'booking', entityId: bookingId,
    after: { fulfilment_status: 'cancelled', owner_preserved: owner, reversed_c1_paise: -tot.c1 }, reason, correlationId,
  });
  return t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
}

export async function resolvePaymentException(t, { paymentId, newStatus, note, actor, correlationId }) {
  const p = await t.get('SELECT * FROM payments WHERE id = ?', [paymentId]);
  if (!p) throw notFound('Payment not found');
  const now = nowIso();
  await t.run('UPDATE payments SET reconciliation_status = ?, reconciliation_note = ?, reconciled_at_utc = ? WHERE id = ?', [newStatus, note, now, paymentId]);
  await t.run('UPDATE bookings SET reconciliation_status = ?, version = version + 1 WHERE id = ?', [newStatus, p.booking_id]);
  await recordAudit(t, { actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'FINANCE_EXCEPTION_RESOLVED', entityType: 'payment', entityId: paymentId, after: { reconciliation_status: newStatus, note }, correlationId });
  return t.get('SELECT * FROM payments WHERE id = ?', [paymentId]);
}
