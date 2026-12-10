import { newUuid, nowIso } from '../utils.js';
import { DEPARTMENT_DEFS, ROLE_DEFS, METRIC_CATALOG, DEFAULT_SLA_CONFIG } from '../config.js';

const j = (v) => (v === undefined || v === null ? null : JSON.stringify(v));

export async function recordAudit(t, { actorUserId = null, actorRole = null, action, entityType, entityId, before, after, reason = null, correlationId = null }) {
  const id = newUuid();
  await t.insert('audit_logs', {
    id, actor_user_id: actorUserId, actor_role: actorRole, action, entity_type: entityType, entity_id: String(entityId),
    before_json: j(before), after_json: j(after), reason, correlation_id: correlationId, created_at_utc: nowIso(),
  });
  return id;
}

export async function enqueueOutbox(t, { eventType, aggregateType, aggregateId, payload, correlationId = null }) {
  const id = newUuid();
  await t.insert('outbox', {
    id, event_type: eventType, aggregate_type: aggregateType, aggregate_id: String(aggregateId), payload_json: JSON.stringify(payload),
    correlation_id: correlationId, status: 'PENDING', retry_count: 0, created_at_utc: nowIso(),
  });
  return id;
}

export async function checkIdempotency(t, key, route) {
  if (!key) return null;
  const row = await t.get('SELECT route, response_status, response_json FROM api_idempotency WHERE idempotency_key = ?', [key]);
  if (!row || row.route !== route) return null;
  return { status: Number(row.response_status), body: JSON.parse(row.response_json) };
}

export async function saveIdempotency(t, key, route, status, payload) {
  if (!key) return;
  await t.insertIgnore('api_idempotency', {
    idempotency_key: key, route, response_status: status, response_json: JSON.stringify(payload), created_at_utc: nowIso(),
  });
}

/** Reference data required by every installation (departments, roles, KPI dictionary). Idempotent. */
export async function ensureReferenceData(db) {
  await db.tx(async (t) => {
    for (const [code, name, isRev] of DEPARTMENT_DEFS) {
      const exists = await t.get('SELECT id FROM departments WHERE code = ?', [code]);
      if (!exists) {
        await t.insert('departments', {
          id: newUuid(), code, name, is_revenue_owner: isRev, sla_calendar_json: JSON.stringify(DEFAULT_SLA_CONFIG[code] || {}), created_at_utc: nowIso(),
        });
      }
    }
    for (const [code, desc] of ROLE_DEFS) {
      await t.insertIgnore('roles', { role_code: code, description: desc, permissions_json: '[]' });
    }
    for (const [code, name, unit, direction, minSample, source] of METRIC_CATALOG) {
      await t.insertIgnore('metric_definitions', {
        code, name, unit, direction, min_sample_size: minSample, zero_rule_score: 120, cap_score: 120, data_source: source,
      });
    }
  });
}
