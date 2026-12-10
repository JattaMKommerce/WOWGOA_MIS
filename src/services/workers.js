import { config } from '../config.js';
import { HttpError, notFound, unauthorized, unprocessable } from '../errors.js';
import { recordAudit } from '../db/common.js';
import { createOrIngestLead, evaluateSla, getSlaConfig } from './ingestion.js';
import { ingestPayment, recordChargeback, recordRefund } from './finance.js';
import { istDateStr, istRangeToUtcBounds, newUuid, nowIso, num, sha256Hex, verifyHmacSha256 } from '../utils.js';

/** Durable, signature-verified receipt. Idempotent on (provider, external_event_id). */
export async function receiveWebhook(db, { provider, rawBody, signature, correlationId }) {
  if (!Object.prototype.hasOwnProperty.call(config.webhookSecrets, provider)) throw notFound(`Unknown webhook provider '${provider}'`);
  const secret = config.webhookSecrets[provider];
  if (!secret) throw new HttpError(503, `Webhook provider '${provider}' is not configured (no secret set)`);
  if (!verifyHmacSha256(secret, rawBody, signature)) throw unauthorized('Invalid webhook HMAC signature');
  let payload;
  try { payload = JSON.parse(rawBody.toString('utf8')); } catch (e) { throw new HttpError(400, `Invalid JSON payload: ${e.message}`); }
  const extId = String(payload.external_event_id || payload.event_id || '').trim();
  const eventType = String(payload.event_type || '').trim();
  if (!extId || !eventType) throw unprocessable('Webhook payload requires external_event_id and event_type');

  return db.tx(async (t) => {
    const existing = await t.get('SELECT id, status FROM webhook_inbox WHERE provider = ? AND external_event_id = ?', [provider, extId]);
    if (existing) return { accepted: true, duplicate: true, inbox_id: existing.id, status: existing.status };
    const id = newUuid();
    await t.insert('webhook_inbox', {
      id, provider, external_event_id: extId, event_type: eventType, payload_json: JSON.stringify(payload), signature_valid: 1, status: 'PENDING', received_at_utc: nowIso(),
    });
    await recordAudit(t, { actorRole: 'WEBHOOK', action: 'WEBHOOK_RECEIVED', entityType: 'webhook_inbox', entityId: id, after: { provider, external_event_id: extId, event_type: eventType }, correlationId });
    return { accepted: true, duplicate: false, inbox_id: id, status: 'PENDING' };
  });
}

async function handleInboxRow(db, row, correlationId) {
  const payload = JSON.parse(row.payload_json);
  const data = payload.data || payload;
  const ev = row.event_type.toLowerCase();

  if (row.provider === 'wowgoa') {
    // wowgoa.in only signals "something changed"; the MIS re-reads the record from the portal database (single source of truth).
    const { syncWowgoaRecord } = await import('../integrations/wowgoa/sync.js');
    return syncWowgoaRecord(db, { eventType: ev, data });
  }
  return db.tx(async (t) => {
    if (['lead.submitted', 'lead.created', 'portal.enquiry', 'ad.lead', 'whatsapp.message', 'b2b.enquiry'].includes(ev)) {
      return createOrIngestLead(t, { payload: data, provider: row.provider, externalEventId: row.external_event_id, correlationId, autoAssign: data.auto_assign !== false });
    }
    if (['payment.captured', 'payment.succeeded', 'payment.paid'].includes(ev)) {
      return ingestPayment(t, {
        bookingId: data.booking_id, externalBookingId: data.external_booking_id, provider: row.provider, providerReference: data.provider_reference || row.external_event_id,
        amountPaise: Number(data.amount_paise), gatewayFeePaise: Number(data.gateway_fee_paise || 0), currency: data.currency || 'INR', status: data.status || 'paid',
        cashDateUtc: data.cash_date_utc, correlationId,
      });
    }
    if (['refund.completed', 'payment.refunded'].includes(ev)) {
      return recordRefund(t, { bookingId: data.booking_id, paymentId: data.payment_id, providerReference: data.provider_reference || row.external_event_id, amountPaise: Number(data.amount_paise), reason: data.reason || 'Gateway refund webhook', correlationId });
    }
    if (['chargeback.opened', 'payment.chargeback'].includes(ev)) {
      return recordChargeback(t, { bookingId: data.booking_id, paymentId: data.payment_id, providerReference: data.provider_reference || row.external_event_id, amountPaise: Number(data.amount_paise), reason: data.reason || 'Payment dispute / chargeback', correlationId });
    }
    if (ev === 'ad_spend.daily') return upsertAdSpend(t, data);
    throw new Error(`Unsupported webhook event_type '${row.event_type}'`);
  });
}

export async function upsertAdSpend(t, data) {
  const camp = await t.get('SELECT id FROM campaigns WHERE external_campaign_id = ?', [data.external_campaign_id]);
  if (!camp) throw notFound(`Unknown campaign ${data.external_campaign_id}`);
  const now = nowIso();
  const existing = await t.get('SELECT id FROM ad_spend WHERE campaign_id = ? AND spend_date_ist = ?', [camp.id, data.spend_date_ist]);
  if (existing) {
    await t.run('UPDATE ad_spend SET amount_paise = ?, impressions = ?, clicks = ?, imported_at_utc = ? WHERE id = ?',
      [Number(data.amount_paise), Number(data.impressions || 0), Number(data.clicks || 0), now, existing.id]);
  } else {
    await t.insert('ad_spend', {
      id: newUuid(), campaign_id: camp.id, spend_date_ist: data.spend_date_ist, currency: 'INR', amount_paise: Number(data.amount_paise),
      impressions: Number(data.impressions || 0), clicks: Number(data.clicks || 0), imported_at_utc: now,
    });
  }
  return { status: 'imported', campaign_id: camp.id, spend_date_ist: data.spend_date_ist };
}

/** Process PENDING inbox rows (each in its own transaction so one failure never loses the receipt). */
export async function processWebhookInbox(db, { inboxId = null, correlationId = null } = {}) {
  const rows = inboxId
    ? await db.all("SELECT * FROM webhook_inbox WHERE id = ? AND status = 'PENDING'", [inboxId])
    : await db.all("SELECT * FROM webhook_inbox WHERE status = 'PENDING' ORDER BY received_at_utc ASC LIMIT 200");
  let processed = 0; let failed = 0; const results = [];
  for (const row of rows) {
    try {
      const res = await handleInboxRow(db, row, correlationId);
      await db.run("UPDATE webhook_inbox SET status = 'PROCESSED', processed_at_utc = ?, error_message = NULL WHERE id = ?", [nowIso(), row.id]);
      processed += 1; results.push({ inbox_id: row.id, status: 'PROCESSED', result: res });
    } catch (err) {
      await db.run("UPDATE webhook_inbox SET status = 'FAILED', error_message = ?, processed_at_utc = ? WHERE id = ?", [String(err.detail || err.message).slice(0, 2000), nowIso(), row.id]);
      failed += 1; results.push({ inbox_id: row.id, status: 'FAILED', error: String(err.detail || err.message) });
    }
  }
  if (rows.length) {
    const now = nowIso();
    await db.run('INSERT INTO sync_runs (id, source_name, status, records_synced, error_count, started_at_utc, finished_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [newUuid(), 'webhook_worker', failed ? (processed ? 'PARTIAL' : 'FAILED') : 'SUCCESS', processed, failed, now, now]);
  }
  return { processed, failed, results };
}

/**
 * Section 08 conversion exports: GA4 non-empty transaction_id; Meta Pixel+CAPI shared event name + event id;
 * Google Ads dedup with privacy-safe hashed identifiers. One export per unique booking transaction.
 */
export async function exportConversionsForBooking(t, { bookingId, eventName = 'Purchase' }) {
  const b = await t.get('SELECT * FROM bookings WHERE id = ?', [bookingId]);
  if (!b || Number(b.is_split_parent)) return [];
  const c = await t.get('SELECT * FROM customers WHERE id = ?', [b.customer_id]);
  const consent = await t.get('SELECT granted, opt_out FROM consents WHERE customer_id = ? ORDER BY recorded_at_utc DESC LIMIT 1', [b.customer_id]);
  const optedOut = Boolean(consent && (Number(consent.opt_out) || !Number(consent.granted)));
  // Identifiers/click IDs only with an explicit, current marketing consent; otherwise value-only export.
  const identifiersAllowed = Boolean(consent && Number(consent.granted) && !Number(consent.opt_out));
  let clickId = null;
  if (b.opportunity_id && identifiersAllowed) {
    const opp = await t.get('SELECT last_touch_id FROM opportunities WHERE id = ?', [b.opportunity_id]);
    if (opp && opp.last_touch_id) clickId = (await t.get('SELECT click_id FROM touchpoints WHERE id = ?', [opp.last_touch_id]))?.click_id || null;
  }
  const ident = identifiersAllowed && c ? (c.primary_email || c.primary_phone_e164 || '') : '';
  const hashed = ident ? sha256Hex(ident.trim().toLowerCase()) : null;
  const txId = b.external_booking_id;
  const eventId = `${eventName.toLowerCase()}_${txId}`;
  const out = [];
  for (const platform of ['GA4', 'META_CAPI', 'GOOGLE_ADS']) {
    const existing = await t.get('SELECT * FROM marketing_conversion_exports WHERE platform = ? AND event_name = ? AND transaction_id = ?', [platform, eventName, txId]);
    if (existing) { out.push(existing); continue; }
    const id = newUuid();
    await t.insert('marketing_conversion_exports', {
      id, booking_id: bookingId, platform, event_name: eventName, transaction_id: txId, event_id: eventId, hashed_identifier: hashed, click_id: clickId,
      value_paise: Number(b.ex_tax_gbv_paise), currency: 'INR', status: optedOut ? 'SKIPPED_OPTOUT' : 'EXPORTED',
      payload_json: JSON.stringify({ platform, event_name: eventName, transaction_id: txId, event_id: eventId, value_inr: Number(b.ex_tax_gbv_paise) / 100, currency: 'INR', click_id: clickId, hashed_user_data: hashed }),
      exported_at_utc: nowIso(),
    });
    out.push(await t.get('SELECT * FROM marketing_conversion_exports WHERE id = ?', [id]));
  }
  return out;
}

export async function dispatchOutbox(db, { simulateFailOutboxId = null, maxRetries = 3 } = {}) {
  const rows = await db.all("SELECT * FROM outbox WHERE status = 'PENDING' ORDER BY created_at_utc ASC LIMIT 500");
  let delivered = 0; let deadLettered = 0;
  for (const row of rows) {
    try {
      await db.tx(async (t) => {
        if (simulateFailOutboxId && row.id === simulateFailOutboxId) throw new Error('Simulated consumer delivery error');
        const payload = JSON.parse(row.payload_json);
        const now = nowIso();
        for (const consumer of ['notifications', 'reporting_summaries', 'conversion_exports']) {
          await t.insertIgnore('outbox_deliveries', { id: newUuid(), outbox_id: row.id, consumer_name: consumer, delivered_at_utc: now });
        }
        if (row.event_type === 'booking.confirmed' && payload.booking_id) await exportConversionsForBooking(t, { bookingId: payload.booking_id, eventName: 'Purchase' });
        else if (row.event_type === 'refund.completed' && payload.booking_id) await exportConversionsForBooking(t, { bookingId: payload.booking_id, eventName: 'Refund' });
        await t.run("UPDATE outbox SET status = 'DELIVERED', delivered_at_utc = ?, last_error = NULL WHERE id = ?", [now, row.id]);
      });
      delivered += 1;
    } catch (err) {
      const retry = num(row.retry_count) + 1;
      const status = retry >= maxRetries ? 'DEAD_LETTER' : 'PENDING';
      if (status === 'DEAD_LETTER') deadLettered += 1;
      await db.run('UPDATE outbox SET retry_count = ?, status = ?, last_error = ? WHERE id = ?', [retry, status, String(err.message).slice(0, 2000), row.id]);
    }
  }
  return { delivered, dead_lettered: deadLettered };
}

export async function replayDeadLetters(db, outboxId = null) {
  if (outboxId) await db.run("UPDATE outbox SET status = 'PENDING', retry_count = 0 WHERE id = ? AND status = 'DEAD_LETTER'", [outboxId]);
  else await db.run("UPDATE outbox SET status = 'PENDING', retry_count = 0 WHERE status = 'DEAD_LETTER'");
  return dispatchOutbox(db);
}

/** P1 automation: SLA alerts/escalation, deferred reopen follow-ups, payment reminders, daily summary. */
export async function runAutomationSweep(db) {
  const nowDt = new Date();
  const now = nowIso();
  const today = istDateStr(nowDt);
  let created = 0;
  const alert = async (t, a) => {
    await t.insert('automation_alerts', { id: newUuid(), counts_as_human: 0, status: 'ACTIVE', created_at_utc: now, opportunity_id: null, booking_id: null, target_user_id: null, ...a, title: String(a.title).slice(0, 250) });
    created += 1;
  };
  await db.tx(async (t) => {
    const cfgCache = new Map();
    const opps = await t.all("SELECT * FROM opportunities WHERE stage NOT IN ('WON','LOST','INVALID','DUPLICATE')");
    for (const o of opps) {
      if (!cfgCache.has(o.department_code)) cfgCache.set(o.department_code, await getSlaConfig(t, o.department_code));
      const sla = await evaluateSla(t, o, nowDt);
      const label = `${o.product_code} (${o.department_code})`;
      if (sla.escalation_triggered && !Number(o.sla_escalated)) {
        await t.run('UPDATE opportunities SET sla_escalated = 1, updated_at_utc = ? WHERE id = ?', [now, o.id]);
        await alert(t, { alert_type: 'SLA_ESCALATION', opportunity_id: o.id, department_code: o.department_code, target_user_id: o.owner_user_id,
          title: `SLA escalation: ${label}`, message: `No human contact after ${sla.staffed_minutes_elapsed} staffed min (limit ${sla.escalate_sla_minutes} min).` });
      } else if (sla.response_sla_breached) {
        const exists = await t.get("SELECT 1 AS x FROM automation_alerts WHERE opportunity_id = ? AND alert_type = 'SLA_BREACH' AND status = 'ACTIVE'", [o.id]);
        if (!exists) {
          await alert(t, { alert_type: 'SLA_BREACH', opportunity_id: o.id, department_code: o.department_code, target_user_id: o.owner_user_id,
            title: `First-response SLA overdue: ${label}`, message: `First human response overdue (${sla.staffed_minutes_elapsed} staffed min elapsed).` });
        }
      }
      if (o.stage === 'DEFERRED' && o.reopen_at_utc && o.reopen_at_utc <= now) {
        const exists = await t.get("SELECT 1 AS x FROM automation_alerts WHERE opportunity_id = ? AND alert_type = 'FOLLOW_UP_SUGGESTION' AND status = 'ACTIVE'", [o.id]);
        if (!exists) {
          await alert(t, { alert_type: 'FOLLOW_UP_SUGGESTION', opportunity_id: o.id, department_code: o.department_code, target_user_id: o.owner_user_id,
            title: `Deferred lead due: ${label}`, message: 'Scheduled reopening date reached; follow up with the customer.' });
        }
      }
    }
    const unpaid = await t.all(`SELECT b.*, a.primary_owner_user_id FROM bookings b LEFT JOIN attribution a ON a.booking_id = b.id
      WHERE b.is_split_parent = 0 AND b.payment_status IN ('unpaid','partial') AND b.fulfilment_status NOT IN ('cancelled','fulfilled')`);
    for (const bk of unpaid) {
      const type = bk.department_code === 'ONLINE' ? 'DROP_RECOVERY' : 'PAYMENT_REMINDER';
      const exists = await t.get("SELECT 1 AS x FROM automation_alerts WHERE booking_id = ? AND alert_type IN ('PAYMENT_REMINDER','DROP_RECOVERY') AND status = 'ACTIVE'", [bk.id]);
      if (!exists) {
        await alert(t, { alert_type: type, booking_id: bk.id, department_code: bk.department_code, target_user_id: bk.primary_owner_user_id,
          title: type === 'DROP_RECOVERY' ? `Checkout drop-off recovery: ${bk.external_booking_id}` : `Payment reminder: ${bk.external_booking_id}`,
          message: `Booking ${bk.external_booking_id} payment status is ${bk.payment_status}.` });
      }
    }
    // Paid alerts resolve themselves.
    await t.run(`UPDATE automation_alerts SET status = 'RESOLVED' WHERE status = 'ACTIVE' AND alert_type IN ('PAYMENT_REMINDER','DROP_RECOVERY')
      AND booking_id IN (SELECT id FROM bookings WHERE payment_status NOT IN ('unpaid','partial') OR fulfilment_status IN ('cancelled','fulfilled'))`);

    // One daily summary per IST day, refreshed on every sweep.
    const title = `Daily MIS summary (${today} IST)`;
    const [s, e] = istRangeToUtcBounds(today, today);
    const leads = num(await t.scalar('SELECT COUNT(1) AS n FROM opportunities WHERE created_at_utc >= ? AND created_at_utc < ?', [s, e]));
    const bookings = num(await t.scalar("SELECT COUNT(1) AS n FROM bookings WHERE is_split_parent = 0 AND fulfilment_status IN ('confirmed','fulfilled') AND booked_at_utc >= ? AND booked_at_utc < ?", [s, e]));
    const c1 = num(await t.scalar('SELECT COALESCE(SUM(c1_paise),0) AS s FROM financial_facts WHERE booked_date_ist = ?', [today]));
    const message = `Leads today: ${leads} | Confirmed bookings: ${bookings} | Net C1: INR ${(c1 / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
    const already = await t.get("SELECT id FROM automation_alerts WHERE alert_type = 'DAILY_SUMMARY' AND title = ?", [title]);
    if (already) await t.run('UPDATE automation_alerts SET message = ? WHERE id = ?', [message, already.id]);
    else await alert(t, { alert_type: 'DAILY_SUMMARY', department_code: 'FOUNDER', title, message });
  });
  return { alerts_created: created, ist_date: today };
}
