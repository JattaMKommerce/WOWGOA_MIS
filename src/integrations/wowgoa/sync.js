/**
 * wowgoa.in -> MIS synchronisation (read-only pull + change detection).
 *
 * - Every record is keyed in external_refs (source='wowgoa', entity, external_id) with a hash of its
 *   relevant fields, so unchanged rows are skipped and changed rows are applied exactly once.
 * - Changes are applied through the normal MIS services (payments, cancellations, refunds, fulfilment),
 *   so the ledger stays append-only and reconciles the same way as MIS-originated activity.
 * - Each record is processed in its own transaction; one bad row never blocks the rest.
 */
import { config } from '../../config.js';
import { recordAudit } from '../../db/common.js';
import { openWowgoaSource } from './source.js';
import { syncPortalRecords } from './portal.js';
import { createOrIngestLead, forceStage, resolveCustomer } from '../../services/ingestion.js';
import { createBookingWithFact } from '../../services/quotes.js';
import { cancelBooking, confirmBooking, fulfilBooking, ingestPayment, recordRefund, recordSupplierCost } from '../../services/finance.js';
import { istDateStr, istPeriod, newUuid, nowIso, num, parseUtc, rupeesToPaise, safeEmail, safePhone, sha256Hex, toUtcIso } from '../../utils.js';

const SOURCE = 'wowgoa';
const SYNC_ACTOR = null; // audit rows show actor_role SYNC

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const hashOf = (obj) => sha256Hex(JSON.stringify(obj)).slice(0, 40);
const slug = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'GENERAL';
const lc = (s) => String(s || '').trim().toLowerCase();
const datePart = (v) => { const d = parseUtc(v); return d ? toUtcIso(d).slice(0, 10) : null; };

function firstDateIn(text) {
  if (!text) return [null, null];
  const iso = String(text).match(/\d{4}-\d{2}-\d{2}/g);
  if (iso && iso.length) return [iso[0], iso[1] || iso[0]];
  const dmy = String(text).match(/(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/g);
  if (dmy && dmy.length) {
    const conv = (s) => { const [d, m, y] = s.split(/[/.-]/).map(Number); return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; };
    return [conv(dmy[0]), conv(dmy[1] || dmy[0])];
  }
  return [null, null];
}

export function categoryFor(text) {
  const s = lc(text);
  if (/tribe/.test(s)) return 'TRIBE';
  if (/visa|passport/.test(s)) return 'PACKAGE';
  if (/\bmice\b|corporate|offsite|conference/.test(s)) return 'CORPORATE';
  if (/hotel|stay|room|resort|villa|homestay/.test(s)) return 'STAY';
  if (/bike|scooter|car\b|cars|rental|thar|enfield|swift|cab|taxi|driver|self.?drive|vehicle|transfer|pickup/.test(s)) return 'TRANSFER';
  if (/activity|sightseeing|tour|cruise|adventure|water ?sport|trek/.test(s)) return 'ACTIVITY';
  return 'PACKAGE';
}

export function leadStageFor(status) {
  const s = lc(status);
  if (['booked', 'converted', 'won', 'completed', 'confirmed', 'closed won'].includes(s)) return 'WON';
  if (['lost', 'cancelled', 'canceled', 'closed lost', 'not interested', 'rejected', 'dropped'].includes(s)) return 'LOST';
  if (['invalid', 'spam', 'junk', 'fake', 'duplicate'].includes(s)) return 'INVALID';
  if (['contacted', 'follow up', 'follow-up', 'in progress', 'hot lead', 'warm lead', 'quoted'].includes(s)) return 'CONTACTED';
  return 'NEW';
}

export function fulfilmentFor(row) {
  const s = lc(row.status);
  if (lc(row.cancellation_status) === 'cancelled' || ['cancelled', 'canceled', 'rejected', 'refunded'].includes(s)) return 'cancelled';
  if (['completed', 'return', 'returned', 'checked out', 'checkout', 'delivered', 'done', 'trip completed'].includes(s)) return 'fulfilled';
  if (['confirmed', 'pickup', 'picked up', 'ongoing', 'in progress', 'checked in', 'active', 'started'].includes(s)) return 'confirmed';
  return 'held';
}

/** Amount received according to the portal (paise). */
export function paidPaiseFor(row, grossPaise) {
  const paid = Math.max(rupeesToPaise(row.amount_paid), rupeesToPaise(row.total_paid));
  if (paid > 0) return paid;
  const ps = lc(row.payment_status);
  if (['paid', 'full', 'fully paid', 'completed'].includes(ps)) return grossPaise;
  return 0;
}

/** Agency-model recognised revenue + whether it is estimated. Never treats full collections as revenue. */
export function revenueFor(row, grossPaise, defaultPct) {
  const fee = rupeesToPaise(row.wow_goa_platform_fee);
  if (fee > 0) return { rev: Math.min(fee, grossPaise), basis: 'platform_fee' };
  const vendorService = rupeesToPaise(row.vendor_service_amount);
  if (vendorService > 0 && vendorService <= grossPaise) return { rev: grossPaise - vendorService, basis: 'customer_price_less_vendor_amount' };
  const vendorBase = rupeesToPaise(row.vendor_base_price);
  if (vendorBase > 0 && vendorBase < grossPaise) return { rev: grossPaise - vendorBase, basis: 'customer_price_less_vendor_base' };
  return { rev: Math.round((grossPaise * defaultPct) / 100), basis: `estimated_${defaultPct}pct_commission` };
}

async function getRef(t, entity, externalId) {
  return t.get('SELECT * FROM external_refs WHERE source = ? AND entity = ? AND external_id = ?', [SOURCE, entity, String(externalId)]);
}
async function saveRef(t, entity, externalId, misId, rowHash, state) {
  const existing = await getRef(t, entity, externalId);
  const now = nowIso();
  if (existing) {
    await t.run('UPDATE external_refs SET mis_id = ?, row_hash = ?, state_json = ?, synced_at_utc = ? WHERE id = ?', [misId, rowHash, JSON.stringify(state || {}), now, existing.id]);
  } else {
    await t.insert('external_refs', { id: newUuid(), source: SOURCE, entity, external_id: String(externalId), mis_id: misId, row_hash: rowHash, state_json: JSON.stringify(state || {}), synced_at_utc: now });
  }
}

// ---------------------------------------------------------------------------
// B2B agents -> accounts + partners
// ---------------------------------------------------------------------------
function agentVerification(row) {
  const st = lc(row.status); const kyc = lc(row.kyc_status);
  if (['suspended', 'blocked', 'inactive', 'disabled'].includes(st)) return 'suspended';
  if (st === 'rejected' || kyc === 'rejected') return 'rejected';
  if (['verified', 'approved'].includes(kyc) || (st === 'active' && row.approved_at)) return 'verified';
  return 'pending';
}

async function syncAgent(t, row) {
  const verification = agentVerification(row);
  const data = {
    name: String(row.company_name || row.name || `Agent ${row.id}`).slice(0, 250), verification, gstin: row.gst_number ? String(row.gst_number).slice(0, 60) : null, city: row.city ? String(row.city).slice(0, 250) : null,
    credit: rupeesToPaise(row.credit_limit), commissionBps: Math.round(Number(row.default_commission_rate || 10) * 100),
    contact: String(row.contact_name || row.name || 'Agent contact').slice(0, 250), phone: safePhone(row.contact_phone || row.phone), email: safeEmail(row.contact_email || row.email),
  };
  const h = hashOf(data);
  const ref = await getRef(t, 'agent', row.id);
  if (ref && ref.row_hash === h) return 'unchanged';
  const now = nowIso();
  if (!ref) {
    const accId = newUuid();
    await t.insert('accounts', {
      id: accId, name: data.name, account_type: 'B2B_AGENCY', verification_status: verification, gstin: data.gstin, city: data.city, contract_tier: 'STANDARD',
      credit_limit_paise: data.credit, credit_days: 0, owner_user_id: null, source_system: 'WOWGOA', version: 1, created_at_utc: toUtcIso(parseUtc(row.created_at) || new Date()),
    });
    await t.insert('partners', {
      id: newUuid(), account_id: accId, contact_name: data.contact, phone_e164: data.phone, email: data.email, contracted_commission_bps: data.commissionBps,
      verified_at_utc: verification === 'verified' ? (toUtcIso(parseUtc(row.approved_at) || new Date())) : null, active: verification === 'suspended' ? 0 : 1,
    });
    await saveRef(t, 'agent', row.id, accId, h, { verification });
    await recordAudit(t, { actorRole: 'SYNC', action: 'AGENT_IMPORTED', entityType: 'account', entityId: accId, after: { name: data.name, verification } });
    return 'created';
  }
  await t.run('UPDATE accounts SET name = ?, verification_status = ?, gstin = ?, city = ?, credit_limit_paise = ?, version = version + 1 WHERE id = ?',
    [data.name, verification, data.gstin, data.city, data.credit, ref.mis_id]);
  await t.run('UPDATE partners SET contact_name = ?, phone_e164 = ?, email = ?, contracted_commission_bps = ?, active = ?, verified_at_utc = COALESCE(verified_at_utc, ?) WHERE account_id = ?',
    [data.contact, data.phone, data.email, data.commissionBps, verification === 'suspended' ? 0 : 1, verification === 'verified' ? now : null, ref.mis_id]);
  await saveRef(t, 'agent', row.id, ref.mis_id, h, { verification });
  return 'updated';
}

// ---------------------------------------------------------------------------
// Leads (leads / ai_leads / custom_enquiries / storefront_leads) -> CRM opportunities
// ---------------------------------------------------------------------------
export function mapLead(table, r) {
  let base;
  switch (table) {
    case 'leads': {
      const [s, e] = firstDateIn(r.notes);
      base = { id: r.id, name: r.name, phone: r.phone, email: r.email, status: r.status, channel: lc(r.source).includes('ai') ? 'AI_CHAT' : 'PORTAL_ENQUIRY',
        what: r.service || r.source, source: r.source, budget: r.deal_value || r.budget, pax: r.pax, start: s, end: e, created: r.created_at, notes: r.notes };
      break;
    }
    case 'ai_leads': {
      const [s, e] = firstDateIn(r.dates);
      base = { id: r.id, name: r.name, phone: r.phone, email: r.email, status: r.status, channel: 'AI_CHAT', what: [r.service, r.destination].filter(Boolean).join(' - ') || 'AI planner enquiry',
        source: r.source || 'AI Planner', budget: r.budget, pax: r.pax, start: s, end: e, created: r.created_at, notes: [r.dates && `Dates: ${r.dates}`, r.notes].filter(Boolean).join(' | ') };
      break;
    }
    case 'custom_enquiries': {
      const [s, e] = firstDateIn(r.travel_dates);
      base = { id: r.enquiry_id, name: r.customer_name, phone: r.phone || r.whatsapp, email: r.email, status: r.status, channel: 'PORTAL_ENQUIRY',
        what: `Custom trip: ${r.destinations || r.trip_type || 'itinerary'}`, source: 'Custom Trips', budget: r.budget_range,
        pax: Number(r.adults || 0) + Number(r.children || 0), start: s, end: e, created: r.created_at,
        notes: [r.departure_city && `From ${r.departure_city}`, r.travel_dates && `Dates: ${r.travel_dates}`, r.special_requests].filter(Boolean).join(' | '),
        isGroup: lc(r.trip_type).includes('group') || lc(r.trip_type).includes('corporate') };
      break;
    }
    case 'storefront_leads':
      base = { id: r.id, name: r.name, phone: r.phone, email: r.email, status: r.converted_booking_id ? 'converted' : r.status, channel: 'STOREFRONT',
        what: `Storefront: ${r.vendor_title || r.vendor_type || 'vendor'}`, source: `Storefront ${r.vendor_type || ''}`.trim(), budget: null, pax: null,
        start: null, end: null, created: r.created_at, notes: r.notes };
      break;
    default: throw new Error(`Unknown lead table ${table}`);
  }
  return base;
}

async function syncLead(t, table, row, { historicalBefore }) {
  const m = mapLead(table, row);
  const extId = `${table}:${m.id}`;
  const h = hashOf({ ...m, created: undefined });
  const ref = await getRef(t, 'lead', extId);
  if (ref && ref.row_hash === h) return 'unchanged';
  const stage = leadStageFor(m.status);

  if (ref) {
    // MIS is the working CRM: only terminal portal outcomes (won/lost/invalid) flow back into an open opportunity.
    const opp = await t.get('SELECT id, stage FROM opportunities WHERE id = ?', [ref.mis_id]);
    if (opp && ['WON', 'LOST', 'INVALID'].includes(stage) && !['WON', 'LOST', 'INVALID', 'DUPLICATE'].includes(opp.stage)) {
      await forceStage(t, opp.id, stage, `wowgoa.in status changed to "${m.status}"`, SYNC_ACTOR);
    }
    await saveRef(t, 'lead', extId, ref.mis_id, h, { status: m.status });
    return 'updated';
  }

  const phone = safePhone(m.phone); const email = safeEmail(m.email);
  if (!phone && !email) throw new Error('Lead has no valid phone or email');
  const created = parseUtc(m.created) || new Date();
  const category = m.isGroup ? 'CORPORATE' : categoryFor(`${m.what} ${m.source}`);
  const payload = {
    full_name: m.name || 'Unknown', phone, email, city: 'Goa', product_code: `WG-${slug(m.source || m.what)}`, product_category: category,
    requirement_summary: [m.what, m.notes].filter(Boolean).join(' | ').slice(0, 1000) || 'Enquiry from wowgoa.in',
    travel_start_date: m.start || undefined, travel_end_date: m.end || undefined, pax_count: Math.max(1, Number(m.pax) || 2),
    budget_paise: rupeesToPaise(m.budget), source_channel: m.channel, utm_source: 'wowgoa.in', consent_purpose: 'SERVICE_ENQUIRY',
    consent_granted: true, occurred_at_utc: toUtcIso(created), is_group: Boolean(m.isGroup),
  };
  const res = await createOrIngestLead(t, {
    payload, provider: SOURCE, externalEventId: extId, actor: SYNC_ACTOR, autoAssign: true,
    importMeta: { historical: created < historicalBefore, stage, stageReason: `Imported with wowgoa.in status "${m.status || 'n/a'}"`, sourceSystem: 'WOWGOA', sourceRef: extId },
  });
  await saveRef(t, 'lead', extId, res.opportunity_id, h, { status: m.status });
  return 'created';
}

// ---------------------------------------------------------------------------
// Bookings -> bookings + ledger
// ---------------------------------------------------------------------------
function bookingState(row) {
  const gross = rupeesToPaise(row.customer_price) || rupeesToPaise(row.total_amount);
  return {
    gross, fulfil: fulfilmentFor(row), paid: paidPaiseFor(row, gross), refund: rupeesToPaise(row.cancellation_refund_amount),
    payout: ['settled', 'paid', 'completed'].includes(lc(row.vendor_payout_status)) ? rupeesToPaise(row.vendor_payout_amount) : 0,
    b2bCommission: rupeesToPaise(row.b2b_commission_amount),
  };
}

/** Attribution precedence for a portal booking: Tribe > authenticated B2B > direct group > verified human-assisted > self-service > review. */
async function attributeBooking(t, row, customerId, bookedAt) {
  const text = lc(`${row.package_name} ${row.item_name} ${row.package_type} ${row.type}`);
  if (/tribe/.test(text)) return { dept: 'GROUPS_MICE_TRIBE', conv: 'TRIBE', owner: null, opportunityId: null, accountId: null };

  if (row.b2b_partner_id || lc(row.booking_channel) === 'b2b') {
    const ref = row.b2b_partner_id ? await getRef(t, 'agent', row.b2b_partner_id) : null;
    const acc = ref ? await t.get('SELECT id, verification_status FROM accounts WHERE id = ?', [ref.mis_id]) : null;
    if (acc && acc.verification_status === 'verified') return { dept: 'B2B', conv: 'AUTH_B2B', owner: null, opportunityId: null, accountId: acc.id };
    return { dept: 'REVIEW', conv: 'REVIEW', owner: null, opportunityId: null, accountId: acc ? acc.id : null, review: 'B2B booking from unverified/unknown agent' };
  }
  if (/\bgroup\b|\bmice\b|corporate/.test(text)) return { dept: 'GROUPS_MICE_TRIBE', conv: 'DIRECT_GROUP', owner: null, opportunityId: null, accountId: null };

  // Verified human-assisted: the customer has an owned, worked opportunity (quote or logged human contact) opened before the booking.
  const windowStart = toUtcIso(new Date(bookedAt.getTime() - 60 * 86400000));
  const opp = await t.get(
    `SELECT o.* FROM opportunities o
     WHERE o.customer_id = ? AND o.owner_user_id IS NOT NULL AND o.department_code IN ('ASSISTED','B2B','GROUPS_MICE_TRIBE')
       AND o.created_at_utc <= ? AND o.created_at_utc >= ? AND o.stage NOT IN ('LOST','INVALID','DUPLICATE')
       AND (o.first_human_response_at_utc IS NOT NULL OR EXISTS (SELECT 1 FROM quotes q WHERE q.opportunity_id = o.id))
       AND NOT EXISTS (SELECT 1 FROM bookings xb WHERE xb.opportunity_id = o.id AND xb.source_system = 'WOWGOA')
     ORDER BY CASE o.stage WHEN 'PAYMENT_PENDING' THEN 0 WHEN 'NEGOTIATION' THEN 1 WHEN 'QUOTED' THEN 2 ELSE 3 END, o.updated_at_utc DESC LIMIT 1`,
    [customerId, toUtcIso(new Date(bookedAt.getTime() + 3600000)), windowStart]);
  if (opp) {
    const conv = opp.department_code === 'B2B' ? 'AUTH_B2B' : opp.department_code === 'GROUPS_MICE_TRIBE' ? 'DIRECT_GROUP' : 'VERIFIED_ASSISTED';
    return { dept: opp.department_code, conv, owner: opp.owner_user_id, opportunityId: opp.id, accountId: opp.account_id, acquisition: opp.acquisition_source };
  }
  return { dept: 'ONLINE', conv: 'SELF_SERVICE', owner: null, opportunityId: null, accountId: null };
}

async function applyBookingTransitions(t, bookingId, row, prev, next, cashDate) {
  const extId = String(row.id);
  // 1. money received (incremental, idempotent reference per cumulative amount)
  if (next.paid > prev.paid) {
    const provider = `wowgoa-${slug(row.payment_method || 'portal').toLowerCase()}`.slice(0, 60);
    await ingestPayment(t, {
      bookingId, provider, providerReference: `wowgoa:${extId}:paid:${next.paid}`, amountPaise: next.paid - prev.paid, currency: 'INR', status: 'paid', cashDateUtc: cashDate,
    });
  }
  // 2. lifecycle
  const b = await t.get('SELECT fulfilment_status FROM bookings WHERE id = ?', [bookingId]);
  if (next.fulfil === 'cancelled' && b.fulfilment_status !== 'cancelled') {
    await cancelBooking(t, { bookingId, reason: `Cancelled in wowgoa.in (status "${row.status || row.cancellation_status}")`, actor: SYNC_ACTOR });
  } else if (next.fulfil !== 'cancelled') {
    if (['confirmed', 'fulfilled'].includes(next.fulfil) && ['requested', 'held'].includes(b.fulfilment_status)) await confirmBooking(t, { bookingId, reason: 'Confirmed in wowgoa.in' });
    if (next.fulfil === 'fulfilled' && b.fulfilment_status !== 'fulfilled') await fulfilBooking(t, { bookingId, actor: SYNC_ACTOR });
  }
  // 3. refunds
  if (next.refund > prev.refund) {
    const hasPayment = await t.get("SELECT id FROM payments WHERE booking_id = ? AND status = 'paid' LIMIT 1", [bookingId]);
    if (hasPayment) {
      await recordRefund(t, { bookingId, providerReference: `wowgoa:${extId}:refund:${next.refund}`, amountPaise: next.refund - prev.refund, reason: 'Cancellation refund recorded in wowgoa.in' });
    }
  }
  // 4. vendor payout settled (agency model: recorded for Finance, not subtracted from commission revenue)
  if (next.payout > prev.payout) {
    await recordSupplierCost(t, { bookingId, invoiceId: row.vendor_id ? `vendor:${row.vendor_id}` : null, costType: 'VENDOR_PAYOUT', costStatus: 'final', amountPaise: next.payout, accountingPeriod: istPeriod(cashDate ? parseUtc(cashDate) : new Date()) });
  }
}

async function syncBooking(t, row, ctx) {
  const extId = String(row.id);
  const state = bookingState(row);
  const h = hashOf({ state, status: row.status, ps: row.payment_status, parent: row.parent_booking_id || null });
  const ref = await getRef(t, 'booking', extId);
  if (ref && ref.row_hash === h) return 'unchanged';

  const cashDate = row.payment_verified_at || row.created_at || null;
  if (ref && ref.mis_id) {
    const prev = JSON.parse(ref.state_json || '{}');
    const prevState = { paid: num(prev.paid), refund: num(prev.refund), payout: num(prev.payout) };
    if (prev.gross !== undefined && num(prev.gross) !== state.gross) {
      await ctx.warn(t, 'booking', extId, `Booking value changed in wowgoa.in from ₹${num(prev.gross) / 100} to ₹${state.gross / 100}; ledger not changed automatically — Finance to review.`);
    }
    await applyBookingTransitions(t, ref.mis_id, row, prevState, state, cashDate);
    await saveRef(t, 'booking', extId, ref.mis_id, h, { ...state, gross: prev.gross ?? state.gross });
    return 'updated';
  }

  const children = ctx.childrenOf.get(extId) || [];
  const paidChildren = children.filter((c) => bookingState(c).gross > 0);
  const isSplitParent = paidChildren.length > 0;
  let parentMisId = null;
  if (row.parent_booking_id) {
    const pref = await getRef(t, 'booking', row.parent_booking_id);
    if (!pref || !pref.mis_id) throw new Error(`Parent booking ${row.parent_booking_id} not imported yet`);
    parentMisId = pref.mis_id;
  }

  const bookedAt = parseUtc(row.created_at) || parseUtc(row.payment_verified_at) || new Date();
  const phone = safePhone(row.phone); const email = safeEmail(row.email);
  const { customerId } = await resolveCustomer(t, { fullName: row.name, phone, email, allowNoContact: true, recordConsent: false, nowIsoStr: toUtcIso(bookedAt) });
  const attr = await attributeBooking(t, row, customerId, bookedAt);

  const start = datePart(row.pickup_date) || datePart(row.check_in_date) || datePart(row.departure_date) || istDateStr(bookedAt);
  const end = datePart(row.drop_date) || datePart(row.check_out_date) || datePart(row.return_date) || start;
  const productType = row.type || row.package_type || 'booking';
  const productName = row.item_name || row.hotel_name || row.package_name || row.vehicle_name || productType;
  const { rev, basis } = revenueFor(row, state.gross, config.wowgoa.defaultCommissionPct);
  const items = [{ product_code: `WG-${slug(productType)}`, description: String(productName).slice(0, 250), accounting_model: 'AGENCY', quantity: 1, ex_tax_amount_paise: state.gross, recognised_revenue_paise: rev }];
  for (const c of children) {
    if (bookingState(c).gross > 0) continue; // paid components become their own bookings
    items.push({ product_code: `WG-${slug(c.type || 'component')}`, description: String(c.item_name || c.hotel_name || c.vehicle_name || c.type || 'Package component').slice(0, 250), accounting_model: 'AGENCY', quantity: 1, ex_tax_amount_paise: 0, recognised_revenue_paise: 0 });
  }

  const booking = await createBookingWithFact(t, {
    externalBookingId: `WOWGOA-${extId}`, parentBookingId: parentMisId, isSplitParent, opportunityId: attr.opportunityId, customerId, accountId: attr.accountId,
    departmentCode: attr.dept, ownerUserId: attr.owner, acquisitionSource: attr.acquisition || 'wowgoa.in', conversionMethod: attr.conv,
    city: 'Goa', productCode: `WG-${slug(productType)}`, productName: String(productName).slice(0, 250), accountingModel: 'AGENCY',
    fulfilmentStatus: 'held', paymentStatus: 'unpaid', grossAmountPaise: state.gross, taxAmountPaise: 0, exTaxGbvPaise: state.gross,
    recognisedRevenuePaise: rev, discountPaise: state.b2bCommission, bookedAtIso: toUtcIso(bookedAt), travelStartDate: start, travelEndDate: end,
    paymentMethod: row.payment_method ? String(row.payment_method).slice(0, 250) : null, sourceSystem: 'WOWGOA', sourceStatus: row.status ? String(row.status).slice(0, 250) : null, sourcePaymentStatus: row.payment_status ? String(row.payment_status).slice(0, 250) : null,
    items, factNote: `Revenue basis: ${basis}`,
  });
  if (attr.review) await ctx.warn(t, 'booking', extId, attr.review);
  if (attr.opportunityId) {
    await forceStage(t, attr.opportunityId, 'WON', `Matched to wowgoa.in booking WOWGOA-${extId}`, SYNC_ACTOR, toUtcIso(bookedAt));
  }
  if (!isSplitParent) {
    await applyBookingTransitions(t, booking.id, row, { paid: 0, refund: 0, payout: 0 }, state, cashDate);
  } else {
    // Split parent mirrors portal status only; money and ledger live on the attributable children.
    await t.run('UPDATE bookings SET fulfilment_status = ?, payment_status = ? WHERE id = ?', [state.fulfil === 'held' ? 'held' : state.fulfil, state.paid >= state.gross && state.gross > 0 ? 'paid' : 'unpaid', booking.id]);
  }
  await saveRef(t, 'booking', extId, booking.id, h, state);
  return 'created';
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------
let running = null;

export async function runWowgoaSync(db, opts = {}) {
  // In-process guard + cross-process database lock (Hostinger can run several app processes).
  if (running) return { status: 'ALREADY_RUNNING' };
  const res = await db.withLock('wowgoa_sync', 0, () => runWowgoaSyncUnlocked(db, opts));
  return res && res.skipped ? { status: 'ALREADY_RUNNING' } : res;
}

async function runWowgoaSyncUnlocked(db, { source = null, log = () => {} } = {}) {
  if (running) return { status: 'ALREADY_RUNNING' };
  running = (async () => {
    const runId = newUuid();
    const started = nowIso();
    await db.insert('sync_runs', { id: runId, source_name: SOURCE, status: 'RUNNING', records_synced: 0, error_count: 0, started_at_utc: started });
    const counts = {};
    const bump = (entity, result) => { counts[entity] = counts[entity] || {}; counts[entity][result] = (counts[entity][result] || 0) + 1; };
    let errors = 0;
    const warn = async (t, entity, externalId, message) => {
      await t.insert('sync_errors', { id: newUuid(), sync_run_id: runId, source_name: SOURCE, entity, external_id: String(externalId), error_message: `WARNING: ${message}`.slice(0, 2000), created_at_utc: nowIso() });
    };
    const fail = async (entity, externalId, err) => {
      errors += 1; bump(entity, 'failed');
      await db.insert('sync_errors', { id: newUuid(), sync_run_id: runId, source_name: SOURCE, entity, external_id: String(externalId), error_message: String(err.detail || err.message).slice(0, 2000), created_at_utc: nowIso() });
    };
    let src = source;
    let ownSource = false;
    try {
      if (!src) { src = openWowgoaSource(config.wowgoa); ownSource = true; }
      const historicalBefore = new Date(Date.now() - config.wowgoa.historicalLeadHours * 3600000);

      for (const row of src.agents()) {
        try { bump('agent', await db.tx((t) => syncAgent(t, row))); } catch (e) { await fail('agent', row.id, e); }
      }
      for (const table of Object.keys(src.constructor.LEAD_TABLES)) {
        const rows = src.leads(table).sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
        for (const row of rows) {
          const id = row.id ?? row.enquiry_id;
          try { bump('lead', await db.tx((t) => syncLead(t, table, row, { historicalBefore }))); } catch (e) { await fail('lead', `${table}:${id}`, e); }
        }
      }
      const bookings = src.bookings();
      const childrenOf = new Map();
      for (const b of bookings) {
        if (b.parent_booking_id) {
          const k = String(b.parent_booking_id);
          if (!childrenOf.has(k)) childrenOf.set(k, []);
          childrenOf.get(k).push(b);
        }
      }
      const ctx = { childrenOf, warn };
      const byTime = (a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''));
      const parents = bookings.filter((b) => !b.parent_booking_id).sort(byTime);
      const kids = bookings.filter((b) => b.parent_booking_id).sort(byTime);
      for (const row of parents) {
        try { bump('booking', await db.tx((t) => syncBooking(t, row, ctx))); } catch (e) { await fail('booking', row.id, e); }
      }
      for (const row of kids) {
        // Zero-value package components are folded into the parent as line items.
        if (bookingState(row).gross <= 0) { bump('booking', 'folded_into_parent'); continue; }
        try { bump('booking', await db.tx((t) => syncBooking(t, row, ctx))); } catch (e) { await fail('booking', row.id, e); }
      }
      try {
        const portal = await syncPortalRecords(db, src);
        const pc = { created: 0, updated: 0, unchanged: 0 };
        for (const c of Object.values(portal)) { pc.created += c.created; pc.updated += c.updated; pc.unchanged += c.unchanged; }
        counts.portal_record = pc;
      } catch (e) { await fail('portal_records', '*', e); }
      const changed = Object.values(counts).reduce((s, c) => s + num(c.created) + num(c.updated), 0);
      const status = errors ? 'PARTIAL' : 'SUCCESS';
      await db.run('UPDATE sync_runs SET status = ?, records_synced = ?, error_count = ?, details_json = ?, finished_at_utc = ? WHERE id = ?',
        [status, changed, errors, JSON.stringify(counts), nowIso(), runId]);
      log(`wowgoa sync ${status}: ${JSON.stringify(counts)}${errors ? ` (${errors} errors)` : ''}`);
      return { status, run_id: runId, counts, errors };
    } catch (err) {
      await db.run("UPDATE sync_runs SET status = 'FAILED', error_count = ?, details_json = ?, finished_at_utc = ? WHERE id = ?",
        [errors + 1, JSON.stringify({ ...counts, fatal: String(err.message) }), nowIso(), runId]);
      const recent = await db.get("SELECT id FROM automation_alerts WHERE alert_type = 'SYNC_FAILURE' AND status = 'ACTIVE'");
      if (!recent) {
        await db.insert('automation_alerts', { id: newUuid(), alert_type: 'SYNC_FAILURE', department_code: 'FOUNDER', counts_as_human: 0, title: 'wowgoa.in sync failing',
          message: String(err.message).slice(0, 500), status: 'ACTIVE', created_at_utc: nowIso() });
      }
      log(`wowgoa sync FAILED: ${err.message}`);
      return { status: 'FAILED', run_id: runId, error: String(err.message), counts };
    } finally {
      if (ownSource && src) src.close();
    }
  })();
  try {
    const res = await running;
    if (res.status === 'SUCCESS' || res.status === 'PARTIAL') {
      await db.run("UPDATE automation_alerts SET status = 'RESOLVED' WHERE alert_type = 'SYNC_FAILURE' AND status = 'ACTIVE'");
    }
    return res;
  } finally {
    running = null;
  }
}

/**
 * Ping from wowgoa.in ("something changed"): re-pull from the portal DB (cheap thanks to hash skipping).
 * Bursts are coalesced: if a sync is already running, exactly one follow-up run is queued.
 */
let rerunQueued = false;
export async function syncWowgoaRecord(db, { eventType, data }) {
  if (running) {
    if (!rerunQueued) {
      rerunQueued = true;
      running.finally(() => setImmediate(() => { rerunQueued = false; runWowgoaSync(db).catch(() => {}); }));
    }
    return { triggered_by: eventType, sync: { status: 'QUEUED' } };
  }
  const res = await runWowgoaSync(db);
  return { triggered_by: eventType, record: data && (data.booking_id || data.id || null), sync: res };
}

export async function getSyncStatus(db) {
  const runs = await db.all("SELECT * FROM sync_runs WHERE source_name = 'wowgoa' ORDER BY started_at_utc DESC LIMIT 20");
  const refs = await db.all("SELECT entity, COUNT(1) AS n FROM external_refs WHERE source = 'wowgoa' AND mis_id <> '' GROUP BY entity");
  const errs = await db.all("SELECT * FROM sync_errors WHERE source_name = 'wowgoa' ORDER BY created_at_utc DESC LIMIT 100");
  return {
    enabled: config.wowgoa.enabled, configured: Boolean(config.wowgoa.sqlitePath), interval_minutes: config.wowgoa.intervalMinutes,
    default_commission_pct: config.wowgoa.defaultCommissionPct,
    imported: Object.fromEntries(refs.map((r) => [r.entity, num(r.n)])),
    runs: runs.map((r) => ({ ...r, details: r.details_json ? JSON.parse(r.details_json) : null })), recent_errors: errs,
  };
}
