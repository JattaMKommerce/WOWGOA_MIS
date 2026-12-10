import { api } from '../api.js';
import { ago, btn, card, count, dt, errToast, formModal, h, infoModal, kv, LABELS, nice, pill, ROLE_LABELS, select, statusPill, table, toast } from '../ui.js';
import { openLead, resetUsersCache } from './leads.js';
import { openBooking } from './bookings.js';

let tab = null;

export async function renderAdmin({ user, meta, rerender }) {
  const tabs = [
    ['FOUNDER', 'HR', 'IT'].includes(user.role) ? ['users', 'Staff accounts'] : null,
    ['FOUNDER', 'IT', 'FINANCE'].includes(user.role) ? ['sync', 'wowgoa.in sync'] : null,
    ['FOUNDER', 'IT', 'FINANCE'].includes(user.role) ? ['ops', 'System & audit'] : null,
  ].filter(Boolean);
  if (!tab || !tabs.find((t) => t[0] === tab)) tab = tabs[0][0];
  const bar = h('div', { class: 'toolbar' }, tabs.map(([k, l]) => btn(l, () => { tab = k; rerender(); }, k === tab ? 'primary' : '')));
  let body;
  if (tab === 'users') body = await usersTab(user, meta, rerender);
  else if (tab === 'sync') body = await syncTab(user, rerender);
  else body = await opsTab(user, rerender);
  return [bar, ...[].concat(body)];
}

// ---------------------------------------------------------------------------
async function usersTab(user, meta, rerender) {
  const { users } = await api('/admin/users');
  const roleOptions = meta.roles.filter((r) => r !== 'AI' && (r !== 'FOUNDER' || user.role === 'FOUNDER')).map((r) => [r, ROLE_LABELS[r]]);
  const deptOptions = meta.departments.filter((d) => d.code !== 'REVIEW').map((d) => [d.code, d.name]);
  const showTemp = (title, email, pw) => infoModal(title,
    h('p', {}, `Give this one-time password to ${email} privately (not by email/WhatsApp group). They must change it at first sign-in.`), h('div', { class: 'secret' }, pw));

  const addUser = () => formModal({
    title: 'Add staff member', intro: 'Sales Heads and Executives must belong to one of the four sales divisions; leads are auto-assigned to active Executives and Sales Heads of that division.',
    fields: [
      { name: 'full_name', label: 'Full name', required: true }, { name: 'email', label: 'Work email', type: 'email', required: true },
      { name: 'phone', label: 'Phone', type: 'tel' },
      { name: 'role', label: 'Role', type: 'select', options: roleOptions, value: 'EXECUTIVE' },
      { name: 'department_code', label: 'Division / department', type: 'select', options: deptOptions, value: 'ASSISTED' },
      { name: 'skills', label: 'Skills (comma separated: PACKAGE, STAY, ACTIVITY, TRANSFER, TRIBE, MICE, CORPORATE)', full: true },
    ],
    submitLabel: 'Create account',
    onSubmit: async (v) => {
      const res = await api('/admin/users', { method: 'POST', body: { ...v, skills: (v.skills || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) } });
      resetUsersCache(); rerender();
      showTemp('Account created', res.user.email, res.temporary_password);
      return true;
    },
  });
  const edit = (u) => formModal({
    title: `Edit ${u.full_name}`,
    fields: [
      { name: 'full_name', label: 'Full name', value: u.full_name, required: true }, { name: 'phone', label: 'Phone', value: u.phone || '' },
      { name: 'role', label: 'Role', type: 'select', options: roleOptions, value: u.role },
      { name: 'department_code', label: 'Division / department', type: 'select', options: deptOptions, value: u.department_code },
      { name: 'skills', label: 'Skills (comma separated)', value: (u.skills || []).join(', '), full: true },
      { name: 'active', label: 'Active (untick to remove access immediately)', type: 'checkbox', value: Boolean(u.active) },
    ],
    onSubmit: async (v) => {
      await api(`/admin/users/${u.id}`, { method: 'PATCH', body: { ...v, skills: (v.skills || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) } });
      resetUsersCache(); toast('Saved'); rerender();
    },
  });
  const reset = (u) => formModal({
    title: `Reset password for ${u.full_name}?`, intro: 'Their current sessions end immediately and they get a new one-time password.', fields: [], submitLabel: 'Reset password',
    onSubmit: async () => { const r = await api(`/admin/users/${u.id}/reset-password`, { method: 'POST' }); showTemp('Password reset', u.email, r.temporary_password); return true; },
  });

  const sales = users.filter((u) => Number(u.active) && ['EXECUTIVE', 'SALES_HEAD'].includes(u.role));
  const gaps = ['ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE'].filter((d) => !sales.some((u) => u.department_code === d));
  return [
    gaps.length ? h('div', { class: 'notice warn' }, `No active sales staff yet in: ${gaps.map((g) => LABELS[g]).join(', ')}. New leads for those divisions stay unassigned until you add someone.`) : null,
    card(`${count(users.length)} staff accounts`, table([
      { label: 'Name', render: (u) => h('div', {}, h('strong', {}, u.full_name), h('div', { class: 'small muted' }, u.email)) },
      { label: 'Role', render: (u) => ROLE_LABELS[u.role] || u.role }, { label: 'Division', render: (u) => LABELS[u.department_code] || u.department_code },
      { label: 'Skills', render: (u) => (u.skills || []).join(', ') || '—' },
      { label: 'Status', render: (u) => (Number(u.active) ? (Number(u.must_change_password) ? pill('Invited', 'warn') : pill('Active', 'ok')) : pill('Disabled', 'bad')) },
      { label: 'Last sign-in', render: (u) => (u.last_login_at_utc ? ago(u.last_login_at_utc) : 'never') },
      { label: '', render: (u) => h('div', { class: 'toolbar' }, btn('Edit', () => edit(u), 'small'), btn('Reset password', () => reset(u), 'small')) },
    ], users), [btn('+ Add staff member', addUser, 'primary')]),
  ];
}

// ---------------------------------------------------------------------------
async function syncTab(user, rerender) {
  const s = await api('/ops/sync/wowgoa');
  const last = s.runs[0];
  return [
    card('wowgoa.in connection', h('div', { class: 'grid' },
      kv([
        ['Automatic sync', s.enabled ? `On — every ${s.interval_minutes} min` : 'Off (set WOWGOA_SYNC_ENABLED=true)'],
        ['Portal database', s.configured ? 'Configured (read-only)' : 'Not configured (WOWGOA_SQLITE_PATH)'],
        ['Last run', last ? h('span', {}, statusPill(last.status), ` ${dt(last.finished_at_utc || last.started_at_utc)} (${ago(last.finished_at_utc || last.started_at_utc)})`) : 'Never'],
        ['Imported so far', Object.entries(s.imported).map(([k, v]) => `${count(v)} ${k}s`).join(' · ') || '—'],
        ['Revenue estimate', `Bookings without platform-fee data use ${s.default_commission_pct}% (marked provisional)`],
      ]),
      h('p', { class: 'muted small' }, 'The MIS only reads from wowgoa.in. New/changed leads, bookings, payments, cancellations, refunds and agents are picked up on every run; unchanged records are skipped.')),
    ['FOUNDER', 'IT'].includes(user.role) ? [btn('Run sync now', async (ev) => {
      ev.target.disabled = true;
      try { const r = await api('/ops/sync/wowgoa', { method: 'POST' }); toast(`Sync ${String(r.status).toLowerCase()}`); } catch (e) { errToast(e); }
      rerender();
    }, 'primary')] : null),
    card('Recent runs', table([
      { label: 'Started', render: (r) => dt(r.started_at_utc), class: 'nowrap' }, { label: 'Status', render: (r) => statusPill(r.status) },
      { label: 'Changed records', key: 'records_synced', class: 'num' }, { label: 'Errors', key: 'error_count', class: 'num' },
      { label: 'Details', render: (r) => (r.details ? Object.entries(r.details).map(([k, v]) => `${k}: ${typeof v === 'object' ? Object.entries(v).map(([a, b]) => `${b} ${a}`).join(', ') : v}`).join(' | ') : '') },
    ], s.runs)),
    card('Errors & warnings', table([
      { label: 'When', render: (e) => dt(e.created_at_utc), class: 'nowrap' }, { label: 'Record', render: (e) => `${e.entity} ${e.external_id}` }, { label: 'Message', key: 'error_message' },
    ], s.recent_errors, { empty: 'No errors.' })),
  ];
}

// ---------------------------------------------------------------------------
async function opsTab(user, rerender) {
  const out = [];
  const isOps = ['FOUNDER', 'IT'].includes(user.role);
  if (isOps) {
    out.push(card('Maintenance', h('div', { class: 'toolbar' },
      btn('Run automation sweep (SLA, reminders)', () => api('/ops/automation/sweep', { method: 'POST' }).then((r) => { toast(`${r.alerts_created} alerts created`); }).catch(errToast)),
      btn('Deliver pending events', () => api('/ops/outbox/dispatch', { method: 'POST', body: {} }).then((r) => { toast(`${r.delivered} delivered, ${r.dead_lettered} dead-lettered`); rerender(); }).catch(errToast)),
      btn('Replay dead letters', () => api('/ops/outbox/replay', { method: 'POST' }).then((r) => { toast(`${r.delivered} delivered`); rerender(); }).catch(errToast)),
      btn('Create backup', () => api('/ops/backup', { method: 'POST' }).then((r) => infoModal('Backup created', kv([['File', r.backup_file], ['Integrity', r.integrity], ['Ledger rows', r.financial_facts]]))).catch(errToast)))));
  }
  const ob = await api('/ops/outbox');
  const counts = ob.outbox.reduce((m, o) => { m[o.status] = (m[o.status] || 0) + 1; return m; }, {});
  out.push(card(`Event outbox (latest 100: ${Object.entries(counts).map(([k, v]) => `${v} ${k.toLowerCase()}`).join(', ') || 'empty'})`, table([
    { label: 'Created', render: (o) => dt(o.created_at_utc), class: 'nowrap' }, { label: 'Event', key: 'event_type' }, { label: 'Status', render: (o) => statusPill(o.status) },
    { label: 'Retries', key: 'retry_count', class: 'num' }, { label: 'Error', render: (o) => o.last_error || '' },
  ], ob.outbox.slice(0, 30))));
  const wh = await api('/ops/webhooks');
  out.push(card('Webhook inbox', table([
    { label: 'Received', render: (w) => dt(w.received_at_utc), class: 'nowrap' }, { label: 'Provider', key: 'provider' }, { label: 'Event', key: 'event_type' },
    { label: 'Status', render: (w) => statusPill(w.status) }, { label: 'Error', render: (w) => w.error_message || '' },
  ], wh.items, { empty: 'No webhooks received yet.' })));
  const audit = await api('/ops/audit-logs?limit=150');
  out.push(card('Audit trail (latest 150)', table([
    { label: 'When', render: (a) => dt(a.created_at_utc), class: 'nowrap' }, { label: 'Who', render: (a) => a.actor_name || a.actor_role || 'system' },
    { label: 'Action', render: (a) => nice(a.action) }, { label: 'Record', render: (a) => `${a.entity_type} ${String(a.entity_id).slice(0, 8)}` }, { label: 'Reason', render: (a) => a.reason || '' },
  ], audit.items)));
  return out;
}

// ---------------------------------------------------------------------------
export async function renderAlerts({ rerender }) {
  let status = renderAlerts.status || 'active';
  const data = await api(`/ops/alerts${status === 'all' ? '?status=all' : ''}`);
  const tone = { SLA_ESCALATION: 'bad', SLA_BREACH: 'bad', PAYMENT_REMINDER: 'warn', DROP_RECOVERY: 'warn', FOLLOW_UP_SUGGESTION: 'info', DAILY_SUMMARY: 'brand', SYNC_FAILURE: 'bad', AUTO_ACK: '' };
  return [
    h('div', { class: 'toolbar' }, select([['active', 'Active'], ['all', 'All (incl. resolved)']], status, { onchange: (e) => { renderAlerts.status = e.target.value; rerender(); } })),
    card(`${data.items.length} alerts`, table([
      { label: 'When', render: (a) => dt(a.created_at_utc), class: 'nowrap' }, { label: 'Type', render: (a) => pill(nice(a.alert_type), tone[a.alert_type] || '') },
      { label: 'Alert', render: (a) => h('div', {}, h('strong', {}, a.title), h('div', { class: 'small muted' }, a.message)) },
      { label: 'Division', render: (a) => LABELS[a.department_code] || a.department_code || '—' }, { label: 'Status', render: (a) => statusPill(a.status) },
      { label: '', render: (a) => (a.status === 'ACTIVE' ? btn('Acknowledge', (ev) => { ev.stopPropagation(); api(`/ops/alerts/${a.id}/ack`, { method: 'POST' }).then(rerender).catch(errToast); }, 'small') : '') },
    ], data.items, { onRow: (a) => (a.opportunity_id ? openLead(a.opportunity_id, { onChange: rerender }) : a.booking_id ? openBooking(a.booking_id, rerender) : null), empty: 'No alerts. 🎉' })),
  ];
}
