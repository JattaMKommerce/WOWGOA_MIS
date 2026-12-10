import crypto from 'node:crypto';
import express from 'express';
import { CATEGORY_LABELS } from './integrations/wowgoa/portal.js';
import { config } from './config.js';
import { forbidden, notFound, HttpError } from './errors.js';
import { parse, S } from './validation.js';
import {
  assertCanExport, assertDivisionAccess, principalFromToken, RateLimiter, requireRoles, sanitizePii, scopeBookings, scopeOpportunities,
} from './auth.js';
import { checkIdempotency, recordAudit, saveIdempotency } from './db/common.js';
import { assignOpportunity, createOrIngestLead, evaluateSla, logActivity, transitionStage } from './services/ingestion.js';
import { acceptQuote, approveQuote, createQuoteVersion } from './services/quotes.js';
import { cancelBooking, fulfilBooking, ingestPayment, recordChargeback, recordRefund, recordSupplierCost, resolvePaymentException } from './services/finance.js';
import { decideAttributionChange, requestAttributionChange } from './services/attribution.js';
import { advanceIncentive, closeMonthScorecard, incentiveWithAdjustments, queryDashboard, upsertTarget } from './services/kpis.js';
import { dispatchOutbox, processWebhookInbox, receiveWebhook, replayDeadLetters, runAutomationSweep, upsertAdSpend } from './services/workers.js';
import { changeOwnPassword, createUser, listUsers, login, resetPassword, updateUser } from './services/users.js';
import { getSyncStatus, runWowgoaSync } from './integrations/wowgoa/sync.js';
import { DIVISION_KPI_WEIGHTS, METRIC_CATALOG, ROLES, TARGET_P3_PAISE, VALID_STAGE_TRANSITIONS, DEPARTMENT_DEFS } from './config.js';
import { newUuid, normalizeEmail, normalizePhoneE164, nowIso, num, parseUtc, toUtcIso } from './utils.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const csvCell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';

export function buildApiRouter(db) {
  const r = express.Router();
  const limiter = new RateLimiter(config.rateLimitPerMin);
  const loginLimiter = new RateLimiter(config.loginRateLimitPerMin);

  // Signed webhooks need the raw body for HMAC verification.
  r.post('/webhooks/:provider', express.raw({ type: '*/*', limit: '1mb' }), wrap(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const receipt = await receiveWebhook(db, { provider: req.params.provider, rawBody: raw, signature: req.get('X-Signature') || '', correlationId: req.correlationId });
    if (req.query.process_now !== 'false' && !receipt.duplicate) receipt.processing = await processWebhookInbox(db, { inboxId: receipt.inbox_id, correlationId: req.correlationId });
    res.status(202).json(receipt);
  }));

  r.use(express.json({ limit: '1mb' }));

  // Called every minute by a Hostinger cron job: keeps the app awake (LiteSpeed stops idle apps) and syncs wowgoa.in.
  let lastSweep = 0;
  r.all('/hooks/tick', wrap(async (req, res) => {
    const key = String(req.get('X-Tick-Key') || '');
    const secret = config.webhookSecrets.wowgoa || '';
    const a = Buffer.from(key); const b = Buffer.from(secret);
    if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(401, 'Invalid tick key');
    const out = {};
    if (config.wowgoa.enabled) out.sync = await runWowgoaSync(db);
    out.webhooks = await db.withLock('job_outbox_worker', 0, async () => ({ inbox: await processWebhookInbox(db), outbox: await dispatchOutbox(db) }));
    if (Date.now() - lastSweep > config.automationIntervalMinutes * 60000) {
      lastSweep = Date.now();
      out.sweep = await db.withLock('job_automation_sweep', 0, () => runAutomationSweep(db));
    }
    res.json({ ok: true, at: nowIso(), ...out });
  }));

  r.post('/auth/login', wrap(async (req, res) => {
    loginLimiter.check(`login:${req.ip}`);
    const body = parse(S.login, req.body);
    res.json(await login(db, body));
  }));

  // ---- authentication for everything below --------------------------------
  r.use(wrap(async (req, _res, next) => {
    const h = req.get('Authorization') || '';
    if (!h.startsWith('Bearer ')) throw new HttpError(401, 'Missing bearer token');
    req.p = await principalFromToken(db, h.slice(7));
    limiter.check(`user:${req.p.userId}`);
    const allowedWhilePending = ['/auth/me', '/auth/change-password'];
    if (req.p.mustChangePassword && !allowedWhilePending.includes(req.path)) throw new HttpError(403, 'Password change required before using the MIS');
    next();
  }));
  const roles = (...rs) => (req, _res, next) => { try { requireRoles(req.p, ...rs); next(); } catch (e) { next(e); } };
  const actor = (req) => req.p;

  r.get('/auth/me', (req, res) => res.json({
    user_id: req.p.userId, email: req.p.email, full_name: req.p.fullName, role: req.p.role, department_code: req.p.departmentCode,
    department_name: req.p.departmentName, must_change_password: req.p.mustChangePassword,
  }));
  r.post('/auth/change-password', wrap(async (req, res) => {
    const b = parse(S.changePassword, req.body);
    res.json(await db.tx((t) => changeOwnPassword(t, { actor: actor(req), currentPassword: b.current_password, newPassword: b.new_password })));
  }));
  /** Directory for pickers (owners, captains). Emails only for user admins. */
  r.get('/auth/users', wrap(async (req, res) => {
    const users = await listUsers(db);
    const admin = ['FOUNDER', 'HR', 'IT'].includes(req.p.role);
    res.json({ users: users.map((u) => (admin ? u : { id: u.id, full_name: u.full_name, role: u.role, department_code: u.department_code, active: u.active })) });
  }));

  r.get('/meta', (req, res) => res.json({
    roles: ROLES, departments: DEPARTMENT_DEFS.map(([code, name, rev]) => ({ code, name, is_revenue_owner: Boolean(rev) })),
    stage_transitions: VALID_STAGE_TRANSITIONS, kpi_weights: DIVISION_KPI_WEIGHTS, target_p3_paise: TARGET_P3_PAISE,
    metrics: METRIC_CATALOG.map(([code, name, unit, direction]) => ({ code, name, unit, direction })), booking_mode: config.bookingMode,
    wowgoa_sync_enabled: config.wowgoa.enabled,
  }));

  // ---- user administration ---------------------------------------------------
  r.get('/admin/users', roles('FOUNDER', 'HR', 'IT'), wrap(async (_req, res) => res.json({ users: await listUsers(db) })));
  r.post('/admin/users', roles('FOUNDER', 'HR', 'IT'), wrap(async (req, res) => {
    const b = parse(S.userCreate, req.body);
    res.status(201).json(await db.tx((t) => createUser(t, {
      email: b.email, fullName: b.full_name, phone: b.phone, departmentCode: b.department_code, role: b.role, skills: b.skills, managerId: b.manager_id, password: b.password, actor: actor(req),
    })));
  }));
  r.patch('/admin/users/:id', roles('FOUNDER', 'HR', 'IT'), wrap(async (req, res) => {
    const b = parse(S.userUpdate, req.body);
    res.json(await db.tx((t) => updateUser(t, { userId: req.params.id, changes: b, actor: actor(req) })));
  }));
  r.post('/admin/users/:id/reset-password', roles('FOUNDER', 'HR', 'IT'), wrap(async (req, res) => {
    res.json(await db.tx((t) => resetPassword(t, { userId: req.params.id, actor: actor(req) })));
  }));

  // ---- leads / CRM -------------------------------------------------------------
  r.post('/leads', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'MARKETING', 'IT', 'AI'), wrap(async (req, res) => {
    const b = parse(S.leadCreate, req.body);
    const key = req.get('Idempotency-Key');
    const route = 'POST /api/v1/mis/leads';
    const out = await db.tx(async (t) => {
      const cached = await checkIdempotency(t, key, route);
      if (cached) return cached;
      const result = await createOrIngestLead(t, { payload: b, provider: b.provider, externalEventId: b.external_event_id || newUuid(), actor: actor(req), correlationId: req.correlationId, autoAssign: b.auto_assign });
      await saveIdempotency(t, key, route, 201, result);
      return { status: 201, body: result };
    });
    res.status(out.status).json(out.body);
  }));

  r.get('/leads', wrap(async (req, res) => {
    const sc = scopeOpportunities(req.p, 'o');
    const where = [sc.sql]; const params = [...sc.params];
    const q = req.query;
    if (q.department) {
      if (['SALES_HEAD', 'EXECUTIVE'].includes(req.p.role) && q.department !== req.p.departmentCode) throw forbidden('Cross-division lead query denied');
      where.push('o.department_code = ?'); params.push(q.department);
    }
    if (q.stage) { where.push('o.stage = ?'); params.push(q.stage); }
    if (q.open_only === 'true') where.push("o.stage NOT IN ('WON','LOST','INVALID','DUPLICATE')");
    if (q.owner_user_id) { where.push('o.owner_user_id = ?'); params.push(q.owner_user_id); }
    if (q.unassigned === 'true') where.push('o.owner_user_id IS NULL');
    if (q.review_only === 'true') where.push('o.is_review_queue = 1');
    if (q.source_system) { where.push('o.source_system = ?'); params.push(q.source_system); }
    if (q.search) {
      const s = `%${String(q.search).toLowerCase()}%`;
      where.push('(LOWER(c.full_name) LIKE ? OR LOWER(COALESCE(c.primary_email,\'\')) LIKE ? OR COALESCE(c.primary_phone_e164,\'\') LIKE ? OR LOWER(o.requirement_summary) LIKE ?)');
      params.push(s, s, `%${String(q.search).replace(/\D/g, '') || '~'}%`, s);
    }
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 50));
    const offset = Math.max(0, Number(q.offset) || 0);
    const w = where.join(' AND ');
    const total = num(await db.scalar(`SELECT COUNT(1) AS n FROM opportunities o JOIN customers c ON c.id = o.customer_id WHERE ${w}`, params));
    const rows = await db.all(
      `SELECT o.*, c.full_name AS customer_name, c.primary_phone_e164, c.primary_email, u.full_name AS owner_name, acc.name AS account_name
       FROM opportunities o JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.owner_user_id LEFT JOIN accounts acc ON acc.id = o.account_id
       WHERE ${w} ORDER BY o.updated_at_utc DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const items = [];
    for (const row of rows) items.push({ ...sanitizePii(row, req.p.role), sla: await evaluateSla(db, row) });
    res.json({ total, limit, offset, items });
  }));

  r.get('/leads/:id', wrap(async (req, res) => {
    const sc = scopeOpportunities(req.p, 'o');
    const row = await db.get(
      `SELECT o.*, c.full_name AS customer_name, c.primary_phone_e164, c.primary_email, c.is_ambiguous_flag, u.full_name AS owner_name, acc.name AS account_name
       FROM opportunities o JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.owner_user_id LEFT JOIN accounts acc ON acc.id = o.account_id
       WHERE o.id = ? AND ${sc.sql}`, [req.params.id, ...sc.params]);
    if (!row) throw notFound('Opportunity not found or access denied');
    const id = req.params.id;
    const quotes = await db.all('SELECT * FROM quotes WHERE opportunity_id = ? ORDER BY created_at_utc DESC', [id]);
    for (const q of quotes) {
      q.versions = await db.all('SELECT * FROM quote_versions WHERE quote_id = ? ORDER BY version_number DESC', [q.id]);
      for (const v of q.versions) v.items = await db.all('SELECT * FROM quote_items WHERE quote_version_id = ?', [v.id]);
    }
    res.json({
      ...sanitizePii(row, req.p.role), sla: await evaluateSla(db, row),
      activities: await db.all('SELECT a.*, u.full_name AS actor_name FROM activities a LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.opportunity_id = ? ORDER BY a.occurred_at_utc DESC', [id]),
      stage_history: await db.all('SELECT s.*, u.full_name AS actor_name FROM stage_history s LEFT JOIN users u ON u.id = s.actor_user_id WHERE s.opportunity_id = ? ORDER BY s.changed_at_utc ASC', [id]),
      assignments: await db.all('SELECT la.*, u.full_name AS new_owner_name FROM lead_assignments la LEFT JOIN users u ON u.id = la.new_owner_user_id WHERE la.opportunity_id = ? ORDER BY la.assigned_at_utc DESC', [id]),
      tasks: await db.all('SELECT tk.*, u.full_name AS assignee_name FROM tasks tk LEFT JOIN users u ON u.id = tk.assigned_user_id WHERE tk.opportunity_id = ? ORDER BY tk.due_at_utc ASC', [id]),
      quotes,
      bookings: await db.all('SELECT id, external_booking_id, fulfilment_status, payment_status, gross_amount_paise, booked_at_utc, source_system FROM bookings WHERE opportunity_id = ? ORDER BY booked_at_utc DESC', [id]),
      group: await db.get('SELECT * FROM group_opportunities WHERE opportunity_id = ?', [id]),
    });
  }));

  async function loadOppForWrite(t, id) {
    const opp = await t.get('SELECT id, department_code, owner_user_id FROM opportunities WHERE id = ?', [id]);
    if (!opp) throw notFound('Opportunity not found');
    return opp;
  }

  r.post('/leads/:id/assign', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE'), wrap(async (req, res) => {
    const b = parse(S.assign, req.body);
    res.json(await db.tx(async (t) => {
      const opp = await loadOppForWrite(t, req.params.id);
      if (['SALES_HEAD', 'EXECUTIVE'].includes(req.p.role)) assertDivisionAccess(req.p, opp.department_code);
      if (b.authorized_transfer && !['FOUNDER', 'SALES_HEAD'].includes(req.p.role)) throw forbidden('Only Founder or Sales Head can authorize owner transfer');
      if (req.p.role === 'EXECUTIVE' && b.new_owner_user_id && b.new_owner_user_id !== req.p.userId) throw forbidden('Executives can only claim unassigned leads for themselves');
      if (b.new_department_code && req.p.role !== 'FOUNDER' && b.new_department_code !== opp.department_code) {
        if (!(req.p.role === 'SALES_HEAD' && opp.department_code === 'REVIEW')) throw forbidden('Only the Founder can move a lead to another division');
      }
      return assignOpportunity(t, {
        opportunityId: req.params.id, newOwnerUserId: b.new_owner_user_id, newDepartmentCode: b.new_department_code, reason: b.reason, actor: actor(req),
        expectedVersion: b.expected_version, authorizedTransfer: b.authorized_transfer, correlationId: req.correlationId,
      });
    }));
  }));

  r.post('/leads/:id/transition', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE'), wrap(async (req, res) => {
    const b = parse(S.transition, req.body);
    res.json(await db.tx(async (t) => {
      const opp = await loadOppForWrite(t, req.params.id);
      assertDivisionAccess(req.p, opp.department_code);
      if (req.p.role === 'EXECUTIVE' && opp.owner_user_id !== req.p.userId) throw forbidden('Executive can only transition own assigned opportunities');
      return transitionStage(t, { opportunityId: req.params.id, toStage: b.to_stage, reason: b.reason, reopenAtUtc: b.reopen_at_utc, expectedVersion: b.expected_version, actor: actor(req), correlationId: req.correlationId });
    }));
  }));

  r.post('/leads/:id/activities', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'OPERATIONS'), wrap(async (req, res) => {
    const b = parse(S.activity, req.body);
    res.status(201).json(await db.tx(async (t) => {
      const opp = await loadOppForWrite(t, req.params.id);
      if (['SALES_HEAD', 'EXECUTIVE'].includes(req.p.role)) assertDivisionAccess(req.p, opp.department_code);
      if (req.p.role === 'EXECUTIVE' && opp.owner_user_id !== req.p.userId) throw forbidden('Executive can only log activity on own opportunities');
      return logActivity(t, { opportunityId: req.params.id, activityType: b.activity_type, summary: b.summary, contactResult: b.contact_result, externalRef: b.external_ref, occurredAtUtc: b.occurred_at_utc, actor: actor(req) });
    }));
  }));

  r.post('/leads/:id/tasks', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE'), wrap(async (req, res) => {
    const b = parse(S.task, req.body);
    res.status(201).json(await db.tx(async (t) => {
      const opp = await loadOppForWrite(t, req.params.id);
      assertDivisionAccess(req.p, opp.department_code);
      const due = parseUtc(b.due_at_utc);
      if (!due) throw new HttpError(422, 'Invalid due_at_utc');
      const id = newUuid();
      await t.insert('tasks', { id, opportunity_id: req.params.id, assigned_user_id: b.assigned_user_id || opp.owner_user_id || req.p.userId, title: b.title, due_at_utc: toUtcIso(due), status: 'OPEN', created_at_utc: nowIso() });
      return t.get('SELECT * FROM tasks WHERE id = ?', [id]);
    }));
  }));

  r.get('/tasks', wrap(async (req, res) => {
    const mine = req.query.scope !== 'team';
    let rows;
    if (mine || !['FOUNDER', 'SALES_HEAD'].includes(req.p.role)) {
      rows = await db.all(`SELECT tk.*, o.product_code, o.department_code, c.full_name AS customer_name FROM tasks tk JOIN opportunities o ON o.id = tk.opportunity_id
        JOIN customers c ON c.id = o.customer_id WHERE tk.assigned_user_id = ? AND tk.status = 'OPEN' ORDER BY tk.due_at_utc ASC LIMIT 200`, [req.p.userId]);
    } else {
      const sc = scopeOpportunities(req.p, 'o');
      rows = await db.all(`SELECT tk.*, o.product_code, o.department_code, c.full_name AS customer_name, u.full_name AS assignee_name FROM tasks tk
        JOIN opportunities o ON o.id = tk.opportunity_id JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = tk.assigned_user_id
        WHERE ${sc.sql} AND tk.status = 'OPEN' ORDER BY tk.due_at_utc ASC LIMIT 500`, sc.params);
    }
    res.json({ items: rows.map((x) => sanitizePii(x, req.p.role)) });
  }));
  r.post('/tasks/:id/complete', wrap(async (req, res) => {
    res.json(await db.tx(async (t) => {
      const tk = await t.get('SELECT tk.*, o.department_code FROM tasks tk JOIN opportunities o ON o.id = tk.opportunity_id WHERE tk.id = ?', [req.params.id]);
      if (!tk) throw notFound('Task not found');
      if (tk.assigned_user_id !== req.p.userId && !(req.p.role === 'FOUNDER' || (req.p.role === 'SALES_HEAD' && req.p.departmentCode === tk.department_code))) throw forbidden('Not your task');
      await t.run("UPDATE tasks SET status = 'COMPLETED', completed_at_utc = ? WHERE id = ?", [nowIso(), req.params.id]);
      return t.get('SELECT * FROM tasks WHERE id = ?', [req.params.id]);
    }));
  }));

  // ---- quotes ------------------------------------------------------------------
  r.post('/opportunities/:id/quotes', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE'), wrap(async (req, res) => {
    const b = parse(S.quoteCreate, req.body);
    res.status(201).json(await db.tx(async (t) => {
      const opp = await loadOppForWrite(t, req.params.id);
      assertDivisionAccess(req.p, opp.department_code);
      if (req.p.role === 'EXECUTIVE' && opp.owner_user_id !== req.p.userId) throw forbidden('Executive can only quote own opportunities');
      return createQuoteVersion(t, {
        opportunityId: req.params.id, quoteId: b.quote_id, availabilityStatus: b.availability_status, items: b.items, discountPaise: b.discount_paise,
        paymentMode: b.payment_mode, cancellationTerms: b.cancellation_terms, validUntilUtc: b.valid_until_utc, actor: actor(req), correlationId: req.correlationId,
      });
    }));
  }));
  r.post('/quotes/:id/approve', roles('FOUNDER', 'SALES_HEAD'), wrap(async (req, res) => {
    const b = parse(S.quoteApprove, req.body);
    res.json(await db.tx((t) => approveQuote(t, { quoteId: req.params.id, versionNumber: b.version_number, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.post('/quotes/:id/accept', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE'), wrap(async (req, res) => {
    const b = parse(S.quoteAccept, req.body);
    const key = req.get('Idempotency-Key');
    const route = `POST /api/v1/mis/quotes/${req.params.id}/accept`;
    const out = await db.tx(async (t) => {
      const cached = await checkIdempotency(t, key, route);
      if (cached) return cached;
      const q = await t.get('SELECT o.department_code FROM quotes q JOIN opportunities o ON o.id = q.opportunity_id WHERE q.id = ?', [req.params.id]);
      if (!q) throw notFound('Quote not found');
      assertDivisionAccess(req.p, q.department_code);
      const result = await acceptQuote(t, { quoteId: req.params.id, versionNumber: b.version_number, externalBookingId: b.external_booking_id, splitChildren: b.split_children, actor: actor(req), correlationId: req.correlationId });
      await saveIdempotency(t, key, route, 201, result);
      return { status: 201, body: result };
    });
    res.status(out.status).json(out.body);
  }));

  // ---- bookings & finance ------------------------------------------------------
  r.get('/bookings', wrap(async (req, res) => {
    const sc = scopeBookings(req.p, 'b');
    const where = [sc.sql]; const params = [...sc.params];
    if (req.query.id) { where.push('b.id = ?'); params.push(req.query.id); }
    else if (req.query.include_split_parents !== 'true') where.push('b.is_split_parent = 0');
    if (req.query.department) { assertDivisionAccess(req.p, req.query.department); where.push('b.department_code = ?'); params.push(req.query.department); }
    if (req.query.status) { where.push('b.fulfilment_status = ?'); params.push(req.query.status); }
    if (req.query.payment_status) { where.push('b.payment_status = ?'); params.push(req.query.payment_status); }
    if (req.query.search) { const s = `%${String(req.query.search).toLowerCase()}%`; where.push('(LOWER(b.external_booking_id) LIKE ? OR LOWER(c.full_name) LIKE ? OR LOWER(COALESCE(b.product_name,\'\')) LIKE ?)'); params.push(s, s, s); }
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
    const rows = await db.all(
      `SELECT b.*, c.full_name AS customer_name, c.primary_phone_e164, c.primary_email,
         a.department_code AS attributed_department, a.primary_owner_user_id, a.acquisition_source, a.conversion_method, a.is_locked AS attribution_locked,
         a.version AS attribution_version, a.pending_change_json, u.full_name AS owner_name,
         (SELECT COALESCE(SUM(ff.net_gbv_paise),0) FROM financial_facts ff WHERE ff.booking_id = b.id) AS ledger_net_gbv_paise,
         (SELECT COALESCE(SUM(ff.recognised_revenue_paise),0) FROM financial_facts ff WHERE ff.booking_id = b.id) AS ledger_recognised_revenue_paise,
         (SELECT COALESCE(SUM(ff.c1_paise),0) FROM financial_facts ff WHERE ff.booking_id = b.id) AS ledger_c1_paise,
         (SELECT COALESCE(SUM(ff.c2_paise),0) FROM financial_facts ff WHERE ff.booking_id = b.id) AS ledger_c2_paise,
         (SELECT COALESCE(SUM(p.amount_paise),0) FROM payments p WHERE p.booking_id = b.id AND p.status = 'paid') AS paid_paise
       FROM bookings b JOIN customers c ON c.id = b.customer_id LEFT JOIN attribution a ON a.booking_id = b.id LEFT JOIN users u ON u.id = a.primary_owner_user_id
       WHERE ${where.join(' AND ')} ORDER BY b.booked_at_utc DESC LIMIT ?`, [...params, limit]);
    res.json({ items: rows.map((x) => sanitizePii(x, req.p.role)) });
  }));
  r.post('/bookings/:id/fulfil', roles('FOUNDER', 'OPERATIONS', 'FINANCE'), wrap(async (req, res) => {
    res.json(await db.tx((t) => fulfilBooking(t, { bookingId: req.params.id, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.post('/bookings/:id/cancel', roles('FOUNDER', 'SALES_HEAD', 'FINANCE', 'OPERATIONS'), wrap(async (req, res) => {
    const b = parse(S.cancel, req.body);
    res.json(await db.tx(async (t) => {
      const bk = await t.get('SELECT department_code FROM bookings WHERE id = ?', [req.params.id]);
      if (!bk) throw notFound('Booking not found');
      if (req.p.role === 'SALES_HEAD') assertDivisionAccess(req.p, bk.department_code);
      return cancelBooking(t, { bookingId: req.params.id, reason: b.reason, actor: actor(req), correlationId: req.correlationId });
    }));
  }));

  r.get('/finance/exceptions', roles('FOUNDER', 'FINANCE'), wrap(async (_req, res) => {
    res.json({
      payment_exceptions: await db.all(`SELECT p.*, b.external_booking_id, b.department_code, b.gross_amount_paise FROM payments p JOIN bookings b ON b.id = p.booking_id
        WHERE p.reconciliation_status = 'exception' ORDER BY p.cash_date_utc DESC`),
      chargebacks: await db.all(`SELECT cb.*, b.external_booking_id, b.department_code FROM chargebacks cb JOIN bookings b ON b.id = cb.booking_id
        WHERE cb.reconciliation_status = 'exception' ORDER BY cb.opened_at_utc DESC`),
      unreconciled_bookings: await db.all(`SELECT b.id, b.external_booking_id, b.department_code, b.gross_amount_paise, b.payment_status, b.fulfilment_status, b.reconciliation_status,
        b.booked_at_utc, b.source_system, (SELECT COALESCE(SUM(p.amount_paise),0) FROM payments p WHERE p.booking_id = b.id AND p.status = 'paid') AS paid_paise
        FROM bookings b WHERE b.is_split_parent = 0 AND b.reconciliation_status IN ('pending','exception') AND b.fulfilment_status <> 'cancelled' ORDER BY b.booked_at_utc DESC LIMIT 500`),
      sync_warnings: await db.all("SELECT * FROM sync_errors WHERE error_message LIKE 'WARNING:%' ORDER BY created_at_utc DESC LIMIT 100"),
    });
  }));
  r.get('/finance/ledger', roles('FOUNDER', 'FINANCE', 'SALES_HEAD'), wrap(async (req, res) => {
    const where = ['1=1']; const params = [];
    if (req.p.role === 'SALES_HEAD') { where.push('ff.department_code = ?'); params.push(req.p.departmentCode); }
    if (req.query.booking_id) { where.push('ff.booking_id = ?'); params.push(req.query.booking_id); }
    if (req.query.period) { where.push('ff.accounting_period = ?'); params.push(req.query.period); }
    if (req.query.department && req.p.role !== 'SALES_HEAD') { where.push('ff.department_code = ?'); params.push(req.query.department); }
    const w = where.join(' AND ');
    res.json({
      totals: await db.get(`SELECT COALESCE(SUM(ff.net_gbv_paise),0) AS net_gbv_paise, COALESCE(SUM(ff.recognised_revenue_paise),0) AS recognised_revenue_paise,
        COALESCE(SUM(ff.c1_paise),0) AS c1_paise, COALESCE(SUM(ff.c2_paise),0) AS c2_paise FROM financial_facts ff WHERE ${w}`, params),
      facts: await db.all(`SELECT ff.*, b.external_booking_id, u.full_name AS owner_name FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id
        LEFT JOIN users u ON u.id = ff.owner_user_id WHERE ${w} ORDER BY ff.created_at_utc DESC LIMIT 500`, params),
    });
  }));
  r.post('/finance/payments', roles('FOUNDER', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.payment, req.body);
    res.status(201).json(await db.tx((t) => ingestPayment(t, {
      bookingId: b.booking_id, externalBookingId: b.external_booking_id, provider: b.provider, providerReference: b.provider_reference, amountPaise: b.amount_paise,
      gatewayFeePaise: b.gateway_fee_paise, currency: b.currency, status: b.status, cashDateUtc: b.cash_date_utc, actor: actor(req), correlationId: req.correlationId,
    })));
  }));
  r.post('/finance/refunds', roles('FOUNDER', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.refund, req.body);
    res.status(201).json(await db.tx((t) => recordRefund(t, { bookingId: b.booking_id, paymentId: b.payment_id, providerReference: b.provider_reference, amountPaise: b.amount_paise, reason: b.reason, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.post('/finance/chargebacks', roles('FOUNDER', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.refund, req.body);
    res.status(201).json(await db.tx((t) => recordChargeback(t, { bookingId: b.booking_id, paymentId: b.payment_id, providerReference: b.provider_reference, amountPaise: b.amount_paise, reason: b.reason, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.post('/finance/supplier-costs', roles('FOUNDER', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.supplierCost, req.body);
    res.status(201).json(await db.tx((t) => recordSupplierCost(t, { bookingId: b.booking_id, invoiceId: b.invoice_id, costType: b.cost_type, costStatus: b.cost_status, amountPaise: b.amount_paise, accountingPeriod: b.accounting_period, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.post('/finance/exceptions/:paymentId/resolve', roles('FOUNDER', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.resolveException, req.body);
    res.json(await db.tx((t) => resolvePaymentException(t, { paymentId: req.params.paymentId, newStatus: b.new_status, note: b.resolution_note, actor: actor(req), correlationId: req.correlationId })));
  }));

  // ---- attribution ---------------------------------------------------------------
  r.post('/attribution/:bookingId/request-change', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.attributionChange, req.body);
    res.json(await db.tx((t) => requestAttributionChange(t, { bookingId: req.params.bookingId, requestedDepartmentCode: b.requested_department_code, requestedOwnerUserId: b.requested_owner_user_id, requestedConversionMethod: b.requested_conversion_method, reason: b.reason, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.post('/attribution/:bookingId/decide', roles('FOUNDER', 'FINANCE', 'SALES_HEAD'), wrap(async (req, res) => {
    const b = parse(S.attributionDecision, req.body);
    res.json(await db.tx((t) => decideAttributionChange(t, { bookingId: req.params.bookingId, approve: b.approve, decisionNotes: b.decision_notes, expectedVersion: b.expected_version, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.get('/attribution/pending', roles('FOUNDER', 'FINANCE', 'SALES_HEAD'), wrap(async (req, res) => {
    const rows = await db.all(`SELECT a.*, b.external_booking_id, b.ex_tax_gbv_paise, u.full_name AS owner_name FROM attribution a JOIN bookings b ON b.id = a.booking_id
      LEFT JOIN users u ON u.id = a.primary_owner_user_id WHERE a.pending_change_json IS NOT NULL ORDER BY a.updated_at_utc DESC`);
    const items = rows.map((x) => ({ ...x, pending_change: JSON.parse(x.pending_change_json) }))
      .filter((x) => req.p.role !== 'SALES_HEAD' || [x.department_code, x.pending_change.requested_department_code].includes(req.p.departmentCode));
    res.json({ items });
  }));

  // ---- dashboards & reports -------------------------------------------------------
  const dashArgs = (req, division) => ({
    principal: req.p, division, rangePreset: req.query.range_preset || 'mtd', dateBasis: req.query.date_basis || 'booked_date',
    startDateIst: req.query.start_date_ist, endDateIst: req.query.end_date_ist, channel: req.query.channel, city: req.query.city,
    productCode: req.query.product_code, ownerUserId: req.query.owner_user_id, accountId: req.query.account_id,
  });
  r.get('/dashboards/:division', wrap(async (req, res) => res.json(await queryDashboard(db, dashArgs(req, req.params.division)))));
  r.get('/reports', roles('FOUNDER', 'FINANCE', 'SALES_HEAD', 'MARKETING'), wrap(async (req, res) => res.json(await queryDashboard(db, dashArgs(req, req.query.division || 'ALL')))));
  r.get('/reports/export', wrap(async (req, res) => {
    const division = String(req.query.division || 'ALL').toUpperCase();
    assertCanExport(req.p, 'division');
    assertDivisionAccess(req.p, division);
    const data = await queryDashboard(db, dashArgs(req, division));
    await recordAudit(db, { actorUserId: req.p.userId, actorRole: req.p.role, action: 'REPORT_EXPORTED', entityType: 'report', entityId: division, after: { window: data.window_ist, date_basis: data.date_basis } });
    const rows = [['booking_id', 'external_booking_id', 'department_code', 'product_code', 'product_name', 'city', 'fulfilment_status', 'payment_status', 'booked_at_utc', 'travel_start_date', 'net_gbv_inr', 'recognised_revenue_inr', 'c1_inr', 'c2_inr']];
    for (const x of data.drilldown) rows.push([x.booking_id, x.external_booking_id, x.department_code, x.product_code, x.product_name, x.city, x.fulfilment_status, x.payment_status, x.booked_at_utc, x.travel_start_date, (x.net_gbv_paise / 100).toFixed(2), (x.recognised_revenue_paise / 100).toFixed(2), (x.c1_paise / 100).toFixed(2), (x.c2_paise / 100).toFixed(2)]);
    res.type('text/csv').set('Content-Disposition', `attachment; filename="wowgoa_mis_${division.toLowerCase()}.csv"`).send(toCsv(rows));
  }));

  // ---- workspaces ------------------------------------------------------------------
  r.get('/workspaces/b2b', wrap(async (req, res) => {
    if (['SALES_HEAD', 'EXECUTIVE'].includes(req.p.role)) assertDivisionAccess(req.p, 'B2B');
    else requireRoles(req.p, 'FOUNDER', 'FINANCE', 'MARKETING', 'OPERATIONS');
    const agencies = await db.all(`SELECT a.*, p.contact_name, p.phone_e164, p.email, p.contracted_commission_bps, p.verified_at_utc,
        (SELECT COUNT(1) FROM bookings b WHERE b.account_id = a.id AND b.is_split_parent = 0 AND b.fulfilment_status = 'fulfilled') AS completed_bookings,
        (SELECT MIN(b.booked_at_utc) FROM bookings b WHERE b.account_id = a.id AND b.is_split_parent = 0 AND b.fulfilment_status IN ('confirmed','fulfilled')) AS first_booking_at_utc,
        (SELECT COUNT(1) FROM bookings b WHERE b.account_id = a.id AND b.is_split_parent = 0 AND b.fulfilment_status IN ('confirmed','fulfilled')) AS confirmed_bookings,
        (SELECT COALESCE(SUM(b.ex_tax_gbv_paise),0) FROM bookings b WHERE b.account_id = a.id AND b.is_split_parent = 0 AND b.fulfilment_status IN ('confirmed','fulfilled')) AS total_gbv_paise,
        (SELECT COALESCE(SUM(b.gross_amount_paise - (SELECT COALESCE(SUM(p2.amount_paise),0) FROM payments p2 WHERE p2.booking_id = b.id AND p2.status = 'paid')),0)
           FROM bookings b WHERE b.account_id = a.id AND b.is_split_parent = 0 AND b.fulfilment_status <> 'cancelled' AND b.payment_status IN ('unpaid','partial')) AS credit_outstanding_paise
      FROM accounts a LEFT JOIN partners p ON p.id = (SELECT p3.id FROM partners p3 WHERE p3.account_id = a.id ORDER BY p3.active DESC LIMIT 1)
      WHERE a.account_type = 'B2B_AGENCY' ORDER BY total_gbv_paise DESC, a.name`);
    res.json({ agencies: agencies.map((x) => sanitizePii(x, req.p.role)) });
  }));
  r.post('/workspaces/b2b/agencies', roles('FOUNDER', 'SALES_HEAD', 'EXECUTIVE'), wrap(async (req, res) => {
    const b = parse(S.agency, req.body);
    if (['SALES_HEAD', 'EXECUTIVE'].includes(req.p.role)) assertDivisionAccess(req.p, b.account_type === 'B2B_AGENCY' ? 'B2B' : 'GROUPS_MICE_TRIBE');
    let phone = null; let email = null;
    try { phone = b.phone ? normalizePhoneE164(b.phone) : null; email = b.email ? normalizeEmail(b.email) : null; } catch (e) { throw new HttpError(422, e.message); }
    res.status(201).json(await db.tx(async (t) => {
      const id = newUuid();
      await t.insert('accounts', { id, name: b.name, account_type: b.account_type, verification_status: 'pending', gstin: b.gstin || null, city: b.city || null, contract_tier: b.contract_tier, credit_limit_paise: b.credit_limit_paise, credit_days: b.credit_days, owner_user_id: req.p.userId, source_system: 'MIS', version: 1, created_at_utc: nowIso() });
      await t.insert('partners', { id: newUuid(), account_id: id, contact_name: b.contact_name, phone_e164: phone, email, contracted_commission_bps: b.contracted_commission_bps, verified_at_utc: null, active: 1 });
      await recordAudit(t, { actorUserId: req.p.userId, actorRole: req.p.role, action: 'ACCOUNT_CREATED', entityType: 'account', entityId: id, after: { name: b.name, account_type: b.account_type } });
      return t.get('SELECT * FROM accounts WHERE id = ?', [id]);
    }));
  }));
  r.post('/workspaces/b2b/agencies/:id/verify', roles('FOUNDER', 'SALES_HEAD', 'FINANCE'), wrap(async (req, res) => {
    if (req.p.role === 'SALES_HEAD') assertDivisionAccess(req.p, 'B2B');
    res.json(await db.tx(async (t) => {
      const acc = await t.get('SELECT * FROM accounts WHERE id = ?', [req.params.id]);
      if (!acc) throw notFound('Account not found');
      await t.run("UPDATE accounts SET verification_status = 'verified', version = version + 1 WHERE id = ?", [req.params.id]);
      await t.run('UPDATE partners SET verified_at_utc = COALESCE(verified_at_utc, ?) WHERE account_id = ?', [nowIso(), req.params.id]);
      await recordAudit(t, { actorUserId: req.p.userId, actorRole: req.p.role, action: 'ACCOUNT_VERIFIED', entityType: 'account', entityId: req.params.id, before: { verification_status: acc.verification_status } });
      return t.get('SELECT * FROM accounts WHERE id = ?', [req.params.id]);
    }));
  }));
  r.get('/accounts', wrap(async (req, res) => {
    requireRoles(req.p, 'FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'FINANCE', 'OPERATIONS');
    res.json({ items: await db.all("SELECT id, name, account_type, verification_status, city FROM accounts ORDER BY name") });
  }));
  r.get('/workspaces/tribe', wrap(async (req, res) => {
    if (['SALES_HEAD', 'EXECUTIVE'].includes(req.p.role)) assertDivisionAccess(req.p, 'GROUPS_MICE_TRIBE');
    else requireRoles(req.p, 'FOUNDER', 'FINANCE', 'MARKETING', 'OPERATIONS');
    const deps = await db.all(`SELECT d.*, u.full_name AS captain_name,
        (SELECT COALESCE(SUM(b.ex_tax_gbv_paise),0) FROM bookings b WHERE b.departure_id = d.id AND b.is_split_parent = 0 AND b.fulfilment_status <> 'cancelled') AS gbv_paise,
        (SELECT COALESCE(SUM(ff.c1_paise),0) FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id WHERE b.departure_id = d.id) AS c1_paise
      FROM departures d LEFT JOIN users u ON u.id = d.captain_user_id ORDER BY d.departure_date ASC`);
    const departures = deps.map((d) => {
      const occ = Math.round((num(d.paid_confirmed_seats) / Math.max(1, num(d.sellable_capacity))) * 10000) / 100;
      return { ...d, occupancy_pct: occ, completed_occupancy_pct: d.status === 'COMPLETED' ? occ : 0 };
    });
    const groups = await db.all(`SELECT g.*, o.requirement_summary, o.stage, o.estimated_value_paise, o.travel_start_date, o.owner_user_id, u.full_name AS owner_name, acc.name AS corporate_name
      FROM group_opportunities g JOIN opportunities o ON o.id = g.opportunity_id LEFT JOIN accounts acc ON acc.id = g.corporate_account_id LEFT JOIN users u ON u.id = o.owner_user_id
      ORDER BY o.travel_start_date ASC`);
    res.json({ departures, group_opportunities: groups });
  }));
  r.post('/workspaces/tribe/departures', roles('FOUNDER', 'SALES_HEAD', 'OPERATIONS'), wrap(async (req, res) => {
    const b = parse(S.departure, req.body);
    if (req.p.role === 'SALES_HEAD') assertDivisionAccess(req.p, 'GROUPS_MICE_TRIBE');
    if (b.return_date < b.departure_date) throw new HttpError(422, 'Return date must be on or after departure date');
    res.status(201).json(await db.tx(async (t) => {
      if (await t.get('SELECT id FROM departures WHERE code = ?', [b.code])) throw new HttpError(409, 'Departure code already exists');
      const id = newUuid();
      await t.insert('departures', { id, code: b.code, title: b.title, destination: b.destination, departure_date: b.departure_date, return_date: b.return_date, sellable_capacity: b.sellable_capacity, paid_confirmed_seats: 0, captain_user_id: b.captain_user_id || null, status: 'OPEN', created_at_utc: nowIso() });
      await recordAudit(t, { actorUserId: req.p.userId, actorRole: req.p.role, action: 'DEPARTURE_CREATED', entityType: 'departure', entityId: id, after: b });
      return t.get('SELECT * FROM departures WHERE id = ?', [id]);
    }));
  }));

  // ---- marketing -------------------------------------------------------------------
  r.get('/marketing/campaigns', roles('FOUNDER', 'MARKETING', 'SALES_HEAD', 'FINANCE'), wrap(async (_req, res) => {
    const campaigns = await db.all(`SELECT c.*, (SELECT COALESCE(SUM(s.amount_paise),0) FROM ad_spend s WHERE s.campaign_id = c.id) AS total_spend_paise,
      (SELECT COALESCE(SUM(s.clicks),0) FROM ad_spend s WHERE s.campaign_id = c.id) AS total_clicks FROM campaigns c ORDER BY total_spend_paise DESC`);
    for (const c of campaigns) {
      const a = await db.get(`SELECT COUNT(DISTINCT b.id) AS bookings, COUNT(DISTINCT b.customer_id) AS acquired_customers,
          COALESCE(SUM((SELECT COALESCE(SUM(ff.net_gbv_paise),0) FROM financial_facts ff WHERE ff.booking_id = b.id)),0) AS gbv,
          COALESCE(SUM((SELECT COALESCE(SUM(ff.c1_paise),0) FROM financial_facts ff WHERE ff.booking_id = b.id)),0) AS c1
        FROM bookings b WHERE b.is_split_parent = 0 AND b.fulfilment_status <> 'cancelled' AND b.opportunity_id IN (
          SELECT o.id FROM opportunities o JOIN touchpoints tp ON tp.id = o.last_touch_id OR tp.id = o.first_touch_id WHERE tp.campaign_id = ?)`, [c.id]);
      const spend = num(c.total_spend_paise);
      Object.assign(c, {
        bookings: num(a.bookings), attributed_gbv_paise: num(a.gbv), c1_before_ads_paise: num(a.c1),
        roas: spend ? Math.round((num(a.gbv) / spend) * 100) / 100 : null, margin_roas: spend ? Math.round((num(a.c1) / spend) * 100) / 100 : null,
        paid_media_cac_paise: num(a.acquired_customers) ? Math.round(spend / num(a.acquired_customers)) : null,
      });
    }
    res.json({ campaigns, conversion_exports: await db.all('SELECT * FROM marketing_conversion_exports ORDER BY exported_at_utc DESC LIMIT 100') });
  }));
  r.post('/marketing/campaigns', roles('FOUNDER', 'MARKETING'), wrap(async (req, res) => {
    const b = parse(S.campaign, req.body);
    res.status(201).json(await db.tx(async (t) => {
      if (await t.get('SELECT id FROM campaigns WHERE external_campaign_id = ?', [b.external_campaign_id])) throw new HttpError(409, 'Campaign ID already exists');
      const id = newUuid();
      await t.insert('campaigns', { id, external_campaign_id: b.external_campaign_id, platform: b.platform, name: b.name, utm_source: b.utm_source || null, utm_medium: b.utm_medium || null, utm_campaign: b.utm_campaign || null, active: 1, created_at_utc: nowIso() });
      return t.get('SELECT * FROM campaigns WHERE id = ?', [id]);
    }));
  }));
  r.post('/marketing/ad-spend', roles('FOUNDER', 'MARKETING', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.adSpend, req.body);
    res.status(201).json(await db.tx((t) => upsertAdSpend(t, b)));
  }));

  // ---- targets, scorecards, incentives -----------------------------------------------
  r.post('/targets', roles('FOUNDER', 'SALES_HEAD', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.target, req.body);
    res.status(201).json(await db.tx((t) => upsertTarget(t, { period: b.period, departmentCode: b.department_code, ownerUserId: b.owner_user_id, metricCode: b.metric_code, targetValue: b.target_value, weightPct: b.weight_pct, effectiveDate: b.effective_date, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.get('/targets', wrap(async (req, res) => {
    const where = ['t.active = 1']; const params = [];
    if (['SALES_HEAD', 'EXECUTIVE'].includes(req.p.role)) { where.push('t.department_code = ?'); params.push(req.p.departmentCode); }
    else if (req.query.department) { where.push('t.department_code = ?'); params.push(req.query.department); }
    if (req.query.period) { where.push('t.period = ?'); params.push(req.query.period); }
    res.json({ items: await db.all(`SELECT t.*, m.name AS metric_name, m.unit, m.direction, u.full_name AS owner_name FROM targets t JOIN metric_definitions m ON m.code = t.metric_code
      LEFT JOIN users u ON u.id = t.owner_user_id WHERE ${where.join(' AND ')} ORDER BY t.period DESC, t.department_code, t.weight_pct DESC`, params) });
  }));
  r.post('/scorecards/close', roles('FOUNDER', 'FINANCE'), wrap(async (req, res) => {
    const b = parse(S.closeScorecard, req.body);
    res.status(201).json(await db.tx((t) => closeMonthScorecard(t, { period: b.period, departmentCode: b.department_code, userId: b.user_id, companyScore: b.company_score, cooperationScore: b.cooperation_score, manualActuals: b.manual_actuals, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.get('/scorecards', wrap(async (req, res) => {
    let where = '1=1'; let params = [];
    if (req.p.role === 'SALES_HEAD') { where = 's.department_code = ?'; params = [req.p.departmentCode]; }
    else if (req.p.role === 'EXECUTIVE') { where = 's.user_id = ?'; params = [req.p.userId]; }
    else if (!['FOUNDER', 'FINANCE', 'HR'].includes(req.p.role)) throw forbidden('Scorecards restricted');
    const rows = await db.all(`SELECT s.*, u.full_name AS user_name FROM scorecards s LEFT JOIN users u ON u.id = s.user_id WHERE ${where} ORDER BY s.period DESC, s.closed_at_utc DESC LIMIT 300`, params);
    res.json({ items: rows.map((x) => ({ ...x, metrics_snapshot: JSON.parse(x.metrics_snapshot_json) })) });
  }));
  r.get('/incentives', wrap(async (req, res) => {
    let where = '1=1'; let params = [];
    if (req.p.role === 'EXECUTIVE') { where = 'ir.user_id = ?'; params = [req.p.userId]; }
    else if (req.p.role === 'SALES_HEAD') { where = 'ir.department_code = ?'; params = [req.p.departmentCode]; }
    else if (!['FOUNDER', 'FINANCE', 'HR'].includes(req.p.role)) throw forbidden('Incentive payroll data restricted');
    const rows = await db.all(`SELECT ir.id FROM incentive_runs ir WHERE ${where} ORDER BY ir.created_at_utc DESC LIMIT 300`, params);
    const items = [];
    for (const x of rows) {
      const full = await incentiveWithAdjustments(db, x.id);
      const extra = await db.get('SELECT u.full_name AS user_name, s.final_score FROM incentive_runs ir JOIN users u ON u.id = ir.user_id JOIN scorecards s ON s.id = ir.scorecard_id WHERE ir.id = ?', [x.id]);
      items.push({ ...full, ...extra });
    }
    res.json({ items });
  }));
  r.post('/incentives/:id/approve', roles('FOUNDER', 'FINANCE', 'HR', 'EXECUTIVE', 'SALES_HEAD'), wrap(async (req, res) => {
    const b = parse(S.incentiveAction, req.body);
    res.json(await db.tx((t) => advanceIncentive(t, { incentiveRunId: req.params.id, action: b.action, deltaPaise: b.delta_paise, reason: b.reason, actor: actor(req), correlationId: req.correlationId })));
  }));
  r.get('/incentives/export', wrap(async (req, res) => {
    assertCanExport(req.p, 'payroll');
    const rows = await db.all(`SELECT ir.id FROM incentive_runs ir WHERE ir.payroll_status IN ('APPROVED','EXPORTED') ORDER BY ir.period DESC, ir.department_code`);
    const out = [['incentive_run_id', 'period', 'employee', 'email', 'department', 'target_p3_inr', 'multiplier', 'computed_payout_inr', 'adjustments_inr', 'net_payable_inr', 'status']];
    for (const x of rows) {
      const full = await incentiveWithAdjustments(db, x.id);
      const u = await db.get('SELECT full_name, email FROM users WHERE id = ?', [full.user_id]);
      out.push([full.id, full.period, u.full_name, u.email, full.department_code, (num(full.target_p3_paise) / 100).toFixed(2), full.multiplier,
        (num(full.computed_payout_paise) / 100).toFixed(2), ((full.net_payable_paise - num(full.computed_payout_paise)) / 100).toFixed(2), (full.net_payable_paise / 100).toFixed(2), full.payroll_status]);
    }
    await recordAudit(db, { actorUserId: req.p.userId, actorRole: req.p.role, action: 'PAYROLL_EXPORTED', entityType: 'payroll', entityId: 'P3', after: { rows: rows.length } });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="wowgoa_p3_payroll_export.csv"').send(toCsv(out));
  }));

  // ---- operations --------------------------------------------------------------------
  r.get('/ops/outbox', roles('FOUNDER', 'IT', 'FINANCE'), wrap(async (_req, res) => res.json({
    outbox: await db.all('SELECT * FROM outbox ORDER BY created_at_utc DESC LIMIT 100'),
    deliveries: await db.all('SELECT * FROM outbox_deliveries ORDER BY delivered_at_utc DESC LIMIT 200'),
  })));
  r.post('/ops/outbox/dispatch', roles('FOUNDER', 'IT'), wrap(async (req, res) => {
    const b = parse(S.outboxDispatch, req.body);
    res.json(await dispatchOutbox(db, { simulateFailOutboxId: b.simulate_fail_outbox_id, maxRetries: b.max_retries }));
  }));
  r.post('/ops/outbox/replay', roles('FOUNDER', 'IT'), wrap(async (req, res) => res.json(await replayDeadLetters(db, req.query.outbox_id || null))));
  r.get('/ops/webhooks', roles('FOUNDER', 'IT', 'FINANCE'), wrap(async (_req, res) => res.json({ items: await db.all('SELECT id, provider, external_event_id, event_type, status, error_message, received_at_utc, processed_at_utc FROM webhook_inbox ORDER BY received_at_utc DESC LIMIT 100') })));
  r.post('/ops/automation/sweep', roles('FOUNDER', 'SALES_HEAD', 'IT', 'AI'), wrap(async (_req, res) => res.json(await runAutomationSweep(db))));
  r.get('/ops/alerts', wrap(async (req, res) => {
    const status = req.query.status === 'all' ? '' : "AND status = 'ACTIVE'";
    let rows;
    if (['FOUNDER', 'FINANCE', 'IT', 'AI'].includes(req.p.role)) rows = await db.all(`SELECT * FROM automation_alerts WHERE 1=1 ${status} ORDER BY created_at_utc DESC LIMIT 200`);
    else if (req.p.role === 'SALES_HEAD') rows = await db.all(`SELECT * FROM automation_alerts WHERE department_code = ? ${status} ORDER BY created_at_utc DESC LIMIT 200`, [req.p.departmentCode]);
    else rows = await db.all(`SELECT * FROM automation_alerts WHERE target_user_id = ? ${status} ORDER BY created_at_utc DESC LIMIT 100`, [req.p.userId]);
    res.json({ items: rows });
  }));
  r.post('/ops/alerts/:id/ack', wrap(async (req, res) => {
    const a = await db.get('SELECT * FROM automation_alerts WHERE id = ?', [req.params.id]);
    if (!a) throw notFound('Alert not found');
    const mayAck = a.target_user_id === req.p.userId || ['FOUNDER', 'IT'].includes(req.p.role) || (req.p.role === 'SALES_HEAD' && a.department_code === req.p.departmentCode) || (req.p.role === 'FINANCE' && !a.target_user_id);
    if (!mayAck) throw forbidden('Cannot acknowledge this alert');
    await db.run("UPDATE automation_alerts SET status = 'ACKNOWLEDGED' WHERE id = ?", [req.params.id]);
    res.json({ id: req.params.id, status: 'ACKNOWLEDGED' });
  }));
  r.get('/ops/audit-logs', roles('FOUNDER', 'FINANCE', 'IT'), wrap(async (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const rows = req.query.entity_type
      ? await db.all('SELECT a.*, u.full_name AS actor_name FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.entity_type = ? ORDER BY a.created_at_utc DESC LIMIT ?', [req.query.entity_type, limit])
      : await db.all('SELECT a.*, u.full_name AS actor_name FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id ORDER BY a.created_at_utc DESC LIMIT ?', [limit]);
    res.json({ items: rows });
  }));
  r.post('/ops/backup', roles('FOUNDER', 'IT'), wrap(async (req, res) => {
    const stamp = nowIso().replace(/[:]/g, '-');
    const file = `${config.backupDir}/wowgoa_mis_${stamp}.${db.dialect === 'sqlite' ? 'db' : 'json'}`;
    const result = await db.backup(file);
    await recordAudit(db, { actorUserId: req.p.userId, actorRole: req.p.role, action: 'DATABASE_BACKUP_CREATED', entityType: 'database', entityId: file.split('/').pop(), after: result });
    res.json({ backup_file: file, status: result.integrity === 'ok' ? 'verified' : 'check_failed', ...result });
  }));
  // ---- wowgoa.in live mirror (everything that happens on the portal) ------------------------
  const PORTAL_ROLES = ['FOUNDER', 'FINANCE', 'OPERATIONS', 'SALES_HEAD'];
  const MONEY_CATEGORIES = ['PAYMENT', 'WALLET'];
  const portalAllowed = (p, category) => (MONEY_CATEGORIES.includes(category) ? ['FOUNDER', 'FINANCE'].includes(p.role) : PORTAL_ROLES.includes(p.role));
  r.get('/portal/summary', wrap(async (req, res) => {
    if (!PORTAL_ROLES.includes(req.p.role)) throw forbidden('Not permitted');
    const rows = await db.all('SELECT category, kind, COUNT(1) AS n, MAX(COALESCE(occurred_at_utc, first_seen_at_utc)) AS latest FROM portal_records GROUP BY category, kind');
    const last = await db.get("SELECT status, finished_at_utc, started_at_utc FROM sync_runs WHERE source_name = 'wowgoa' AND status <> 'RUNNING' ORDER BY started_at_utc DESC LIMIT 1");
    res.json({ labels: CATEGORY_LABELS, groups: rows.filter((x) => portalAllowed(req.p, x.category)).map((x) => ({ ...x, n: num(x.n) })), last_sync: last || null });
  }));
  r.get('/portal/records', wrap(async (req, res) => {
    const category = String(req.query.category || '');
    if (!portalAllowed(req.p, category || 'BOOKING')) throw forbidden('Not permitted');
    const where = []; const params = [];
    if (category) { where.push('category = ?'); params.push(category); }
    else where.push(`category NOT IN (${MONEY_CATEGORIES.map(() => '?').join(',')})`) && params.push(...(['FOUNDER', 'FINANCE'].includes(req.p.role) ? ['__none__', '__none__'] : MONEY_CATEGORIES));
    if (req.query.kind) {
      const kinds = String(req.query.kind).split(',');
      where.push(`kind ${req.query.exclude_kind === 'true' ? 'NOT ' : ''}IN (${kinds.map(() => '?').join(',')})`); params.push(...kinds);
    }
    if (req.query.table) { where.push('source_table = ?'); params.push(req.query.table); }
    if (req.query.search) {
      const s = `%${String(req.query.search).toLowerCase()}%`;
      where.push("(LOWER(COALESCE(title,'')) LIKE ? OR LOWER(COALESCE(party,'')) LIKE ? OR LOWER(source_id) LIKE ? OR LOWER(COALESCE(status,'')) LIKE ?)"); params.push(s, s, s, s);
    }
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = num(await db.scalar(`SELECT COUNT(1) AS n FROM portal_records ${w}`, params));
    const sums = await db.get(`SELECT COALESCE(SUM(amount_paise),0) AS amount FROM portal_records ${w}`, params);
    const items = await db.all(`SELECT id, source_table, source_id, category, kind, title, party, amount_paise, status, occurred_at_utc, first_seen_at_utc, updated_at_utc, change_count
      FROM portal_records ${w} ORDER BY COALESCE(occurred_at_utc, first_seen_at_utc) DESC, first_seen_at_utc DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    res.json({ total, total_amount_paise: num(sums.amount), limit, offset, items: items.map((x) => sanitizePii(x, req.p.role)) });
  }));
  r.get('/portal/records/:id', wrap(async (req, res) => {
    const row = await db.get('SELECT * FROM portal_records WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Record not found');
    if (!portalAllowed(req.p, row.category)) throw forbidden('Not permitted');
    let mis = null;
    if (row.source_table === 'bookings') mis = await db.get('SELECT id FROM bookings WHERE external_booking_id = ?', [`WOWGOA-${row.source_id}`]);
    res.json({ ...row, data: JSON.parse(row.data_json), mis_booking_id: mis ? mis.id : null });
  }));

  r.get('/ops/sync/wowgoa', roles('FOUNDER', 'IT', 'FINANCE'), wrap(async (_req, res) => res.json(await getSyncStatus(db))));
  r.post('/ops/sync/wowgoa', roles('FOUNDER', 'IT'), wrap(async (_req, res) => res.json(await runWowgoaSync(db))));

  return r;
}
