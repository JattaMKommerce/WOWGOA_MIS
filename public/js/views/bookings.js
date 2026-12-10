import { api, session } from '../api.js';
import { btn, card, count, dateOnly, dt, errToast, formModal, h, kv, LABELS, money, nice, openDrawer, periodNow, pill, select, statusPill, table, toast } from '../ui.js';
import { users } from './leads.js';

const state = { search: '', status: '', payment: '' };

export async function renderBookings() {
  const box = h('div');
  const search = h('input', { type: 'search', placeholder: 'Search booking ID, customer, product…', value: state.search });
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.search = search.value; load(); }, 350); });
  const bar = h('div', { class: 'card' }, h('div', { class: 'toolbar' }, search,
    select([['', 'Any status'], 'held', 'confirmed', 'fulfilled', 'cancelled'].map((x) => (Array.isArray(x) ? x : [x, nice(x)])), state.status, { onchange: (e) => { state.status = e.target.value; load(); } }),
    select([['', 'Any payment'], 'unpaid', 'partial', 'paid', 'part-refunded', 'refunded', 'chargeback'].map((x) => (Array.isArray(x) ? x : [x, nice(x)])), state.payment, { onchange: (e) => { state.payment = e.target.value; load(); } })));
  async function load() {
    box.replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
    const p = new URLSearchParams({ limit: '300' });
    if (state.search) p.set('search', state.search);
    if (state.status) p.set('status', state.status);
    if (state.payment) p.set('payment_status', state.payment);
    try {
      const data = await api(`/bookings?${p}`);
      box.replaceChildren(card(`${count(data.items.length)} bookings${data.items.length >= 300 ? ' (latest 300)' : ''}`, table([
        { label: 'Booking', render: (b) => h('div', {}, h('strong', {}, b.external_booking_id), b.source_system === 'WOWGOA' ? h('div', { class: 'small muted' }, 'wowgoa.in') : null), class: 'nowrap' },
        { label: 'Customer', key: 'customer_name' },
        { label: 'Product', render: (b) => b.product_name || b.product_code },
        { label: 'Division / owner', render: (b) => h('div', {}, LABELS[b.department_code] || b.department_code, h('div', { class: 'small muted' }, b.owner_name || nice(b.conversion_method || ''))) },
        { label: 'Booked', render: (b) => dateOnly(b.booked_at_utc), class: 'nowrap' },
        { label: 'Travel', render: (b) => dateOnly(b.travel_start_date), class: 'nowrap' },
        { label: 'Status', render: (b) => h('span', {}, statusPill(b.fulfilment_status), ' ', statusPill(b.payment_status)) },
        { label: 'Amount', render: (b) => money(b.gross_amount_paise), class: 'num' },
        { label: 'Paid', render: (b) => money(b.paid_paise), class: 'num' },
      ], data.items, { onRow: (b) => openBooking(b.id, load), empty: 'No bookings found.' })));
    } catch (e) { box.replaceChildren(h('div', { class: 'card error-text' }, e.message)); }
  }
  load();
  return [bar, box];
}

export async function openBooking(id, onChange = () => {}) {
  openDrawer(h('div', { class: 'empty' }, 'Loading…'));
  const u = session.user;
  let b;
  try {
    const res = await api(`/bookings?id=${encodeURIComponent(id)}`);
    b = res.items[0];
  } catch (e) { openDrawer(h('div', { class: 'card error-text' }, e.message)); return; }
  if (!b) { openDrawer(h('div', { class: 'card' }, 'Booking not found or not visible to your role.')); return; }
  const refresh = () => { onChange(); openBooking(id, onChange); };
  const fin = ['FOUNDER', 'FINANCE'].includes(u.role);
  const ledger = ['FOUNDER', 'FINANCE', 'SALES_HEAD'].includes(u.role) ? await api(`/finance/ledger?booking_id=${id}`).catch(() => null) : null;
  const pending = b.pending_change_json ? JSON.parse(b.pending_change_json) : null;
  const open = !['cancelled'].includes(b.fulfilment_status);

  openDrawer(
    h('div', {}, h('h2', {}, b.external_booking_id), h('div', { class: 'toolbar', style: 'margin-top:6px' }, statusPill(b.fulfilment_status), statusPill(b.payment_status), statusPill(b.reconciliation_status),
      Number(b.is_split_parent) ? pill('Split parent (not counted)', 'info') : null, b.source_system === 'WOWGOA' ? pill('From wowgoa.in', 'info') : null)),
    h('div', { class: 'toolbar' },
      fin && open && !Number(b.is_split_parent) ? btn('Record payment', () => paymentForm(b, refresh), 'primary') : null,
      fin && !Number(b.is_split_parent) ? btn('Record refund', () => refundForm(b, refresh, false)) : null,
      fin && !Number(b.is_split_parent) ? btn('Chargeback', () => refundForm(b, refresh, true)) : null,
      fin && !Number(b.is_split_parent) ? btn('Supplier cost', () => costForm(b, refresh)) : null,
      ['FOUNDER', 'OPERATIONS', 'FINANCE'].includes(u.role) && ['confirmed'].includes(b.fulfilment_status) ? btn('Mark trip completed', () => api(`/bookings/${id}/fulfil`, { method: 'POST' }).then(() => { toast('Marked fulfilled'); refresh(); }).catch(errToast)) : null,
      ['FOUNDER', 'SALES_HEAD', 'FINANCE', 'OPERATIONS'].includes(u.role) && open ? btn('Cancel booking', () => cancelForm(b, refresh), 'danger') : null,
      ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'FINANCE'].includes(u.role) && !pending && !Number(b.is_split_parent) ? btn('Request credit change', () => attributionForm(b, refresh)) : null,
    ),
    b.source_system === 'WOWGOA' ? h('div', { class: 'notice' }, 'This booking is managed in wowgoa.in. Payment, cancellation and completion changes made there are synced here automatically; record finance-only items (gateway fees, supplier invoices) in the MIS.') : null,
    pending ? h('div', { class: 'notice warn' }, `Credit change pending approval: move to ${LABELS[pending.requested_department_code]} (${pending.reason})`) : null,
    card('Booking', kv([
      ['Customer', `${b.customer_name}${b.primary_phone_e164 ? ` · ${b.primary_phone_e164}` : ''}`], ['Product', b.product_name || b.product_code],
      ['Division', LABELS[b.department_code] || b.department_code], ['Owner', b.owner_name || '—'], ['How it was sold', nice(b.conversion_method || '')],
      ['Acquisition source', b.acquisition_source], ['Credit locked', Number(b.attribution_locked) ? 'Yes (frozen at confirmation)' : 'Not yet'],
      ['Booked', dt(b.booked_at_utc)], ['Travel', `${dateOnly(b.travel_start_date)} – ${dateOnly(b.travel_end_date)}`],
      ['Amount', money(b.gross_amount_paise)], ['Paid', money(b.paid_paise)], ['Payment method', b.payment_method],
      b.source_status ? ['wowgoa.in status', `${b.source_status} / ${b.source_payment_status || ''}`] : null,
    ])),
    ledger ? card(`Ledger (Net GBV ${money(ledger.totals.net_gbv_paise)} · Revenue ${money(ledger.totals.recognised_revenue_paise)} · C1 ${money(ledger.totals.c1_paise)})`, table([
      { label: 'When', render: (f) => dt(f.created_at_utc), class: 'nowrap' }, { label: 'Entry', render: (f) => h('div', {}, nice(f.fact_type), f.note ? h('div', { class: 'small muted' }, f.note) : null) },
      { label: 'Division', render: (f) => LABELS[f.department_code] }, { label: 'Margin', render: (f) => statusPill(f.margin_status) },
      { label: 'GBV', render: (f) => money(f.net_gbv_paise), class: 'num' }, { label: 'Revenue', render: (f) => money(f.recognised_revenue_paise), class: 'num' },
      { label: 'C1', render: (f) => money(f.c1_paise), class: 'num' },
    ], ledger.facts)) : null,
  );
}

function paymentForm(b, done) {
  formModal({
    title: `Record payment for ${b.external_booking_id}`, intro: 'Use the gateway/bank reference so the same receipt is never counted twice.',
    fields: [
      { name: 'amount', label: 'Amount received (₹)', type: 'money', required: true, value: Math.max(0, (b.gross_amount_paise - b.paid_paise) / 100) },
      { name: 'provider_reference', label: 'Payment reference / UTR', required: true },
      { name: 'provider', label: 'Method', type: 'select', options: [['upi', 'UPI'], ['razorpay', 'Razorpay'], ['bank_transfer', 'Bank transfer'], ['cash', 'Cash'], ['card', 'Card']] },
      { name: 'fee', label: 'Gateway fee (₹)', type: 'money', value: 0 },
    ],
    onSubmit: async (v) => {
      const r = await api('/finance/payments', { method: 'POST', body: { booking_id: b.id, amount_paise: v.amount, provider_reference: v.provider_reference, provider: v.provider, gateway_fee_paise: v.fee || 0 } });
      toast(r.duplicate ? 'This reference was already recorded' : `Payment ${r.payment.reconciliation_status}`); done();
    },
  });
}

function refundForm(b, done, chargeback) {
  formModal({
    title: chargeback ? 'Record chargeback' : 'Record refund',
    intro: chargeback ? 'Reverses the booking contribution and flags it for Finance.' : 'Contribution is reversed proportionally; the original owner keeps the reversal.',
    fields: [
      { name: 'amount', label: 'Amount (₹)', type: 'money', required: true },
      { name: 'provider_reference', label: 'Reference', required: true },
      { name: 'reason', label: 'Reason', required: true, full: true },
    ],
    onSubmit: async (v) => {
      await api(chargeback ? '/finance/chargebacks' : '/finance/refunds', { method: 'POST', body: { booking_id: b.id, amount_paise: v.amount, provider_reference: v.provider_reference, reason: v.reason } });
      toast('Recorded'); done();
    },
  });
}

function costForm(b, done) {
  formModal({
    title: 'Record supplier / direct cost', intro: 'A new version of the same cost type replaces the previous figure (only the difference is posted). "Final" marks the booking margin as final.',
    fields: [
      { name: 'cost_type', label: 'Cost type', type: 'select', options: [['FULFILMENT', 'Fulfilment cost'], ['GATEWAY_FEE', 'Gateway fee'], ['DISCOUNT', 'Discount / credit'], ['VARIABLE_COST', 'Other variable cost'], ['VENDOR_PAYOUT', 'Vendor payout']] },
      { name: 'amount', label: 'Amount (₹)', type: 'money', required: true },
      { name: 'cost_status', label: 'Status', type: 'select', options: [['final', 'Final (invoice verified)'], ['provisional', 'Provisional']] },
      { name: 'invoice_id', label: 'Invoice number' },
      { name: 'accounting_period', label: 'Accounting period', value: periodNow(), required: true },
    ],
    onSubmit: async (v) => {
      await api('/finance/supplier-costs', { method: 'POST', body: { booking_id: b.id, cost_type: v.cost_type, amount_paise: v.amount, cost_status: v.cost_status, invoice_id: v.invoice_id, accounting_period: v.accounting_period } });
      toast('Cost recorded'); done();
    },
  });
}

function cancelForm(b, done) {
  formModal({
    title: `Cancel ${b.external_booking_id}?`, intro: b.source_system === 'WOWGOA' ? 'Prefer cancelling in wowgoa.in — it will sync here. Cancel here only if the portal cannot be updated.' : 'Eligible contribution is reversed; the original owner is preserved.',
    fields: [{ name: 'reason', label: 'Reason', required: true, full: true }], submitLabel: 'Cancel booking',
    onSubmit: async (v) => { await api(`/bookings/${b.id}/cancel`, { method: 'POST', body: v }); toast('Cancelled'); done(); },
  });
}

async function attributionForm(b, done) {
  const all = await users();
  formModal({
    title: 'Request credit (attribution) change', intro: 'Needs approval by someone else (Finance, Founder or the Sales Head). The ledger is moved with reversal + adjustment entries.',
    fields: [
      { name: 'requested_department_code', label: 'Division', type: 'select', options: ['ASSISTED', 'ONLINE', 'B2B', 'GROUPS_MICE_TRIBE'].map((x) => [x, LABELS[x]]), value: b.department_code },
      { name: 'requested_owner_user_id', label: 'Owner', type: 'select', options: [['', 'No individual owner'], ...all.filter((x) => ['EXECUTIVE', 'SALES_HEAD'].includes(x.role)).map((x) => [x.id, `${x.full_name} — ${LABELS[x.department_code]}`])] },
      { name: 'requested_conversion_method', label: 'How it was sold', type: 'select', options: [['VERIFIED_ASSISTED', 'Human-assisted'], ['SELF_SERVICE', 'Self-service'], ['AUTH_B2B', 'B2B agent'], ['DIRECT_GROUP', 'Direct group'], ['TRIBE', 'Tribe']] },
      { name: 'reason', label: 'Evidence / reason', type: 'textarea', required: true, full: true },
    ],
    onSubmit: async (v) => { await api(`/attribution/${b.id}/request-change`, { method: 'POST', body: v }); toast('Change requested — awaiting approval'); done(); },
  });
}
