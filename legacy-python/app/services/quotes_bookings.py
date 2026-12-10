import json
import sqlite3
from typing import Any, Optional

from fastapi import HTTPException

from app.config import MAX_DISCOUNT_PCT_EXEC, MIN_MARGIN_BPS_NO_APPROVAL
from app.db import enqueue_outbox, record_audit
from app.security import AuthPrincipal
from app.services.ingestion_routing import classify_lead_division
from app.utils import ist_period_from_utc, new_uuid, parse_utc, to_ist_date_str, to_utc_iso, utc_now


def create_quote_version_in_tx(
    conn: sqlite3.Connection,
    *,
    opportunity_id: str,
    quote_id: Optional[str],
    availability_status: str,
    items: list[dict[str, Any]],
    discount_paise: int,
    payment_mode: str,
    cancellation_terms: str,
    valid_until_utc: str,
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    opp = conn.execute("SELECT * FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
    if not opp:
        raise HTTPException(status_code=404, detail="Opportunity not found")
    if not items:
        raise HTTPException(status_code=422, detail="Quote must include at least one item")

    subtotal_paise = 0
    tax_paise = 0
    estimated_cost_paise = 0
    for it in items:
        qty = int(it["quantity"])
        unit_rate = int(it["unit_rate_paise"])
        item_tax = int(it.get("tax_paise", 0))
        vendor_cost = int(it.get("vendor_cost_paise", 0))
        line_ex = qty * unit_rate
        subtotal_paise += line_ex
        tax_paise += item_tax
        estimated_cost_paise += qty * vendor_cost

    net_ex_tax = max(0, subtotal_paise - int(discount_paise))
    total_paise = net_ex_tax + tax_paise
    margin_paise = net_ex_tax - estimated_cost_paise
    margin_bps = int(round((margin_paise / net_ex_tax) * 10000)) if net_ex_tax > 0 else 0
    discount_pct = (int(discount_paise) / subtotal_paise * 100.0) if subtotal_paise > 0 else 0.0

    reasons: list[str] = []
    if margin_bps < MIN_MARGIN_BPS_NO_APPROVAL:
        reasons.append(f"Below-margin pricing ({margin_bps / 100:.2f}% < 10.00%)")
    if discount_pct > MAX_DISCOUNT_PCT_EXEC:
        reasons.append(f"Discount outside authority ({discount_pct:.2f}% > {MAX_DISCOUNT_PCT_EXEC:.2f}%)")
    if payment_mode.upper() == "CREDIT":
        reasons.append("Credit payment terms requested")

    requires_approval = 1 if reasons else 0
    approval_reason = "; ".join(reasons) if reasons else None
    now_iso = to_utc_iso(utc_now())

    if quote_id:
        q = conn.execute("SELECT * FROM quotes WHERE id = ? AND opportunity_id = ?", (quote_id, opportunity_id)).fetchone()
        if not q:
            raise HTTPException(status_code=404, detail="Quote not found for opportunity")
        if q["status"] == "ACCEPTED":
            raise HTTPException(status_code=409, detail="Cannot revise an already accepted quote")
        new_ver = int(q["current_version"]) + 1
        new_status = "APPROVAL_REQUIRED" if requires_approval else "SENT"
        conn.execute(
            "UPDATE quotes SET current_version = ?, status = ?, version = version + 1 WHERE id = ?",
            (new_ver, new_status, quote_id),
        )
    else:
        quote_id = new_uuid()
        new_ver = 1
        new_status = "APPROVAL_REQUIRED" if requires_approval else "SENT"
        quote_num = f"WG-Q-{utc_now().strftime('%Y%m%d')}-{quote_id[:6].upper()}"
        conn.execute(
            """
            INSERT INTO quotes (id, opportunity_id, quote_number, current_version, status, version, created_by_user_id, created_at_utc)
            VALUES (?, ?, ?, 1, ?, 1, ?, ?)
            """,
            (quote_id, opportunity_id, quote_num, new_status, actor.user_id, now_iso),
        )

    qv_id = new_uuid()
    conn.execute(
        """
        INSERT INTO quote_versions (
            id, quote_id, version_number, availability_status, currency,
            subtotal_paise, discount_paise, tax_paise, total_paise, estimated_cost_paise,
            margin_bps, payment_mode, requires_approval, approval_reason,
            cancellation_terms, valid_until_utc, is_immutable, created_at_utc
        ) VALUES (?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        """,
        (
            qv_id,
            quote_id,
            new_ver,
            availability_status,
            subtotal_paise,
            int(discount_paise),
            tax_paise,
            total_paise,
            estimated_cost_paise,
            margin_bps,
            payment_mode.upper(),
            requires_approval,
            approval_reason,
            cancellation_terms,
            valid_until_utc,
            now_iso,
        ),
    )

    for it in items:
        qty = int(it["quantity"])
        unit_rate = int(it["unit_rate_paise"])
        item_tax = int(it.get("tax_paise", 0))
        vendor_cost = int(it.get("vendor_cost_paise", 0))
        conn.execute(
            """
            INSERT INTO quote_items (
                id, quote_version_id, product_code, product_name, vendor_code,
                accounting_model, quantity, unit_rate_paise, tax_paise, line_total_paise, vendor_cost_paise
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                new_uuid(),
                qv_id,
                it["product_code"],
                it["product_name"],
                it.get("vendor_code"),
                it.get("accounting_model", "AGENCY").upper(),
                qty,
                unit_rate,
                item_tax,
                (qty * unit_rate) + item_tax,
                vendor_cost * qty,
            ),
        )

    if opp["stage"] in ("NEW", "ASSIGNED", "CONTACTED", "QUALIFIED"):
        conn.execute(
            "UPDATE opportunities SET stage = 'QUOTED', estimated_value_paise = ?, version = version + 1, updated_at_utc = ? WHERE id = ?",
            (net_ex_tax, now_iso, opportunity_id),
        )
        conn.execute(
            "INSERT INTO stage_history (id, opportunity_id, from_stage, to_stage, reason, actor_user_id, changed_at_utc) VALUES (?, ?, ?, 'QUOTED', 'Quote version created', ?, ?)",
            (new_uuid(), opportunity_id, opp["stage"], actor.user_id, now_iso),
        )

    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="QUOTE_VERSION_CREATED",
        entity_type="quote",
        entity_id=quote_id,
        after={"version": new_ver, "total_paise": total_paise, "requires_approval": bool(requires_approval)},
        correlation_id=correlation_id,
    )
    q_row = dict(conn.execute("SELECT * FROM quotes WHERE id = ?", (quote_id,)).fetchone())
    qv_row = dict(conn.execute("SELECT * FROM quote_versions WHERE id = ?", (qv_id,)).fetchone())
    q_row["latest_version"] = qv_row
    return q_row


def approve_quote_in_tx(
    conn: sqlite3.Connection,
    *,
    quote_id: str,
    version_number: Optional[int],
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    if actor.role not in ("FOUNDER", "SALES_HEAD"):
        raise HTTPException(status_code=403, detail="Only Sales Head or Founder can approve restricted quotes")

    q = conn.execute("SELECT * FROM quotes WHERE id = ?", (quote_id,)).fetchone()
    if not q:
        raise HTTPException(status_code=404, detail="Quote not found")
    ver = version_number or q["current_version"]
    qv = conn.execute(
        "SELECT * FROM quote_versions WHERE quote_id = ? AND version_number = ?",
        (quote_id, ver),
    ).fetchone()
    if not qv:
        raise HTTPException(status_code=404, detail="Quote version not found")

    now_iso = to_utc_iso(utc_now())
    conn.execute(
        "UPDATE quote_versions SET approved_by_user_id = ?, approved_at_utc = ? WHERE id = ?",
        (actor.user_id, now_iso, qv["id"]),
    )
    conn.execute(
        "UPDATE quotes SET status = 'APPROVED', version = version + 1 WHERE id = ?",
        (quote_id,),
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="QUOTE_APPROVED",
        entity_type="quote_version",
        entity_id=qv["id"],
        after={"quote_id": quote_id, "version_number": ver},
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM quotes WHERE id = ?", (quote_id,)).fetchone())


def _create_single_booking_and_fact(
    conn: sqlite3.Connection,
    *,
    external_booking_id: str,
    parent_booking_id: Optional[str],
    is_split_parent: bool,
    opportunity_id: Optional[str],
    customer_id: str,
    account_id: Optional[str],
    quote_version_id: Optional[str],
    departure_id: Optional[str],
    department_code: str,
    owner_user_id: Optional[str],
    acquisition_source: str,
    conversion_method: str,
    city: str,
    product_code: str,
    accounting_model: str,
    gross_amount_paise: int,
    tax_amount_paise: int,
    ex_tax_gbv_paise: int,
    recognised_revenue_paise: int,
    direct_cost_paise: int,
    gateway_fee_paise: int,
    discount_paise: int,
    variable_cost_paise: int,
    allocated_ad_cost_paise: int,
    travel_start_date: str,
    travel_end_date: str,
    seat_count: int,
    booked_at_iso: str,
    items: list[dict[str, Any]],
) -> dict[str, Any]:
    booking_id = new_uuid()
    payment_link = None if is_split_parent else f"https://pay.wowgoa.in/hosted/{external_booking_id}"
    conn.execute(
        """
        INSERT INTO bookings (
            id, external_booking_id, parent_booking_id, is_split_parent,
            opportunity_id, customer_id, account_id, quote_version_id, departure_id,
            department_code, city, product_code, accounting_model,
            fulfilment_status, payment_status, reconciliation_status, currency,
            gross_amount_paise, tax_amount_paise, ex_tax_gbv_paise,
            booked_at_utc, travel_start_date, travel_end_date, seat_count,
            payment_link_url, version, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', 'unpaid', 'pending', 'INR', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        """,
        (
            booking_id,
            external_booking_id,
            parent_booking_id,
            1 if is_split_parent else 0,
            opportunity_id,
            customer_id,
            account_id,
            quote_version_id,
            departure_id,
            department_code,
            city,
            product_code,
            accounting_model,
            gross_amount_paise,
            tax_amount_paise,
            ex_tax_gbv_paise,
            booked_at_iso,
            travel_start_date,
            travel_end_date,
            seat_count,
            payment_link,
            booked_at_iso,
        ),
    )

    for it in items:
        conn.execute(
            """
            INSERT INTO booking_items (
                id, booking_id, product_code, description, division_hint, accounting_model,
                quantity, ex_tax_amount_paise, tax_amount_paise, recognised_revenue_paise
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                new_uuid(),
                booking_id,
                it["product_code"],
                it.get("description", it["product_code"]),
                it.get("division_hint", department_code),
                it.get("accounting_model", accounting_model),
                int(it.get("quantity", 1)),
                int(it["ex_tax_amount_paise"]),
                int(it.get("tax_amount_paise", 0)),
                int(it.get("recognised_revenue_paise", recognised_revenue_paise)),
            ),
        )

    # Split parent MUST NOT own attribution or financial_facts (never count parent + children!)
    if not is_split_parent:
        conn.execute(
            """
            INSERT INTO attribution (
                id, booking_id, department_code, primary_owner_user_id, assisting_team_json,
                acquisition_source, conversion_method, rule_version, is_locked, version, updated_at_utc
            ) VALUES (?, ?, ?, ?, '[]', ?, ?, 'v1.0', 0, 1, ?)
            """,
            (
                new_uuid(),
                booking_id,
                department_code,
                owner_user_id,
                acquisition_source,
                conversion_method,
                booked_at_iso,
            ),
        )

        booked_dt = parse_utc(booked_at_iso)
        c1 = recognised_revenue_paise - direct_cost_paise - gateway_fee_paise - discount_paise - variable_cost_paise
        c2 = c1 - allocated_ad_cost_paise
        conn.execute(
            """
            INSERT INTO financial_facts (
                id, booking_id, department_code, owner_user_id, fact_type, margin_status,
                accounting_period, booked_date_ist, travel_date_ist, cash_date_ist,
                net_gbv_paise, recognised_revenue_paise, direct_cost_paise, gateway_fee_paise,
                discount_paise, variable_cost_paise, c1_paise, allocated_ad_cost_paise, c2_paise,
                eligible_for_incentive, is_reversal, created_at_utc
            ) VALUES (?, ?, ?, ?, 'BOOKING_CONFIRMED', 'provisional', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
            """,
            (
                new_uuid(),
                booking_id,
                department_code,
                owner_user_id,
                ist_period_from_utc(booked_dt),
                to_ist_date_str(booked_dt),
                travel_start_date,
                ex_tax_gbv_paise,
                recognised_revenue_paise,
                direct_cost_paise,
                gateway_fee_paise,
                discount_paise,
                variable_cost_paise,
                c1,
                allocated_ad_cost_paise,
                c2,
                booked_at_iso,
            ),
        )

    return dict(conn.execute("SELECT * FROM bookings WHERE id = ?", (booking_id,)).fetchone())


def accept_quote_and_create_booking_in_tx(
    conn: sqlite3.Connection,
    *,
    quote_id: str,
    version_number: Optional[int],
    external_booking_id: Optional[str],
    split_children: Optional[list[dict[str, Any]]],
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    q = conn.execute("SELECT * FROM quotes WHERE id = ?", (quote_id,)).fetchone()
    if not q:
        raise HTTPException(status_code=404, detail="Quote not found")
    ver = version_number or q["current_version"]
    qv = conn.execute(
        "SELECT * FROM quote_versions WHERE quote_id = ? AND version_number = ?",
        (quote_id, ver),
    ).fetchone()
    if not qv:
        raise HTTPException(status_code=404, detail="Quote version not found")
    if qv["requires_approval"] and not qv["approved_by_user_id"]:
        raise HTTPException(status_code=409, detail="Quote version requires management approval before acceptance")
    if qv["availability_status"] != "CONFIRMED_AVAILABILITY":
        raise HTTPException(status_code=409, detail="Cannot create portal booking from ESTIMATE; confirm inventory availability first")

    now_dt = utc_now()
    now_iso = to_utc_iso(now_dt)
    if parse_utc(qv["valid_until_utc"]) < now_dt:
        raise HTTPException(status_code=409, detail="Quote version has expired")

    opp = conn.execute("SELECT * FROM opportunities WHERE id = ?", (q["opportunity_id"],)).fetchone()
    items = [dict(r) for r in conn.execute("SELECT * FROM quote_items WHERE quote_version_id = ?", (qv["id"],)).fetchall()]
    grp = conn.execute("SELECT * FROM group_opportunities WHERE opportunity_id = ?", (opp["id"],)).fetchone()
    departure_id = grp["departure_id"] if grp else None

    conn.execute(
        "UPDATE quotes SET status = 'ACCEPTED', accepted_version_id = ?, version = version + 1 WHERE id = ?",
        (qv["id"], quote_id),
    )

    ext_id = external_booking_id or f"WG-BK-{now_dt.strftime('%Y%m%d')}-{new_uuid()[:6].upper()}"
    dept_code, conv_method, _, _ = classify_lead_division(
        conn,
        product_category=opp["product_category"],
        source_channel=opp["source_channel"],
        account_id=opp["account_id"],
        departure_id=departure_id,
        is_tribe=(opp["product_category"] == "TRIBE" or bool(departure_id)),
        is_group=(opp["product_category"] in ("MICE", "CORPORATE")),
        self_service=(opp["department_code"] == "ONLINE"),
    )
    if opp["department_code"] in ("ONLINE", "ASSISTED", "B2B", "GROUPS_MICE_TRIBE"):
        dept_code = opp["department_code"]

    created_bookings: list[dict[str, Any]] = []
    if split_children:
        # Mixed order: create non-counted parent + separate attributable child bookings!
        parent = _create_single_booking_and_fact(
            conn,
            external_booking_id=ext_id,
            parent_booking_id=None,
            is_split_parent=True,
            opportunity_id=opp["id"],
            customer_id=opp["customer_id"],
            account_id=opp["account_id"],
            quote_version_id=qv["id"],
            departure_id=departure_id,
            department_code=dept_code,
            owner_user_id=opp["owner_user_id"],
            acquisition_source=opp["acquisition_source"],
            conversion_method=conv_method,
            city=opp["city"],
            product_code=opp["product_code"],
            accounting_model="AGENCY",
            gross_amount_paise=int(qv["total_paise"]),
            tax_amount_paise=int(qv["tax_paise"]),
            ex_tax_gbv_paise=int(qv["subtotal_paise"]) - int(qv["discount_paise"]),
            recognised_revenue_paise=0,
            direct_cost_paise=0,
            gateway_fee_paise=0,
            discount_paise=0,
            variable_cost_paise=0,
            allocated_ad_cost_paise=0,
            travel_start_date=opp["travel_start_date"],
            travel_end_date=opp["travel_end_date"],
            seat_count=int(opp["pax_count"]),
            booked_at_iso=now_iso,
            items=[],
        )
        created_bookings.append(parent)
        for idx, ch in enumerate(split_children, start=1):
            ch_ex = int(ch["ex_tax_gbv_paise"])
            ch_tax = int(ch.get("tax_amount_paise", 0))
            ch_model = ch.get("accounting_model", "AGENCY").upper()
            ch_vendor = int(ch.get("vendor_cost_paise", 0))
            ch_rec_rev = (ch_ex - ch_vendor) if ch_model == "AGENCY" else ch_ex
            ch_direct = 0 if ch_model == "AGENCY" else ch_vendor
            child = _create_single_booking_and_fact(
                conn,
                external_booking_id=f"{ext_id}-C{idx}",
                parent_booking_id=parent["id"],
                is_split_parent=False,
                opportunity_id=opp["id"],
                customer_id=opp["customer_id"],
                account_id=opp["account_id"],
                quote_version_id=qv["id"],
                departure_id=ch.get("departure_id") or (departure_id if ch.get("product_category") == "TRIBE" else None),
                department_code=ch["department_code"],
                owner_user_id=ch.get("owner_user_id") or opp["owner_user_id"],
                acquisition_source=opp["acquisition_source"],
                conversion_method=ch.get("conversion_method", conv_method),
                city=ch.get("city", opp["city"]),
                product_code=ch["product_code"],
                accounting_model=ch_model,
                gross_amount_paise=ch_ex + ch_tax,
                tax_amount_paise=ch_tax,
                ex_tax_gbv_paise=ch_ex,
                recognised_revenue_paise=ch_rec_rev,
                direct_cost_paise=ch_direct,
                gateway_fee_paise=int(ch.get("gateway_fee_paise", 0)),
                discount_paise=int(ch.get("discount_paise", 0)),
                variable_cost_paise=int(ch.get("variable_cost_paise", 0)),
                allocated_ad_cost_paise=int(ch.get("allocated_ad_cost_paise", 0)),
                travel_start_date=opp["travel_start_date"],
                travel_end_date=opp["travel_end_date"],
                seat_count=int(ch.get("seat_count", opp["pax_count"])),
                booked_at_iso=now_iso,
                items=[{
                    "product_code": ch["product_code"],
                    "description": ch.get("description", ch["product_code"]),
                    "division_hint": ch["department_code"],
                    "accounting_model": ch_model,
                    "quantity": int(ch.get("quantity", 1)),
                    "ex_tax_amount_paise": ch_ex,
                    "tax_amount_paise": ch_tax,
                    "recognised_revenue_paise": ch_rec_rev,
                }],
            )
            created_bookings.append(child)
    else:
        ex_tax_gbv = max(0, int(qv["subtotal_paise"]) - int(qv["discount_paise"]))
        primary_model = items[0]["accounting_model"] if items else "AGENCY"
        vendor_total = int(qv["estimated_cost_paise"])
        rec_rev = (ex_tax_gbv - vendor_total) if primary_model == "AGENCY" else ex_tax_gbv
        direct_cost = 0 if primary_model == "AGENCY" else vendor_total
        bk_items = [
            {
                "product_code": it["product_code"],
                "description": it["product_name"],
                "division_hint": dept_code,
                "accounting_model": it["accounting_model"],
                "quantity": it["quantity"],
                "ex_tax_amount_paise": it["quantity"] * it["unit_rate_paise"],
                "tax_amount_paise": it["tax_paise"],
                "recognised_revenue_paise": (
                    (it["quantity"] * it["unit_rate_paise"] - it["vendor_cost_paise"])
                    if it["accounting_model"] == "AGENCY"
                    else (it["quantity"] * it["unit_rate_paise"])
                ),
            }
            for it in items
        ]
        booking = _create_single_booking_and_fact(
            conn,
            external_booking_id=ext_id,
            parent_booking_id=None,
            is_split_parent=False,
            opportunity_id=opp["id"],
            customer_id=opp["customer_id"],
            account_id=opp["account_id"],
            quote_version_id=qv["id"],
            departure_id=departure_id,
            department_code=dept_code,
            owner_user_id=opp["owner_user_id"],
            acquisition_source=opp["acquisition_source"],
            conversion_method=conv_method,
            city=opp["city"],
            product_code=opp["product_code"],
            accounting_model=primary_model,
            gross_amount_paise=int(qv["total_paise"]),
            tax_amount_paise=int(qv["tax_paise"]),
            ex_tax_gbv_paise=ex_tax_gbv,
            recognised_revenue_paise=rec_rev,
            direct_cost_paise=direct_cost,
            gateway_fee_paise=0,
            discount_paise=0,
            variable_cost_paise=0,
            allocated_ad_cost_paise=0,
            travel_start_date=opp["travel_start_date"],
            travel_end_date=opp["travel_end_date"],
            seat_count=int(opp["pax_count"]),
            booked_at_iso=now_iso,
            items=bk_items,
        )
        created_bookings.append(booking)

    # Mark opportunity WON once (multiple bookings on same opportunity never re-win it)
    if opp["stage"] != "WON":
        conn.execute(
            "UPDATE opportunities SET stage = 'WON', version = version + 1, updated_at_utc = ? WHERE id = ?",
            (now_iso, opp["id"]),
        )
        conn.execute(
            "INSERT INTO stage_history (id, opportunity_id, from_stage, to_stage, reason, actor_user_id, changed_at_utc) VALUES (?, ?, ?, 'WON', 'Quote accepted and booking created', ?, ?)",
            (new_uuid(), opp["id"], opp["stage"], actor.user_id, now_iso),
        )

    enqueue_outbox(
        conn,
        event_type="quote.accepted",
        aggregate_type="quote",
        aggregate_id=quote_id,
        payload={"quote_id": quote_id, "quote_version_id": qv["id"], "booking_ids": [b["id"] for b in created_bookings]},
        correlation_id=correlation_id,
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="QUOTE_ACCEPTED",
        entity_type="quote",
        entity_id=quote_id,
        after={"quote_version_id": qv["id"], "bookings": [b["external_booking_id"] for b in created_bookings]},
        correlation_id=correlation_id,
    )
    return {
        "quote_id": quote_id,
        "quote_version_id": qv["id"],
        "bookings": created_bookings,
    }
