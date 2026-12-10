import json
import sqlite3
from typing import Any, Optional

from fastapi import HTTPException

from app.db import enqueue_outbox, record_audit
from app.security import AuthPrincipal
from app.utils import ist_period_from_utc, new_uuid, parse_utc, to_ist_date_str, to_utc_iso, utc_now


def request_attribution_change_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    requested_department_code: str,
    requested_owner_user_id: Optional[str],
    requested_conversion_method: str,
    reason: str,
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    attr = conn.execute("SELECT * FROM attribution WHERE booking_id = ?", (booking_id,)).fetchone()
    if not attr:
        raise HTTPException(status_code=404, detail="Attribution record not found for booking")
    if attr["pending_change_json"]:
        raise HTTPException(status_code=409, detail="An attribution change request is already pending approval")

    pending = {
        "requested_department_code": requested_department_code,
        "requested_owner_user_id": requested_owner_user_id,
        "requested_conversion_method": requested_conversion_method,
        "reason": reason,
        "maker_user_id": actor.user_id,
        "maker_role": actor.role,
        "requested_at_utc": to_utc_iso(utc_now()),
    }
    conn.execute(
        "UPDATE attribution SET pending_change_json = ?, updated_at_utc = ? WHERE id = ?",
        (json.dumps(pending), to_utc_iso(utc_now()), attr["id"]),
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="ATTRIBUTION_CHANGE_REQUESTED",
        entity_type="attribution",
        entity_id=attr["id"],
        before={"department_code": attr["department_code"], "owner_user_id": attr["primary_owner_user_id"]},
        after=pending,
        reason=reason,
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM attribution WHERE id = ?", (attr["id"],)).fetchone())


def decide_attribution_change_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    approve: bool,
    decision_notes: str,
    expected_version: Optional[int],
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    if actor.role not in ("FOUNDER", "FINANCE", "SALES_HEAD"):
        raise HTTPException(status_code=403, detail="Only Founder, Finance, or Sales Head can decide attribution changes")

    attr = conn.execute("SELECT * FROM attribution WHERE booking_id = ?", (booking_id,)).fetchone()
    if not attr:
        raise HTTPException(status_code=404, detail="Attribution record not found")
    if expected_version is not None and int(attr["version"]) != int(expected_version):
        raise HTTPException(status_code=409, detail="Optimistic concurrency conflict on attribution record")
    if not attr["pending_change_json"]:
        raise HTTPException(status_code=409, detail="No pending attribution change request exists")

    pending = json.loads(attr["pending_change_json"])
    # Maker-checker separation of duties!
    if pending["maker_user_id"] == actor.user_id and actor.role != "FOUNDER":
        raise HTTPException(status_code=403, detail="Maker cannot self-approve their own attribution change request")

    now_iso = to_utc_iso(utc_now())
    if not approve:
        conn.execute(
            "UPDATE attribution SET pending_change_json = NULL, version = version + 1, updated_at_utc = ? WHERE id = ?",
            (now_iso, attr["id"]),
        )
        record_audit(
            conn,
            actor_user_id=actor.user_id,
            actor_role=actor.role,
            action="ATTRIBUTION_CHANGE_REJECTED",
            entity_type="attribution",
            entity_id=attr["id"],
            before=pending,
            reason=decision_notes,
            correlation_id=correlation_id,
        )
        return dict(conn.execute("SELECT * FROM attribution WHERE id = ?", (attr["id"],)).fetchone())

    new_dept = pending["requested_department_code"]
    new_owner = pending["requested_owner_user_id"]
    new_conv = pending["requested_conversion_method"]

    old_dept = attr["department_code"]
    old_owner = attr["primary_owner_user_id"]

    conn.execute(
        """
        UPDATE attribution
        SET department_code = ?, primary_owner_user_id = ?, conversion_method = ?,
            pending_change_json = NULL, version = version + 1, updated_at_utc = ?
        WHERE id = ? AND version = ?
        """,
        (new_dept, new_owner, new_conv, now_iso, attr["id"], attr["version"]),
    )
    conn.execute(
        "UPDATE bookings SET department_code = ?, version = version + 1 WHERE id = ?",
        (new_dept, booking_id),
    )

    # Reallocate financial facts cleanly via immutable reversing + new adjustment entries
    if old_dept != new_dept or old_owner != new_owner:
        totals = conn.execute(
            """
            SELECT COALESCE(SUM(net_gbv_paise),0) AS gbv,
                   COALESCE(SUM(recognised_revenue_paise),0) AS rev,
                   COALESCE(SUM(c1_paise),0) AS c1,
                   COALESCE(SUM(c2_paise),0) AS c2,
                   COALESCE(MAX(eligible_for_incentive),0) AS elig
            FROM financial_facts WHERE booking_id = ?
            """,
            (booking_id,),
        ).fetchone()
        b = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
        booked_ist = to_ist_date_str(parse_utc(b["booked_at_utc"]))
        period = ist_period_from_utc(parse_utc(b["booked_at_utc"]))
        for sign, d_code, u_id in ((-1, old_dept, old_owner), (1, new_dept, new_owner)):
            conn.execute(
                """
                INSERT INTO financial_facts (
                    id, booking_id, department_code, owner_user_id, fact_type, margin_status,
                    accounting_period, booked_date_ist, travel_date_ist, cash_date_ist,
                    net_gbv_paise, recognised_revenue_paise, direct_cost_paise, gateway_fee_paise,
                    discount_paise, variable_cost_paise, c1_paise, allocated_ad_cost_paise, c2_paise,
                    eligible_for_incentive, is_reversal, created_at_utc
                ) VALUES (?, ?, ?, ?, 'ADJUSTMENT', 'final', ?, ?, ?, NULL, ?, ?, 0, 0, 0, 0, ?, 0, ?, ?, ?, ?)
                """,
                (
                    new_uuid(),
                    booking_id,
                    d_code,
                    u_id,
                    period,
                    booked_ist,
                    b["travel_start_date"],
                    sign * int(totals["gbv"]),
                    sign * int(totals["rev"]),
                    sign * int(totals["c1"]),
                    sign * int(totals["c2"]),
                    int(totals["elig"]),
                    1 if sign < 0 else 0,
                    now_iso,
                ),
            )

    enqueue_outbox(
        conn,
        event_type="attribution.changed",
        aggregate_type="booking",
        aggregate_id=booking_id,
        payload={"booking_id": booking_id, "old_department": old_dept, "new_department": new_dept, "new_owner": new_owner},
        correlation_id=correlation_id,
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="ATTRIBUTION_CHANGE_APPROVED",
        entity_type="attribution",
        entity_id=attr["id"],
        before={"department_code": old_dept, "owner_user_id": old_owner},
        after={"department_code": new_dept, "owner_user_id": new_owner, "conversion_method": new_conv},
        reason=decision_notes,
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM attribution WHERE id = ?", (attr["id"],)).fetchone())
