import { api, download } from '../api.js';
import { ago, btn, card, count, dateOnly, errToast, h, LABELS, money, nice, select, statusPill, table, tile, todayIst } from '../ui.js';
import { openBooking } from './bookings.js';

const state = { division: null, range: 'mtd', basis: 'booked_date', start: '', end: '' };

export async function renderDashboard({ user }) {
  const canAll = ['FOUNDER', 'FINANCE', 'MARKETING'].includes(user.role);
  const divisions = canAll || user.role === 'OPERATIONS'
    ? ['ALL', 'ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE'].filter((d) => canAll || d !== 'ALL')
    : [user.department_code];
  if (!state.division || !divisions.includes(state.division)) state.division = divisions[0];

  const body = h('div', { class: 'grid' });
  const custom = h('span', { class: `toolbar ${state.range === 'custom' ? '' : 'hidden'}` },
    h('input', { type: 'date', value: state.start || todayIst().slice(0, 8) + '01', onchange: (e) => { state.start = e.target.value; load(); } }),
    h('input', { type: 'date', value: state.end || todayIst(), onchange: (e) => { state.end = e.target.value; load(); } }));
  const toolbar = h('div', { class: 'toolbar' },
    select(divisions.map((d) => [d, LABELS[d]]), state.division, { onchange: (e) => { state.division = e.target.value; load(); } }),
    select([['today', 'Today'], ['mtd', 'Month to date'], ['qtd', 'Quarter to date'], ['ytd', 'Financial year to date'], ['all', 'All time'], ['custom', 'Custom range']], state.range,
      { onchange: (e) => { state.range = e.target.value; custom.classList.toggle('hidden', state.range !== 'custom'); load(); } }),
    custom,
    select([['booked_date', 'By booking date'], ['travel_date', 'By travel date'], ['cash_date', 'By cash date']], state.basis, { onchange: (e) => { state.basis = e.target.value; load(); } }),
    ['FOUNDER', 'FINANCE', 'SALES_HEAD'].includes(user.role) ? btn('Export CSV', () => download(`/reports/export?${qs()}`, `wowgoa_mis_${state.division.toLowerCase()}.csv`).catch(errToast)) : null,
  );

  function qs() {
    const p = new URLSearchParams({ division: state.division, range_preset: state.range === 'custom' ? 'custom' : state.range, date_basis: state.basis });
    if (state.range === 'custom') { p.set('start_date_ist', state.start || `${todayIst().slice(0, 8)}01`); p.set('end_date_ist', state.end || todayIst()); }
    return p.toString();
  }

  async function load() {
    body.replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
    try {
      const d = await api(`/dashboards/${state.division}?${qs()}`);
      const t = d.tiles;
      const provisional = t.provisional_facts_count > 0;
      body.replaceChildren(
        h('div', { class: 'muted small' }, `${LABELS[d.division]} · ${dateOnly(d.window_ist.start)} – ${dateOnly(d.window_ist.end)} · ${nice(d.date_basis)} basis · last data sync ${ago(d.last_sync_at_utc)}`,
          provisional ? h('span', {}, ' · ', h('span', { class: 'pill warn' }, `${t.provisional_facts_count} provisional margin lines`)) : null),
        h('div', { class: 'grid tiles' },
          tile('Leads', count(t.leads)), tile('Qualified opportunities', count(t.qualified_opportunities)), tile('Won opportunities', count(t.won_opportunities)),
          tile('Confirmed bookings', count(t.confirmed_bookings)), tile('Fulfilled bookings', count(t.fulfilled_bookings)), tile('Cancellations', count(t.cancellations), { tone: t.cancellations ? 'bad' : '' }),
          tile('Net GBV', money(t.net_gbv_paise), { tone: 'money', hint: 'Booking value net of cancellations/refunds' }),
          tile('Revenue', money(t.recognised_revenue_paise), { tone: 'money', hint: 'Commission / fee earned (agency model)' }),
          tile('Contribution C1', money(t.contribution_c1_paise), { tone: 'money', hint: provisional ? 'Includes provisional margins' : 'Final' }),
          tile('Contribution C2', money(t.contribution_c2_paise), { tone: 'money', hint: 'After allocated ad spend' }),
          tile('Operating profit', money(t.operating_profit_paise), { tone: 'money' }),
          tile('Cash collected', money(t.collected_cash_paise), { hint: 'Receipts less refunds & chargebacks' }),
          tile('Receivables', money(t.receivables_paise), { tone: t.receivables_paise ? 'bad' : '' }),
          tile('Refunds', money(t.refunds_paise)), tile('Chargebacks', money(t.chargebacks_paise)),
          tile('Open pipeline', money(t.pipeline_value_paise)), tile('Forecast contribution', money(t.forecast_contribution_paise), { hint: 'Pipeline × lead score' }),
          tile('Ad spend', money(t.total_ad_spend_paise), { hint: `${money(t.unattributed_ad_spend_paise)} unattributed` }),
        ),
        d.division === 'ALL' ? card('By division', table([
          { label: 'Division', render: (r) => LABELS[r.department_code] || r.department_code },
          { label: 'Bookings', key: 'bookings_count', class: 'num' },
          { label: 'Net GBV', render: (r) => money(r.net_gbv_paise), class: 'num' },
          { label: 'Revenue', render: (r) => money(r.recognised_revenue_paise), class: 'num' },
          { label: 'C1', render: (r) => money(r.c1_paise), class: 'num' },
          { label: 'C2', render: (r) => money(r.c2_paise), class: 'num' },
        ], d.division_breakdown)) : null,
        card(`Bookings in this period (${d.drilldown.length}${d.drilldown.length >= 200 ? '+' : ''})`, table([
          { label: 'Booking', key: 'external_booking_id', class: 'nowrap' },
          { label: 'Customer', key: 'customer_name' },
          { label: 'Product', render: (r) => r.product_name || r.product_code },
          { label: 'Division', render: (r) => LABELS[r.department_code] || r.department_code },
          { label: 'Booked', render: (r) => dateOnly(r.booked_at_utc), class: 'nowrap' },
          { label: 'Status', render: (r) => h('span', {}, statusPill(r.fulfilment_status), ' ', statusPill(r.payment_status)) },
          { label: 'Net GBV', render: (r) => money(r.net_gbv_paise), class: 'num' },
          { label: 'C1', render: (r) => money(r.c1_paise), class: 'num' },
        ], d.drilldown, { onRow: (r) => openBooking(r.booking_id), empty: 'No bookings in this period.' })),
      );
    } catch (e) { body.replaceChildren(h('div', { class: 'card error-text' }, e.message)); }
  }
  load();
  return [toolbar, body];
}
