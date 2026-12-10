import { api } from '../api.js';
import { btn, card, count, dateOnly, dt, errToast, formModal, h, LABELS, money, nice, pill, statusPill, table, todayIst, toast } from '../ui.js';
import { openLead, users } from './leads.js';

// ---------------------------------------------------------------------------
export async function renderB2b({ user, rerender }) {
  const data = await api('/workspaces/b2b');
  const canCreate = ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE'].includes(user.role);
  const canVerify = ['FOUNDER', 'SALES_HEAD', 'FINANCE'].includes(user.role);
  const ag = data.agencies;
  const active = ag.filter((a) => Number(a.confirmed_bookings) > 0).length;
  return [
    h('div', { class: 'grid tiles' },
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Agents'), h('div', { class: 'value' }, count(ag.length))),
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Verified'), h('div', { class: 'value' }, count(ag.filter((a) => a.verification_status === 'verified').length))),
      h('div', { class: 'tile' }, h('div', { class: 'label' }, 'Producing agents'), h('div', { class: 'value' }, count(active))),
      h('div', { class: 'tile money' }, h('div', { class: 'label' }, 'Agent GBV'), h('div', { class: 'value' }, money(ag.reduce((s, a) => s + Number(a.total_gbv_paise), 0)))),
      h('div', { class: 'tile bad' }, h('div', { class: 'label' }, 'Credit outstanding'), h('div', { class: 'value' }, money(ag.reduce((s, a) => s + Number(a.credit_outstanding_paise), 0))))),
    card('Travel agents & corporate partners', table([
      { label: 'Agency', render: (a) => h('div', {}, h('strong', {}, a.name), h('div', { class: 'small muted' }, [a.city, a.gstin].filter(Boolean).join(' · '))) },
      { label: 'Contact', render: (a) => h('div', {}, a.contact_name || '—', h('div', { class: 'small muted' }, a.phone_e164 || a.email || '')) },
      { label: 'Status', render: (a) => h('span', {}, statusPill(a.verification_status), a.source_system === 'WOWGOA' ? ' ' : '', a.source_system === 'WOWGOA' ? pill('wowgoa.in', 'info') : null) },
      { label: 'Commission', render: (a) => (a.contracted_commission_bps ? `${(a.contracted_commission_bps / 100).toFixed(1)}%` : '—'), class: 'num' },
      { label: 'First booking', render: (a) => (a.first_booking_at_utc ? dateOnly(a.first_booking_at_utc) : '—'), class: 'nowrap' },
      { label: 'Bookings', key: 'confirmed_bookings', class: 'num' },
      { label: 'GBV', render: (a) => money(a.total_gbv_paise), class: 'num' },
      { label: 'Credit limit', render: (a) => money(a.credit_limit_paise), class: 'num' },
      { label: 'Outstanding', render: (a) => money(a.credit_outstanding_paise), class: 'num' },
      canVerify ? { label: '', render: (a) => (a.verification_status !== 'verified' ? btn('Verify', () => api(`/workspaces/b2b/agencies/${a.id}/verify`, { method: 'POST' }).then(() => { toast('Verified'); rerender(); }).catch(errToast), 'small') : '') } : null,
    ].filter(Boolean), ag, { empty: 'No agents yet. Agents registered on wowgoa.in appear here after the sync.' }),
    canCreate ? btn('+ Add agency / corporate', () => formModal({
      title: 'Add agency or corporate account', intro: 'New accounts start as "pending"; only verified agents get B2B attribution.',
      fields: [
        { name: 'name', label: 'Company name', required: true },
        { name: 'account_type', label: 'Type', type: 'select', options: [['B2B_AGENCY', 'Travel agency'], ['CORPORATE', 'Corporate'], ['GROUP', 'Group organiser']] },
        { name: 'city', label: 'City' }, { name: 'gstin', label: 'GSTIN' },
        { name: 'contact_name', label: 'Contact person', required: true }, { name: 'phone', label: 'Phone', type: 'tel' }, { name: 'email', label: 'Email', type: 'email' },
        { name: 'commission', label: 'Commission %', type: 'number', value: 10, step: '0.1' },
        { name: 'credit', label: 'Credit limit (₹)', type: 'money', value: 0 }, { name: 'credit_days', label: 'Credit days', type: 'number', value: 0 },
      ],
      onSubmit: async (v) => {
        await api('/workspaces/b2b/agencies', { method: 'POST', body: { name: v.name, account_type: v.account_type, city: v.city || '', gstin: v.gstin, contact_name: v.contact_name, phone: v.phone, email: v.email,
          contracted_commission_bps: Math.round((v.commission || 0) * 100), credit_limit_paise: v.credit || 0, credit_days: v.credit_days || 0 } });
        toast('Account added'); rerender();
      },
    }), 'primary') : null),
  ];
}

// ---------------------------------------------------------------------------
export async function renderTribe({ user, rerender }) {
  const data = await api('/workspaces/tribe');
  const canCreate = ['FOUNDER', 'SALES_HEAD', 'OPERATIONS'].includes(user.role);
  return [
    card('Tribe departures', table([
      { label: 'Departure', render: (d) => h('div', {}, h('strong', {}, d.title), h('div', { class: 'small muted' }, `${d.code} · ${d.destination}`)) },
      { label: 'Dates', render: (d) => `${dateOnly(d.departure_date)} – ${dateOnly(d.return_date)}`, class: 'nowrap' },
      { label: 'Captain', render: (d) => d.captain_name || '—' },
      { label: 'Seats', render: (d) => `${d.paid_confirmed_seats} / ${d.sellable_capacity}`, class: 'num' },
      { label: 'Occupancy', render: (d) => h('div', { style: 'display:flex;gap:8px;align-items:center' }, h('div', { class: 'bar' }, h('span', { style: `width:${Math.min(100, d.occupancy_pct)}%` })), `${d.occupancy_pct}%`) },
      { label: 'Status', render: (d) => statusPill(d.status) },
      { label: 'GBV', render: (d) => money(d.gbv_paise), class: 'num' }, { label: 'C1', render: (d) => money(d.c1_paise), class: 'num' },
    ], data.departures, { empty: 'No departures yet.' }),
    canCreate ? btn('+ New departure', async () => {
      const all = await users();
      formModal({
        title: 'New Tribe departure', fields: [
          { name: 'code', label: 'Code', required: true, placeholder: 'TRIBE-GOA-JAN15' }, { name: 'title', label: 'Title', required: true },
          { name: 'destination', label: 'Destination', value: 'Goa' }, { name: 'sellable_capacity', label: 'Sellable seats', type: 'number', required: true, value: 20 },
          { name: 'departure_date', label: 'Departure', type: 'date', required: true, value: todayIst() }, { name: 'return_date', label: 'Return', type: 'date', required: true, value: todayIst() },
          { name: 'captain_user_id', label: 'Captain', type: 'select', options: [['', '—'], ...all.map((x) => [x.id, x.full_name])] },
        ],
        onSubmit: async (v) => { await api('/workspaces/tribe/departures', { method: 'POST', body: v }); toast('Departure created'); rerender(); },
      });
    }, 'primary') : null),
    card('Group, MICE & corporate opportunities', table([
      { label: 'Requirement', render: (g) => h('div', {}, g.requirement_summary.slice(0, 90), h('div', { class: 'small muted' }, g.corporate_name || '')) },
      { label: 'Stage', render: (g) => statusPill(g.stage) }, { label: 'Owner', render: (g) => g.owner_name || '—' },
      { label: 'Pax', key: 'group_size', class: 'num' }, { label: 'Rooms', key: 'room_blocks', class: 'num' },
      { label: 'Travel', render: (g) => dateOnly(g.travel_start_date), class: 'nowrap' }, { label: 'Deadline', render: (g) => g.payment_deadline || '—' },
      { label: 'Value', render: (g) => money(g.estimated_value_paise), class: 'num' },
    ], data.group_opportunities, { onRow: (g) => openLead(g.opportunity_id, { onChange: rerender }), empty: 'No group opportunities.' })),
  ];
}

// ---------------------------------------------------------------------------
export async function renderMarketing({ user, rerender }) {
  const data = await api('/marketing/campaigns');
  const canEdit = ['FOUNDER', 'MARKETING'].includes(user.role);
  const canSpend = ['FOUNDER', 'MARKETING', 'FINANCE'].includes(user.role);
  return [
    h('div', { class: 'notice' }, 'Acquisition reporting is separate from revenue ownership: a booking closed by Assisted still shows here against the campaign that brought the customer. Platform-reported conversions are estimates, not accounting totals.'),
    card('Campaigns', table([
      { label: 'Campaign', render: (c) => h('div', {}, h('strong', {}, c.name), h('div', { class: 'small muted' }, `${nice(c.platform)} · ${c.external_campaign_id}`)) },
      { label: 'Spend', render: (c) => money(c.total_spend_paise), class: 'num' }, { label: 'Clicks', render: (c) => count(c.total_clicks), class: 'num' },
      { label: 'Bookings', key: 'bookings', class: 'num' }, { label: 'Attributed GBV', render: (c) => money(c.attributed_gbv_paise), class: 'num' },
      { label: 'ROAS', render: (c) => (c.roas === null ? '—' : `${c.roas}×`), class: 'num' }, { label: 'Margin ROAS', render: (c) => (c.margin_roas === null ? '—' : `${c.margin_roas}×`), class: 'num' },
      { label: 'Paid CAC', render: (c) => (c.paid_media_cac_paise === null ? '—' : money(c.paid_media_cac_paise)), class: 'num' },
    ], data.campaigns, { empty: 'No campaigns yet. Add your Google/Meta campaigns so leads and spend can be matched.' }),
    h('div', { class: 'toolbar' },
      canEdit ? btn('+ Campaign', () => formModal({
        title: 'Add campaign', intro: 'Use the campaign ID from Google Ads / Meta so webhooks and spend imports match.',
        fields: [
          { name: 'platform', label: 'Platform', type: 'select', options: [['GOOGLE_ADS', 'Google Ads'], ['META', 'Meta'], ['OTHER', 'Other']] },
          { name: 'external_campaign_id', label: 'Campaign ID', required: true }, { name: 'name', label: 'Name', required: true },
          { name: 'utm_source', label: 'utm_source' }, { name: 'utm_medium', label: 'utm_medium' }, { name: 'utm_campaign', label: 'utm_campaign' },
        ],
        onSubmit: async (v) => { await api('/marketing/campaigns', { method: 'POST', body: v }); toast('Campaign added'); rerender(); },
      }), 'primary') : null,
      canSpend && data.campaigns.length ? btn('+ Daily spend', () => formModal({
        title: 'Import daily ad spend', intro: 'Re-entering the same campaign + date replaces the earlier figure.',
        fields: [
          { name: 'external_campaign_id', label: 'Campaign', type: 'select', options: data.campaigns.map((c) => [c.external_campaign_id, c.name]) },
          { name: 'spend_date_ist', label: 'Date', type: 'date', value: todayIst(), required: true }, { name: 'amount', label: 'Spend (₹)', type: 'money', required: true },
          { name: 'impressions', label: 'Impressions', type: 'number', value: 0 }, { name: 'clicks', label: 'Clicks', type: 'number', value: 0 },
        ],
        onSubmit: async (v) => { await api('/marketing/ad-spend', { method: 'POST', body: { ...v, amount_paise: v.amount, impressions: v.impressions || 0, clicks: v.clicks || 0 } }); toast('Spend saved'); rerender(); },
      })) : null)),
    card('Conversion exports (GA4 / Meta CAPI / Google Ads)', table([
      { label: 'When', render: (x) => dt(x.exported_at_utc), class: 'nowrap' }, { label: 'Platform', key: 'platform' }, { label: 'Event', key: 'event_name' },
      { label: 'Transaction', key: 'transaction_id' }, { label: 'Value', render: (x) => money(x.value_paise), class: 'num' }, { label: 'Status', render: (x) => statusPill(x.status) },
    ], data.conversion_exports, { empty: 'Exports are created once per confirmed booking.' })),
  ];
}
