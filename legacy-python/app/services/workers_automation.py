import json
import sqlite3
from typing import Any, Optional

from fastapi import HTTPException

from app.config import WEBHOOK_SECRETS
from app.db import record_audit
from app.services.finance_reconciliation import (
    ingest_payment_event_in_tx,
    record_chargeback_in_tx,
    record_refund_in_tx,
)
from app.services.ingestion_routing import create_or_ingest_lead, evaluate_sla_status
from app.utils import new_uuid, sha256_hex, to_ist_date_str, to_utc_iso, utc_now, verify_hmac_sha256


def receive_webhook_in_tx(
    conn: sqlite3.Connection,
    *,
    provider: str,
    raw_body: bytes,
    signature: str,
    payload: dict[str, Any],
    correlation_id: Optional[str],
) -> dict[str, Any]:
    secret = WEBHOOK_SECRETS.get(provider)
    if not secret:
        raise HTTPException(status_code=404, detail=f"Unknown webhook provider '{provider}'")

    if not verify_hmac_sha256(secret, raw_body, signature):
        raise HTTPException(status_code=401, detail="Invalid webhook HMAC signature")

    external_event_id = str(payload.get("external_event_id") or payload.get("event_id") or "").strip()
    event_type = str(payload.get("event_type") or "").strip()
    if not external_event_id or not event_type:
        raise HTTPException(status_code=422, detail="Webhook payload requires external_event_id and event_type")

    now_iso = to_utc_iso(utc_now())
    existing = conn.execute(
        "SELECT id, status, processed_at_utc FROM webhook_inbox WHERE provider = ? AND external_event_id = ?",
        (provider, external_event_id),
    ).fetchone()
    if existing:
        return {
            "accepted": True,
            "duplicate": True,
            "inbox_id": existing["id"],
            "status": existing["status"],
        }

    inbox_id = new_uuid()
    conn.execute(
        """
        INSERT INTO webhook_inbox (
            id, provider, external_event_id, event_type, payload_json,
            signature_valid, status, received_at_utc
        ) VALUES (?, ?, ?, ?, ?, 1, 'PENDING', ?)
        """,
        (inbox_id, provider, external_event_id, event_type, json.dumps(payload), now_iso),
    )

    record_audit(
        conn,
        actor_user_id=None,
        actor_role="WEBHOOK",
        action="WEBHOOK_RECEIVED",
        entity_type="webhook_inbox",
        entity_id=inbox_id,
        after={"provider": provider, "external_event_id": external_event_id, "event_type": event_type},
        correlation_id=correlation_id,
    )
    return {
        "accepted": True,
        "duplicate": False,
        "inbox_id": inbox_id,
        "status": "PENDING",
    }


def process_webhook_inbox_in_tx(
    conn: sqlite3.Connection,
    *,
    inbox_id: Optional[str] = None,
    correlation_id: Optional[str] = None,
) -> dict[str, Any]:
    if inbox_id:
        rows = conn.execute("SELECT * FROM webhook_inbox WHERE id = ? AND status = 'PENDING'", (inbox_id,)).fetchall()
    else:
        rows = conn.execute("SELECT * FROM webhook_inbox WHERE status = 'PENDING' ORDER BY received_at_utc ASC").fetchall()

    processed = 0
    failed = 0
    results: list[dict[str, Any]] = []

    for row in rows:
        payload = json.loads(row["payload_json"])
        ev_type = row["event_type"].lower()
        now_iso = to_utc_iso(utc_now())
        try:
            res: Any = None
            if ev_type in ("lead.submitted", "lead.created", "portal.enquiry", "ad.lead", "whatsapp.message", "b2b.enquiry"):
                data = payload.get("data", payload)
                res = create_or_ingest_lead(
                    conn,
                    payload=data,
                    provider=row["provider"],
                    external_event_id=row["external_event_id"],
                    actor_user_id=None,
                    actor_role="WEBHOOK",
                    correlation_id=correlation_id,
                    auto_assign=bool(data.get("auto_assign", True)),
                )
            elif ev_type in ("payment.captured", "payment.succeeded", "payment.paid"):
                data = payload.get("data", payload)
                res = ingest_payment_event_in_tx(
                    conn,
                    booking_id=data.get("booking_id"),
                    external_booking_id=data.get("external_booking_id"),
                    provider=row["provider"],
                    provider_reference=data.get("provider_reference") or row["external_event_id"],
                    amount_paise=int(data["amount_paise"]),
                    gateway_fee_paise=int(data.get("gateway_fee_paise", 0)),
                    currency=data.get("currency", "INR"),
                    status_val=data.get("status", "paid"),
                    cash_date_utc=data.get("cash_date_utc"),
                    actor=None,
                    correlation_id=correlation_id,
                )
            elif ev_type in ("refund.completed", "payment.refunded"):
                data = payload.get("data", payload)
                res = record_refund_in_tx(
                    conn,
                    booking_id=data["booking_id"],
                    payment_id=data.get("payment_id"),
                    provider_reference=data.get("provider_reference") or row["external_event_id"],
                    amount_paise=int(data["amount_paise"]),
                    reason=data.get("reason", "Gateway refund webhook"),
                    actor=None,
                    correlation_id=correlation_id,
                )
            elif ev_type in ("chargeback.opened", "payment.chargeback"):
                data = payload.get("data", payload)
                res = record_chargeback_in_tx(
                    conn,
                    booking_id=data["booking_id"],
                    payment_id=data.get("payment_id"),
                    provider_reference=data.get("provider_reference") or row["external_event_id"],
                    amount_paise=int(data["amount_paise"]),
                    reason=data.get("reason", "Payment dispute / chargeback"),
                    actor=None,
                    correlation_id=correlation_id,
                )
            elif ev_type == "ad_spend.daily":
                data = payload.get("data", payload)
                camp = conn.execute(
                    "SELECT id FROM campaigns WHERE external_campaign_id = ?",
                    (data["external_campaign_id"],),
                ).fetchone()
                if not camp:
                    raise ValueError(f"Unknown campaign {data['external_campaign_id']}")
                conn.execute(
                    """
                    INSERT INTO ad_spend (id, campaign_id, spend_date_ist, currency, amount_paise, impressions, clicks, imported_at_utc)
                    VALUES (?, ?, ?, 'INR', ?, ?, ?, ?)
                    ON CONFLICT(campaign_id, spend_date_ist) DO UPDATE SET
                        amount_paise = excluded.amount_paise,
                        impressions = excluded.impressions,
                        clicks = excluded.clicks,
                        imported_at_utc = excluded.imported_at_utc
                    """,
                    (
                        new_uuid(),
                        camp["id"],
                        data["spend_date_ist"],
                        int(data["amount_paise"]),
                        int(data.get("impressions", 0)),
                        int(data.get("clicks", 0)),
                        now_iso,
                    ),
                )
                res = {"ad_spend_synced": True}
            else:
                raise ValueError(f"Unsupported webhook event_type '{row['event_type']}'")

            conn.execute(
                "UPDATE webhook_inbox SET status = 'PROCESSED', processed_at_utc = ?, error_message = NULL WHERE id = ?",
                (now_iso, row["id"]),
            )
            processed += 1
            results.append({"inbox_id": row["id"], "status": "PROCESSED", "result": res})
        except Exception as exc:
            conn.execute(
                "UPDATE webhook_inbox SET status = 'FAILED', error_message = ?, processed_at_utc = ? WHERE id = ?",
                (str(exc), now_iso, row["id"]),
            )
            failed += 1
            results.append({"inbox_id": row["id"], "status": "FAILED", "error": str(exc)})

    conn.execute(
        "INSERT INTO sync_runs (id, source_name, status, records_synced, started_at_utc, finished_at_utc) VALUES (?, 'webhook_worker', ?, ?, ?, ?)",
        (new_uuid(), "SUCCESS" if failed == 0 else "FAILED", processed, to_utc_iso(utc_now()), to_utc_iso(utc_now())),
    )
    return {"processed": processed, "failed": failed, "results": results}


def export_conversions_for_booking_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    event_name: str = "Purchase",
) -> list[dict[str, Any]]:
    """
    Spec Section 08 Marketing Conversion Exports:
      - GA4: nonempty transaction_id
      - Meta Pixel+CAPI: shared event_name + event_id
      - Google Ads: deduplicated privacy-safe SHA-256 identifiers & consent-permitted click_id
    """
    b = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    if not b or b["is_split_parent"]:
        return []
    c = conn.execute("SELECT * FROM customers WHERE id = ?", (b["customer_id"],)).fetchone()
    consent = conn.execute(
        "SELECT granted, opt_out FROM consents WHERE customer_id = ? ORDER BY recorded_at_utc DESC LIMIT 1",
        (b["customer_id"],),
    ).fetchone()
    opted_out = bool(consent and (consent["opt_out"] or not consent["granted"]))

    touch = None
    if b["opportunity_id"]:
        opp = conn.execute("SELECT last_touch_id FROM opportunities WHERE id = ?", (b["opportunity_id"],)).fetchone()
        if opp and opp["last_touch_id"]:
            touch = conn.execute("SELECT click_id FROM touchpoints WHERE id = ?", (opp["last_touch_id"],)).fetchone()

    click_id = touch["click_id"] if (touch and not opted_out) else None
    hashed_id = None
    if not opted_out:
        ident = c["primary_email"] or c["primary_phone_e164"] or ""
        if ident:
            hashed_id = sha256_hex(ident.strip().lower())

    tx_id = b["external_booking_id"]
    shared_event_id = f"{event_name.lower()}_{tx_id}"
    now_iso = to_utc_iso(utc_now())
    exported: list[dict[str, Any]] = []

    for platform in ("GA4", "META_CAPI", "GOOGLE_ADS"):
        existing = conn.execute(
            "SELECT * FROM marketing_conversion_exports WHERE platform = ? AND event_name = ? AND transaction_id = ?",
            (platform, event_name, tx_id),
        ).fetchone()
        if existing:
            exported.append(dict(existing))
            continue

        status_val = "SKIPPED_OPTOUT" if opted_out else "EXPORTED"
        payload = {
            "platform": platform,
            "event_name": event_name,
            "transaction_id": tx_id,
            "event_id": shared_event_id,
            "value_inr": round(int(b["ex_tax_gbv_paise"]) / 100.0, 2),
            "currency": "INR",
            "click_id": click_id,
            "hashed_user_data": hashed_id,
        }
        exp_id = new_uuid()
        conn.execute(
            """
            INSERT INTO marketing_conversion_exports (
                id, booking_id, platform, event_name, transaction_id, event_id,
                hashed_identifier, click_id, value_paise, currency, status, payload_json, exported_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?)
            """,
            (
                exp_id,
                booking_id,
                platform,
                event_name,
                tx_id,
                shared_event_id,
                hashed_id,
                click_id,
                int(b["ex_tax_gbv_paise"]),
                status_val,
                json.dumps(payload),
                now_iso,
            ),
        )
        exported.append(dict(conn.execute("SELECT * FROM marketing_conversion_exports WHERE id = ?", (exp_id,)).fetchone()))
    return exported


def dispatch_outbox_in_tx(
    conn: sqlite3.Connection,
    *,
    simulate_fail_outbox_id: Optional[str] = None,
    max_retries: int = 3,
) -> dict[str, Any]:
    rows = conn.execute("SELECT * FROM outbox WHERE status = 'PENDING' ORDER BY created_at_utc ASC").fetchall()
    delivered = 0
    dead_lettered = 0
    now_iso = to_utc_iso(utc_now())

    for row in rows:
        try:
            if simulate_fail_outbox_id and row["id"] == simulate_fail_outbox_id:
                raise RuntimeError("Simulated SQS consumer delivery error")

            payload = json.loads(row["payload_json"])
            # Idempotent delivery across consumers (never duplicates side effects!)
            for consumer in ("notifications", "reporting_summaries", "conversion_exports"):
                conn.execute(
                    "INSERT OR IGNORE INTO outbox_deliveries (id, outbox_id, consumer_name, delivered_at_utc) VALUES (?, ?, ?, ?)",
                    (new_uuid(), row["id"], consumer, now_iso),
                )

            if row["event_type"] == "booking.confirmed" and payload.get("booking_id"):
                export_conversions_for_booking_in_tx(conn, booking_id=payload["booking_id"], event_name="Purchase")
            elif row["event_type"] == "refund.completed" and payload.get("booking_id"):
                export_conversions_for_booking_in_tx(conn, booking_id=payload["booking_id"], event_name="Refund")

            conn.execute(
                "UPDATE outbox SET status = 'DELIVERED', delivered_at_utc = ?, last_error = NULL WHERE id = ?",
                (now_iso, row["id"]),
            )
            delivered += 1
        except Exception as exc:
            new_retry = int(row["retry_count"]) + 1
            new_status = "DEAD_LETTER" if new_retry >= max_retries else "PENDING"
            if new_status == "DEAD_LETTER":
                dead_lettered += 1
            conn.execute(
                "UPDATE outbox SET retry_count = ?, status = ?, last_error = ? WHERE id = ?",
                (new_retry, new_status, str(exc), row["id"]),
            )

    return {"delivered": delivered, "dead_lettered": dead_lettered}


def replay_dead_letter_outbox_in_tx(conn: sqlite3.Connection, outbox_id: Optional[str] = None) -> dict[str, Any]:
    if outbox_id:
        conn.execute("UPDATE outbox SET status = 'PENDING', retry_count = 0 WHERE id = ? AND status = 'DEAD_LETTER'", (outbox_id,))
    else:
        conn.execute("UPDATE outbox SET status = 'PENDING', retry_count = 0 WHERE status = 'DEAD_LETTER'")
    return dispatch_outbox_in_tx(conn)


def run_p1_automation_sweep_in_tx(conn: sqlite3.Connection) -> dict[str, Any]:
    """
    P1 Automation Rules (Spec Section 08):
      - SLA alerts & escalation
      - Payment reminders
      - Follow-up suggestions (including deferred leads due for reopen)
      - Online drop-off recovery alerts
      - Daily summary
    """
    now_dt = utc_now()
    now_iso = to_utc_iso(now_dt)
    today_ist = to_ist_date_str(now_dt)
    created_alerts = 0

    open_opps = conn.execute(
        "SELECT * FROM opportunities WHERE stage NOT IN ('WON','LOST','INVALID','DUPLICATE')"
    ).fetchall()
    for opp in open_opps:
        sla = evaluate_sla_status(conn, opp, now_dt)
        if sla["escalation_triggered"] and not opp["sla_escalated"]:
            conn.execute("UPDATE opportunities SET sla_escalated = 1, updated_at_utc = ? WHERE id = ?", (now_iso, opp["id"]))
            conn.execute(
                """
                INSERT INTO automation_alerts (id, alert_type, opportunity_id, department_code, target_user_id, counts_as_human, title, message, status, created_at_utc)
                VALUES (?, 'SLA_ESCALATION', ?, ?, ?, 0, ?, ?, 'ACTIVE', ?)
                """,
                (
                    new_uuid(),
                    opp["id"],
                    opp["department_code"],
                    opp["owner_user_id"],
                    f"SLA Escalation: {opp['product_name']}",
                    f"No human contact after {sla['staffed_minutes_elapsed']} staffed min (limit {sla['escalate_sla_minutes']} min).",
                    now_iso,
                ),
            )
            created_alerts += 1
        elif sla["response_sla_breached"] and not sla["responded_by_human"]:
            exists = conn.execute(
                "SELECT 1 FROM automation_alerts WHERE opportunity_id = ? AND alert_type = 'SLA_BREACH' AND status = 'ACTIVE'",
                (opp["id"],),
            ).fetchone()
            if not exists:
                conn.execute(
                    """
                    INSERT INTO automation_alerts (id, alert_type, opportunity_id, department_code, target_user_id, counts_as_human, title, message, status, created_at_utc)
                    VALUES (?, 'SLA_BREACH', ?, ?, ?, 0, ?, ?, 'ACTIVE', ?)
                    """,
                    (
                        new_uuid(),
                        opp["id"],
                        opp["department_code"],
                        opp["owner_user_id"],
                        f"5-Min SLA Alert: {opp['product_name']}",
                        f"First human response overdue ({sla['staffed_minutes_elapsed']} staffed min elapsed).",
                        now_iso,
                    ),
                )
                created_alerts += 1

        if opp["stage"] == "DEFERRED" and opp["reopen_at_utc"] and opp["reopen_at_utc"] <= now_iso:
            exists = conn.execute(
                "SELECT 1 FROM automation_alerts WHERE opportunity_id = ? AND alert_type = 'FOLLOW_UP_SUGGESTION' AND status = 'ACTIVE'",
                (opp["id"],),
            ).fetchone()
            if not exists:
                conn.execute(
                    """
                    INSERT INTO automation_alerts (id, alert_type, opportunity_id, department_code, target_user_id, counts_as_human, title, message, status, created_at_utc)
                    VALUES (?, 'FOLLOW_UP_SUGGESTION', ?, ?, ?, 0, ?, ?, 'ACTIVE', ?)
                    """,
                    (
                        new_uuid(),
                        opp["id"],
                        opp["department_code"],
                        opp["owner_user_id"],
                        f"Deferred Reopen Due: {opp['product_name']}",
                        "Scheduled reopening date reached; follow up with customer.",
                        now_iso,
                    ),
                )
                created_alerts += 1

    # Payment reminders for held/unpaid bookings
    unpaid_bookings = conn.execute(
        "SELECT b.*, a.primary_owner_user_id FROM bookings b LEFT JOIN attribution a ON a.booking_id = b.id WHERE b.is_split_parent = 0 AND b.payment_status IN ('unpaid','partial') AND b.fulfilment_status <> 'cancelled'"
    ).fetchall()
    for bk in unpaid_bookings:
        exists = conn.execute(
            "SELECT 1 FROM automation_alerts WHERE booking_id = ? AND alert_type = 'PAYMENT_REMINDER' AND status = 'ACTIVE'",
            (bk["id"],),
        ).fetchone()
        if not exists:
            atype = "DROP_RECOVERY" if bk["department_code"] == "ONLINE" else "PAYMENT_REMINDER"
            title = "Online Checkout Drop-off Recovery" if atype == "DROP_RECOVERY" else f"Payment Reminder: {bk['external_booking_id']}"
            conn.execute(
                """
                INSERT INTO automation_alerts (id, alert_type, booking_id, department_code, target_user_id, counts_as_human, title, message, status, created_at_utc)
                VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'ACTIVE', ?)
                """,
                (
                    new_uuid(),
                    atype,
                    bk["id"],
                    bk["department_code"],
                    bk["primary_owner_user_id"],
                    title,
                    f"Booking {bk['external_booking_id']} has payment_status={bk['payment_status']}; hosted payment link ready.",
                    now_iso,
                ),
            )
            created_alerts += 1

    # Daily summary
    summary_stats = conn.execute(
        """
        SELECT
            (SELECT COUNT(1) FROM opportunities WHERE date(datetime(created_at_utc, '+330 minutes')) = ?) AS leads_today,
            (SELECT COUNT(1) FROM bookings WHERE is_split_parent = 0 AND fulfilment_status IN ('confirmed','fulfilled') AND date(datetime(booked_at_utc, '+330 minutes')) = ?) AS bookings_today,
            (SELECT COALESCE(SUM(c1_paise), 0) FROM financial_facts WHERE booked_date_ist = ?) AS c1_today_paise
        """,
        (today_ist, today_ist, today_ist),
    ).fetchone()
    conn.execute(
        """
        INSERT INTO automation_alerts (id, alert_type, department_code, counts_as_human, title, message, status, created_at_utc)
        VALUES (?, 'DAILY_SUMMARY', 'FOUNDER', 0, ?, ?, 'ACTIVE', ?)
        """,
        (
            new_uuid(),
            f"Daily MIS Summary ({today_ist} IST)",
            f"Leads today: {summary_stats['leads_today']} | Confirmed bookings: {summary_stats['bookings_today']} | Net C1: INR {int(summary_stats['c1_today_paise'])/100:,.2f}",
            now_iso,
        ),
    )
    created_alerts += 1
    return {"alerts_created": created_alerts, "ist_date": today_ist}
