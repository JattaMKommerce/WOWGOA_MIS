import sqlite3
from typing import Any, Optional

from fastapi import HTTPException

from app.db import enqueue_outbox, record_audit
from app.security import AuthPrincipal
from app.utils import ist_period_from_utc, new_uuid, parse_utc, to_ist_date_str, to_utc_iso, utc_now


def _update_departure_seats(conn: sqlite3.Connection, departure_id: Optional[str], delta_seats: int) -> None:
    if not departure_id or delta_seats == 0:
        return
    dep = conn.execute("SELECT id, sellable_capacity, paid_confirmed_seats FROM departures WHERE id = ?", (departure_id,)).fetchone()
    if not dep:
        return
    new_seats = max(0, int(dep["paid_confirmed_seats"]) + delta_seats)
    new_status = "GUARANTEED" if new_seats >= max(1, int(dep["sellable_capacity"] * 0.5)) else "OPEN"
    conn.execute(
        "UPDATE departures SET paid_confirmed_seats = ?, status = CASE WHEN status = 'COMPLETED' THEN 'COMPLETED' ELSE ? END WHERE id = ?",
        (new_seats, new_status, departure_id),
    )


def _post_cost_delta_fact(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    cash_date_ist: Optional[str] = None,
    direct_cost_delta: int = 0,
    gateway_fee_delta: int = 0,
    discount_delta: int = 0,
    variable_cost_delta: int = 0,
    ad_cost_delta: int = 0,
    margin_status: str = "provisional",
    now_iso: Optional[str] = None,
) -> str:
    now_iso = now_iso or to_utc_iso(utc_now())
    b = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    attr = conn.execute("SELECT * FROM attribution WHERE booking_id = ?", (booking_id,)).fetchone()
    dept = attr["department_code"] if attr else b["department_code"]
    owner = attr["primary_owner_user_id"] if attr else None

    c1_delta = -(direct_cost_delta + gateway_fee_delta + discount_delta + variable_cost_delta)
    c2_delta = c1_delta - ad_cost_delta
    booked_dt = parse_utc(b["booked_at_utc"])
    fact_id = new_uuid()
    eligible = 1 if (b["fulfilment_status"] == "fulfilled" and b["reconciliation_status"] == "matched") else 0

    conn.execute(
        """
        INSERT INTO financial_facts (
            id, booking_id, department_code, owner_user_id, fact_type, margin_status,
            accounting_period, booked_date_ist, travel_date_ist, cash_date_ist,
            net_gbv_paise, recognised_revenue_paise, direct_cost_paise, gateway_fee_paise,
            discount_paise, variable_cost_paise, c1_paise, allocated_ad_cost_paise, c2_paise,
            eligible_for_incentive, is_reversal, created_at_utc
        ) VALUES (?, ?, ?, ?, 'COST_ACTUALIZED', ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        """,
        (
            fact_id,
            booking_id,
            dept,
            owner,
            margin_status,
            ist_period_from_utc(booked_dt),
            to_ist_date_str(booked_dt),
            b["travel_start_date"],
            cash_date_ist,
            direct_cost_delta,
            gateway_fee_delta,
            discount_delta,
            variable_cost_delta,
            c1_delta,
            ad_cost_delta,
            c2_delta,
            eligible,
            now_iso,
        ),
    )
    return fact_id


def ingest_payment_event_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: Optional[str],
    external_booking_id: Optional[str],
    provider: str,
    provider_reference: str,
    amount_paise: int,
    gateway_fee_paise: int,
    currency: str,
    status_val: str,
    cash_date_utc: Optional[str],
    actor: Optional[AuthPrincipal],
    correlation_id: Optional[str],
) -> dict[str, Any]:
    existing = conn.execute(
        "SELECT * FROM payments WHERE provider_reference = ?",
        (provider_reference,),
    ).fetchone()
    if existing:
        return {"duplicate": True, "payment": dict(existing)}

    booking = None
    if booking_id:
        booking = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    elif external_booking_id:
        booking = conn.execute("SELECT * FROM bookings WHERE external_booking_id = ?", (external_booking_id,)).fetchone()
    if not booking:
        raise HTTPException(status_code=404, detail="Booking not found for payment event")

    now_iso = cash_date_utc or to_utc_iso(utc_now())
    cash_dt = parse_utc(now_iso)
    cash_ist = to_ist_date_str(cash_dt)
    period = ist_period_from_utc(cash_dt)

    paid_so_far = int(
        conn.execute(
            "SELECT COALESCE(SUM(amount_paise), 0) FROM payments WHERE booking_id = ? AND status = 'paid'",
            (booking["id"],),
        ).fetchone()[0]
    )

    recon_status = "matched"
    recon_note = None
    if currency.upper() != "INR":
        recon_status = "exception"
        recon_note = f"Currency mismatch: expected INR, got {currency}"
    elif status_val != "paid":
        recon_status = "pending"
    elif booking["fulfilment_status"] == "cancelled":
        recon_status = "exception"
        recon_note = "Late payment received on already cancelled booking"
    elif (paid_so_far + int(amount_paise)) > int(booking["gross_amount_paise"]):
        recon_status = "exception"
        recon_note = (
            f"Overpayment mismatch: total paid {paid_so_far + int(amount_paise)} > gross {booking['gross_amount_paise']}"
        )

    pay_id = new_uuid()
    conn.execute(
        """
        INSERT INTO payments (
            id, booking_id, provider, provider_reference, currency, amount_paise,
            gateway_fee_paise, status, reconciliation_status, reconciliation_note,
            cash_date_utc, reconciled_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            pay_id,
            booking["id"],
            provider,
            provider_reference,
            currency.upper(),
            int(amount_paise),
            int(gateway_fee_paise),
            status_val,
            recon_status,
            recon_note,
            now_iso,
            now_iso if recon_status == "matched" else None,
        ),
    )

    if status_val == "paid":
        new_paid_total = paid_so_far + int(amount_paise)
        new_pay_status = "paid" if new_paid_total >= int(booking["gross_amount_paise"]) else "partial"
        new_fulfilment = booking["fulfilment_status"]
        was_confirmed = booking["fulfilment_status"] in ("confirmed", "fulfilled")
        if recon_status == "matched" and booking["fulfilment_status"] in ("requested", "held") and new_pay_status == "paid":
            new_fulfilment = "confirmed"

        conn.execute(
            """
            UPDATE bookings
            SET payment_status = ?, fulfilment_status = ?, reconciliation_status = ?, version = version + 1
            WHERE id = ?
            """,
            (new_pay_status, new_fulfilment, recon_status, booking["id"]),
        )

        # If split parent paid, confirm & propagate gateway fee proportionally to attributable children!
        if booking["is_split_parent"] and new_fulfilment == "confirmed":
            children = conn.execute("SELECT * FROM bookings WHERE parent_booking_id = ?", (booking["id"],)).fetchall()
            parent_gross = max(1, int(booking["gross_amount_paise"]))
            rem_gw = int(gateway_fee_paise)
            for idx, ch in enumerate(children):
                conn.execute(
                    "UPDATE bookings SET payment_status = 'paid', fulfilment_status = 'confirmed', reconciliation_status = 'matched', version = version + 1 WHERE id = ?",
                    (ch["id"],),
                )
                conn.execute(
                    "UPDATE attribution SET is_locked = 1, locked_at_utc = ?, version = version + 1, updated_at_utc = ? WHERE booking_id = ?",
                    (now_iso, now_iso, ch["id"]),
                )
                _update_departure_seats(conn, ch["departure_id"], int(ch["seat_count"]))
                ch_gw = rem_gw if idx == len(children) - 1 else int(round(int(gateway_fee_paise) * (int(ch["gross_amount_paise"]) / parent_gross)))
                rem_gw -= ch_gw
                if ch_gw > 0:
                    _post_cost_delta_fact(conn, booking_id=ch["id"], cash_date_ist=cash_ist, gateway_fee_delta=ch_gw, now_iso=now_iso)
                else:
                    conn.execute(
                        "UPDATE financial_facts SET cash_date_ist = COALESCE(cash_date_ist, ?) WHERE booking_id = ? AND fact_type = 'BOOKING_CONFIRMED'",
                        (cash_ist, ch["id"]),
                    )
        elif not booking["is_split_parent"]:
            if new_fulfilment == "confirmed" and not was_confirmed:
                conn.execute(
                    "UPDATE attribution SET is_locked = 1, locked_at_utc = ?, version = version + 1, updated_at_utc = ? WHERE booking_id = ?",
                    (now_iso, now_iso, booking["id"]),
                )
                _update_departure_seats(conn, booking["departure_id"], int(booking["seat_count"]))
                enqueue_outbox(
                    conn,
                    event_type="booking.confirmed",
                    aggregate_type="booking",
                    aggregate_id=booking["id"],
                    payload={"booking_id": booking["id"], "department_code": booking["department_code"]},
                    correlation_id=correlation_id,
                )

            if gateway_fee_paise > 0:
                conn.execute(
                    """
                    INSERT INTO supplier_costs (
                        id, booking_id, cost_type, cost_status, cost_version,
                        amount_paise, accounting_period, verified_by_user_id, recorded_at_utc
                    ) VALUES (?, ?, 'GATEWAY_FEE', 'final', 1, ?, ?, ?, ?)
                    """,
                    (
                        new_uuid(),
                        booking["id"],
                        int(gateway_fee_paise),
                        period,
                        actor.user_id if actor else None,
                        now_iso,
                    ),
                )
                _post_cost_delta_fact(
                    conn,
                    booking_id=booking["id"],
                    cash_date_ist=cash_ist,
                    gateway_fee_delta=int(gateway_fee_paise),
                    now_iso=now_iso,
                )
            else:
                conn.execute(
                    "UPDATE financial_facts SET cash_date_ist = COALESCE(cash_date_ist, ?) WHERE booking_id = ? AND fact_type = 'BOOKING_CONFIRMED'",
                    (cash_ist, booking["id"]),
                )

        if recon_status == "matched":
            enqueue_outbox(
                conn,
                event_type="payment.reconciled",
                aggregate_type="payment",
                aggregate_id=pay_id,
                payload={"payment_id": pay_id, "booking_id": booking["id"], "amount_paise": int(amount_paise)},
                correlation_id=correlation_id,
            )

    record_audit(
        conn,
        actor_user_id=actor.user_id if actor else None,
        actor_role=actor.role if actor else "WEBHOOK",
        action="PAYMENT_INGESTED",
        entity_type="payment",
        entity_id=pay_id,
        after={"booking_id": booking["id"], "amount_paise": amount_paise, "reconciliation_status": recon_status},
        correlation_id=correlation_id,
    )
    return {
        "duplicate": False,
        "payment": dict(conn.execute("SELECT * FROM payments WHERE id = ?", (pay_id,)).fetchone()),
    }


def record_supplier_cost_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    invoice_id: Optional[str],
    cost_type: str,
    cost_status: str,
    amount_paise: int,
    accounting_period: str,
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    booking = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    if not booking:
        raise HTTPException(status_code=404, detail="Booking not found")

    now_iso = to_utc_iso(utc_now())
    ct = cost_type.upper()
    cs = cost_status.lower()
    max_ver = int(
        conn.execute(
            "SELECT COALESCE(MAX(cost_version), 0) FROM supplier_costs WHERE booking_id = ? AND cost_type = ?",
            (booking_id, ct),
        ).fetchone()[0]
    )
    prior_row = conn.execute(
        "SELECT amount_paise FROM supplier_costs WHERE booking_id = ? AND cost_type = ? ORDER BY cost_version DESC LIMIT 1",
        (booking_id, ct),
    ).fetchone()
    prior_sum = int(prior_row["amount_paise"]) if prior_row else 0

    cost_id = new_uuid()
    conn.execute(
        """
        INSERT INTO supplier_costs (
            id, booking_id, invoice_id, cost_type, cost_status, cost_version,
            amount_paise, accounting_period, verified_by_user_id, recorded_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            cost_id,
            booking_id,
            invoice_id,
            ct,
            cs,
            max_ver + 1,
            int(amount_paise),
            accounting_period,
            actor.user_id,
            now_iso,
        ),
    )

    if cs == "final":
        conn.execute("UPDATE financial_facts SET margin_status = 'final' WHERE booking_id = ?", (booking_id,))

    # If replacing a provisional cost with final invoice, net against prior provisional sum; else add full amount
    delta = int(amount_paise) - prior_sum if max_ver > 0 else int(amount_paise)

    direct_d = gw_d = disc_d = var_d = 0
    if ct == "FULFILMENT":
        direct_d = delta
    elif ct == "GATEWAY_FEE":
        gw_d = delta
    elif ct == "DISCOUNT":
        disc_d = delta
    elif ct == "VARIABLE_COST":
        var_d = delta
    elif ct == "VENDOR_PAYOUT" and booking["accounting_model"] == "PRINCIPAL":
        direct_d = delta

    if any((direct_d, gw_d, disc_d, var_d)) and not booking["is_split_parent"]:
        _post_cost_delta_fact(
            conn,
            booking_id=booking_id,
            direct_cost_delta=direct_d,
            gateway_fee_delta=gw_d,
            discount_delta=disc_d,
            variable_cost_delta=var_d,
            margin_status=cs,
            now_iso=now_iso,
        )

    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="SUPPLIER_COST_RECORDED",
        entity_type="supplier_cost",
        entity_id=cost_id,
        after={"booking_id": booking_id, "cost_type": ct, "amount_paise": amount_paise, "status": cs},
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM supplier_costs WHERE id = ?", (cost_id,)).fetchone())


def fulfil_booking_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    booking = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    if not booking:
        raise HTTPException(status_code=404, detail="Booking not found")
    if booking["fulfilment_status"] == "cancelled":
        raise HTTPException(status_code=409, detail="Cannot fulfil a cancelled booking")

    now_iso = to_utc_iso(utc_now())
    conn.execute(
        "UPDATE bookings SET fulfilment_status = 'fulfilled', version = version + 1 WHERE id = ?",
        (booking_id,),
    )
    conn.execute(
        "UPDATE attribution SET is_locked = 1, locked_at_utc = COALESCE(locked_at_utc, ?), updated_at_utc = ? WHERE booking_id = ?",
        (now_iso, now_iso, booking_id),
    )

    if booking["reconciliation_status"] == "matched":
        conn.execute(
            "UPDATE financial_facts SET eligible_for_incentive = 1 WHERE booking_id = ? AND is_reversal = 0",
            (booking_id,),
        )

    if booking["account_id"]:
        conn.execute(
            "UPDATE partners SET verified_at_utc = COALESCE(verified_at_utc, ?) WHERE account_id = ?",
            (now_iso, booking["account_id"]),
        )

    enqueue_outbox(
        conn,
        event_type="booking.fulfilled",
        aggregate_type="booking",
        aggregate_id=booking_id,
        payload={"booking_id": booking_id, "department_code": booking["department_code"]},
        correlation_id=correlation_id,
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="BOOKING_FULFILLED",
        entity_type="booking",
        entity_id=booking_id,
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone())


def record_refund_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    payment_id: Optional[str],
    provider_reference: str,
    amount_paise: int,
    reason: str,
    actor: Optional[AuthPrincipal],
    correlation_id: Optional[str],
) -> dict[str, Any]:
    existing = conn.execute("SELECT * FROM refunds WHERE provider_reference = ?", (provider_reference,)).fetchone()
    if existing:
        return {"duplicate": True, "refund": dict(existing)}

    booking = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    if not booking:
        raise HTTPException(status_code=404, detail="Booking not found")

    if not payment_id:
        p = conn.execute("SELECT id FROM payments WHERE booking_id = ? AND status = 'paid' LIMIT 1", (booking_id,)).fetchone()
        if not p:
            raise HTTPException(status_code=409, detail="No paid payment found for booking refund")
        payment_id = p["id"]

    now_iso = to_utc_iso(utc_now())
    now_dt = parse_utc(now_iso)
    refund_id = new_uuid()
    conn.execute(
        """
        INSERT INTO refunds (id, payment_id, booking_id, provider_reference, amount_paise, reason, status, reconciliation_status, refunded_at_utc)
        VALUES (?, ?, ?, ?, ?, ?, 'completed', 'matched', ?)
        """,
        (refund_id, payment_id, booking_id, provider_reference, int(amount_paise), reason, now_iso),
    )

    total_paid = int(
        conn.execute("SELECT COALESCE(SUM(amount_paise), 0) FROM payments WHERE booking_id = ? AND status = 'paid'", (booking_id,)).fetchone()[0]
    )
    total_refunded = int(
        conn.execute("SELECT COALESCE(SUM(amount_paise), 0) FROM refunds WHERE booking_id = ?", (booking_id,)).fetchone()[0]
    )
    new_pay_status = "refunded" if total_refunded >= total_paid else "part-refunded"
    conn.execute("UPDATE bookings SET payment_status = ?, version = version + 1 WHERE id = ?", (new_pay_status, booking_id))

    ratio = min(1.0, int(amount_paise) / max(1, int(booking["gross_amount_paise"])))
    totals = conn.execute(
        """
        SELECT COALESCE(SUM(net_gbv_paise),0) AS gbv,
               COALESCE(SUM(recognised_revenue_paise),0) AS rev,
               COALESCE(SUM(c1_paise),0) AS c1,
               COALESCE(SUM(c2_paise),0) AS c2
        FROM financial_facts WHERE booking_id = ?
        """,
        (booking_id,),
    ).fetchone()
    attr = conn.execute("SELECT * FROM attribution WHERE booking_id = ?", (booking_id,)).fetchone()
    dept = attr["department_code"] if attr else booking["department_code"]
    owner = attr["primary_owner_user_id"] if attr else None

    rev_gbv = -int(round(int(totals["gbv"]) * ratio))
    rev_rec = -int(round(int(totals["rev"]) * ratio))
    rev_c1 = -int(round(int(totals["c1"]) * ratio))
    rev_c2 = -int(round(int(totals["c2"]) * ratio))
    was_eligible = int(
        conn.execute("SELECT COALESCE(MAX(eligible_for_incentive),0) FROM financial_facts WHERE booking_id = ?", (booking_id,)).fetchone()[0]
    )

    conn.execute(
        """
        INSERT INTO financial_facts (
            id, booking_id, department_code, owner_user_id, fact_type, margin_status,
            accounting_period, booked_date_ist, travel_date_ist, cash_date_ist,
            net_gbv_paise, recognised_revenue_paise, direct_cost_paise, gateway_fee_paise,
            discount_paise, variable_cost_paise, c1_paise, allocated_ad_cost_paise, c2_paise,
            eligible_for_incentive, is_reversal, created_at_utc
        ) VALUES (?, ?, ?, ?, 'REFUND_REVERSAL', 'final', ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, 0, ?, ?, 1, ?)
        """,
        (
            new_uuid(),
            booking_id,
            dept,
            owner,
            ist_period_from_utc(now_dt),
            to_ist_date_str(parse_utc(booking["booked_at_utc"])),
            booking["travel_start_date"],
            to_ist_date_str(now_dt),
            rev_gbv,
            rev_rec,
            rev_c1,
            rev_c2,
            was_eligible,
            now_iso,
        ),
    )

    enqueue_outbox(
        conn,
        event_type="refund.completed",
        aggregate_type="refund",
        aggregate_id=refund_id,
        payload={"refund_id": refund_id, "booking_id": booking_id, "amount_paise": int(amount_paise)},
        correlation_id=correlation_id,
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id if actor else None,
        actor_role=actor.role if actor else "WEBHOOK",
        action="REFUND_RECORDED",
        entity_type="refund",
        entity_id=refund_id,
        after={"booking_id": booking_id, "amount_paise": amount_paise, "owner_preserved": owner},
        reason=reason,
        correlation_id=correlation_id,
    )
    return {"duplicate": False, "refund": dict(conn.execute("SELECT * FROM refunds WHERE id = ?", (refund_id,)).fetchone())}


def record_chargeback_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    payment_id: Optional[str],
    provider_reference: str,
    amount_paise: int,
    reason: str,
    actor: Optional[AuthPrincipal],
    correlation_id: Optional[str],
) -> dict[str, Any]:
    existing = conn.execute("SELECT * FROM chargebacks WHERE provider_reference = ?", (provider_reference,)).fetchone()
    if existing:
        return {"duplicate": True, "chargeback": dict(existing)}

    booking = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    if not booking:
        raise HTTPException(status_code=404, detail="Booking not found")
    if not payment_id:
        p = conn.execute("SELECT id FROM payments WHERE booking_id = ? LIMIT 1", (booking_id,)).fetchone()
        if not p:
            raise HTTPException(status_code=409, detail="No payment found for chargeback")
        payment_id = p["id"]

    now_iso = to_utc_iso(utc_now())
    now_dt = parse_utc(now_iso)
    cb_id = new_uuid()
    conn.execute(
        """
        INSERT INTO chargebacks (id, payment_id, booking_id, provider_reference, amount_paise, reason, status, reconciliation_status, opened_at_utc)
        VALUES (?, ?, ?, ?, ?, ?, 'open', 'exception', ?)
        """,
        (cb_id, payment_id, booking_id, provider_reference, int(amount_paise), reason, now_iso),
    )
    conn.execute(
        "UPDATE bookings SET payment_status = 'chargeback', reconciliation_status = 'exception', version = version + 1 WHERE id = ?",
        (booking_id,),
    )
    attr = conn.execute("SELECT * FROM attribution WHERE booking_id = ?", (booking_id,)).fetchone()
    dept = attr["department_code"] if attr else booking["department_code"]
    owner = attr["primary_owner_user_id"] if attr else None
    totals = conn.execute(
        "SELECT COALESCE(SUM(c1_paise),0) AS c1, COALESCE(SUM(c2_paise),0) AS c2, COALESCE(SUM(recognised_revenue_paise),0) AS rev, COALESCE(SUM(net_gbv_paise),0) AS gbv FROM financial_facts WHERE booking_id = ?",
        (booking_id,),
    ).fetchone()
    conn.execute(
        """
        INSERT INTO financial_facts (
            id, booking_id, department_code, owner_user_id, fact_type, margin_status,
            accounting_period, booked_date_ist, travel_date_ist, cash_date_ist,
            net_gbv_paise, recognised_revenue_paise, direct_cost_paise, gateway_fee_paise,
            discount_paise, variable_cost_paise, c1_paise, allocated_ad_cost_paise, c2_paise,
            eligible_for_incentive, is_reversal, created_at_utc
        ) VALUES (?, ?, ?, ?, 'CHARGEBACK_REVERSAL', 'final', ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, 0, ?, 1, 1, ?)
        """,
        (
            new_uuid(),
            booking_id,
            dept,
            owner,
            ist_period_from_utc(now_dt),
            to_ist_date_str(parse_utc(booking["booked_at_utc"])),
            booking["travel_start_date"],
            to_ist_date_str(now_dt),
            -int(totals["gbv"]),
            -int(totals["rev"]),
            -int(totals["c1"]),
            -int(totals["c2"]),
            now_iso,
        ),
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id if actor else None,
        actor_role=actor.role if actor else "WEBHOOK",
        action="CHARGEBACK_RECORDED",
        entity_type="chargeback",
        entity_id=cb_id,
        after={"booking_id": booking_id, "amount_paise": amount_paise},
        reason=reason,
        correlation_id=correlation_id,
    )
    return {"duplicate": False, "chargeback": dict(conn.execute("SELECT * FROM chargebacks WHERE id = ?", (cb_id,)).fetchone())}


def cancel_booking_in_tx(
    conn: sqlite3.Connection,
    *,
    booking_id: str,
    reason: str,
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    booking = conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone()
    if not booking:
        raise HTTPException(status_code=404, detail="Booking not found")
    if booking["fulfilment_status"] == "cancelled":
        raise HTTPException(status_code=409, detail="Booking is already cancelled")

    now_iso = to_utc_iso(utc_now())
    now_dt = parse_utc(now_iso)
    conn.execute(
        "UPDATE bookings SET fulfilment_status = 'cancelled', version = version + 1 WHERE id = ?",
        (booking_id,),
    )
    if booking["fulfilment_status"] in ("confirmed", "fulfilled"):
        _update_departure_seats(conn, booking["departure_id"], -int(booking["seat_count"]))

    attr = conn.execute("SELECT * FROM attribution WHERE booking_id = ?", (booking_id,)).fetchone()
    dept = attr["department_code"] if attr else booking["department_code"]
    owner = attr["primary_owner_user_id"] if attr else None

    totals = conn.execute(
        """
        SELECT COALESCE(SUM(net_gbv_paise),0) AS gbv,
               COALESCE(SUM(recognised_revenue_paise),0) AS rev,
               COALESCE(SUM(c1_paise),0) AS c1,
               COALESCE(SUM(c2_paise),0) AS c2,
               COALESCE(MAX(eligible_for_incentive),0) AS was_eligible
        FROM financial_facts WHERE booking_id = ?
        """,
        (booking_id,),
    ).fetchone()

    if int(totals["gbv"]) != 0 or int(totals["c1"]) != 0 or int(totals["c2"]) != 0:
        conn.execute(
            """
            INSERT INTO financial_facts (
                id, booking_id, department_code, owner_user_id, fact_type, margin_status,
                accounting_period, booked_date_ist, travel_date_ist, cash_date_ist,
                net_gbv_paise, recognised_revenue_paise, direct_cost_paise, gateway_fee_paise,
                discount_paise, variable_cost_paise, c1_paise, allocated_ad_cost_paise, c2_paise,
                eligible_for_incentive, is_reversal, created_at_utc
            ) VALUES (?, ?, ?, ?, 'CANCELLATION_REVERSAL', 'final', ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, 0, ?, ?, 1, ?)
            """,
            (
                new_uuid(),
                booking_id,
                dept,
                owner,
                ist_period_from_utc(now_dt),
                to_ist_date_str(parse_utc(booking["booked_at_utc"])),
                booking["travel_start_date"],
                to_ist_date_str(now_dt),
                -int(totals["gbv"]),
                -int(totals["rev"]),
                -int(totals["c1"]),
                -int(totals["c2"]),
                int(totals["was_eligible"]),
                now_iso,
            ),
        )

    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="BOOKING_CANCELLED_REVERSAL",
        entity_type="booking",
        entity_id=booking_id,
        after={"fulfilment_status": "cancelled", "owner_preserved": owner, "reversed_c1_paise": -int(totals["c1"])},
        reason=reason,
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone())
