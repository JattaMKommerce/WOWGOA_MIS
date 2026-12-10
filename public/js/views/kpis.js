import { api, download } from '../api.js';
import { btn, card, dt, errToast, formModal, h, infoModal, LABELS, money, nice, periodNow, pill, select, statusPill, table, toast } from '../ui.js';
import { users } from './leads.js';

let period = periodNow();
let division = null;

export async function renderKpis({ user, meta, rerender }) {
  const canTarget = ['FOUNDER', 'SALES_HEAD', 'FINANCE'].includes(user.role);
  const canClose = ['FOUNDER', 'FINANCE'].includes(user.role);
  const divs = ['SALES_HEAD', 'EXECUTIVE'].includes(user.role) ? [user.department_code] : ['ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE'];
  if (!division || !divs.includes(division)) division = divs[0];
  const metricsByCode = Object.fromEntries(meta.metrics.map((m) => [m.code, m]));

  const months = [];
  const [y, m] = periodNow().split('-').map(Number);
  for (let i = -1; i < 14; i++) { const d = new Date(Date.UTC(y, m - 1 - i, 1)); months.push(d.toISOString().slice(0, 7)); }

  const out = [h('div', { class: 'toolbar' },
    select(months, period, { onchange: (e) => { period = e.target.value; rerender(); } }),
    select(divs.map((d) => [d, LABELS[d]]), division, { onchange: (e) => { division = e.target.value; rerender(); } }))];

  const targets = (await api(`/targets?period=${period}&department=${division}`)).items.filter((t) => t.department_code === division);
  const totalWeight = targets.filter((t) => !t.owner_user_id).reduce((s, t) => s + Number(t.weight_pct), 0);
  out.push(card(`Targets — ${LABELS[division]} — ${period}`, h('div', {},
    targets.length ? null : h('div', { class: 'notice' }, 'No targets yet for this month. Use "Load recommended KPI set" to start from the spec weights, then enter the target values your management approved.'),
    totalWeight && Math.round(totalWeight) !== 100 ? h('div', { class: 'notice warn' }, `Division weights add up to ${totalWeight}% (should be 100%).`) : null,
    table([
      { label: 'Metric', render: (t) => h('div', {}, t.metric_name, h('div', { class: 'small muted' }, `${t.metric_code} · ${t.direction === 'LOWER_IS_BETTER' ? 'lower is better' : 'higher is better'}`)) },
      { label: 'For', render: (t) => t.owner_name || 'Whole division' },
      { label: 'Target', render: (t) => `${t.unit === 'INR' ? '₹' : ''}${Number(t.target_value).toLocaleString('en-IN')}${t.unit === '%' ? '%' : ''}`, class: 'num' },
      { label: 'Weight', render: (t) => `${t.weight_pct}%`, class: 'num' }, { label: 'Version', key: 'version', class: 'num' },
    ], targets, { empty: '' })),
  canTarget ? [
    btn('+ Set target', () => targetForm({ period, division, meta }), 'primary'),
    btn('Load recommended KPI set', () => recommendedForm({ period, division, meta, metricsByCode, existing: targets, done: rerender })),
  ] : null));

  async function targetForm() {
    const all = await users();
    formModal({
      title: 'Set target', intro: 'Changing a target creates a new version; the old version is kept for audit.',
      fields: [
        { name: 'metric_code', label: 'Metric', type: 'select', options: meta.metrics.map((x) => [x.code, `${x.name} (${x.unit})`]) },
        { name: 'owner_user_id', label: 'For', type: 'select', options: [['', 'Whole division'], ...all.filter((x) => x.department_code === division && ['EXECUTIVE', 'SALES_HEAD'].includes(x.role)).map((x) => [x.id, x.full_name])] },
        { name: 'target_value', label: 'Target value (₹ for money metrics, % for rates)', type: 'number', required: true, step: 'any' },
        { name: 'weight_pct', label: 'Weight %', type: 'number', required: true, value: 10, step: 'any' },
        { name: 'effective_date', label: 'Effective from', type: 'date', value: `${period}-01`, required: true },
      ],
      onSubmit: async (v) => { await api('/targets', { method: 'POST', body: { ...v, period, department_code: division } }); toast('Target saved'); rerender(); },
    });
  }

  // ---- month close ----
  if (canClose) {
    out.push(card('Month close & scorecards', h('div', {},
      h('p', { class: 'muted' }, 'Closing snapshots the measured actuals. Score per metric = actual ÷ target × 100 (inverse for lower-is-better), capped at 120. Missing data stays "pending" — never auto 0 or 100. Final = 70% division + 20% company + 10% cooperation.'),
      btn('Close month for…', async () => {
        const all = await users();
        const people = all.filter((x) => x.department_code === division && ['EXECUTIVE', 'SALES_HEAD'].includes(x.role));
        formModal({
          title: `Close ${period} — ${LABELS[division]}`, intro: 'Pick a person to create their P3 incentive run, or leave as division-level.',
          fields: [
            { name: 'user_id', label: 'Scorecard for', type: 'select', options: [['', 'Division-level only'], ...people.map((x) => [x.id, x.full_name])] },
            { name: 'company_score', label: 'Company score', type: 'number', value: 100, step: 'any' },
            { name: 'cooperation_score', label: 'Cooperation score', type: 'number', value: 100, step: 'any' },
            { name: 'manual', label: 'Manual actuals (optional, e.g. SATISFACTION=92, CROSS_SELL=14)', full: true },
          ],
          submitLabel: 'Close & snapshot',
          onSubmit: async (v) => {
            const manual = {};
            for (const part of String(v.manual || '').split(/[,;\n]/)) { const [k, val] = part.split('='); if (k && val !== undefined && val.trim() !== '') manual[k.trim().toUpperCase()] = Number(val); }
            const sc = await api('/scorecards/close', { method: 'POST', body: { period, department_code: division, user_id: v.user_id, company_score: v.company_score ?? 100, cooperation_score: v.cooperation_score ?? 100, manual_actuals: Object.keys(manual).length ? manual : null } });
            showScorecard(sc); rerender(); return true;
          },
        });
      }, 'primary'))));
  }

  const scs = (await api('/scorecards')).items.filter((s) => s.period === period && s.department_code === division);
  out.push(card('Scorecards', table([
    { label: 'For', render: (s) => s.user_name || 'Division' }, { label: 'Version', key: 'version', class: 'num' },
    { label: 'Division score', render: (s) => Number(s.division_score).toFixed(2), class: 'num' }, { label: 'Final score', render: (s) => Number(s.final_score).toFixed(2), class: 'num' },
    { label: 'P3 multiplier', render: (s) => Number(s.p3_multiplier).toFixed(2), class: 'num' }, { label: 'Closed', render: (s) => dt(s.closed_at_utc), class: 'nowrap' },
  ], scs, { onRow: showScorecard, empty: 'No scorecards closed for this month.' })));

  // ---- incentives ----
  const inc = (await api('/incentives').catch(() => ({ items: [] }))).items.filter((x) => x.period === period);
  const actionsFor = (r) => {
    const a = [];
    if (['FINANCE', 'FOUNDER'].includes(user.role) && ['FINANCE_PENDING', 'DISPUTED'].includes(r.payroll_status)) a.push(['FINANCE_VERIFY', 'Verify']);
    if (['HR', 'FOUNDER'].includes(user.role) && r.payroll_status === 'FINANCE_VERIFIED') a.push(['HR_PREPARE', 'HR prepare']);
    if (user.role === 'FOUNDER' && r.payroll_status === 'HR_PREPARED') a.push(['APPROVE', 'Approve']);
    if (['HR', 'FOUNDER'].includes(user.role) && r.payroll_status === 'APPROVED') a.push(['EXPORT', 'Mark exported']);
    if ((r.user_id === user.id || ['HR', 'FOUNDER'].includes(user.role)) && r.payroll_status !== 'EXPORTED') a.push(['DISPUTE', 'Dispute']);
    if (['FINANCE', 'HR', 'FOUNDER'].includes(user.role)) a.push(['ADJUST', 'Adjust']);
    return a;
  };
  const act = (r, action) => {
    if (['DISPUTE', 'ADJUST'].includes(action)) {
      formModal({
        title: action === 'ADJUST' ? 'Post correction (versioned adjustment)' : 'Raise dispute',
        fields: [action === 'ADJUST' ? { name: 'delta', label: 'Adjustment (₹, negative to reduce)', type: 'money', required: true } : null, { name: 'reason', label: 'Reason', required: true, full: true }].filter(Boolean),
        onSubmit: async (v) => { await api(`/incentives/${r.id}/approve`, { method: 'POST', body: { action, delta_paise: v.delta || 0, reason: v.reason } }); toast('Saved'); rerender(); },
      });
    } else {
      api(`/incentives/${r.id}/approve`, { method: 'POST', body: { action } }).then(() => { toast(nice(action)); rerender(); }).catch(errToast);
    }
  };
  out.push(card('P3 incentives', table([
    { label: 'Employee', key: 'user_name' }, { label: 'Division', render: (r) => LABELS[r.department_code] },
    { label: 'Score', render: (r) => Number(r.final_score).toFixed(2), class: 'num' }, { label: 'Multiplier', render: (r) => Number(r.multiplier).toFixed(2), class: 'num' },
    { label: 'Target P3', render: (r) => money(r.target_p3_paise), class: 'num' }, { label: 'Payout', render: (r) => money(r.computed_payout_paise), class: 'num' },
    { label: 'Net payable', render: (r) => money(r.net_payable_paise), class: 'num' }, { label: 'Status', render: (r) => statusPill(r.payroll_status) },
    { label: '', render: (r) => h('div', { class: 'toolbar' }, actionsFor(r).map(([a, l]) => btn(l, () => act(r, a), 'small'))) },
  ], inc, { empty: 'No incentive runs for this month.' }),
  ['FOUNDER', 'HR'].includes(user.role) ? btn('Download payroll CSV (approved)', () => download('/incentives/export', 'wowgoa_p3_payroll_export.csv').catch(errToast)) : null));
  return out;
}

function recommendedForm({ period, division, meta, metricsByCode, existing, done }) {
  const weights = meta.kpi_weights[division] || {};
  const have = new Set(existing.filter((t) => !t.owner_user_id).map((t) => t.metric_code));
  const fields = Object.entries(weights).map(([code, w]) => ({
    name: code, label: `${metricsByCode[code]?.name || code} — weight ${w}% (${metricsByCode[code]?.unit || ''})`, type: 'number', step: 'any',
    placeholder: have.has(code) ? 'already set — leave blank to keep' : 'target value',
  }));
  formModal({
    title: `Recommended KPI set — ${LABELS[division]}`, intro: 'Weights come from the spec (section 06). Enter the approved target for each metric; blanks are skipped.',
    fields, submitLabel: 'Save targets',
    onSubmit: async (v) => {
      let n = 0;
      for (const [code, w] of Object.entries(weights)) {
        if (v[code] === null || v[code] === undefined) continue;
        await api('/targets', { method: 'POST', body: { period, department_code: division, metric_code: code, target_value: v[code], weight_pct: w, effective_date: `${period}-01` } });
        n += 1;
      }
      toast(`${n} targets saved`); done();
    },
  });
}

function showScorecard(sc) {
  const snap = sc.metrics_snapshot || [];
  infoModal(`Scorecard ${sc.period} — ${sc.user_name || LABELS[sc.department_code] || 'Division'}`,
    h('div', { class: 'toolbar' }, pill(`Division ${Number(sc.division_score).toFixed(2)}`, 'brand'), pill(`Final ${Number(sc.final_score).toFixed(2)}`, 'info'), pill(`P3 × ${Number(sc.p3_multiplier).toFixed(2)}`, 'ok')),
    table([
      { label: 'Metric', key: 'metric_name' }, { label: 'Weight', render: (x) => `${x.weight_pct}%`, class: 'num' },
      { label: 'Target', render: (x) => x.target_value, class: 'num' }, { label: 'Actual', render: (x) => (x.actual_value === null ? '—' : x.actual_value), class: 'num' },
      { label: 'Sample', key: 'sample_size', class: 'num' }, { label: 'Score', render: (x) => (x.score === null ? pill('Pending', 'warn') : x.score.toFixed(2)), class: 'num' },
    ], snap),
    sc.incentive_run ? h('p', {}, `Incentive run created: payout ${money(sc.incentive_run.computed_payout_paise)} (status ${nice(sc.incentive_run.payroll_status)}).`) : null);
}
