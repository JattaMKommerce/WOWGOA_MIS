import { api, session } from '../api.js';
import {
  btn, card, closeDrawer, count, dateOnly, dt, errToast, formModal, h, kv, LABELS, money, nice, openDrawer, pill, rupeesToPaise, select,
  slaPill, stagePill, STAGES, statusPill, table, toast, todayIst,
} from '../ui.js';

let usersCache = null;
export async function users() {
  if (!usersCache) usersCache = (await api('/auth/users')).users.filter((u) => Number(u.active));
  return usersCache;
}
export const resetUsersCache = () => { usersCache = null; };

const state = { view: 'list', stage: '', department: '', search: '', openOnly: true, unassigned: false, review: false, mine: false };
const OPEN_STAGES = ['NEW', 'ASSIGNED', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NEGOTIATION', 'PAYMENT_PENDING', 'DEFERRED'];
const CATEGORIES = ['PACKAGE', 'STAY', 'ACTIVITY', 'TRANSFER', 'TRIBE', 'MICE', 'CORPORATE'];
const CHANNELS = ['PHONE', 'WHATSAPP', 'EMAIL', 'WALK_IN', 'REFERRAL', 'PORTAL_ENQUIRY', 'AI_CHAT', 'GOOGLE_ADS', 'META', 'OFFLINE', 'GROUP_FORM', 'CORPORATE_FORM'];

export async function renderLeads({ user, rerender }) {
  const canCreate = ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'MARKETING'].includes(user.role);
  const crossDiv = ['FOUNDER', 'FINANCE', 'MARKETING', 'OPERATIONS'].includes(user.role);
  const list = h('div');
  const search = h('input', { type: 'search', placeholder: 'Search name, phone, email, requirement…', value: state.search });
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.search = search.value; load(); }, 350); });
  const chk = (label, key) => h('label', { class: 'nowrap' }, h('input', { type: 'checkbox', checked: state[key], style: 'width:auto', onchange: (e) => { state[key] = e.target.checked; load(); } }), ` ${label}`);

  const toolbar = h('div', { class: 'card' }, h('div', { class: 'toolbar' },
    search,
    select([['', 'All stages'], ...STAGES.map((s) => [s, nice(s)])], state.stage, { onchange: (e) => { state.stage = e.target.value; load(); } }),
    crossDiv ? select([['', 'All divisions'], ...['ASSISTED', 'ONLINE', 'B2B', 'GROUPS_MICE_TRIBE', 'REVIEW'].map((d) => [d, LABELS[d]])], state.department, { onchange: (e) => { state.department = e.target.value; load(); } }) : null,
    chk('Open only', 'openOnly'), chk('Unassigned', 'unassigned'), chk('Review queue', 'review'),
    user.role === 'SALES_HEAD' || user.role === 'FOUNDER' ? chk('Mine', 'mine') : null,
    select([['list', 'List view'], ['board', 'Board view']], state.view, { onchange: (e) => { state.view = e.target.value; load(); } }),
    canCreate ? btn('+ New lead', () => newLeadForm(user, () => load()), 'primary') : null,
  ));

  async function load() {
    list.replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
    const p = new URLSearchParams({ limit: state.view === 'board' ? '300' : '100' });
    if (state.stage) p.set('stage', state.stage);
    if (state.department) p.set('department', state.department);
    if (state.search) p.set('search', state.search);
    if (state.openOnly) p.set('open_only', 'true');
    if (state.unassigned) p.set('unassigned', 'true');
    if (state.review) p.set('review_only', 'true');
    if (state.mine) p.set('owner_user_id', user.id);
    try {
      const data = await api(`/leads?${p}`);
      const open = (r) => openLead(r.id, { onChange: load });
      if (state.view === 'board') {
        const cols = (state.openOnly ? OPEN_STAGES : STAGES).map((s) => {
          const items = data.items.filter((r) => r.stage === s);
          return h('div', { class: 'kanban-col' }, h('h3', {}, nice(s), h('span', {}, items.length)),
            items.map((r) => h('div', { class: 'kanban-card', onclick: () => open(r) },
              h('strong', {}, r.customer_name), h('span', { class: 'small' }, r.requirement_summary.slice(0, 80)),
              h('span', { class: 'small muted' }, `${r.owner_name || 'Unassigned'} · ${dateOnly(r.travel_start_date)}`), h('span', {}, slaPill(r.sla, r.stage)))));
        });
        list.replaceChildren(h('div', { class: 'muted small' }, `${count(data.total)} leads`), h('div', { class: 'kanban' }, cols));
      } else {
        list.replaceChildren(card(`${count(data.total)} leads`, table([
          { label: 'Customer', render: (r) => h('div', {}, h('strong', {}, r.customer_name), h('div', { class: 'small muted' }, r.primary_phone_e164 || r.primary_email || '')) },
          { label: 'Requirement', render: (r) => h('div', {}, r.requirement_summary.slice(0, 90), h('div', { class: 'small muted' }, `${nice(r.product_category)} · ${nice(r.source_channel)}${r.source_system === 'WOWGOA' ? ' · from wowgoa.in' : ''}`)) },
          { label: 'Division', render: (r) => LABELS[r.department_code] || r.department_code },
          { label: 'Stage', render: (r) => stagePill(r.stage) },
          { label: 'Owner', render: (r) => r.owner_name || pill('Unassigned', 'warn') },
          { label: 'SLA', render: (r) => slaPill(r.sla, r.stage) },
          { label: 'Travel', render: (r) => (Number(r.travel_dates_provided) ? dateOnly(r.travel_start_date) : h('span', { class: 'muted' }, 'not given')), class: 'nowrap' },
          { label: 'Value', render: (r) => (r.estimated_value_paise ? money(r.estimated_value_paise) : '—'), class: 'num' },
          { label: 'Updated', render: (r) => dt(r.updated_at_utc), class: 'nowrap' },
        ], data.items, { onRow: open, empty: 'No leads match these filters.' })));
      }
    } catch (e) { list.replaceChildren(h('div', { class: 'card error-text' }, e.message)); }
  }
  load();
  void rerender;
  return [toolbar, list];
}

function newLeadForm(user, onDone) {
  const divisions = ['FOUNDER', 'MARKETING'].includes(user.role);
  formModal({
    title: 'New lead', intro: 'Phone or email is required. The lead is routed (Tribe → B2B agent → group → Assisted) and auto-assigned by workload.',
    fields: [
      { name: 'full_name', label: 'Customer name', required: true },
      { name: 'phone', label: 'Phone', type: 'tel', placeholder: '98xxxxxxxx' },
      { name: 'email', label: 'Email', type: 'email' },
      { name: 'source_channel', label: 'Source', type: 'select', options: CHANNELS.map((c) => [c, nice(c)]), value: 'PHONE' },
      { name: 'product_category', label: 'Category', type: 'select', options: CATEGORIES.map((c) => [c, nice(c)]), value: user.department_code === 'GROUPS_MICE_TRIBE' ? 'MICE' : 'PACKAGE' },
      { name: 'product_code', label: 'Product / package code', required: true, value: 'GOA-PACKAGE' },
      { name: 'requirement_summary', label: 'Requirement', type: 'textarea', full: true },
      { name: 'travel_start_date', label: 'Travel from', type: 'date' },
      { name: 'travel_end_date', label: 'Travel to', type: 'date' },
      { name: 'pax_count', label: 'Travellers', type: 'number', value: 2, min: 1 },
      { name: 'budget', label: 'Budget (₹)', type: 'money' },
      { name: 'city', label: 'Customer city', value: '' },
      { name: 'consent_granted', label: 'Customer agreed to marketing contact', type: 'checkbox', value: true },
      divisions ? { name: 'auto_assign', label: 'Auto-assign to the next available person', type: 'checkbox', value: true } : null,
    ].filter(Boolean),
    submitLabel: 'Create lead',
    onSubmit: async (v) => {
      const body = { ...v, budget_paise: v.budget || 0, pax_count: v.pax_count || 2, city: v.city || 'Goa' };
      delete body.budget;
      if (!body.travel_end_date && body.travel_start_date) body.travel_end_date = body.travel_start_date;
      for (const k of Object.keys(body)) if (body[k] === null) delete body[k];
      const res = await api('/leads', { method: 'POST', body });
      toast(res.matched_existing_opportunity ? 'Matched to an existing open opportunity for this customer' : `Lead created in ${LABELS[res.opportunity.department_code]}`);
      onDone();
      openLead(res.opportunity_id, { onChange: onDone });
    },
  });
}

// ---------------------------------------------------------------------------
// Lead drawer
// ---------------------------------------------------------------------------
export async function openLead(id, { onChange = () => {} } = {}) {
  openDrawer(h('div', { class: 'empty' }, 'Loading…'));
  let d;
  try { d = await api(`/leads/${id}`); } catch (e) { openDrawer(h('div', { class: 'card error-text' }, e.message)); return; }
  const u = session.user;
  const refresh = () => { onChange(); openLead(id, { onChange }); };
  const sameDiv = u.role === 'FOUNDER' || u.department_code === d.department_code;
  const isOwner = d.owner_user_id === u.id;
  const canWork = sameDiv && (['FOUNDER', 'SALES_HEAD'].includes(u.role) || (u.role === 'EXECUTIVE' && isOwner));
  const next = (session.meta?.stage_transitions || {})[d.stage] || [];

  const actions = h('div', { class: 'toolbar' },
    canWork ? btn('Log call / message', () => activityForm(d, refresh), 'primary') : null,
    canWork && next.length ? btn('Change stage', () => stageForm(d, next, refresh)) : null,
    sameDiv && ['FOUNDER', 'SALES_HEAD'].includes(u.role) ? btn(d.owner_user_id ? 'Reassign' : 'Assign', () => assignForm(d, refresh)) : null,
    u.role === 'EXECUTIVE' && sameDiv && !d.owner_user_id ? btn('Claim this lead', () => api(`/leads/${id}/assign`, { method: 'POST', body: { new_owner_user_id: u.id, reason: 'Claimed by executive' } }).then(() => { toast('Lead claimed'); refresh(); }).catch(errToast)) : null,
    canWork ? btn('Add task', () => taskForm(d, refresh)) : null,
    canWork && !['WON', 'LOST', 'INVALID', 'DUPLICATE'].includes(d.stage) ? btn('New quote', () => quoteForm(d, null, refresh)) : null,
  );

  const timeline = [
    ...d.activities.map((a) => ({ at: a.occurred_at_utc, human: Number(a.counts_as_human_response), text: `${nice(a.activity_type)}${a.contact_result ? ` (${a.contact_result})` : ''}: ${a.summary}`, who: a.actor_name })),
    ...d.stage_history.map((s) => ({ at: s.changed_at_utc, human: 0, text: `Stage ${s.from_stage ? nice(s.from_stage) + ' → ' : ''}${nice(s.to_stage)}${s.reason ? ` — ${s.reason}` : ''}`, who: s.actor_name })),
    ...d.assignments.map((a) => ({ at: a.assigned_at_utc, human: 0, text: `Assigned to ${a.new_owner_name || 'user'} — ${a.reason}`, who: null })),
  ].sort((a, b) => String(b.at).localeCompare(String(a.at)));

  openDrawer(
    h('div', {}, h('h2', {}, d.customer_name), h('div', { class: 'toolbar', style: 'margin-top:6px' }, stagePill(d.stage), pill(LABELS[d.department_code] || d.department_code, 'brand'),
      slaPill(d.sla, d.stage), Number(d.is_ambiguous_flag) ? pill('Identity needs review', 'bad') : null, d.source_system === 'WOWGOA' ? pill('Imported from wowgoa.in', 'info') : null)),
    actions,
    card('Details', kv([
      ['Phone', d.primary_phone_e164], ['Email', d.primary_email], ['Requirement', d.requirement_summary],
      ['Category / product', `${nice(d.product_category)} · ${d.product_code}`], ['Source', nice(d.source_channel)],
      ['Travel dates', Number(d.travel_dates_provided) ? `${dateOnly(d.travel_start_date)} – ${dateOnly(d.travel_end_date)}` : 'Not provided'],
      ['Travellers', d.pax_count], ['Budget', d.budget_paise ? money(d.budget_paise) : null], ['Estimated value', d.estimated_value_paise ? money(d.estimated_value_paise) : null],
      ['Owner', d.owner_name || 'Unassigned'], ['Account', d.account_name], ['Next action', d.next_action],
      d.review_reason ? ['Review reason', d.review_reason] : null, d.outcome_reason ? ['Outcome reason', d.outcome_reason] : null,
      d.reopen_at_utc ? ['Reopen on', dt(d.reopen_at_utc)] : null, ['Created', dt(d.created_at_utc)],
      ['First human response', d.first_human_response_at_utc ? dt(d.first_human_response_at_utc) : 'Not yet'],
    ])),
    d.quotes.length ? card('Quotes', h('div', { class: 'grid' }, d.quotes.map((q) => quoteBlock(d, q, u, refresh)))) : null,
    d.bookings.length ? card('Bookings', table([
      { label: 'Booking', key: 'external_booking_id' }, { label: 'Status', render: (b) => h('span', {}, statusPill(b.fulfilment_status), ' ', statusPill(b.payment_status)) },
      { label: 'Amount', render: (b) => money(b.gross_amount_paise), class: 'num' }, { label: 'Booked', render: (b) => dateOnly(b.booked_at_utc) },
    ], d.bookings)) : null,
    d.tasks.length ? card('Tasks', table([
      { label: 'Task', key: 'title' }, { label: 'Due', render: (t) => dt(t.due_at_utc) }, { label: 'Assignee', render: (t) => t.assignee_name || '—' },
      { label: 'Status', render: (t) => (t.status === 'OPEN' ? btn('Mark done', (ev) => { ev.stopPropagation(); api(`/tasks/${t.id}/complete`, { method: 'POST' }).then(refresh).catch(errToast); }, 'small') : statusPill(t.status)) },
    ], d.tasks)) : null,
    card('Timeline', timeline.length ? h('ul', { class: 'timeline' }, timeline.map((x) => h('li', { class: x.human ? 'human' : '' }, h('div', {}, x.text), h('div', { class: 'small muted' }, `${dt(x.at)}${x.who ? ` · ${x.who}` : ''}`)))) : h('div', { class: 'empty' }, 'No activity yet.')),
  );
}

function activityForm(d, done) {
  formModal({
    title: 'Log customer contact', intro: 'Calls, WhatsApp, email and meetings count as the first human response for the SLA (auto-acknowledgements never do).',
    fields: [
      { name: 'activity_type', label: 'Type', type: 'select', options: [['CALL', 'Call'], ['WHATSAPP', 'WhatsApp'], ['EMAIL', 'Email'], ['MEETING', 'Meeting'], ['SYSTEM_NOTE', 'Internal note']], value: 'CALL' },
      { name: 'contact_result', label: 'Result', type: 'select', options: [['CONNECTED', 'Connected'], ['NO_ANSWER', 'No answer'], ['CALLBACK', 'Call back later'], ['SENT', 'Message sent'], ['', '—']], value: 'CONNECTED' },
      { name: 'summary', label: 'What happened', type: 'textarea', required: true, full: true },
    ],
    onSubmit: async (v) => { await api(`/leads/${d.id}/activities`, { method: 'POST', body: v }); toast('Logged'); done(); },
  });
}

function stageForm(d, next, done) {
  formModal({
    title: `Move from ${nice(d.stage)}`,
    fields: [
      { name: 'to_stage', label: 'New stage', type: 'select', options: next.map((s) => [s, nice(s)]), value: next[0] },
      { name: 'reason', label: 'Reason / note (required for Lost, Invalid, Duplicate)', type: 'textarea', full: true },
      { name: 'reopen_at_utc', label: 'Reopen on (required for Deferred)', type: 'date' },
    ],
    onSubmit: async (v) => {
      const body = { to_stage: v.to_stage, reason: v.reason, expected_version: d.version };
      if (v.reopen_at_utc) body.reopen_at_utc = `${v.reopen_at_utc}T04:00:00Z`;
      await api(`/leads/${d.id}/transition`, { method: 'POST', body });
      toast('Stage updated'); done();
    },
  });
}

async function assignForm(d, done) {
  const all = await users();
  const u = session.user;
  const pool = all.filter((x) => ['EXECUTIVE', 'SALES_HEAD'].includes(x.role) && (u.role === 'FOUNDER' || x.department_code === d.department_code || d.department_code === 'REVIEW'));
  formModal({
    title: d.owner_user_id ? 'Reassign lead' : 'Assign lead',
    intro: d.owner_user_id ? 'Transferring an owned lead is recorded in the audit trail.' : 'Leave owner empty to auto-assign by availability, skills and workload.',
    fields: [
      { name: 'new_owner_user_id', label: 'Owner', type: 'select', options: [['', 'Auto (round robin)'], ...pool.map((x) => [x.id, `${x.full_name} — ${LABELS[x.department_code]}`])] },
      u.role === 'FOUNDER' || d.department_code === 'REVIEW' ? { name: 'new_department_code', label: 'Division', type: 'select', options: [['', 'Keep current'], ...['ASSISTED', 'ONLINE', 'B2B', 'GROUPS_MICE_TRIBE'].map((x) => [x, LABELS[x]])] } : null,
      { name: 'reason', label: 'Reason', required: true, value: d.owner_user_id ? 'Workload rebalancing' : 'Manual assignment', full: true },
    ].filter(Boolean),
    onSubmit: async (v) => {
      await api(`/leads/${d.id}/assign`, { method: 'POST', body: { ...v, authorized_transfer: Boolean(d.owner_user_id), expected_version: d.version } });
      toast('Assigned'); done();
    },
  });
}

function taskForm(d, done) {
  const tomorrow = new Date(Date.now() + 86400000);
  tomorrow.setMinutes(0, 0, 0);
  formModal({
    title: 'Add follow-up task',
    fields: [
      { name: 'title', label: 'Task', required: true, value: 'Follow up with customer', full: true },
      { name: 'due_at_utc', label: 'Due', type: 'datetime', required: true, value: new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60000).toISOString().slice(0, 16) },
    ],
    onSubmit: async (v) => { await api(`/leads/${d.id}/tasks`, { method: 'POST', body: v }); toast('Task added'); done(); },
  });
}

function quoteBlock(d, q, u, done) {
  const v = q.versions[0];
  const canApprove = ['FOUNDER', 'SALES_HEAD'].includes(u.role) && q.status === 'APPROVAL_REQUIRED';
  const canAccept = ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE'].includes(u.role) && ['SENT', 'APPROVED'].includes(q.status);
  return h('div', { class: 'card', style: 'box-shadow:none;border:1px solid var(--line)' },
    h('div', { class: 'card-head' }, h('h3', {}, `${q.quote_number} · v${q.current_version}`), h('div', { class: 'toolbar' }, statusPill(q.status),
      canApprove ? btn('Approve', () => api(`/quotes/${q.id}/approve`, { method: 'POST', body: {} }).then(() => { toast('Approved'); done(); }).catch(errToast), 'small primary') : null,
      canAccept ? btn('Customer accepted', () => api(`/quotes/${q.id}/accept`, { method: 'POST', body: {}, headers: { 'Idempotency-Key': `accept-${q.id}-${v.version_number}` } })
        .then((r) => { toast(r.message || 'Booking created'); done(); }).catch(errToast), 'small primary') : null,
      q.status !== 'ACCEPTED' ? btn('Revise', () => quoteForm(d, q, done), 'small') : null)),
    kv([
      ['Total', `${money(v.total_paise)} (ex-tax ${money(v.subtotal_paise - v.discount_paise)}, tax ${money(v.tax_paise)})`],
      ['Margin', `${(v.margin_bps / 100).toFixed(1)}%`], ['Availability', nice(v.availability_status)], ['Valid until', dt(v.valid_until_utc)],
      v.approval_reason ? ['Needs approval because', v.approval_reason] : null,
    ]),
    table([{ label: 'Item', key: 'product_name' }, { label: 'Qty', key: 'quantity', class: 'num' }, { label: 'Rate', render: (i) => money(i.unit_rate_paise), class: 'num' },
      { label: 'Vendor cost', render: (i) => money(i.vendor_cost_paise), class: 'num' }, { label: 'Line total', render: (i) => money(i.line_total_paise), class: 'num' }], v.items));
}

function quoteForm(d, existing, done) {
  const rows = h('div', { class: 'items-editor' });
  const addRow = (it = {}) => {
    const row = h('div', { class: 'item-row' },
      h('input', { placeholder: 'Item (e.g. 3N villa stay)', value: it.product_name || '', 'data-k': 'product_name' }),
      h('input', { type: 'number', min: '1', value: it.quantity || 1, 'data-k': 'quantity', title: 'Quantity' }),
      h('input', { type: 'number', step: '0.01', placeholder: 'Rate ₹', value: it.unit_rate_paise ? it.unit_rate_paise / 100 : '', 'data-k': 'rate', title: 'Selling rate (₹, ex-tax)' }),
      h('input', { type: 'number', step: '0.01', placeholder: 'Cost ₹', value: it.vendor_cost_paise ? it.vendor_cost_paise / (it.quantity || 1) / 100 : '', 'data-k': 'cost', title: 'Vendor cost per unit (₹)' }),
      btn('✕', () => row.remove(), 'small ghost'));
    rows.append(row);
  };
  const prev = existing ? existing.versions[0].items : [];
  (prev.length ? prev : [{}]).forEach(addRow);
  const form = formModal({
    title: existing ? `Revise ${existing.quote_number}` : 'New quote',
    intro: 'Rates are a snapshot; every revision is a new immutable version. Margin under 10%, discount over 5% or credit terms need Sales Head approval.',
    fields: [
      { name: 'availability_status', label: 'Inventory', type: 'select', options: [['CONFIRMED_AVAILABILITY', 'Confirmed availability'], ['ESTIMATE', 'Estimate only']] },
      { name: 'discount', label: 'Discount (₹)', type: 'money', value: 0 },
      { name: 'tax', label: 'GST / taxes (₹)', type: 'money', value: 0 },
      { name: 'payment_mode', label: 'Payment', type: 'select', options: [['PREPAID', 'Prepaid'], ['CREDIT', 'Credit (needs approval)']] },
      { name: 'valid_until', label: 'Valid until', type: 'date', required: true, value: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10) },
      { name: 'cancellation_terms', label: 'Cancellation terms', value: 'Standard WOWGOA 7-day cancellation policy', full: true },
    ],
    submitLabel: existing ? 'Save new version' : 'Create quote',
    onSubmit: async (v) => {
      const items = [...rows.querySelectorAll('.item-row')].map((r) => {
        const get = (k) => r.querySelector(`[data-k="${k}"]`).value;
        return { product_code: d.product_code, product_name: get('product_name'), quantity: Number(get('quantity') || 1), unit_rate_paise: rupeesToPaise(get('rate')), vendor_cost_paise: rupeesToPaise(get('cost')) };
      }).filter((i) => i.product_name && i.unit_rate_paise > 0);
      if (!items.length) throw new Error('Add at least one item with a rate');
      if (v.tax) items[0].tax_paise = v.tax;
      await api(`/opportunities/${d.id}/quotes`, { method: 'POST', body: {
        quote_id: existing ? existing.id : null, availability_status: v.availability_status, items, discount_paise: v.discount || 0,
        payment_mode: v.payment_mode, cancellation_terms: v.cancellation_terms, valid_until_utc: `${v.valid_until}T18:29:59Z`,
      } });
      toast('Quote saved'); done();
    },
  });
  const grid = form.querySelector('.form-grid');
  grid.after(h('div', {}, h('h3', {}, 'Items'), h('div', { class: 'item-row small muted' }, h('span', {}, 'Item'), h('span', {}, 'Qty'), h('span', {}, 'Rate ₹'), h('span', {}, 'Vendor cost ₹ /unit'), h('span')),
    rows, btn('+ Add item', () => addRow(), 'small')));
}

// ---------------------------------------------------------------------------
export async function renderTasks({ user }) {
  const team = ['FOUNDER', 'SALES_HEAD'].includes(user.role);
  let scope = 'mine';
  const box = h('div');
  async function load() {
    const data = await api(`/tasks?scope=${scope === 'team' ? 'team' : 'mine'}`);
    const now = new Date().toISOString();
    box.replaceChildren(card(`${data.items.length} open tasks`, table([
      { label: 'Due', render: (t) => h('span', { class: t.due_at_utc < now ? 'error-text' : '' }, dt(t.due_at_utc)), class: 'nowrap' },
      { label: 'Task', key: 'title' }, { label: 'Customer', key: 'customer_name' }, { label: 'Division', render: (t) => LABELS[t.department_code] },
      team && scope === 'team' ? { label: 'Assignee', render: (t) => t.assignee_name || '—' } : null,
      { label: '', render: (t) => btn('Done', (ev) => { ev.stopPropagation(); api(`/tasks/${t.id}/complete`, { method: 'POST' }).then(load).catch(errToast); }, 'small') },
    ].filter(Boolean), data.items, { onRow: (t) => openLead(t.opportunity_id, { onChange: load }), empty: 'No open tasks. 🎉' })));
  }
  await load();
  const bar = team ? h('div', { class: 'toolbar' }, select([['mine', 'My tasks'], ['team', 'My team']], scope, { onchange: (e) => { scope = e.target.value; load().catch(errToast); } })) : null;
  void todayIst; void closeDrawer;
  return [bar, box].filter(Boolean);
}
