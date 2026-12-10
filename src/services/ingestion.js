import { DEFAULT_SLA_CONFIG, VALID_STAGE_TRANSITIONS } from '../config.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { enqueueOutbox, recordAudit } from '../db/common.js';
import {
  addStaffedMinutes, elapsedStaffedMinutes, istDateStr, newUuid, normalizeEmail, normalizePhoneE164,
  nowIso, parseUtc, toUtcIso, utcNow,
} from '../utils.js';

const actorId = (a) => (a && a.userId) || null;
const actorRole = (a, d = 'SYSTEM') => (a && a.role) || d;

/**
 * Sections 02 & 03 precedence: Tribe > authenticated B2B > direct group > verified human-assisted > self-service > review.
 * Returns { departmentCode, conversionMethod, isReview, reviewReason }.
 */
export async function classifyLeadDivision(t, {
  productCategory, sourceChannel, accountId, departureId, isTribe = false, isGroup = false, selfService = false, explicitUnknown = false,
}) {
  if (explicitUnknown) return { departmentCode: 'REVIEW', conversionMethod: 'REVIEW', isReview: true, reviewReason: 'Unknown lead classification' };
  const cat = String(productCategory || '').toUpperCase().trim();
  const chan = String(sourceChannel || '').toUpperCase().trim();

  if (isTribe || cat === 'TRIBE' || departureId) return { departmentCode: 'GROUPS_MICE_TRIBE', conversionMethod: 'TRIBE', isReview: false, reviewReason: null };

  if (accountId) {
    const acc = await t.get('SELECT account_type, verification_status FROM accounts WHERE id = ?', [accountId]);
    if (acc) {
      if (acc.account_type === 'B2B_AGENCY') {
        if (acc.verification_status === 'verified') return { departmentCode: 'B2B', conversionMethod: 'AUTH_B2B', isReview: false, reviewReason: null };
        return { departmentCode: 'REVIEW', conversionMethod: 'REVIEW', isReview: true, reviewReason: `Unverified agent account (${acc.verification_status})` };
      }
      if (['CORPORATE', 'GROUP'].includes(acc.account_type)) return { departmentCode: 'GROUPS_MICE_TRIBE', conversionMethod: 'DIRECT_GROUP', isReview: false, reviewReason: null };
    }
  }

  if (isGroup || ['MICE', 'CORPORATE'].includes(cat) || ['GROUP_FORM', 'CORPORATE_FORM'].includes(chan)) {
    return { departmentCode: 'GROUPS_MICE_TRIBE', conversionMethod: 'DIRECT_GROUP', isReview: false, reviewReason: null };
  }
  if (selfService || ['PORTAL_SELF_SERVICE', 'AI_SELF_SERVICE', 'PORTAL_CHECKOUT'].includes(chan)) {
    return { departmentCode: 'ONLINE', conversionMethod: 'SELF_SERVICE', isReview: false, reviewReason: null };
  }
  const ASSISTED_CHANNELS = ['PORTAL_ENQUIRY', 'PORTAL', 'AI', 'AI_CHAT', 'GOOGLE_ADS', 'META', 'WHATSAPP', 'PHONE', 'EMAIL', 'OFFLINE', 'CRM_FORM', 'REFERRAL', 'WALK_IN', 'STOREFRONT'];
  if (ASSISTED_CHANNELS.includes(chan)) return { departmentCode: 'ASSISTED', conversionMethod: 'VERIFIED_ASSISTED', isReview: false, reviewReason: null };
  return { departmentCode: 'REVIEW', conversionMethod: 'REVIEW', isReview: true, reviewReason: `Unclassified source channel '${sourceChannel}'` };
}

export async function getSlaConfig(t, departmentCode) {
  const row = await t.get('SELECT sla_calendar_json FROM departments WHERE code = ?', [departmentCode]);
  if (row && row.sla_calendar_json && row.sla_calendar_json !== '{}') {
    try { const parsed = JSON.parse(row.sla_calendar_json); if (parsed && Object.keys(parsed).length) return parsed; } catch { /* fall back */ }
  }
  return DEFAULT_SLA_CONFIG[departmentCode] || DEFAULT_SLA_CONFIG.ASSISTED;
}

async function computeSlaDeadlines(t, departmentCode, createdUtc) {
  const cfg = await getSlaConfig(t, departmentCode);
  return {
    assignDue: toUtcIso(addStaffedMinutes(createdUtc, Number(cfg.assign_minutes ?? 1), cfg)),
    respDue: toUtcIso(addStaffedMinutes(createdUtc, Number(cfg.first_response_staffed_minutes ?? 5), cfg)),
    escDue: toUtcIso(addStaffedMinutes(createdUtc, Number(cfg.escalate_staffed_minutes ?? 15), cfg)),
  };
}

/**
 * Resolve identity by E.164 phone / lowercase email. Never silently merge conflicting identities:
 * ambiguous matches are flagged for human review.
 */
export async function resolveCustomer(t, {
  fullName, phone, email, city, consentPurpose = 'MARKETING_TRACKING', consentVersion = 'v1.0', consentGranted = true,
  sourceChannel = 'PORTAL_ENQUIRY', nowIsoStr = nowIso(), allowNoContact = false, recordConsent = true,
}) {
  let normPhone; let normEmail;
  try { normPhone = phone ? normalizePhoneE164(phone) : null; } catch (e) { throw unprocessable(e.message); }
  try { normEmail = email ? normalizeEmail(email) : null; } catch (e) { throw unprocessable(e.message); }

  if (!normPhone && !normEmail && !allowNoContact) throw unprocessable('At least one of phone or email is required');

  const byPhone = normPhone ? await t.get('SELECT * FROM customers WHERE primary_phone_e164 = ?', [normPhone]) : null;
  const byEmail = normEmail ? await t.get('SELECT * FROM customers WHERE primary_email = ?', [normEmail]) : null;

  if (byPhone && byEmail && byPhone.id !== byEmail.id) {
    await t.run('UPDATE customers SET is_ambiguous_flag = 1, updated_at_utc = ? WHERE id IN (?, ?)', [nowIsoStr, byPhone.id, byEmail.id]);
    return {
      customerId: byPhone.id, isAmbiguous: true,
      reason: `Ambiguous identity: phone belongs to customer ${byPhone.id} while email belongs to ${byEmail.id}`,
    };
  }

  const existing = byPhone || byEmail;
  let customerId;
  if (existing) {
    customerId = existing.id;
    const sets = []; const vals = [];
    if (normPhone && !existing.primary_phone_e164) { sets.push('primary_phone_e164 = ?'); vals.push(normPhone); }
    if (normEmail && !existing.primary_email) { sets.push('primary_email = ?'); vals.push(normEmail); }
    if (city && !existing.city) { sets.push('city = ?'); vals.push(city); }
    if (sets.length) await t.run(`UPDATE customers SET ${sets.join(', ')}, updated_at_utc = ? WHERE id = ?`, [...vals, nowIsoStr, customerId]);
  } else {
    customerId = newUuid();
    await t.insert('customers', {
      id: customerId, full_name: String(fullName || 'Unknown').trim().slice(0, 250) || 'Unknown', primary_phone_e164: normPhone, primary_email: normEmail,
      city: city ? String(city).slice(0, 250) : null, is_ambiguous_flag: 0, created_at_utc: nowIsoStr, updated_at_utc: nowIsoStr,
    });
    if (normPhone) await t.insertIgnore('contacts', { id: newUuid(), customer_id: customerId, contact_type: 'PHONE', normalized_value: normPhone, is_primary: 1, created_at_utc: nowIsoStr });
    if (normEmail) await t.insertIgnore('contacts', { id: newUuid(), customer_id: customerId, contact_type: 'EMAIL', normalized_value: normEmail, is_primary: 1, created_at_utc: nowIsoStr });
  }

  if (recordConsent) {
    await t.insert('consents', {
      id: newUuid(), customer_id: customerId, purpose: consentPurpose, consent_version: consentVersion, granted: consentGranted ? 1 : 0,
      opt_out: consentGranted ? 0 : 1, source_channel: sourceChannel, recorded_at_utc: nowIsoStr,
    });
  }
  return { customerId, isAmbiguous: Boolean(existing && Number(existing.is_ambiguous_flag)), reason: null };
}

/** Availability (active), skill match, open workload, then least-recently assigned (round robin). */
export async function selectRoundRobinOwner(t, departmentCode, requiredSkill) {
  const candidates = await t.all(
    `SELECT u.id, u.skills_json,
            (SELECT COUNT(1) FROM opportunities o WHERE o.owner_user_id = u.id AND o.stage NOT IN ('WON','LOST','INVALID','DUPLICATE')) AS open_load,
            COALESCE((SELECT MAX(la.assigned_at_utc) FROM lead_assignments la WHERE la.new_owner_user_id = u.id), '') AS last_assigned
     FROM users u JOIN departments d ON d.id = u.department_id
     WHERE d.code = ? AND u.active = 1 AND u.role IN ('EXECUTIVE', 'SALES_HEAD')`,
    [departmentCode],
  );
  if (!candidates.length) return null;
  const key = (r) => {
    let skills = [];
    try { skills = JSON.parse(r.skills_json || '[]'); } catch { /* ignore */ }
    return [(!requiredSkill || skills.includes(requiredSkill)) ? 0 : 1, Number(r.open_load), String(r.last_assigned), String(r.id)];
  };
  candidates.sort((a, b) => {
    const ka = key(a); const kb = key(b);
    for (let i = 0; i < ka.length; i++) { if (ka[i] < kb[i]) return -1; if (ka[i] > kb[i]) return 1; }
    return 0;
  });
  return candidates[0].id;
}

/**
 * Create / ingest a lead. Idempotent on (provider, external_event_id).
 * `opts.importMeta` is used by the wowgoa.in sync: { historical, stage, stageReason, ownerUserId, sourceSystem, sourceRef }.
 */
export async function createOrIngestLead(t, { payload, provider, externalEventId, actor = null, correlationId = null, autoAssign = true, importMeta = null }) {
  const occurred = payload.occurred_at_utc ? parseUtc(payload.occurred_at_utc) : utcNow();
  if (!occurred) throw unprocessable('Invalid occurred_at_utc');
  const now = toUtcIso(occurred);

  const existingLead = await t.get('SELECT id, opportunity_id, customer_id FROM leads WHERE provider = ? AND external_event_id = ?', [provider, externalEventId]);
  if (existingLead) {
    const opp = await t.get('SELECT * FROM opportunities WHERE id = ?', [existingLead.opportunity_id]);
    return { duplicate: true, lead_id: existingLead.id, opportunity_id: existingLead.opportunity_id, customer_id: existingLead.customer_id, opportunity: opp || null };
  }

  const sourceChannel = payload.source_channel || 'PORTAL_ENQUIRY';
  const consentOk = payload.consent_granted !== false;
  const { customerId, isAmbiguous, reason: ambigReason } = await resolveCustomer(t, {
    fullName: payload.full_name, phone: payload.phone, email: payload.email, city: payload.city,
    consentPurpose: payload.consent_purpose || 'MARKETING_TRACKING', consentVersion: payload.consent_version || 'v1.0',
    consentGranted: consentOk, sourceChannel, nowIsoStr: now,
  });

  let campaignId = null;
  if (payload.external_campaign_id) {
    const camp = await t.get('SELECT id FROM campaigns WHERE external_campaign_id = ?', [payload.external_campaign_id]);
    if (camp) campaignId = camp.id;
  }
  const priorTouch = await t.get('SELECT id FROM touchpoints WHERE customer_id = ? ORDER BY occurred_at_utc ASC LIMIT 1', [customerId]);
  const touchId = newUuid();
  await t.insert('touchpoints', {
    id: touchId, customer_id: customerId, session_id: payload.session_id || null, campaign_id: campaignId,
    source: String(payload.utm_source || sourceChannel || 'direct').slice(0, 250), medium: payload.utm_medium || null, campaign_name: payload.utm_campaign || null,
    utm_json: JSON.stringify(payload.utm || {}), click_id: consentOk ? payload.click_id || null : null, external_id: externalEventId,
    touch_type: priorTouch ? 'LAST' : 'FIRST', occurred_at_utc: now,
  });
  const firstTouchId = priorTouch ? priorTouch.id : touchId;

  let cls = await classifyLeadDivision(t, {
    productCategory: payload.product_category || 'PACKAGE', sourceChannel, accountId: payload.account_id, departureId: payload.departure_id,
    isTribe: Boolean(payload.is_tribe), isGroup: Boolean(payload.is_group), selfService: Boolean(payload.self_service), explicitUnknown: Boolean(payload.explicit_unknown),
  });
  if (isAmbiguous) cls = { ...cls, departmentCode: 'REVIEW', isReview: true, reviewReason: ambigReason || 'Ambiguous customer identity' };
  const dept = cls.departmentCode;

  const productCode = payload.product_code;
  const datesProvided = Boolean(payload.travel_start_date);
  const travelStart = payload.travel_start_date || istDateStr(occurred);
  const travelEnd = payload.travel_end_date || travelStart;
  const reqSummary = String(payload.requirement_summary || productCode).trim();

  // Match an open opportunity only when product, travel dates and requirement are compatible (never merge just on customer).
  if (!isAmbiguous && datesProvided) {
    const compatible = await t.get(
      `SELECT * FROM opportunities WHERE customer_id = ? AND product_code = ? AND travel_start_date = ? AND travel_end_date = ?
         AND travel_dates_provided = 1 AND LOWER(TRIM(requirement_summary)) = LOWER(TRIM(?)) AND stage NOT IN ('WON','INVALID','DUPLICATE','LOST')
       ORDER BY created_at_utc DESC LIMIT 1`,
      [customerId, productCode, travelStart, travelEnd, reqSummary],
    );
    if (compatible) {
      await t.run('UPDATE opportunities SET last_touch_id = ?, updated_at_utc = ? WHERE id = ?', [touchId, now, compatible.id]);
      const leadId = newUuid();
      await t.insert('leads', {
        id: leadId, opportunity_id: compatible.id, customer_id: customerId, account_id: payload.account_id || null, provider, external_event_id: externalEventId,
        raw_source_channel: sourceChannel, utm_source: payload.utm_source || null, utm_medium: payload.utm_medium || null, utm_campaign: payload.utm_campaign || null,
        click_id: consentOk ? payload.click_id || null : null, created_at_utc: now,
      });
      return {
        duplicate: false, matched_existing_opportunity: true, lead_id: leadId, opportunity_id: compatible.id, customer_id: customerId,
        opportunity: await t.get('SELECT * FROM opportunities WHERE id = ?', [compatible.id]),
      };
    }
  }

  const historical = Boolean(importMeta && importMeta.historical);
  const oppId = newUuid();
  const { assignDue, respDue, escDue } = await computeSlaDeadlines(t, dept, occurred);
  const estVal = Number(payload.estimated_value_paise || payload.budget_paise || 0);
  const estContrib = Number(payload.estimated_contribution_paise || Math.round(estVal * 0.15));

  await t.insert('opportunities', {
    id: oppId, customer_id: customerId, account_id: payload.account_id || null, department_code: dept, owner_user_id: null,
    product_code: String(productCode).slice(0, 250), product_category: payload.product_category || 'PACKAGE', requirement_summary: reqSummary, city: String(payload.city || 'Goa').slice(0, 250),
    travel_start_date: travelStart, travel_end_date: travelEnd, travel_dates_provided: datesProvided ? 1 : 0,
    pax_count: Number(payload.pax_count || 2), budget_paise: Number(payload.budget_paise ?? estVal), estimated_value_paise: estVal,
    estimated_contribution_paise: estContrib, stage: 'NEW', next_action: String(payload.next_action || 'Initial qualification call').slice(0, 250), next_action_at_utc: respDue,
    source_channel: String(sourceChannel).slice(0, 60), acquisition_source: String(payload.utm_source || sourceChannel).slice(0, 250), first_touch_id: firstTouchId, last_touch_id: touchId,
    score: Number(payload.score || 65), sla_assign_due_utc: assignDue, sla_first_response_due_utc: respDue, sla_escalate_due_utc: escDue,
    sla_paused: historical ? 1 : 0, is_review_queue: cls.isReview ? 1 : 0, review_reason: cls.reviewReason,
    source_system: (importMeta && importMeta.sourceSystem) || 'MIS', source_ref: (importMeta && importMeta.sourceRef) || null,
    version: 1, created_at_utc: now, updated_at_utc: now,
  });

  if (payload.is_group || payload.departure_id || ['TRIBE', 'MICE', 'CORPORATE'].includes(payload.product_category)) {
    await t.insert('group_opportunities', {
      id: newUuid(), opportunity_id: oppId, departure_id: payload.departure_id || null, corporate_account_id: payload.account_id || null,
      group_size: Number(payload.pax_count || 2), room_blocks: Number(payload.room_blocks || 0), event_requirements: payload.event_requirements || null,
      payment_deadline: payload.payment_deadline || null, group_cost_paise: Number(payload.group_cost_paise || 0),
    });
  }

  const leadId = newUuid();
  await t.insert('leads', {
    id: leadId, opportunity_id: oppId, customer_id: customerId, account_id: payload.account_id || null, provider, external_event_id: externalEventId,
    raw_source_channel: sourceChannel, utm_source: payload.utm_source || null, utm_medium: payload.utm_medium || null, utm_campaign: payload.utm_campaign || null,
    click_id: consentOk ? payload.click_id || null : null, created_at_utc: now,
  });
  await t.insert('stage_history', {
    id: newUuid(), opportunity_id: oppId, from_stage: null, to_stage: 'NEW', reason: importMeta ? 'Imported from wowgoa.in' : 'Lead ingested',
    actor_user_id: actorId(actor), changed_at_utc: now,
  });

  if (!importMeta) {
    // P1 auto-acknowledgement: explicitly non-human, does NOT stop the SLA clock.
    await t.insert('activities', {
      id: newUuid(), opportunity_id: oppId, activity_type: 'AUTO_ACK', counts_as_human_response: 0,
      summary: 'Automated WhatsApp/Email acknowledgement dispatched (non-human)', occurred_at_utc: now,
    });
    await t.insert('automation_alerts', {
      id: newUuid(), alert_type: 'AUTO_ACK', opportunity_id: oppId, department_code: dept, counts_as_human: 0,
      title: 'Auto-Acknowledgement Sent', message: 'Automated acknowledgement dispatched; human SLA clock running.', status: 'ACTIVE', created_at_utc: now,
    });
  }

  await enqueueOutbox(t, {
    eventType: 'lead.created', aggregateType: 'opportunity', aggregateId: oppId,
    payload: { lead_id: leadId, opportunity_id: oppId, customer_id: customerId, department_code: dept, travel_start_date: travelStart }, correlationId,
  });
  await recordAudit(t, {
    actorUserId: actorId(actor), actorRole: actorRole(actor, importMeta ? 'SYNC' : 'WEBHOOK'), action: 'LEAD_CREATED', entityType: 'opportunity', entityId: oppId,
    after: { department_code: dept, stage: 'NEW', customer_id: customerId, source_system: importMeta ? importMeta.sourceSystem : 'MIS' }, correlationId,
  });

  if (importMeta && importMeta.ownerUserId) {
    await assignOpportunity(t, { opportunityId: oppId, newOwnerUserId: importMeta.ownerUserId, reason: 'Owner carried over from wowgoa.in', actor, expectedVersion: 1, correlationId, nowIsoStr: now });
  } else if (autoAssign && !['REVIEW', 'ONLINE'].includes(dept) && !historical) {
    const owner = await selectRoundRobinOwner(t, dept, payload.product_category);
    if (owner) {
      await assignOpportunity(t, { opportunityId: oppId, newOwnerUserId: owner, reason: 'Initial round-robin auto-assignment', actor, expectedVersion: 1, correlationId, nowIsoStr: now });
    } else {
      await t.insert('automation_alerts', {
        id: newUuid(), alert_type: 'SLA_BREACH', opportunity_id: oppId, department_code: dept, counts_as_human: 0,
        title: 'Unassigned lead: no active staff', message: `No active Executive/Sales Head in ${dept} to receive this lead. Add staff or assign manually.`,
        status: 'ACTIVE', created_at_utc: now,
      });
    }
  }

  if (importMeta && importMeta.stage && importMeta.stage !== 'NEW') {
    await forceStage(t, oppId, importMeta.stage, importMeta.stageReason || 'Imported status from wowgoa.in', actor, now);
  }

  return {
    duplicate: false, matched_existing_opportunity: false, lead_id: leadId, opportunity_id: oppId, customer_id: customerId,
    opportunity: await t.get('SELECT * FROM opportunities WHERE id = ?', [oppId]),
  };
}

/** Set a stage directly (import / system use only) while keeping stage history. */
export async function forceStage(t, opportunityId, toStage, reason, actor, now = nowIso()) {
  const opp = await t.get('SELECT stage FROM opportunities WHERE id = ?', [opportunityId]);
  if (!opp || opp.stage === toStage) return;
  await t.run('UPDATE opportunities SET stage = ?, outcome_reason = COALESCE(?, outcome_reason), version = version + 1, updated_at_utc = ? WHERE id = ?',
    [toStage, ['LOST', 'INVALID', 'WON'].includes(toStage) ? reason : null, now, opportunityId]);
  await t.insert('stage_history', { id: newUuid(), opportunity_id: opportunityId, from_stage: opp.stage, to_stage: toStage, reason, actor_user_id: actorId(actor), changed_at_utc: now });
}

export async function assignOpportunity(t, {
  opportunityId, newOwnerUserId = null, reason, actor = null, expectedVersion = null, authorizedTransfer = false, newDepartmentCode = null, correlationId = null, nowIsoStr = null,
}) {
  const now = nowIsoStr || nowIso();
  const opp = await t.get('SELECT * FROM opportunities WHERE id = ?', [opportunityId]);
  if (!opp) throw notFound('Opportunity not found');
  if (expectedVersion !== null && expectedVersion !== undefined && Number(opp.version) !== Number(expectedVersion)) {
    throw conflict(`Optimistic concurrency conflict: expected version ${expectedVersion}, found ${opp.version}`);
  }
  if (opp.owner_user_id && !authorizedTransfer) {
    throw conflict('Opportunity already has an assigned owner; open lead ownership preserved unless authorized transfer');
  }
  const targetDept = newDepartmentCode || opp.department_code;
  let owner = newOwnerUserId;
  if (owner) {
    const u = await t.get('SELECT u.id, u.active, d.code AS dept FROM users u JOIN departments d ON d.id = u.department_id WHERE u.id = ?', [owner]);
    if (!u || !Number(u.active)) throw unprocessable('New owner must be an active user');
  } else {
    owner = await selectRoundRobinOwner(t, targetDept, opp.product_category);
  }
  if (!owner) throw conflict(`No active available user found in department '${targetDept}' for assignment`);

  const newStage = opp.stage === 'NEW' ? 'ASSIGNED' : opp.stage;
  const r = await t.run(
    `UPDATE opportunities SET owner_user_id = ?, department_code = ?, stage = ?, is_review_queue = 0, version = version + 1, updated_at_utc = ?
     WHERE id = ? AND version = ?`,
    [owner, targetDept, newStage, now, opportunityId, opp.version],
  );
  if (r.changes !== 1) throw conflict('Concurrent assignment conflict detected');

  await t.insert('lead_assignments', {
    id: newUuid(), opportunity_id: opportunityId, old_owner_user_id: opp.owner_user_id, new_owner_user_id: owner, old_department_code: opp.department_code,
    new_department_code: targetDept, reason, assigned_by_user_id: actorId(actor), assigned_at_utc: now,
  });
  if (newStage !== opp.stage) {
    await t.insert('stage_history', { id: newUuid(), opportunity_id: opportunityId, from_stage: opp.stage, to_stage: newStage, reason, actor_user_id: actorId(actor), changed_at_utc: now });
  }
  await enqueueOutbox(t, {
    eventType: 'lead.assigned', aggregateType: 'opportunity', aggregateId: opportunityId,
    payload: { opportunity_id: opportunityId, old_owner_user_id: opp.owner_user_id, new_owner_user_id: owner, department_code: targetDept }, correlationId,
  });
  await recordAudit(t, {
    actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'LEAD_ASSIGNED', entityType: 'opportunity', entityId: opportunityId,
    before: { owner_user_id: opp.owner_user_id, department_code: opp.department_code, stage: opp.stage },
    after: { owner_user_id: owner, department_code: targetDept, stage: newStage }, reason, correlationId,
  });
  return t.get('SELECT * FROM opportunities WHERE id = ?', [opportunityId]);
}

export async function transitionStage(t, { opportunityId, toStage, reason, reopenAtUtc, expectedVersion, actor, correlationId }) {
  const opp = await t.get('SELECT * FROM opportunities WHERE id = ?', [opportunityId]);
  if (!opp) throw notFound('Opportunity not found');
  if (expectedVersion !== null && expectedVersion !== undefined && Number(opp.version) !== Number(expectedVersion)) {
    throw conflict(`Optimistic concurrency conflict: expected version ${expectedVersion}, found ${opp.version}`);
  }
  const allowed = VALID_STAGE_TRANSITIONS[opp.stage] || [];
  if (!allowed.includes(toStage)) throw conflict(`Invalid stage transition from '${opp.stage}' to '${toStage}'`);
  if (toStage === 'DEFERRED' && !reopenAtUtc) throw unprocessable('Transition to DEFERRED requires a mandatory reopen_at_utc date');
  if (['LOST', 'INVALID', 'DUPLICATE'].includes(toStage) && !reason) throw unprocessable(`A reason is required when marking a lead ${toStage}`);

  const now = nowIso();
  const reopen = reopenAtUtc ? toUtcIso(parseUtc(reopenAtUtc)) : null;
  const r = await t.run(
    `UPDATE opportunities SET stage = ?, outcome_reason = COALESCE(?, outcome_reason), reopen_at_utc = COALESCE(?, reopen_at_utc),
       version = version + 1, updated_at_utc = ? WHERE id = ? AND version = ?`,
    [toStage, reason || null, reopen, now, opportunityId, opp.version],
  );
  if (r.changes !== 1) throw conflict('Concurrent stage transition conflict');
  await t.insert('stage_history', { id: newUuid(), opportunity_id: opportunityId, from_stage: opp.stage, to_stage: toStage, reason: reason || null, actor_user_id: actorId(actor), changed_at_utc: now });
  await recordAudit(t, {
    actorUserId: actorId(actor), actorRole: actorRole(actor), action: 'OPPORTUNITY_STAGE_CHANGED', entityType: 'opportunity', entityId: opportunityId,
    before: { stage: opp.stage }, after: { stage: toStage, reopen_at_utc: reopen }, reason, correlationId,
  });
  return t.get('SELECT * FROM opportunities WHERE id = ?', [opportunityId]);
}

export async function logActivity(t, { opportunityId, activityType, summary, contactResult, externalRef, occurredAtUtc, actor }) {
  const opp = await t.get('SELECT * FROM opportunities WHERE id = ?', [opportunityId]);
  if (!opp) throw notFound('Opportunity not found');
  const now = occurredAtUtc ? toUtcIso(parseUtc(occurredAtUtc)) : nowIso();
  const human = ['CALL', 'WHATSAPP', 'EMAIL', 'MEETING'].includes(activityType) ? 1 : 0;
  const id = newUuid();
  await t.insert('activities', {
    id, opportunity_id: opportunityId, activity_type: activityType, counts_as_human_response: human, summary,
    contact_result: contactResult || null, external_ref: externalRef || null, actor_user_id: actorId(actor), occurred_at_utc: now,
  });
  if (human && !opp.first_human_response_at_utc) {
    const newStage = ['NEW', 'ASSIGNED'].includes(opp.stage) ? 'CONTACTED' : opp.stage;
    await t.run('UPDATE opportunities SET first_human_response_at_utc = ?, stage = ?, version = version + 1, updated_at_utc = ? WHERE id = ?', [now, newStage, now, opportunityId]);
    if (newStage !== opp.stage) {
      await t.insert('stage_history', { id: newUuid(), opportunity_id: opportunityId, from_stage: opp.stage, to_stage: newStage, reason: 'First human response logged', actor_user_id: actorId(actor), changed_at_utc: now });
    }
    await t.run("UPDATE automation_alerts SET status = 'RESOLVED' WHERE opportunity_id = ? AND alert_type IN ('SLA_BREACH','SLA_ESCALATION') AND status = 'ACTIVE'", [opportunityId]);
  } else {
    await t.run('UPDATE opportunities SET updated_at_utc = ? WHERE id = ?', [now, opportunityId]);
  }
  return t.get('SELECT * FROM activities WHERE id = ?', [id]);
}

export async function evaluateSla(t, opp, asOf = utcNow()) {
  const cfg = await getSlaConfig(t, opp.department_code);
  const end = opp.first_human_response_at_utc ? parseUtc(opp.first_human_response_at_utc) : asOf;
  const elapsed = elapsedStaffedMinutes(parseUtc(opp.created_at_utc), end, cfg);
  const respT = Number(cfg.first_response_staffed_minutes ?? 5);
  const escT = Number(cfg.escalate_staffed_minutes ?? 15);
  const responded = Boolean(opp.first_human_response_at_utc);
  const paused = Boolean(Number(opp.sla_paused));
  const open = !['WON', 'LOST', 'INVALID', 'DUPLICATE'].includes(opp.stage);
  return {
    staffed_minutes_elapsed: elapsed,
    first_response_sla_minutes: respT,
    escalate_sla_minutes: escT,
    responded_by_human: responded,
    sla_paused: paused,
    response_sla_breached: !paused && open && !responded && elapsed > respT,
    escalation_triggered: !paused && open && !responded && elapsed >= escT,
  };
}
