import { api } from '../api.js';
import { btn, card, dateOnly, dt, errToast, formModal, h, LABELS, money, nice, periodNow, select, statusPill, table, toast } from '../ui.js';
import { openBooking } from './bookings.js';

let period = periodNow();

export async function renderFinance({ user, rerender }) {
  const fin = ['FOUNDER', 'FINANCE'].includes(user.role);
  const out = [];
  const pending = await api('/attribution/pending');
  if (pending.items.length) {
    out.push(card('Credit changes awaiting approval', table([
      { label: 'Booking', key: 'external_booking_id' },
      { label: 'From', render: (a) => `${LABELS[a.department_code]}${a.owner_name ? ` · ${a.owner_name}` : ''}` },
      { label: 'To', render: (a) => LABELS[a.pending_change.requested_department_code] },
      { label: 'Reason', render: (a) => a.pending_change.reason },
      { label: 'Requested', render: (a) => dt(a.pending_change.requested_at_utc), class: 'nowrap' },
      { label: '', render: (a) => h('div', { class: 'toolbar' },
        btn('Approve', () => decide(a, true), 'small primary'), btn('Reject', () => decide(a, false), 'small danger')) },
    ], pending.items)));
  }
  function decide(a, approve) {
    formModal({
      title: approve ? 'Approve credit change' : 'Reject credit change', fields: [{ name: 'decision_notes', label: 'Notes', required: true, full: true }],
      submitLabel: approve ? 'Approve' : 'Reject',
      onSubmit: async (v) => { await api(`/attribution/${a.booking_id}/decide`, { method: 'POST', body: { approve, decision_notes: v.decision_notes, expected_version: a.version } }); toast(approve ? 'Approved' : 'Rejected'); rerender(); },
    });
  }

  if (fin) {
    const ex = await api('/finance/exceptions');
    out.push(card(`Payment exceptions (${ex.payment_exceptions.length})`, table([
      { label: 'Booking', key: 'external_booking_id' }, { label: 'Reference', key: 'provider_reference' },
      { label: 'Amount', render: (p) => money(p.amount_paise), class: 'num' }, { label: 'Problem', key: 'reconciliation_note' },
      { label: 'Received', render: (p) => dt(p.cash_date_utc), class: 'nowrap' },
      { label: '', render: (p) => btn('Resolve', () => formModal({
        title: 'Resolve payment exception', fields: [
          { name: 'new_status', label: 'Outcome', type: 'select', options: [['matched', 'Matched (accepted)'], ['closed', 'Closed (refunded / written off)']] },
          { name: 'resolution_note', label: 'Resolution note', required: true, full: true }],
        onSubmit: async (v) => { await api(`/finance/exceptions/${p.id}/resolve`, { method: 'POST', body: v }); toast('Resolved'); rerender(); },
      }), 'small') },
    ], ex.payment_exceptions, { empty: 'No payment exceptions.' })));
    out.push(card(`Open chargebacks (${ex.chargebacks.length})`, table([
      { label: 'Booking', key: 'external_booking_id' }, { label: 'Amount', render: (c) => money(c.amount_paise), class: 'num' }, { label: 'Reason', key: 'reason' }, { label: 'Opened', render: (c) => dt(c.opened_at_utc) },
    ], ex.chargebacks, { empty: 'No chargebacks.' })));
    out.push(card(`Bookings not yet reconciled (${ex.unreconciled_bookings.length})`, table([
      { label: 'Booking', key: 'external_booking_id' }, { label: 'Division', render: (b) => LABELS[b.department_code] },
      { label: 'Status', render: (b) => h('span', {}, statusPill(b.fulfilment_status), ' ', statusPill(b.payment_status)) },
      { label: 'Amount', render: (b) => money(b.gross_amount_paise), class: 'num' }, { label: 'Paid', render: (b) => money(b.paid_paise), class: 'num' },
      { label: 'Due', render: (b) => money(Math.max(0, b.gross_amount_paise - b.paid_paise)), class: 'num' }, { label: 'Booked', render: (b) => dateOnly(b.booked_at_utc) },
    ], ex.unreconciled_bookings, { onRow: (b) => openBooking(b.id, rerender), empty: 'Everything is reconciled.' })));
    if (ex.sync_warnings.length) {
      out.push(card('wowgoa.in sync warnings (Finance review)', table([
        { label: 'When', render: (w) => dt(w.created_at_utc), class: 'nowrap' }, { label: 'Record', render: (w) => `${w.entity} ${w.external_id}` },
        { label: 'Warning', render: (w) => w.error_message.replace(/^WARNING: /, '') },
      ], ex.sync_warnings)));
    }
  }

  const ledgerBox = h('div');
  async function loadLedger() {
    try {
      const l = await api(`/finance/ledger?period=${period}`);
      ledgerBox.replaceChildren(
        h('div', { class: 'grid tiles' },
          h('div', { class: 'tile money' }, h('div', { class: 'label' }, 'Net GBV'), h('div', { class: 'value' }, money(l.totals.net_gbv_paise))),
          h('div', { class: 'tile money' }, h('div', { class: 'label' }, 'Revenue'), h('div', { class: 'value' }, money(l.totals.recognised_revenue_paise))),
          h('div', { class: 'tile money' }, h('div', { class: 'label' }, 'C1'), h('div', { class: 'value' }, money(l.totals.c1_paise))),
          h('div', { class: 'tile money' }, h('div', { class: 'label' }, 'C2'), h('div', { class: 'value' }, money(l.totals.c2_paise)))),
        table([
          { label: 'When', render: (f) => dt(f.created_at_utc), class: 'nowrap' }, { label: 'Booking', key: 'external_booking_id' },
          { label: 'Entry', render: (f) => h('div', {}, nice(f.fact_type), f.note ? h('div', { class: 'small muted' }, f.note) : null) },
          { label: 'Division', render: (f) => LABELS[f.department_code] }, { label: 'Owner', render: (f) => f.owner_name || '—' },
          { label: 'Margin', render: (f) => statusPill(f.margin_status) },
          { label: 'GBV', render: (f) => money(f.net_gbv_paise), class: 'num' }, { label: 'Revenue', render: (f) => money(f.recognised_revenue_paise), class: 'num' },
          { label: 'C1', render: (f) => money(f.c1_paise), class: 'num' }, { label: 'C2', render: (f) => money(f.c2_paise), class: 'num' },
        ], l.facts, { onRow: (f) => openBooking(f.booking_id, rerender), empty: 'No ledger entries for this period.' }),
      );
    } catch (e) { ledgerBox.replaceChildren(h('div', { class: 'error-text' }, e.message)); }
  }
  const months = [];
  const [y, m] = periodNow().split('-').map(Number);
  for (let i = 0; i < 18; i++) { const d = new Date(Date.UTC(y, m - 1 - i, 1)); months.push(d.toISOString().slice(0, 7)); }
  out.push(card('Ledger (append-only financial facts)', ledgerBox, [select(months, period, { onchange: (e) => { period = e.target.value; loadLedger(); } })]));
  loadLedger().catch(errToast);
  return out;
}
