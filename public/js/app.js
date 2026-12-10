import { api, session, setAuthLostHandler } from './api.js';
import { ago, clear, closeDrawer, closeModal, errToast, h, LABELS, ROLE_LABELS, toast } from './ui.js';
import { renderDashboard } from './views/dashboard.js';
import { renderLeads, renderTasks } from './views/leads.js';
import { renderBookings } from './views/bookings.js';
import { renderB2b, renderTribe } from './views/workspaces.js';
import { renderFinance } from './views/finance.js';
import { renderKpis } from './views/kpis.js';
import { renderAdmin, renderAlerts } from './views/admin.js';
import { portalPage } from './views/portal.js';

const ALL = ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'MARKETING', 'OPERATIONS', 'FINANCE', 'HR', 'IT', 'AI'];
const ROUTES = [
  { path: 'dashboard', label: 'Dashboard', roles: ['FOUNDER', 'FINANCE', 'MARKETING', 'SALES_HEAD', 'EXECUTIVE', 'OPERATIONS'], render: renderDashboard },
  { path: 'leads', label: 'Leads & Pipeline', roles: ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'MARKETING', 'FINANCE', 'OPERATIONS'], render: renderLeads },
  { path: 'tasks', label: 'My Tasks', roles: ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE'], render: renderTasks },
  { path: 'bookings', label: 'Bookings', roles: ['FOUNDER', 'FINANCE', 'SALES_HEAD', 'EXECUTIVE', 'OPERATIONS', 'MARKETING'], render: renderBookings },
  { path: 'b2b', label: 'B2B Agents', roles: ['FOUNDER', 'FINANCE', 'MARKETING', 'OPERATIONS', 'SALES_HEAD', 'EXECUTIVE'], division: 'B2B', render: renderB2b },
  { path: 'tribe', label: 'Groups & Tribe', roles: ['FOUNDER', 'FINANCE', 'MARKETING', 'OPERATIONS', 'SALES_HEAD', 'EXECUTIVE'], division: 'GROUPS_MICE_TRIBE', render: renderTribe },
  { path: 'finance', label: 'Finance', roles: ['FOUNDER', 'FINANCE', 'SALES_HEAD'], render: renderFinance },
  { path: 'kpis', label: 'Targets & Incentives', roles: ['FOUNDER', 'FINANCE', 'HR', 'SALES_HEAD', 'EXECUTIVE'], render: renderKpis },
  { path: 'alerts', label: 'Alerts', roles: ALL, render: renderAlerts },
  { path: 'wg-vehicles', label: 'Vehicle bookings', section: 'wowgoa.in live', roles: ['FOUNDER', 'FINANCE', 'OPERATIONS', 'SALES_HEAD'], render: portalPage('vehicles') },
  { path: 'wg-rooms', label: 'Room bookings', roles: ['FOUNDER', 'FINANCE', 'OPERATIONS', 'SALES_HEAD'], render: portalPage('rooms') },
  { path: 'wg-bookings', label: 'Other bookings', roles: ['FOUNDER', 'FINANCE', 'OPERATIONS', 'SALES_HEAD'], render: portalPage('otherBookings') },
  { path: 'wg-enquiries', label: 'Enquiries', roles: ['FOUNDER', 'FINANCE', 'OPERATIONS', 'SALES_HEAD'], render: portalPage('enquiries') },
  { path: 'wg-onboarding', label: 'Onboarding', roles: ['FOUNDER', 'FINANCE', 'OPERATIONS', 'SALES_HEAD'], render: portalPage('onboarding') },
  { path: 'wg-payments', label: 'Payments', roles: ['FOUNDER', 'FINANCE'], render: portalPage('payments') },
  { path: 'wg-other', label: 'Other activity', roles: ['FOUNDER', 'FINANCE', 'OPERATIONS', 'SALES_HEAD'], render: portalPage('other') },
  { path: 'admin', label: 'Admin', roles: ['FOUNDER', 'HR', 'IT', 'FINANCE'], render: renderAdmin },
];

function visibleRoutes() {
  const u = session.user;
  return ROUTES.filter((r) => r.roles.includes(u.role) && (!r.division || !['SALES_HEAD', 'EXECUTIVE'].includes(u.role) || u.department_code === r.division));
}

function show(view) {
  for (const id of ['login-view', 'password-view', 'app-view']) document.getElementById(id).classList.toggle('hidden', id !== view);
}

function logout(message) {
  session.token = null; session.user = null;
  closeModal(); closeDrawer();
  show('login-view');
  document.getElementById('login-error').textContent = message || '';
}
setAuthLostHandler(logout);

async function loadMe() {
  const me = await api('/auth/me');
  session.user = { id: me.user_id, email: me.email, full_name: me.full_name, role: me.role, department_code: me.department_code, department_name: me.department_name, must_change_password: me.must_change_password };
  if (me.must_change_password) { show('password-view'); return false; }
  session.meta = await api('/meta');
  return true;
}

function buildShell() {
  const nav = clear(document.getElementById('nav'));
  for (const r of visibleRoutes()) {
    if (r.section) nav.append(h('div', { class: 'nav-section' }, r.section));
    nav.append(h('a', { href: `#/${r.path}`, dataset: { path: r.path } }, h('span', {}, r.label), r.path === 'alerts' ? h('span', { class: 'badge hidden', id: 'alert-badge' }) : null));
  }
  const u = session.user;
  const who = clear(document.getElementById('whoami'));
  who.append(h('strong', {}, u.full_name), h('div', {}, `${ROLE_LABELS[u.role] || u.role} · ${LABELS[u.department_code] || u.department_code}`));
  show('app-view');
}

async function refreshBadges() {
  try {
    const a = await api('/ops/alerts');
    const n = a.items.filter((x) => x.alert_type !== 'DAILY_SUMMARY').length;
    const b = document.getElementById('alert-badge');
    if (b) { b.textContent = n; b.classList.toggle('hidden', !n); }
  } catch { /* ignore */ }
  const pill = document.getElementById('sync-pill');
  if (['FOUNDER', 'FINANCE', 'IT'].includes(session.user.role) && session.meta?.wowgoa_sync_enabled) {
    try {
      const s = await api('/ops/sync/wowgoa');
      const last = s.runs[0];
      pill.textContent = last ? `wowgoa.in sync: ${last.status.toLowerCase()} · ${ago(last.finished_at_utc || last.started_at_utc)}` : 'wowgoa.in sync: not run yet';
      pill.className = `pill ${last && last.status === 'SUCCESS' ? 'ok' : last && last.status === 'FAILED' ? 'bad' : 'warn'}`;
    } catch { pill.textContent = ''; }
  } else pill.textContent = '';
}

async function route() {
  if (!session.user) return;
  const routes = visibleRoutes();
  const path = (location.hash.replace(/^#\/?/, '').split('?')[0]) || routes[0]?.path;
  const r = routes.find((x) => x.path === path) || routes[0];
  if (!r) { clear(document.getElementById('page')).append(h('div', { class: 'card' }, 'Your role has no screens yet. Ask an administrator.')); return; }
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.path === r.path));
  document.getElementById('page-title').textContent = r.label;
  document.querySelector('.sidebar').classList.remove('open');
  const page = clear(document.getElementById('page'));
  page.append(h('div', { class: 'empty' }, 'Loading…'));
  try {
    const content = await r.render({ user: session.user, meta: session.meta, rerender: route });
    clear(page).append(...[].concat(content));
  } catch (e) {
    clear(page).append(h('div', { class: 'card error-text' }, e.message || String(e)));
  }
}

async function start() {
  if (!session.token) { show('login-view'); return; }
  try {
    if (await loadMe()) { buildShell(); await route(); refreshBadges(); }
  } catch (e) { logout(e.status === 401 ? '' : e.message); }
}

document.getElementById('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const errEl = document.getElementById('login-error');
  errEl.textContent = '';
  try {
    const res = await api('/auth/login', { method: 'POST', body: { email: f.get('email'), password: f.get('password') } });
    session.token = res.access_token;
    ev.target.reset();
    await start();
  } catch (e) { errEl.textContent = e.message; }
});

document.getElementById('password-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const errEl = document.getElementById('password-error');
  errEl.textContent = '';
  if (f.get('new_password') !== f.get('repeat')) { errEl.textContent = 'New passwords do not match'; return; }
  try {
    const res = await api('/auth/change-password', { method: 'POST', body: { current_password: f.get('current_password'), new_password: f.get('new_password') } });
    session.token = res.access_token;
    ev.target.reset();
    toast('Password updated');
    await start();
  } catch (e) { errEl.textContent = e.message; }
});

document.getElementById('logout-btn').addEventListener('click', () => logout('Signed out.'));
document.getElementById('menu-btn').addEventListener('click', () => document.querySelector('.sidebar').classList.toggle('open'));
document.getElementById('drawer-close').addEventListener('click', closeDrawer);
document.getElementById('drawer').addEventListener('click', (e) => { if (e.target.id === 'drawer') closeDrawer(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeModal(); closeDrawer(); } });
window.addEventListener('hashchange', () => route().catch(errToast));
setInterval(() => { if (session.user && !document.hidden) refreshBadges(); }, 60000);

start();
