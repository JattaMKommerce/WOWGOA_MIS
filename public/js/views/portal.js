// "wowgoa.in" section: everything that happens on the portal, split into separate pages.
import { api } from '../api.js';
import { ago, card, count, dt, h, infoModal, kv, money, nice, pill, select, table } from '../ui.js';
import { openBooking } from './bookings.js';

let refreshTimer = null;
const stop = () => { if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; } };
window.addEventListener('hashchange', stop);

const TABLE_LABELS = {
  bookings: 'Booking', taxi_dispatches: 'Taxi trip', driver_assignments: 'Driver assignment', flight_bookings: 'Flight booking',
  wallet_transactions: 'Vendor wallet txn', b2b_wallet_transactions: 'Agent wallet txn', customer_wallet_transactions: 'Customer wallet / cashback',
  settlements: 'Vendor settlement', driver_monthly_settlements: 'Driver settlement', admin_subscriptions: 'Subscription payment', vendor_wallets: 'Vendor wallet',
  users: 'User account', vendors: 'Vendor', hotels: 'Hotel', drivers: 'Driver', vendor_websites: 'Vendor website',
  leads: 'Lead', ai_leads: 'AI chat lead', custom_enquiries: 'Custom trip enquiry', storefront_leads: 'Storefront lead', lead_comments: 'Lead note', enquiry_timeline: 'Enquiry update',
  customer_reviews: 'Review', hotel_reviews: 'Hotel review', hotel_room_types: 'Room type', packages: 'Package', cars: 'Car', bikes: 'Bike', vehicle_units: 'Vehicle unit', coupons: 'Coupon',
};

const PAGES = {
  vehicles: { title: 'Vehicle bookings', intro: 'Car, bike, driver and taxi bookings from wowgoa.in — including test and ₹0 bookings.', q: { category: 'BOOKING', kind: 'VEHICLE' } },
  rooms: { title: 'Room bookings', intro: 'Hotel / stay bookings from wowgoa.in — including test and ₹0 bookings.', q: { category: 'BOOKING', kind: 'ROOM' } },
  otherBookings: { title: 'Package, flight & other bookings', intro: 'Packages, flights, sightseeing and any other booking type.', q: { category: 'BOOKING', kind: 'VEHICLE,ROOM', exclude_kind: 'true' } },
  enquiries: { title: 'Enquiries', intro: 'Every enquiry, AI chat lead, custom-trip request, storefront lead and lead note on wowgoa.in. Sales work these in Leads & Pipeline.', q: { category: 'ENQUIRY' } },
  onboarding: { title: 'Onboarding', intro: 'Everyone who signs up or is onboarded on wowgoa.in: customers, agents, vendors, hotels, drivers, vendor websites.', q: { category: 'ONBOARDING' }, filterKinds: true },
  payments: { title: 'Payments', intro: 'Every payment movement on wowgoa.in: vendor wallets, agent wallets, customer cashback, settlements and subscriptions. Booking payments are on the booking pages.', q: { category: 'PAYMENT' }, tables: true },
  other: { title: 'Other activity', intro: 'Inventory & pricing changes, reviews, vendor wallet balances and operations.', categories: ['INVENTORY', 'REVIEW', 'WALLET', 'OPERATIONS'] },
};

function statusTone(s) {
  const v = String(s || '').toLowerCase();
  if (/(cancel|reject|fail|suspend|blocked)/.test(v)) return 'bad';
  if (/(pending|hold|verification|partial|inquiry|new)/.test(v)) return 'warn';
  if (/(paid|complete|confirm|approved|active|verified|success|settled|booked|full)/.test(v)) return 'ok';
  return '';
}

async function showRecord(id) {
  const r = await api(`/portal/records/${id}`);
  const pairs = Object.entries(r.data).filter(([, v]) => v !== null && v !== '').map(([k, v]) => [nice(k), typeof v === 'object' ? JSON.stringify(v) : String(v)]);
  infoModal(`${TABLE_LABELS[r.source_table] || r.source_table} · ${r.source_id}`,
    h('div', { class: 'toolbar' }, pill(nice(r.kind || r.category), 'brand'), r.status ? pill(r.status, statusTone(r.status)) : null,
      pill(`first seen ${ago(r.first_seen_at_utc)}`), r.change_count ? pill(`changed ${r.change_count}× · last ${ago(r.updated_at_utc)}`, 'info') : null),
    r.mis_booking_id ? h('p', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); document.getElementById('modal').classList.add('hidden'); openBooking(r.mis_booking_id); } }, 'Open this booking in the MIS (ledger, payments, owner) →')) : null,
    kv(pairs));
}

export function portalPage(key) {
  return async () => {
    stop();
    const page = PAGES[key];
    const state = { search: '', kind: '', category: page.categories ? page.categories[0] : null, table: '' };
    const body = h('div');
    const head = h('div', { class: 'muted small' });
    const search = h('input', { type: 'search', placeholder: 'Search name, item, ID, status…' });
    let timer;
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.search = search.value; load(); }, 300); });
    const extra = h('span', { class: 'toolbar' });

    if (page.filterKinds || page.tables || page.categories) {
      const summary = await api('/portal/summary');
      if (page.filterKinds) {
        const kinds = summary.groups.filter((g) => g.category === page.q.category).sort((a, b) => b.n - a.n);
        extra.append(select([['', `All (${count(kinds.reduce((s, k) => s + k.n, 0))})`], ...kinds.map((k) => [k.kind, `${nice(k.kind)} (${count(k.n)})`])], '', { onchange: (e) => { state.kind = e.target.value; load(); } }));
      }
      if (page.tables) {
        extra.append(select([['', 'All payment types'], ...Object.entries(TABLE_LABELS).filter(([t]) => ['wallet_transactions', 'b2b_wallet_transactions', 'customer_wallet_transactions', 'settlements', 'driver_monthly_settlements', 'admin_subscriptions'].includes(t))], '', { onchange: (e) => { state.table = e.target.value; load(); } }));
      }
      if (page.categories) {
        extra.append(select(page.categories.map((c) => [c, `${summary.labels[c] || c} (${count(summary.groups.filter((g) => g.category === c).reduce((s, g) => s + g.n, 0))})`]), state.category, { onchange: (e) => { state.category = e.target.value; load(); } }));
      }
    }

    async function load(quiet = false) {
      if (!quiet) body.replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
      const p = new URLSearchParams({ limit: '500', ...(page.q || {}) });
      if (state.category) p.set('category', state.category);
      if (state.kind) { p.set('kind', state.kind); p.delete('exclude_kind'); }
      if (state.table) p.set('table', state.table);
      if (state.search) p.set('search', state.search);
      try {
        const [data, summary] = await Promise.all([api(`/portal/records?${p}`), api('/portal/summary')]);
        const ls = summary.last_sync;
        head.textContent = `Live from wowgoa.in · last checked ${ls ? ago(ls.finished_at_utc || ls.started_at_utc) : 'never'} · updates automatically`;
        const dayAgo = new Date(Date.now() - 86400000).toISOString();
        body.replaceChildren(card(`${count(data.total)} records${data.total_amount_paise ? ` · total ${money(data.total_amount_paise)}` : ''}${data.total > data.items.length ? ` (latest ${data.items.length} shown)` : ''}`, table([
          { label: 'When', render: (x) => h('div', { class: 'nowrap' }, dt(x.occurred_at_utc || x.first_seen_at_utc),
            (x.occurred_at_utc || x.first_seen_at_utc) > dayAgo ? h('div', {}, pill('new', 'ok')) : x.change_count && x.updated_at_utc > dayAgo ? h('div', {}, pill('updated', 'info')) : null) },
          { label: 'Type', render: (x) => h('div', {}, TABLE_LABELS[x.source_table] || x.source_table, h('div', { class: 'small muted' }, nice(x.kind || ''))) },
          { label: 'What', render: (x) => h('div', {}, String(x.title || '').slice(0, 120), h('div', { class: 'small muted' }, `ID ${x.source_id}`)) },
          { label: 'Who / where', render: (x) => x.party || '—' },
          { label: 'Amount', render: (x) => (x.amount_paise === null || x.amount_paise === undefined ? '—' : money(x.amount_paise)), class: 'num' },
          { label: 'Status', render: (x) => (x.status ? pill(x.status, statusTone(x.status)) : '—') },
        ], data.items, { onRow: (x) => showRecord(x.id), empty: 'Nothing yet. New activity on wowgoa.in appears here automatically.' })));
      } catch (e) { body.replaceChildren(h('div', { class: 'card error-text' }, e.message)); }
    }
    await load();
    refreshTimer = setInterval(() => { if (!document.hidden && !state.search) load(true); }, 30000);
    return [h('div', { class: 'notice' }, page.intro), h('div', { class: 'card' }, h('div', { class: 'toolbar' }, search, extra)), head, body];
  };
}
