import json
import sqlite3
from datetime import datetime
from typing import Any, Optional

from fastapi import HTTPException, status

from app.config import DEFAULT_SLA_CONFIG, VALID_STAGE_TRANSITIONS
from app.db import enqueue_outbox, record_audit
from app.security import AuthPrincipal
from app.utils import (
    add_staffed_minutes,
    elapsed_staffed_minutes,
    new_uuid,
    normalize_email,
    normalize_phone_e164,
    parse_utc,
    to_utc_iso,
    utc_now,
)


def classify_lead_division(
    conn: sqlite3.Connection,
    *,
    product_category: str,
    source_channel: str,
    account_id: Optional[str] = None,
    departure_id: Optional[str] = None,
    is_tribe: bool = False,
    is_group: bool = False,
    self_service: bool = False,
    explicit_unknown: bool = False,
) -> tuple[str, str, bool, Optional[str]]:
    """
    Spec Sections 02 & 03 strict precedence:
      Tribe > authenticated B2B > direct group > verified human-assisted > self-service > review
    Returns: (department_code, conversion_method, is_review_queue, review_reason)
    """
    if explicit_unknown:
        return "REVIEW", "REVIEW", True, "Unknown lead classification"

    cat = (product_category or "").upper().strip()
    chan = (source_channel or "").upper().strip()

    # 1. Tribe first (regardless of booking channel / verified agent!)
    if is_tribe or cat == "TRIBE" or departure_id:
        return "GROUPS_MICE_TRIBE", "TRIBE", False, None

    # 2. Verified agent second (including agent-originated corporate groups, except Tribe)
    if account_id:
        acc = conn.execute(
            "SELECT account_type, verification_status FROM accounts WHERE id = ?",
            (account_id,),
        ).fetchone()
        if acc:
            if acc["account_type"] == "B2B_AGENCY":
                if acc["verification_status"] == "verified":
                    return "B2B", "AUTH_B2B", False, None
                return "REVIEW", "REVIEW", True, f"Unverified agent account ({acc['verification_status']})"
            if acc["account_type"] in ("CORPORATE", "GROUP"):
                return "GROUPS_MICE_TRIBE", "DIRECT_GROUP", False, None

    # 3. Direct corporate / MICE / group third
    if is_group or cat in ("MICE", "CORPORATE") or chan in ("GROUP_FORM", "CORPORATE_FORM"):
        return "GROUPS_MICE_TRIBE", "DIRECT_GROUP", False, None

    # 4. Unassisted portal booking -> Online
    if self_service or chan in ("PORTAL_SELF_SERVICE", "AI_SELF_SERVICE", "PORTAL_CHECKOUT"):
        return "ONLINE", "SELF_SERVICE", False, None

    # 5. Ordinary enquiry -> Assisted
    if chan in (
        "PORTAL_ENQUIRY",
        "PORTAL",
        "AI",
        "AI_CHAT",
        "GOOGLE_ADS",
        "META",
        "WHATSAPP",
        "PHONE",
        "EMAIL",
        "OFFLINE",
        "CRM_FORM",
        "REFERRAL",
    ):
        return "ASSISTED", "VERIFIED_ASSISTED", False, None

    # 6. Unknown -> Review Queue
    return "REVIEW", "REVIEW", True, f"Unclassified source channel '{source_channel}'"


def _get_sla_cfg(conn: sqlite3.Connection, department_code: str) -> dict[str, Any]:
    row = conn.execute(
        "SELECT sla_calendar_json FROM departments WHERE code = ?",
        (department_code,),
    ).fetchone()
    if row and row["sla_calendar_json"] and row["sla_calendar_json"] != "{}":
        try:
            parsed = json.loads(row["sla_calendar_json"])
            if parsed:
                return parsed
        except json.JSONDecodeError:
            pass
    return DEFAULT_SLA_CONFIG.get(department_code, DEFAULT_SLA_CONFIG["ASSISTED"])


def _compute_sla_deadlines(
    conn: sqlite3.Connection,
    department_code: str,
    created_utc: datetime,
) -> tuple[str, str, str]:
    cfg = _get_sla_cfg(conn, department_code)
    assign_due = add_staffed_minutes(
        created_utc,
        int(cfg.get("assign_minutes", 1)),
        cfg.get("work_days", [0, 1, 2, 3, 4, 5]),
        cfg.get("start_hhmm", "09:00"),
        cfg.get("end_hhmm", "21:00"),
        cfg.get("holidays", []),
    )
    resp_due = add_staffed_minutes(
        created_utc,
        int(cfg.get("first_response_staffed_minutes", 5)),
        cfg.get("work_days", [0, 1, 2, 3, 4, 5]),
        cfg.get("start_hhmm", "09:00"),
        cfg.get("end_hhmm", "21:00"),
        cfg.get("holidays", []),
    )
    esc_due = add_staffed_minutes(
        created_utc,
        int(cfg.get("escalate_staffed_minutes", 15)),
        cfg.get("work_days", [0, 1, 2, 3, 4, 5]),
        cfg.get("start_hhmm", "09:00"),
        cfg.get("end_hhmm", "21:00"),
        cfg.get("holidays", []),
    )
    return to_utc_iso(assign_due), to_utc_iso(resp_due), to_utc_iso(esc_due)


def resolve_customer(
    conn: sqlite3.Connection,
    *,
    full_name: str,
    phone: Optional[str],
    email: Optional[str],
    city: Optional[str],
    consent_purpose: str,
    consent_version: str,
    consent_granted: bool,
    source_channel: str,
    now_iso: str,
) -> tuple[str, bool, Optional[str]]:
    """
    Resolve customer identity by normalized E.164 phone and lowercase email.
    Never merge conflicting identities silently; flags ambiguous identities for human review.
    """
    norm_phone = normalize_phone_e164(phone) if phone else None
    norm_email = normalize_email(email) if email else None

    if not norm_phone and not norm_email:
        raise HTTPException(status_code=422, detail="At least one of phone or email is required")

    by_phone = (
        conn.execute("SELECT * FROM customers WHERE primary_phone_e164 = ?", (norm_phone,)).fetchone()
        if norm_phone
        else None
    )
    by_email = (
        conn.execute("SELECT * FROM customers WHERE primary_email = ?", (norm_email,)).fetchone()
        if norm_email
        else None
    )

    if by_phone and by_email and by_phone["id"] != by_email["id"]:
        conn.execute(
            "UPDATE customers SET is_ambiguous_flag = 1, updated_at_utc = ? WHERE id IN (?, ?)",
            (now_iso, by_phone["id"], by_email["id"]),
        )
        return (
            by_phone["id"],
            True,
            f"Ambiguous identity: phone belongs to customer {by_phone['id']} while email belongs to {by_email['id']}",
        )

    existing = by_phone or by_email
    if existing:
        cust_id = existing["id"]
        updates: dict[str, Any] = {}
        if norm_phone and not existing["primary_phone_e164"]:
            updates["primary_phone_e164"] = norm_phone
        if norm_email and not existing["primary_email"]:
            updates["primary_email"] = norm_email
        if city and not existing["city"]:
            updates["city"] = city
        if updates:
            set_sql = ", ".join(f"{k} = ?" for k in updates)
            conn.execute(
                f"UPDATE customers SET {set_sql}, updated_at_utc = ? WHERE id = ?",
                (*updates.values(), now_iso, cust_id),
            )
    else:
        cust_id = new_uuid()
        conn.execute(
            """
            INSERT INTO customers (id, full_name, primary_phone_e164, primary_email, city, is_ambiguous_flag, created_at_utc, updated_at_utc)
            VALUES (?, ?, ?, ?, ?, 0, ?, ?)
            """,
            (cust_id, full_name.strip(), norm_phone, norm_email, city, now_iso, now_iso),
        )
        if norm_phone:
            conn.execute(
                "INSERT OR IGNORE INTO contacts (id, customer_id, contact_type, normalized_value, is_primary, created_at_utc) VALUES (?, ?, 'PHONE', ?, 1, ?)",
                (new_uuid(), cust_id, norm_phone, now_iso),
            )
        if norm_email:
            conn.execute(
                "INSERT OR IGNORE INTO contacts (id, customer_id, contact_type, normalized_value, is_primary, created_at_utc) VALUES (?, ?, 'EMAIL', ?, 1, ?)",
                (new_uuid(), cust_id, norm_email, now_iso),
            )

    conn.execute(
        """
        INSERT INTO consents (id, customer_id, purpose, consent_version, granted, opt_out, source_channel, recorded_at_utc)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            new_uuid(),
            cust_id,
            consent_purpose,
            consent_version,
            1 if consent_granted else 0,
            0 if consent_granted else 1,
            source_channel,
            now_iso,
        ),
    )
    return cust_id, bool(existing and existing["is_ambiguous_flag"]), None


def _select_round_robin_owner(
    conn: sqlite3.Connection,
    department_code: str,
    required_skill: Optional[str] = None,
) -> Optional[str]:
    candidates = conn.execute(
        """
        SELECT u.id, u.skills_json, u.shift_code,
               COALESCE((SELECT COUNT(1) FROM opportunities o WHERE o.owner_user_id = u.id AND o.stage NOT IN ('WON','LOST','INVALID','DUPLICATE')), 0) AS open_load,
               COALESCE((SELECT MAX(la.assigned_at_utc) FROM lead_assignments la WHERE la.new_owner_user_id = u.id), '') AS last_assigned
        FROM users u
        JOIN departments d ON d.id = u.department_id
        WHERE d.code = ? AND u.active = 1 AND u.role IN ('EXECUTIVE', 'SALES_HEAD')
        """,
        (department_code,),
    ).fetchall()
    if not candidates:
        return None

    def _score_row(r: sqlite3.Row) -> tuple[int, int, str, str]:
        skills: list[str] = []
        try:
            skills = json.loads(r["skills_json"] or "[]")
        except json.JSONDecodeError:
            pass
        skill_penalty = 0 if (not required_skill or required_skill in skills) else 1
        return (skill_penalty, int(r["open_load"]), str(r["last_assigned"]), str(r["id"]))

    return min(candidates, key=_score_row)["id"]


def create_or_ingest_lead(
    conn: sqlite3.Connection,
    *,
    payload: dict[str, Any],
    provider: str,
    external_event_id: str,
    actor_user_id: Optional[str],
    actor_role: Optional[str],
    correlation_id: Optional[str],
    auto_assign: bool = True,
) -> dict[str, Any]:
    now_dt = parse_utc(payload["occurred_at_utc"]) if payload.get("occurred_at_utc") else utc_now()
    now_iso = to_utc_iso(now_dt)

    existing_lead = conn.execute(
        "SELECT id, opportunity_id, customer_id FROM leads WHERE provider = ? AND external_event_id = ?",
        (provider, external_event_id),
    ).fetchone()
    if existing_lead:
        opp = conn.execute("SELECT * FROM opportunities WHERE id = ?", (existing_lead["opportunity_id"],)).fetchone()
        return {
            "duplicate": True,
            "lead_id": existing_lead["id"],
            "opportunity_id": existing_lead["opportunity_id"],
            "customer_id": existing_lead["customer_id"],
            "opportunity": dict(opp) if opp else None,
        }

    cust_id, is_ambiguous, ambig_reason = resolve_customer(
        conn,
        full_name=payload["full_name"],
        phone=payload.get("phone"),
        email=payload.get("email"),
        city=payload.get("city"),
        consent_purpose=payload.get("consent_purpose", "MARKETING_TRACKING"),
        consent_version=payload.get("consent_version", "v1.0"),
        consent_granted=bool(payload.get("consent_granted", True)),
        source_channel=payload.get("source_channel", "PORTAL_ENQUIRY"),
        now_iso=now_iso,
    )

    campaign_id = None
    if payload.get("external_campaign_id"):
        camp = conn.execute(
            "SELECT id FROM campaigns WHERE external_campaign_id = ?",
            (payload["external_campaign_id"],),
        ).fetchone()
        if camp:
            campaign_id = camp["id"]

    prior_touch = conn.execute(
        "SELECT id FROM touchpoints WHERE customer_id = ? ORDER BY occurred_at_utc ASC LIMIT 1",
        (cust_id,),
    ).fetchone()
    touch_id = new_uuid()
    consent_ok = bool(payload.get("consent_granted", True))
    conn.execute(
        """
        INSERT INTO touchpoints (
            id, customer_id, session_id, campaign_id, source, medium, campaign_name,
            utm_json, click_id, external_id, touch_type, occurred_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            touch_id,
            cust_id,
            payload.get("session_id"),
            campaign_id,
            payload.get("utm_source") or payload.get("source_channel") or "direct",
            payload.get("utm_medium"),
            payload.get("utm_campaign"),
            json.dumps(payload.get("utm", {})),
            payload.get("click_id") if consent_ok else None,
            external_event_id,
            "LAST" if prior_touch else "FIRST",
            now_iso,
        ),
    )
    first_touch_id = prior_touch["id"] if prior_touch else touch_id
    last_touch_id = touch_id

    dept_code, _conv_method, is_review, review_reason = classify_lead_division(
        conn,
        product_category=payload.get("product_category", "PACKAGE"),
        source_channel=payload.get("source_channel", "PORTAL_ENQUIRY"),
        account_id=payload.get("account_id"),
        departure_id=payload.get("departure_id"),
        is_tribe=bool(payload.get("is_tribe", False)),
        is_group=bool(payload.get("is_group", False)),
        self_service=bool(payload.get("self_service", False)),
        explicit_unknown=bool(payload.get("explicit_unknown", False)),
    )
    if is_ambiguous:
        dept_code = "REVIEW"
        is_review = True
        review_reason = ambig_reason

    product_code = payload["product_code"]
    travel_start = payload["travel_start_date"]
    travel_end = payload["travel_end_date"]
    req_summary = (payload.get("requirement_summary") or product_code).strip()

    compatible_opp = None
    if not is_ambiguous:
        compatible_opp = conn.execute(
            """
            SELECT * FROM opportunities
            WHERE customer_id = ?
              AND product_code = ?
              AND travel_start_date = ?
              AND travel_end_date = ?
              AND LOWER(TRIM(requirement_summary)) = LOWER(TRIM(?))
              AND stage NOT IN ('WON','INVALID','DUPLICATE','LOST')
            ORDER BY created_at_utc DESC LIMIT 1
            """,
            (cust_id, product_code, travel_start, travel_end, req_summary),
        ).fetchone()

    if compatible_opp:
        opp_id = compatible_opp["id"]
        conn.execute(
            "UPDATE opportunities SET last_touch_id = ?, updated_at_utc = ? WHERE id = ?",
            (last_touch_id, now_iso, opp_id),
        )
        lead_id = new_uuid()
        conn.execute(
            """
            INSERT INTO leads (
                id, opportunity_id, customer_id, account_id, provider, external_event_id,
                raw_source_channel, utm_source, utm_medium, utm_campaign, click_id, created_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                lead_id,
                opp_id,
                cust_id,
                payload.get("account_id"),
                provider,
                external_event_id,
                payload.get("source_channel", "PORTAL_ENQUIRY"),
                payload.get("utm_source"),
                payload.get("utm_medium"),
                payload.get("utm_campaign"),
                payload.get("click_id") if consent_ok else None,
                now_iso,
            ),
        )
        opp_row = dict(conn.execute("SELECT * FROM opportunities WHERE id = ?", (opp_id,)).fetchone())
        return {
            "duplicate": False,
            "matched_existing_opportunity": True,
            "lead_id": lead_id,
            "opportunity_id": opp_id,
            "customer_id": cust_id,
            "opportunity": opp_row,
        }

    opp_id = new_uuid()
    assign_due, resp_due, esc_due = _compute_sla_deadlines(conn, dept_code, now_dt)
    est_val = int(payload.get("estimated_value_paise") or payload.get("budget_paise") or 0)
    est_contrib = int(payload.get("estimated_contribution_paise") or round(est_val * 0.15))

    conn.execute(
        """
        INSERT INTO opportunities (
            id, customer_id, account_id, department_code, owner_user_id,
            product_code, product_category, requirement_summary, city,
            travel_start_date, travel_end_date, pax_count, budget_paise,
            estimated_value_paise, estimated_contribution_paise, stage,
            next_action, next_action_at_utc, source_channel, acquisition_source,
            first_touch_id, last_touch_id, score,
            sla_assign_due_utc, sla_first_response_due_utc, sla_escalate_due_utc,
            is_review_queue, review_reason, version, created_at_utc, updated_at_utc
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEW', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        """,
        (
            opp_id,
            cust_id,
            payload.get("account_id"),
            dept_code,
            product_code,
            payload.get("product_category", "PACKAGE"),
            req_summary,
            payload.get("city", "Goa"),
            travel_start,
            travel_end,
            int(payload.get("pax_count", 2)),
            int(payload.get("budget_paise", est_val)),
            est_val,
            est_contrib,
            payload.get("next_action", "Initial qualification call"),
            resp_due,
            payload.get("source_channel", "PORTAL_ENQUIRY"),
            payload.get("utm_source") or payload.get("source_channel", "PORTAL_ENQUIRY"),
            first_touch_id,
            last_touch_id,
            int(payload.get("score", 65)),
            assign_due,
            resp_due,
            esc_due,
            1 if is_review else 0,
            review_reason,
            now_iso,
            now_iso,
        ),
    )

    if payload.get("is_group") or payload.get("departure_id") or payload.get("product_category") in ("TRIBE", "MICE", "CORPORATE"):
        conn.execute(
            """
            INSERT INTO group_opportunities (
                id, opportunity_id, departure_id, corporate_account_id, group_size,
                room_blocks, event_requirements, payment_deadline, group_cost_paise
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                new_uuid(),
                opp_id,
                payload.get("departure_id"),
                payload.get("account_id"),
                int(payload.get("pax_count", 2)),
                int(payload.get("room_blocks", 0)),
                payload.get("event_requirements"),
                payload.get("payment_deadline"),
                int(payload.get("group_cost_paise", 0)),
            ),
        )

    lead_id = new_uuid()
    conn.execute(
        """
        INSERT INTO leads (
            id, opportunity_id, customer_id, account_id, provider, external_event_id,
            raw_source_channel, utm_source, utm_medium, utm_campaign, click_id, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            lead_id,
            opp_id,
            cust_id,
            payload.get("account_id"),
            provider,
            external_event_id,
            payload.get("source_channel", "PORTAL_ENQUIRY"),
            payload.get("utm_source"),
            payload.get("utm_medium"),
            payload.get("utm_campaign"),
            payload.get("click_id") if consent_ok else None,
            now_iso,
        ),
    )

    conn.execute(
        "INSERT INTO stage_history (id, opportunity_id, from_stage, to_stage, reason, actor_user_id, changed_at_utc) VALUES (?, ?, NULL, 'NEW', 'Lead ingested', ?, ?)",
        (new_uuid(), opp_id, actor_user_id, now_iso),
    )

    # P1 Auto-ack clearly marked non-human (does NOT satisfy human SLA!)
    conn.execute(
        """
        INSERT INTO activities (id, opportunity_id, activity_type, counts_as_human_response, summary, occurred_at_utc)
        VALUES (?, ?, 'AUTO_ACK', 0, 'Automated WhatsApp/Email acknowledgement dispatched (non-human)', ?)
        """,
        (new_uuid(), opp_id, now_iso),
    )
    conn.execute(
        """
        INSERT INTO automation_alerts (id, alert_type, opportunity_id, department_code, counts_as_human, title, message, status, created_at_utc)
        VALUES (?, 'AUTO_ACK', ?, ?, 0, 'Auto-Acknowledgement Sent', 'Automated acknowledgement dispatched; human SLA clock running.', 'ACTIVE', ?)
        """,
        (new_uuid(), opp_id, dept_code, now_iso),
    )

    enqueue_outbox(
        conn,
        event_type="lead.created",
        aggregate_type="opportunity",
        aggregate_id=opp_id,
        payload={
            "lead_id": lead_id,
            "opportunity_id": opp_id,
            "customer_id": cust_id,
            "department_code": dept_code,
            "travel_start_date": travel_start,
        },
        correlation_id=correlation_id,
    )
    record_audit(
        conn,
        actor_user_id=actor_user_id,
        actor_role=actor_role,
        action="LEAD_CREATED",
        entity_type="opportunity",
        entity_id=opp_id,
        after={"department_code": dept_code, "stage": "NEW", "customer_id": cust_id},
        correlation_id=correlation_id,
    )

    if auto_assign and dept_code not in ("REVIEW", "ONLINE"):
        assign_opportunity_in_tx(
            conn,
            opportunity_id=opp_id,
            new_owner_user_id=None,
            reason="Initial round-robin auto-assignment",
            actor_user_id=actor_user_id,
            actor_role=actor_role or "SYSTEM",
            expected_version=1,
            authorized_transfer=False,
            correlation_id=correlation_id,
            now_iso=now_iso,
        )

    opp_row = dict(conn.execute("SELECT * FROM opportunities WHERE id = ?", (opp_id,)).fetchone())
    return {
        "duplicate": False,
        "matched_existing_opportunity": False,
        "lead_id": lead_id,
        "opportunity_id": opp_id,
        "customer_id": cust_id,
        "opportunity": opp_row,
    }


def assign_opportunity_in_tx(
    conn: sqlite3.Connection,
    *,
    opportunity_id: str,
    new_owner_user_id: Optional[str],
    reason: str,
    actor_user_id: Optional[str],
    actor_role: Optional[str],
    expected_version: Optional[int] = None,
    authorized_transfer: bool = False,
    new_department_code: Optional[str] = None,
    correlation_id: Optional[str] = None,
    now_iso: Optional[str] = None,
) -> dict[str, Any]:
    now_iso = now_iso or to_utc_iso(utc_now())
    opp = conn.execute("SELECT * FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
    if not opp:
        raise HTTPException(status_code=404, detail="Opportunity not found")

    if expected_version is not None and int(opp["version"]) != int(expected_version):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Optimistic concurrency conflict: expected version {expected_version}, found {opp['version']}",
        )

    if opp["owner_user_id"] and not authorized_transfer:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Opportunity already has an assigned owner; open lead ownership preserved unless authorized transfer",
        )

    target_dept = new_department_code or opp["department_code"]
    selected_owner = new_owner_user_id or _select_round_robin_owner(conn, target_dept, opp["product_category"])
    if not selected_owner:
        raise HTTPException(
            status_code=409,
            detail=f"No active available user found in department '{target_dept}' for assignment",
        )

    new_stage = "ASSIGNED" if opp["stage"] == "NEW" else opp["stage"]
    cur = conn.execute(
        """
        UPDATE opportunities
        SET owner_user_id = ?, department_code = ?, stage = ?, is_review_queue = 0,
            version = version + 1, updated_at_utc = ?
        WHERE id = ? AND version = ?
        """,
        (selected_owner, target_dept, new_stage, now_iso, opportunity_id, opp["version"]),
    )
    if cur.rowcount != 1:
        raise HTTPException(status_code=409, detail="Concurrent assignment conflict detected")

    conn.execute(
        """
        INSERT INTO lead_assignments (
            id, opportunity_id, old_owner_user_id, new_owner_user_id,
            old_department_code, new_department_code, reason, assigned_by_user_id, assigned_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            new_uuid(),
            opportunity_id,
            opp["owner_user_id"],
            selected_owner,
            opp["department_code"],
            target_dept,
            reason,
            actor_user_id,
            now_iso,
        ),
    )

    if new_stage != opp["stage"]:
        conn.execute(
            "INSERT INTO stage_history (id, opportunity_id, from_stage, to_stage, reason, actor_user_id, changed_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (new_uuid(), opportunity_id, opp["stage"], new_stage, reason, actor_user_id, now_iso),
        )

    enqueue_outbox(
        conn,
        event_type="lead.assigned",
        aggregate_type="opportunity",
        aggregate_id=opportunity_id,
        payload={
            "opportunity_id": opportunity_id,
            "old_owner_user_id": opp["owner_user_id"],
            "new_owner_user_id": selected_owner,
            "department_code": target_dept,
        },
        correlation_id=correlation_id,
    )
    record_audit(
        conn,
        actor_user_id=actor_user_id,
        actor_role=actor_role,
        action="LEAD_ASSIGNED",
        entity_type="opportunity",
        entity_id=opportunity_id,
        before={"owner_user_id": opp["owner_user_id"], "department_code": opp["department_code"], "stage": opp["stage"]},
        after={"owner_user_id": selected_owner, "department_code": target_dept, "stage": new_stage},
        reason=reason,
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone())


def transition_opportunity_stage_in_tx(
    conn: sqlite3.Connection,
    *,
    opportunity_id: str,
    to_stage: str,
    reason: Optional[str],
    reopen_at_utc: Optional[str],
    expected_version: Optional[int],
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    opp = conn.execute("SELECT * FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
    if not opp:
        raise HTTPException(status_code=404, detail="Opportunity not found")

    if expected_version is not None and int(opp["version"]) != int(expected_version):
        raise HTTPException(
            status_code=409,
            detail=f"Optimistic concurrency conflict: expected version {expected_version}, found {opp['version']}",
        )

    current_stage = opp["stage"]
    allowed = VALID_STAGE_TRANSITIONS.get(current_stage, set())
    if to_stage not in allowed:
        raise HTTPException(
            status_code=409,
            detail=f"Invalid stage transition from '{current_stage}' to '{to_stage}'",
        )

    if to_stage == "DEFERRED" and not reopen_at_utc:
        raise HTTPException(
            status_code=422,
            detail="Transition to DEFERRED requires a mandatory reopen_at_utc date",
        )

    now_iso = to_utc_iso(utc_now())
    cur = conn.execute(
        """
        UPDATE opportunities
        SET stage = ?, outcome_reason = COALESCE(?, outcome_reason),
            reopen_at_utc = COALESCE(?, reopen_at_utc),
            version = version + 1, updated_at_utc = ?
        WHERE id = ? AND version = ?
        """,
        (to_stage, reason, reopen_at_utc, now_iso, opportunity_id, opp["version"]),
    )
    if cur.rowcount != 1:
        raise HTTPException(status_code=409, detail="Concurrent stage transition conflict")

    conn.execute(
        "INSERT INTO stage_history (id, opportunity_id, from_stage, to_stage, reason, actor_user_id, changed_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (new_uuid(), opportunity_id, current_stage, to_stage, reason, actor.user_id, now_iso),
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="OPPORTUNITY_STAGE_CHANGED",
        entity_type="opportunity",
        entity_id=opportunity_id,
        before={"stage": current_stage},
        after={"stage": to_stage, "reopen_at_utc": reopen_at_utc},
        reason=reason,
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone())


def log_opportunity_activity_in_tx(
    conn: sqlite3.Connection,
    *,
    opportunity_id: str,
    activity_type: str,
    summary: str,
    contact_result: Optional[str],
    external_ref: Optional[str],
    occurred_at_utc: Optional[str],
    actor: Optional[AuthPrincipal],
    correlation_id: Optional[str],
) -> dict[str, Any]:
    opp = conn.execute("SELECT * FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
    if not opp:
        raise HTTPException(status_code=404, detail="Opportunity not found")

    now_iso = occurred_at_utc or to_utc_iso(utc_now())
    counts_as_human = 1 if activity_type in ("CALL", "WHATSAPP", "EMAIL", "MEETING") else 0

    act_id = new_uuid()
    conn.execute(
        """
        INSERT INTO activities (
            id, opportunity_id, activity_type, counts_as_human_response,
            summary, contact_result, external_ref, actor_user_id, occurred_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            act_id,
            opportunity_id,
            activity_type,
            counts_as_human,
            summary,
            contact_result,
            external_ref,
            actor.user_id if actor else None,
            now_iso,
        ),
    )

    if counts_as_human == 1 and not opp["first_human_response_at_utc"]:
        new_stage = "CONTACTED" if opp["stage"] in ("NEW", "ASSIGNED") else opp["stage"]
        conn.execute(
            """
            UPDATE opportunities
            SET first_human_response_at_utc = ?, stage = ?, version = version + 1, updated_at_utc = ?
            WHERE id = ?
            """,
            (now_iso, new_stage, now_iso, opportunity_id),
        )
        if new_stage != opp["stage"]:
            conn.execute(
                "INSERT INTO stage_history (id, opportunity_id, from_stage, to_stage, reason, actor_user_id, changed_at_utc) VALUES (?, ?, ?, ?, 'First human response logged', ?, ?)",
                (new_uuid(), opportunity_id, opp["stage"], new_stage, actor.user_id if actor else None, now_iso),
            )

    return dict(conn.execute("SELECT * FROM activities WHERE id = ?", (act_id,)).fetchone())


def evaluate_sla_status(conn: sqlite3.Connection, opp_row: sqlite3.Row, as_of_utc: Optional[datetime] = None) -> dict[str, Any]:
    as_of = as_of_utc or utc_now()
    created = parse_utc(opp_row["created_at_utc"])
    cfg = _get_sla_cfg(conn, opp_row["department_code"])
    end_clock = parse_utc(opp_row["first_human_response_at_utc"]) if opp_row["first_human_response_at_utc"] else as_of
    staffed_elapsed = elapsed_staffed_minutes(
        created,
        end_clock,
        cfg.get("work_days", [0, 1, 2, 3, 4, 5]),
        cfg.get("start_hhmm", "09:00"),
        cfg.get("end_hhmm", "21:00"),
        cfg.get("holidays", []),
    )
    resp_threshold = float(cfg.get("first_response_staffed_minutes", 5))
    esc_threshold = float(cfg.get("escalate_staffed_minutes", 15))
    responded = bool(opp_row["first_human_response_at_utc"])
    paused = bool(opp_row["sla_paused"])
    breached = (not paused) and (staffed_elapsed > resp_threshold) and (not responded)
    escalated = (not paused) and (not responded) and (staffed_elapsed >= esc_threshold)
    return {
        "staffed_minutes_elapsed": staffed_elapsed,
        "first_response_sla_minutes": resp_threshold,
        "escalate_sla_minutes": esc_threshold,
        "responded_by_human": responded,
        "sla_paused": paused,
        "response_sla_breached": breached,
        "escalation_triggered": escalated,
    }
