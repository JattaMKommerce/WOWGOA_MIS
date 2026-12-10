// Tiny DOM helpers. All text goes through textContent (never innerHTML with data) to prevent XSS.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.setAttribute('style', v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

// ---- formatting ----
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const inr2 = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = (paise) => inr.format(Number(paise || 0) / 100);
export const money2 = (paise) => inr2.format(Number(paise || 0) / 100);
export const count = (n) => new Intl.NumberFormat('en-IN').format(Number(n || 0));
export function dt(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
export function dateOnly(s) {
  if (!s) return '—';
  const d = new Date(`${String(s).slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString('en-IN', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' });
}
export function ago(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
export const todayIst = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
export const periodNow = () => todayIst().slice(0, 7);
export const rupeesToPaise = (v) => Math.round(Number(String(v || '0').replace(/,/g, '')) * 100);

export const LABELS = {
  ONLINE: 'Online Sales & Growth', ASSISTED: 'Direct & Assisted', B2B: 'B2B & Channel', GROUPS_MICE_TRIBE: 'Groups, MICE & Tribe',
  REVIEW: 'Review queue', OPERATIONS: 'Operations', FINANCE: 'Finance', MARKETING: 'Marketing', HR: 'HR', IT: 'IT', ALL: 'All divisions',
};
export const ROLE_LABELS = {
  FOUNDER: 'Founder', SALES_HEAD: 'Sales Head', EXECUTIVE: 'Executive', MARKETING: 'Marketing', OPERATIONS: 'Operations',
  FINANCE: 'Finance', HR: 'HR', IT: 'IT', AI: 'AI service',
};
export const STAGES = ['NEW', 'ASSIGNED', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NEGOTIATION', 'PAYMENT_PENDING', 'WON', 'LOST', 'DEFERRED', 'INVALID', 'DUPLICATE'];
export const nice = (s) => String(s || '').replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

export function pill(text, tone = '') { return h('span', { class: `pill ${tone}` }, text); }
export function stagePill(stage) {
  const tone = { WON: 'ok', LOST: 'bad', INVALID: 'bad', DUPLICATE: 'bad', DEFERRED: 'warn', PAYMENT_PENDING: 'info', NEGOTIATION: 'info', QUOTED: 'info', NEW: 'brand' }[stage] || '';
  return pill(nice(stage), tone);
}
export function statusPill(s) {
  const tone = { paid: 'ok', matched: 'ok', fulfilled: 'ok', confirmed: 'info', verified: 'ok', partial: 'warn', pending: 'warn', held: 'warn', requested: 'warn',
    unpaid: 'bad', exception: 'bad', cancelled: 'bad', chargeback: 'bad', refunded: 'warn', 'part-refunded': 'warn', rejected: 'bad', suspended: 'bad',
    SUCCESS: 'ok', PARTIAL: 'warn', FAILED: 'bad', RUNNING: 'info', ACTIVE: 'warn', RESOLVED: 'ok', ACKNOWLEDGED: '', APPROVED: 'ok', EXPORTED: 'ok', DISPUTED: 'bad' }[s] || '';
  return pill(nice(s), tone);
}
export function slaPill(sla, stage) {
  if (!sla) return '';
  if (['WON', 'LOST', 'INVALID', 'DUPLICATE'].includes(stage)) return '';
  if (sla.sla_paused) return pill('SLA n/a', '');
  if (sla.responded_by_human) return pill('Responded', 'ok');
  if (sla.escalation_triggered) return pill(`Escalated ${Math.round(sla.staffed_minutes_elapsed)}m`, 'bad');
  if (sla.response_sla_breached) return pill(`Overdue ${Math.round(sla.staffed_minutes_elapsed)}m`, 'bad');
  return pill(`${Math.round(sla.staffed_minutes_elapsed)}/${sla.first_response_sla_minutes}m`, 'warn');
}

// ---- toast ----
let toastTimer;
export function toast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 7000 : 3500);
}
export const errToast = (e) => toast(e.message || String(e), true);

// ---- table ----
/** columns: [{ label, key | render(row), class }] */
export function table(columns, rows, { onRow, empty = 'Nothing here yet.' } = {}) {
  if (!rows || !rows.length) return h('div', { class: 'empty' }, empty);
  const thead = h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.class || '' }, c.label))));
  const tbody = h('tbody', {}, rows.map((r) => h('tr', { class: onRow ? 'clickable' : '', onclick: onRow ? () => onRow(r) : null },
    columns.map((c) => h('td', { class: c.class || '' }, c.render ? c.render(r) : (r[c.key] ?? '—'))))));
  return h('div', { class: 'table-wrap' }, h('table', {}, thead, tbody));
}

export function card(title, body, actions) {
  return h('div', { class: 'card' }, (title || actions) ? h('div', { class: 'card-head' }, h('h2', {}, title || ''), actions ? h('div', { class: 'toolbar' }, actions) : null) : null, body);
}
export function tile(label, value, { tone = '', hint } = {}) {
  return h('div', { class: `tile ${tone}` }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), hint ? h('div', { class: 'hint' }, hint) : null);
}
export function kv(pairs) {
  return h('dl', { class: 'kv' }, pairs.filter(Boolean).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v === null || v === undefined || v === '' ? '—' : v)]));
}
export function select(options, value, attrs = {}) {
  return h('select', attrs, options.map((o) => {
    const [v, l] = Array.isArray(o) ? o : [o, o];
    return h('option', { value: v, selected: String(v) === String(value ?? '') }, l);
  }));
}
export function btn(label, onClick, cls = '') { return h('button', { class: `btn ${cls}`, type: 'button', onclick: onClick }, label); }

// ---- modal forms ----
export function closeModal() { document.getElementById('modal').classList.add('hidden'); clear(document.getElementById('modal-card')); }
export function openModal(...content) {
  const m = document.getElementById('modal');
  const c = clear(document.getElementById('modal-card'));
  c.append(...content.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false));
  m.classList.remove('hidden');
}

/**
 * fields: [{ name, label, type: text|number|money|date|datetime|select|textarea|checkbox|email|tel|password, options, value, required, full, help }]
 * onSubmit(values) may return a value; errors are shown inline.
 */
export function formModal({ title, intro, fields, submitLabel = 'Save', onSubmit }) {
  const err = h('p', { class: 'error-text' });
  const inputs = {};
  const grid = h('div', { class: 'form-grid' }, fields.map((f) => {
    let input;
    if (f.type === 'select') input = select(f.options || [], f.value, { name: f.name, required: f.required });
    else if (f.type === 'textarea') { input = h('textarea', { name: f.name, required: f.required }); input.value = f.value ?? ''; }
    else if (f.type === 'checkbox') input = h('input', { type: 'checkbox', name: f.name, checked: Boolean(f.value) });
    else {
      const type = { money: 'number', datetime: 'datetime-local' }[f.type] || f.type || 'text';
      input = h('input', { type, name: f.name, required: f.required, step: f.type === 'money' ? '0.01' : f.step, min: f.min, placeholder: f.placeholder || '' });
      if (f.value !== undefined && f.value !== null) input.value = f.value;
    }
    inputs[f.name] = { el: input, f };
    return h('label', { class: `${f.full ? 'full' : ''} ${f.type === 'checkbox' ? 'check' : ''}` }, f.type === 'checkbox' ? [input, f.label] : [f.label, input, f.help ? h('span', { class: 'muted small' }, f.help) : null]);
  }));
  const submit = h('button', { type: 'submit', class: 'btn primary' }, submitLabel);
  const form = h('form', {}, h('h2', {}, title), intro ? h('p', { class: 'muted' }, intro) : null, grid, err,
    h('div', { class: 'form-actions' }, btn('Cancel', closeModal), submit));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const values = {};
    for (const [name, { el, f }] of Object.entries(inputs)) {
      if (f.type === 'checkbox') values[name] = el.checked;
      else if (f.type === 'number') values[name] = el.value === '' ? null : Number(el.value);
      else if (f.type === 'money') values[name] = el.value === '' ? null : rupeesToPaise(el.value);
      else if (f.type === 'datetime') values[name] = el.value ? new Date(el.value).toISOString() : null;
      else values[name] = el.value.trim() === '' ? null : el.value.trim();
    }
    submit.disabled = true; err.textContent = '';
    try {
      const keepOpen = await onSubmit(values, form);
      if (keepOpen !== true) closeModal();
    } catch (e) {
      err.textContent = e.message || String(e);
    } finally { submit.disabled = false; }
  });
  openModal(form);
  const first = form.querySelector('input,select,textarea');
  if (first) first.focus();
  return form;
}

export function infoModal(title, ...content) {
  openModal(h('h2', {}, title), ...content, h('div', { class: 'form-actions' }, btn('Close', closeModal, 'primary')));
}

export function confirmModal(title, message, onConfirm, label = 'Confirm') {
  return formModal({ title, intro: message, fields: [], submitLabel: label, onSubmit: onConfirm });
}

// ---- drawer ----
export function openDrawer(...content) {
  const d = document.getElementById('drawer');
  const b = clear(document.getElementById('drawer-body'));
  b.append(...content.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false));
  d.classList.remove('hidden');
}
export function closeDrawer() { document.getElementById('drawer').classList.add('hidden'); clear(document.getElementById('drawer-body')); }
export const loading = () => h('div', { class: 'empty' }, 'Loading…');
