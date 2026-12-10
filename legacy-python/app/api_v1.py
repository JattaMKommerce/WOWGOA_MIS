import csv
import io
import json
from typing import Any, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse, Response

from app.db import (
    check_idempotency,
    db,
    record_audit,
    save_idempotency,
)
from app.schemas import (
    AcceptQuoteRequest,
    ActivityCreateRequest,
    AdSpendImportRequest,
    AgencyCreateRequest,
    ApproveQuoteRequest,
    AssignLeadRequest,
    AttributionChangeRequest,
    AttributionDecisionRequest,
    CancelBookingRequest,
    ChargebackRecordRequest,
    CloseScorecardRequest,
    CreateQuoteRequest,
    DepartureCreateRequest,
    IncentiveActionRequest,
    LeadCreateRequest,
    LoginRequest,
    OutboxDispatchRequest,
    PaymentRecordRequest,
    RefundRecordRequest,
    ResolveExceptionRequest,
    SupplierCostRequest,
    TargetUpsertRequest,
    TaskCreateRequest,
    TransitionLeadRequest,
)
from app.security import (
    AuthPrincipal,
    assert_can_export,
    assert_division_access,
    create_access_token,
    get_current_principal,
    require_roles,
    sanitize_pii_for_role,
    scope_bookings_sql,
    scope_opportunities_sql,
    verify_password,
)
from app.services.attribution_service import (
    decide_attribution_change_in_tx,
    request_attribution_change_in_tx,
)
from app.services.dashboards_kpis import (
    advance_incentive_in_tx,
    close_month_scorecard_in_tx,
    query_dashboard,
    upsert_target_in_tx,
)
from app.services.finance_reconciliation import (
    cancel_booking_in_tx,
    fulfil_booking_in_tx,
    ingest_payment_event_in_tx,
    record_chargeback_in_tx,
    record_refund_in_tx,
    record_supplier_cost_in_tx,
)
from app.services.ingestion_routing import (
    assign_opportunity_in_tx,
    create_or_ingest_lead,
    evaluate_sla_status,
    log_opportunity_activity_in_tx,
    transition_opportunity_stage_in_tx,
)
from app.services.quotes_bookings import (
    accept_quote_and_create_booking_in_tx,
    approve_quote_in_tx,
    create_quote_version_in_tx,
)
from app.services.workers_automation import (
    dispatch_outbox_in_tx,
    process_webhook_inbox_in_tx,
    receive_webhook_in_tx,
    replay_dead_letter_outbox_in_tx,
    run_p1_automation_sweep_in_tx,
)
from app.utils import new_uuid, normalize_email, normalize_phone_e164, to_utc_iso, utc_now

router = APIRouter(prefix="/api/v1/mis", tags=["WOWGOA Sales MIS v1"])


def _corr_id(request: Request) -> str:
    return getattr(request.state, "correlation_id", new_uuid())


# ---------------------------------------------------------------------------
# Auth & Role Directory
# ---------------------------------------------------------------------------
@router.post("/auth/login")
def login(body: LoginRequest):
    with db.read_conn() as conn:
        row = conn.execute(
            """
            SELECT u.*, d.code AS department_code, d.name AS department_name
            FROM users u
            JOIN departments d ON d.id = u.department_id
            WHERE LOWER(u.email) = LOWER(?) AND u.active = 1
            """,
            (body.email.strip(),),
        ).fetchone()
    if not row or not verify_password(body.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid email or password")
    user_dict = dict(row)
    token = create_access_token(user_dict)
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user_dict["id"],
            "email": user_dict["email"],
            "full_name": user_dict["full_name"],
            "role": user_dict["role"],
            "department_code": user_dict["department_code"],
            "department_name": user_dict["department_name"],
        },
    }


@router.get("/auth/me")
def me(principal: AuthPrincipal = Depends(get_current_principal)):
    return {
        "user_id": principal.user_id,
        "email": principal.email,
        "full_name": principal.full_name,
        "role": principal.role,
        "department_code": principal.department_code,
    }


@router.get("/auth/users")
def list_users_for_ui(principal: AuthPrincipal = Depends(get_current_principal)):
    with db.read_conn() as conn:
        rows = conn.execute(
            """
            SELECT u.id, u.email, u.full_name, u.role, d.code AS department_code, u.shift_code, u.active
            FROM users u
            JOIN departments d ON d.id = u.department_id
            ORDER BY d.code, u.role, u.full_name
            """
        ).fetchall()
    return {"users": [dict(r) for r in rows]}


# ---------------------------------------------------------------------------
# Lead Ingestion, Work Queues, Assignment, SLA & Pipeline (Sections 02, 03, 07)
# ---------------------------------------------------------------------------
@router.post("/leads", status_code=201)
def create_lead(
    body: LeadCreateRequest,
    request: Request,
    idempotency_key: Optional[str] = Header(default=None, alias="Idempotency-Key"),
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE", "MARKETING", "IT", "AI")),
):
    corr = _corr_id(request)
    route_key = "POST /api/v1/mis/leads"
    with db.transaction() as conn:
        cached = check_idempotency(conn, idempotency_key, route_key)
        if cached:
            return JSONResponse(status_code=cached[0], content=cached[1])

        ext_id = body.external_event_id or new_uuid()
        res = create_or_ingest_lead(
            conn,
            payload=body.model_dump(),
            provider=body.provider,
            external_event_id=ext_id,
            actor_user_id=principal.user_id,
            actor_role=principal.role,
            correlation_id=corr,
            auto_assign=body.auto_assign,
        )
        save_idempotency(conn, idempotency_key, route_key, 201, res)
    return res


@router.get("/leads")
def list_leads(
    department: Optional[str] = None,
    stage: Optional[str] = None,
    owner_user_id: Optional[str] = None,
    review_only: bool = False,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    principal: AuthPrincipal = Depends(get_current_principal),
):
    scope_sql, params = scope_opportunities_sql(principal, "o")
    where_parts = [scope_sql]
    if department:
        if principal.role in ("SALES_HEAD", "EXECUTIVE") and department != principal.department_code:
            raise HTTPException(status_code=403, detail="Cross-division lead query denied")
        where_parts.append("o.department_code = ?")
        params.append(department)
    if stage:
        where_parts.append("o.stage = ?")
        params.append(stage)
    if owner_user_id:
        where_parts.append("o.owner_user_id = ?")
        params.append(owner_user_id)
    if review_only:
        where_parts.append("o.is_review_queue = 1")

    where_sql = " AND ".join(where_parts)
    with db.read_conn() as conn:
        total = conn.execute(
            f"SELECT COUNT(1) FROM opportunities o WHERE {where_sql}",
            params,
        ).fetchone()[0]
        rows = conn.execute(
            f"""
            SELECT o.*, c.full_name AS customer_name, c.primary_phone_e164, c.primary_email,
                   u.full_name AS owner_name, acc.name AS account_name
            FROM opportunities o
            JOIN customers c ON c.id = o.customer_id
            LEFT JOIN users u ON u.id = o.owner_user_id
            LEFT JOIN accounts acc ON acc.id = o.account_id
            WHERE {where_sql}
            ORDER BY o.updated_at_utc DESC
            LIMIT ? OFFSET ?
            """,
            (*params, limit, offset),
        ).fetchall()
        items = []
        for r in rows:
            d = sanitize_pii_for_role(dict(r), principal.role)
            d["sla"] = evaluate_sla_status(conn, r)
            items.append(d)
    return {"total": int(total), "limit": limit, "offset": offset, "items": items}


@router.get("/leads/{opportunity_id}")
def get_lead_detail(opportunity_id: str, principal: AuthPrincipal = Depends(get_current_principal)):
    scope_sql, params = scope_opportunities_sql(principal, "o")
    with db.read_conn() as conn:
        row = conn.execute(
            f"""
            SELECT o.*, c.full_name AS customer_name, c.primary_phone_e164, c.primary_email, c.is_ambiguous_flag,
                   u.full_name AS owner_name, acc.name AS account_name
            FROM opportunities o
            JOIN customers c ON c.id = o.customer_id
            LEFT JOIN users u ON u.id = o.owner_user_id
            LEFT JOIN accounts acc ON acc.id = o.account_id
            WHERE o.id = ? AND {scope_sql}
            """,
            (opportunity_id, *params),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Opportunity not found or access denied")

        activities = [dict(r) for r in conn.execute("SELECT * FROM activities WHERE opportunity_id = ? ORDER BY occurred_at_utc DESC", (opportunity_id,)).fetchall()]
        stage_hist = [dict(r) for r in conn.execute("SELECT * FROM stage_history WHERE opportunity_id = ? ORDER BY changed_at_utc ASC", (opportunity_id,)).fetchall()]
        assignments = [dict(r) for r in conn.execute("SELECT * FROM lead_assignments WHERE opportunity_id = ? ORDER BY assigned_at_utc DESC", (opportunity_id,)).fetchall()]
        tasks = [dict(r) for r in conn.execute("SELECT * FROM tasks WHERE opportunity_id = ? ORDER BY due_at_utc ASC", (opportunity_id,)).fetchall()]
        quotes = [dict(r) for r in conn.execute("SELECT * FROM quotes WHERE opportunity_id = ? ORDER BY created_at_utc DESC", (opportunity_id,)).fetchall()]
        for q in quotes:
            q["versions"] = [dict(v) for v in conn.execute("SELECT * FROM quote_versions WHERE quote_id = ? ORDER BY version_number DESC", (q["id"],)).fetchall()]
            for qv in q["versions"]:
                qv["items"] = [dict(i) for i in conn.execute("SELECT * FROM quote_items WHERE quote_version_id = ?", (qv["id"],)).fetchall()]
        sla = evaluate_sla_status(conn, row)
    data = sanitize_pii_for_role(dict(row), principal.role)
    data.update({
        "sla": sla,
        "activities": activities,
        "stage_history": stage_hist,
        "assignments": assignments,
        "tasks": tasks,
        "quotes": quotes,
    })
    return data


@router.post("/leads/{opportunity_id}/assign")
def assign_lead(
    opportunity_id: str,
    body: AssignLeadRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE", "IT")),
):
    corr = _corr_id(request)
    with db.transaction() as conn:
        opp = conn.execute("SELECT department_code FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
        if not opp:
            raise HTTPException(status_code=404, detail="Opportunity not found")
        if principal.role in ("SALES_HEAD", "EXECUTIVE"):
            assert_division_access(principal, opp["department_code"])
        if body.authorized_transfer and principal.role not in ("FOUNDER", "SALES_HEAD"):
            raise HTTPException(status_code=403, detail="Only Founder or Sales Head can authorize owner transfer")
        updated = assign_opportunity_in_tx(
            conn,
            opportunity_id=opportunity_id,
            new_owner_user_id=body.new_owner_user_id,
            new_department_code=body.new_department_code,
            reason=body.reason,
            actor_user_id=principal.user_id,
            actor_role=principal.role,
            expected_version=body.expected_version,
            authorized_transfer=body.authorized_transfer,
            correlation_id=corr,
        )
    return updated


@router.post("/leads/{opportunity_id}/transition")
def transition_lead(
    opportunity_id: str,
    body: TransitionLeadRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE")),
):
    corr = _corr_id(request)
    with db.transaction() as conn:
        opp = conn.execute("SELECT department_code, owner_user_id FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
        if not opp:
            raise HTTPException(status_code=404, detail="Opportunity not found")
        assert_division_access(principal, opp["department_code"])
        if principal.role == "EXECUTIVE" and opp["owner_user_id"] != principal.user_id:
            raise HTTPException(status_code=403, detail="Executive can only transition own assigned opportunities")
        updated = transition_opportunity_stage_in_tx(
            conn,
            opportunity_id=opportunity_id,
            to_stage=body.to_stage,
            reason=body.reason,
            reopen_at_utc=body.reopen_at_utc,
            expected_version=body.expected_version,
            actor=principal,
            correlation_id=corr,
        )
    return updated


@router.post("/leads/{opportunity_id}/activities", status_code=201)
def log_activity(
    opportunity_id: str,
    body: ActivityCreateRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE", "OPERATIONS")),
):
    with db.transaction() as conn:
        opp = conn.execute("SELECT department_code FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
        if not opp:
            raise HTTPException(status_code=404, detail="Opportunity not found")
        if principal.role in ("SALES_HEAD", "EXECUTIVE"):
            assert_division_access(principal, opp["department_code"])
        return log_opportunity_activity_in_tx(
            conn,
            opportunity_id=opportunity_id,
            activity_type=body.activity_type,
            summary=body.summary,
            contact_result=body.contact_result,
            external_ref=body.external_ref,
            occurred_at_utc=body.occurred_at_utc,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.post("/leads/{opportunity_id}/tasks", status_code=201)
def create_task(
    opportunity_id: str,
    body: TaskCreateRequest,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE")),
):
    tid = new_uuid()
    with db.transaction() as conn:
        opp = conn.execute("SELECT department_code, owner_user_id FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
        if not opp:
            raise HTTPException(status_code=404, detail="Opportunity not found")
        assert_division_access(principal, opp["department_code"])
        assignee = body.assigned_user_id or opp["owner_user_id"] or principal.user_id
        conn.execute(
            "INSERT INTO tasks (id, opportunity_id, assigned_user_id, title, due_at_utc, status, created_at_utc) VALUES (?, ?, ?, ?, ?, 'OPEN', ?)",
            (tid, opportunity_id, assignee, body.title, body.due_at_utc, to_utc_iso(utc_now())),
        )
        return dict(conn.execute("SELECT * FROM tasks WHERE id = ?", (tid,)).fetchone())


# ---------------------------------------------------------------------------
# Quotations & Portal Booking Creation (Section 03 & 07)
# ---------------------------------------------------------------------------
@router.post("/opportunities/{opportunity_id}/quotes", status_code=201)
def create_quote(
    opportunity_id: str,
    body: CreateQuoteRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE")),
):
    with db.transaction() as conn:
        opp = conn.execute("SELECT department_code FROM opportunities WHERE id = ?", (opportunity_id,)).fetchone()
        if not opp:
            raise HTTPException(status_code=404, detail="Opportunity not found")
        assert_division_access(principal, opp["department_code"])
        return create_quote_version_in_tx(
            conn,
            opportunity_id=opportunity_id,
            quote_id=body.quote_id,
            availability_status=body.availability_status,
            items=[it.model_dump() for it in body.items],
            discount_paise=body.discount_paise,
            payment_mode=body.payment_mode,
            cancellation_terms=body.cancellation_terms,
            valid_until_utc=body.valid_until_utc,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.post("/quotes/{quote_id}/approve")
def approve_quote(
    quote_id: str,
    body: ApproveQuoteRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD")),
):
    with db.transaction() as conn:
        return approve_quote_in_tx(
            conn,
            quote_id=quote_id,
            version_number=body.version_number,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.post("/quotes/{quote_id}/accept", status_code=201)
def accept_quote(
    quote_id: str,
    body: AcceptQuoteRequest,
    request: Request,
    idempotency_key: Optional[str] = Header(default=None, alias="Idempotency-Key"),
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE")),
):
    route_key = f"POST /api/v1/mis/quotes/{quote_id}/accept"
    with db.transaction() as conn:
        cached = check_idempotency(conn, idempotency_key, route_key)
        if cached:
            return JSONResponse(status_code=cached[0], content=cached[1])
        res = accept_quote_and_create_booking_in_tx(
            conn,
            quote_id=quote_id,
            version_number=body.version_number,
            external_booking_id=body.external_booking_id,
            split_children=[c.model_dump() for c in body.split_children] if body.split_children else None,
            actor=principal,
            correlation_id=_corr_id(request),
        )
        save_idempotency(conn, idempotency_key, route_key, 201, res)
    return res


# ---------------------------------------------------------------------------
# Authenticated Signed Webhooks (Sections 02, 03, 07)
# ---------------------------------------------------------------------------
@router.post("/webhooks/{provider}", status_code=status.HTTP_202_ACCEPTED)
async def receive_provider_webhook(
    provider: str,
    request: Request,
    process_now: bool = Query(default=True),
    x_signature: str = Header(default="", alias="X-Signature"),
):
    raw_body = await request.body()
    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid JSON payload: {exc}") from exc

    corr = _corr_id(request)
    with db.transaction() as conn:
        receipt = receive_webhook_in_tx(
            conn,
            provider=provider,
            raw_body=raw_body,
            signature=x_signature,
            payload=payload,
            correlation_id=corr,
        )
        if process_now and not receipt["duplicate"]:
            proc = process_webhook_inbox_in_tx(conn, inbox_id=receipt["inbox_id"], correlation_id=corr)
            receipt["processing"] = proc
    return receipt


# ---------------------------------------------------------------------------
# Bookings, Fulfilment, Finance Exceptions & Reconciliation (Sections 03, 05, 07)
# ---------------------------------------------------------------------------
@router.get("/bookings")
def list_bookings(
    department: Optional[str] = None,
    include_split_parents: bool = False,
    limit: int = Query(default=100, ge=1, le=500),
    principal: AuthPrincipal = Depends(get_current_principal),
):
    scope_sql, params = scope_bookings_sql(principal, "b")
    where_parts = [scope_sql]
    if not include_split_parents:
        where_parts.append("b.is_split_parent = 0")
    if department:
        assert_division_access(principal, department)
        where_parts.append("b.department_code = ?")
        params.append(department)
    where_sql = " AND ".join(where_parts)

    with db.read_conn() as conn:
        rows = conn.execute(
            f"""
            SELECT b.*, c.full_name AS customer_name, c.primary_phone_e164, c.primary_email,
                   a.department_code AS attributed_department, a.primary_owner_user_id,
                   a.acquisition_source, a.conversion_method, a.is_locked AS attribution_locked,
                   a.version AS attribution_version, a.pending_change_json,
                   u.full_name AS owner_name,
                   COALESCE((SELECT SUM(ff.net_gbv_paise) FROM financial_facts ff WHERE ff.booking_id = b.id), 0) AS ledger_net_gbv_paise,
                   COALESCE((SELECT SUM(ff.recognised_revenue_paise) FROM financial_facts ff WHERE ff.booking_id = b.id), 0) AS ledger_recognised_revenue_paise,
                   COALESCE((SELECT SUM(ff.c1_paise) FROM financial_facts ff WHERE ff.booking_id = b.id), 0) AS ledger_c1_paise,
                   COALESCE((SELECT SUM(ff.c2_paise) FROM financial_facts ff WHERE ff.booking_id = b.id), 0) AS ledger_c2_paise
            FROM bookings b
            JOIN customers c ON c.id = b.customer_id
            LEFT JOIN attribution a ON a.booking_id = b.id
            LEFT JOIN users u ON u.id = a.primary_owner_user_id
            WHERE {where_sql}
            ORDER BY b.booked_at_utc DESC
            LIMIT ?
            """,
            (*params, limit),
        ).fetchall()
    return {"items": [sanitize_pii_for_role(dict(r), principal.role) for r in rows]}


@router.post("/bookings/{booking_id}/fulfil")
def fulfil_booking(
    booking_id: str,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "OPERATIONS", "FINANCE")),
):
    with db.transaction() as conn:
        return fulfil_booking_in_tx(conn, booking_id=booking_id, actor=principal, correlation_id=_corr_id(request))


@router.post("/bookings/{booking_id}/cancel")
def cancel_booking(
    booking_id: str,
    body: CancelBookingRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "FINANCE", "OPERATIONS")),
):
    with db.transaction() as conn:
        return cancel_booking_in_tx(
            conn,
            booking_id=booking_id,
            reason=body.reason,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.get("/finance/exceptions")
def list_finance_exceptions(principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE"))):
    with db.read_conn() as conn:
        pay_ex = [
            dict(r)
            for r in conn.execute(
                """
                SELECT p.*, b.external_booking_id, b.department_code, b.gross_amount_paise
                FROM payments p
                JOIN bookings b ON b.id = p.booking_id
                WHERE p.reconciliation_status = 'exception'
                ORDER BY p.cash_date_utc DESC
                """
            ).fetchall()
        ]
        cb_ex = [
            dict(r)
            for r in conn.execute(
                """
                SELECT cb.*, b.external_booking_id, b.department_code
                FROM chargebacks cb
                JOIN bookings b ON b.id = cb.booking_id
                WHERE cb.reconciliation_status = 'exception'
                ORDER BY cb.opened_at_utc DESC
                """
            ).fetchall()
        ]
        unreconciled = [
            dict(r)
            for r in conn.execute(
                """
                SELECT b.id, b.external_booking_id, b.department_code, b.gross_amount_paise,
                       b.payment_status, b.reconciliation_status, b.booked_at_utc
                FROM bookings b
                WHERE b.is_split_parent = 0 AND b.reconciliation_status IN ('pending','exception')
                ORDER BY b.booked_at_utc DESC
                """
            ).fetchall()
        ]
    return {"payment_exceptions": pay_ex, "chargebacks": cb_ex, "unreconciled_bookings": unreconciled}


@router.get("/finance/ledger")
def list_financial_ledger(
    booking_id: Optional[str] = None,
    period: Optional[str] = None,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE", "SALES_HEAD")),
):
    where_parts = ["1=1"]
    params: list[Any] = []
    if principal.role == "SALES_HEAD":
        where_parts.append("ff.department_code = ?")
        params.append(principal.department_code)
    if booking_id:
        where_parts.append("ff.booking_id = ?")
        params.append(booking_id)
    if period:
        where_parts.append("ff.accounting_period = ?")
        params.append(period)
    where_sql = " AND ".join(where_parts)

    with db.read_conn() as conn:
        facts = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT ff.*, b.external_booking_id, u.full_name AS owner_name
                FROM financial_facts ff
                JOIN bookings b ON b.id = ff.booking_id
                LEFT JOIN users u ON u.id = ff.owner_user_id
                WHERE {where_sql}
                ORDER BY ff.created_at_utc DESC
                LIMIT 250
                """,
                params,
            ).fetchall()
        ]
        totals = conn.execute(
            f"""
            SELECT COALESCE(SUM(ff.net_gbv_paise),0) AS net_gbv_paise,
                   COALESCE(SUM(ff.recognised_revenue_paise),0) AS recognised_revenue_paise,
                   COALESCE(SUM(ff.c1_paise),0) AS c1_paise,
                   COALESCE(SUM(ff.c2_paise),0) AS c2_paise
            FROM financial_facts ff
            WHERE {where_sql}
            """,
            params,
        ).fetchone()
    return {"totals": dict(totals), "facts": facts}


@router.post("/finance/payments", status_code=201)
def record_payment(
    body: PaymentRecordRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE")),
):
    with db.transaction() as conn:
        return ingest_payment_event_in_tx(
            conn,
            booking_id=body.booking_id,
            external_booking_id=body.external_booking_id,
            provider=body.provider,
            provider_reference=body.provider_reference,
            amount_paise=body.amount_paise,
            gateway_fee_paise=body.gateway_fee_paise,
            currency=body.currency,
            status_val=body.status,
            cash_date_utc=body.cash_date_utc,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.post("/finance/refunds", status_code=201)
def record_refund(
    body: RefundRecordRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE")),
):
    with db.transaction() as conn:
        return record_refund_in_tx(
            conn,
            booking_id=body.booking_id,
            payment_id=body.payment_id,
            provider_reference=body.provider_reference,
            amount_paise=body.amount_paise,
            reason=body.reason,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.post("/finance/chargebacks", status_code=201)
def record_chargeback(
    body: ChargebackRecordRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE")),
):
    with db.transaction() as conn:
        return record_chargeback_in_tx(
            conn,
            booking_id=body.booking_id,
            payment_id=body.payment_id,
            provider_reference=body.provider_reference,
            amount_paise=body.amount_paise,
            reason=body.reason,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.post("/finance/supplier-costs", status_code=201)
def record_supplier_cost(
    body: SupplierCostRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE")),
):
    with db.transaction() as conn:
        return record_supplier_cost_in_tx(
            conn,
            booking_id=body.booking_id,
            invoice_id=body.invoice_id,
            cost_type=body.cost_type,
            cost_status=body.cost_status,
            amount_paise=body.amount_paise,
            accounting_period=body.accounting_period,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.post("/finance/exceptions/{payment_id}/resolve")
def resolve_payment_exception(
    payment_id: str,
    body: ResolveExceptionRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE")),
):
    now_iso = to_utc_iso(utc_now())
    with db.transaction() as conn:
        p = conn.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone()
        if not p:
            raise HTTPException(status_code=404, detail="Payment not found")
        conn.execute(
            "UPDATE payments SET reconciliation_status = ?, reconciliation_note = ?, reconciled_at_utc = ? WHERE id = ?",
            (body.new_status, body.resolution_note, now_iso, payment_id),
        )
        conn.execute(
            "UPDATE bookings SET reconciliation_status = ?, version = version + 1 WHERE id = ?",
            (body.new_status, p["booking_id"]),
        )
        record_audit(
            conn,
            actor_user_id=principal.user_id,
            actor_role=principal.role,
            action="FINANCE_EXCEPTION_RESOLVED",
            entity_type="payment",
            entity_id=payment_id,
            after={"reconciliation_status": body.new_status, "note": body.resolution_note},
            correlation_id=_corr_id(request),
        )
        return dict(conn.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone())


# ---------------------------------------------------------------------------
# Attribution Maker-Checker (Sections 03, 07)
# ---------------------------------------------------------------------------
@router.post("/attribution/{booking_id}/request-change")
def request_attribution_change(
    booking_id: str,
    body: AttributionChangeRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE", "FINANCE")),
):
    with db.transaction() as conn:
        return request_attribution_change_in_tx(
            conn,
            booking_id=booking_id,
            requested_department_code=body.requested_department_code,
            requested_owner_user_id=body.requested_owner_user_id,
            requested_conversion_method=body.requested_conversion_method,
            reason=body.reason,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.post("/attribution/{booking_id}/decide")
def decide_attribution_change(
    booking_id: str,
    body: AttributionDecisionRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE", "SALES_HEAD")),
):
    with db.transaction() as conn:
        return decide_attribution_change_in_tx(
            conn,
            booking_id=booking_id,
            approve=body.approve,
            decision_notes=body.decision_notes,
            expected_version=body.expected_version,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.get("/attribution/pending")
def list_pending_attributions(principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE", "SALES_HEAD"))):
    with db.read_conn() as conn:
        rows = conn.execute(
            """
            SELECT a.*, b.external_booking_id, b.ex_tax_gbv_paise
            FROM attribution a
            JOIN bookings b ON b.id = a.booking_id
            WHERE a.pending_change_json IS NOT NULL
            ORDER BY a.updated_at_utc DESC
            """
        ).fetchall()
    return {"items": [dict(r) for r in rows]}


# ---------------------------------------------------------------------------
# Dashboards, Reports & Scoped Exports (Sections 06, 07, 08)
# ---------------------------------------------------------------------------
@router.get("/dashboards/{division}")
def get_division_dashboard(
    division: str,
    range_preset: str = Query(default="all"),
    date_basis: str = Query(default="booked_date"),
    start_date_ist: Optional[str] = None,
    end_date_ist: Optional[str] = None,
    channel: Optional[str] = None,
    city: Optional[str] = None,
    product_code: Optional[str] = None,
    owner_user_id: Optional[str] = None,
    account_id: Optional[str] = None,
    principal: AuthPrincipal = Depends(get_current_principal),
):
    with db.read_conn() as conn:
        return query_dashboard(
            conn,
            principal=principal,
            division=division,
            range_preset=range_preset,
            date_basis=date_basis,
            start_date_ist=start_date_ist,
            end_date_ist=end_date_ist,
            channel=channel,
            city=city,
            product_code=product_code,
            owner_user_id=owner_user_id,
            account_id=account_id,
        )


@router.get("/reports")
def query_reports(
    division: str = Query(default="ALL"),
    range_preset: str = Query(default="all"),
    date_basis: str = Query(default="booked_date"),
    start_date_ist: Optional[str] = None,
    end_date_ist: Optional[str] = None,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE", "SALES_HEAD", "MARKETING")),
):
    with db.read_conn() as conn:
        return query_dashboard(
            conn,
            principal=principal,
            division=division,
            range_preset=range_preset,
            date_basis=date_basis,
            start_date_ist=start_date_ist,
            end_date_ist=end_date_ist,
        )


@router.get("/reports/export")
def export_reports_csv(
    division: str = Query(default="ALL"),
    range_preset: str = Query(default="all"),
    date_basis: str = Query(default="booked_date"),
    principal: AuthPrincipal = Depends(get_current_principal),
):
    assert_can_export(principal, "division")
    assert_division_access(principal, division.upper())
    with db.read_conn() as conn:
        data = query_dashboard(
            conn,
            principal=principal,
            division=division,
            range_preset=range_preset,
            date_basis=date_basis,
        )
        record_audit(
            conn,
            actor_user_id=principal.user_id,
            actor_role=principal.role,
            action="REPORT_EXPORTED",
            entity_type="report",
            entity_id=division.upper(),
        )
        conn.commit()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["booking_id", "external_booking_id", "department_code", "product_code", "city", "fulfilment_status", "payment_status", "net_gbv_inr", "recognised_revenue_inr", "c1_inr", "c2_inr"])
    for row in data["drilldown"]:
        writer.writerow([
            row["booking_id"],
            row["external_booking_id"],
            row["department_code"],
            row["product_code"],
            row["city"],
            row["fulfilment_status"],
            row["payment_status"],
            f"{row['net_gbv_paise'] / 100:.2f}",
            f"{row['recognised_revenue_paise'] / 100:.2f}",
            f"{row['c1_paise'] / 100:.2f}",
            f"{row['c2_paise'] / 100:.2f}",
        ])
    return Response(
        content=buf.getvalue(),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="wowgoa_mis_{division.lower()}.csv"'},
    )


# ---------------------------------------------------------------------------
# B2B, Groups/MICE/Tribe & Marketing Workspaces (Sections 03, 08)
# ---------------------------------------------------------------------------
@router.get("/workspaces/b2b")
def b2b_workspace(principal: AuthPrincipal = Depends(get_current_principal)):
    if principal.role in ("SALES_HEAD", "EXECUTIVE"):
        assert_division_access(principal, "B2B")
    with db.read_conn() as conn:
        agencies = [
            dict(r)
            for r in conn.execute(
                """
                SELECT a.*, p.contact_name, p.phone_e164, p.email, p.contracted_commission_bps, p.verified_at_utc,
                       COUNT(DISTINCT CASE WHEN b.fulfilment_status = 'fulfilled' AND b.is_split_parent = 0 THEN b.id END) AS completed_bookings,
                       COALESCE(SUM(CASE WHEN b.fulfilment_status IN ('confirmed','fulfilled') AND b.is_split_parent = 0 THEN b.ex_tax_gbv_paise ELSE 0 END), 0) AS total_gbv_paise,
                       COALESCE(SUM(CASE WHEN b.payment_status IN ('unpaid','partial') AND b.fulfilment_status <> 'cancelled' AND b.is_split_parent = 0 THEN b.gross_amount_paise ELSE 0 END), 0) AS credit_outstanding_paise
                FROM accounts a
                LEFT JOIN partners p ON p.account_id = a.id
                LEFT JOIN bookings b ON b.account_id = a.id
                WHERE a.account_type = 'B2B_AGENCY'
                GROUP BY a.id
                ORDER BY total_gbv_paise DESC
                """
            ).fetchall()
        ]
    return {"agencies": agencies}


@router.post("/workspaces/b2b/agencies", status_code=201)
def create_b2b_agency(
    body: AgencyCreateRequest,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "EXECUTIVE")),
):
    if principal.role in ("SALES_HEAD", "EXECUTIVE"):
        assert_division_access(principal, "B2B")
    acc_id = new_uuid()
    now_iso = to_utc_iso(utc_now())
    with db.transaction() as conn:
        conn.execute(
            """
            INSERT INTO accounts (id, name, account_type, verification_status, gstin, city, contract_tier, credit_limit_paise, credit_days, owner_user_id, created_at_utc)
            VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
            """,
            (acc_id, body.name, body.account_type, body.gstin, body.city, body.contract_tier, body.credit_limit_paise, body.credit_days, principal.user_id, now_iso),
        )
        conn.execute(
            """
            INSERT INTO partners (id, account_id, contact_name, phone_e164, email, contracted_commission_bps, active)
            VALUES (?, ?, ?, ?, ?, ?, 1)
            """,
            (new_uuid(), acc_id, body.contact_name, normalize_phone_e164(body.phone), normalize_email(body.email), body.contracted_commission_bps),
        )
        return dict(conn.execute("SELECT * FROM accounts WHERE id = ?", (acc_id,)).fetchone())


@router.post("/workspaces/b2b/agencies/{account_id}/verify")
def verify_b2b_agency(
    account_id: str,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "FINANCE")),
):
    now_iso = to_utc_iso(utc_now())
    with db.transaction() as conn:
        conn.execute(
            "UPDATE accounts SET verification_status = 'verified', version = version + 1 WHERE id = ?",
            (account_id,),
        )
        conn.execute("UPDATE partners SET verified_at_utc = ? WHERE account_id = ?", (now_iso, account_id))
        return dict(conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone())


@router.get("/workspaces/tribe")
def tribe_and_groups_workspace(principal: AuthPrincipal = Depends(get_current_principal)):
    if principal.role in ("SALES_HEAD", "EXECUTIVE"):
        assert_division_access(principal, "GROUPS_MICE_TRIBE")
    with db.read_conn() as conn:
        departures = []
        for r in conn.execute(
            """
            SELECT d.*, u.full_name AS captain_name,
                   COALESCE((SELECT SUM(b.ex_tax_gbv_paise) FROM bookings b WHERE b.departure_id = d.id AND b.is_split_parent = 0 AND b.fulfilment_status <> 'cancelled'), 0) AS gbv_paise,
                   COALESCE((SELECT SUM(ff.c1_paise) FROM financial_facts ff JOIN bookings b ON b.id = ff.booking_id WHERE b.departure_id = d.id), 0) AS c1_paise
            FROM departures d
            LEFT JOIN users u ON u.id = d.captain_user_id
            ORDER BY d.departure_date ASC
            """
        ).fetchall():
            d = dict(r)
            cap = max(1, int(d["sellable_capacity"]))
            d["occupancy_pct"] = round(int(d["paid_confirmed_seats"]) / cap * 100.0, 2)
            d["completed_occupancy_pct"] = d["occupancy_pct"] if d["status"] == "COMPLETED" else 0.0
            departures.append(d)
        groups = [
            dict(r)
            for r in conn.execute(
                """
                SELECT g.*, o.requirement_summary, o.stage, o.estimated_value_paise, o.travel_start_date, acc.name AS corporate_name
                FROM group_opportunities g
                JOIN opportunities o ON o.id = g.opportunity_id
                LEFT JOIN accounts acc ON acc.id = g.corporate_account_id
                ORDER BY o.travel_start_date ASC
                """
            ).fetchall()
        ]
    return {"departures": departures, "group_opportunities": groups}


@router.post("/workspaces/tribe/departures", status_code=201)
def create_departure(
    body: DepartureCreateRequest,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "OPERATIONS")),
):
    did = new_uuid()
    with db.transaction() as conn:
        conn.execute(
            """
            INSERT INTO departures (id, code, title, destination, departure_date, return_date, sellable_capacity, captain_user_id, created_at_utc)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (did, body.code, body.title, body.destination, body.departure_date, body.return_date, body.sellable_capacity, body.captain_user_id, to_utc_iso(utc_now())),
        )
        return dict(conn.execute("SELECT * FROM departures WHERE id = ?", (did,)).fetchone())


@router.get("/marketing/campaigns")
def marketing_overview(principal: AuthPrincipal = Depends(require_roles("FOUNDER", "MARKETING", "SALES_HEAD", "FINANCE"))):
    with db.read_conn() as conn:
        campaigns = [
            dict(r)
            for r in conn.execute(
                """
                SELECT c.*,
                       COALESCE((SELECT SUM(s.amount_paise) FROM ad_spend s WHERE s.campaign_id = c.id), 0) AS total_spend_paise,
                       COALESCE((SELECT SUM(s.clicks) FROM ad_spend s WHERE s.campaign_id = c.id), 0) AS total_clicks,
                       COALESCE((SELECT SUM(s.platform_conversions) FROM (SELECT 0 AS platform_conversions) s), 0) AS platform_est
                FROM campaigns c
                ORDER BY total_spend_paise DESC
                """
            ).fetchall()
        ]
        # Attach attributed GBV & margin contribution separately from revenue ownership!
        for c in campaigns:
            attr_row = conn.execute(
                """
                SELECT COUNT(DISTINCT b.id) AS bookings,
                       COUNT(DISTINCT b.customer_id) AS acquired_customers,
                       COALESCE(SUM(ff.net_gbv_paise), 0) AS attributed_gbv_paise,
                       COALESCE(SUM(ff.c1_paise), 0) AS c1_before_ads_paise,
                       COALESCE(SUM(ff.c2_paise), 0) AS c2_after_ads_paise
                FROM touchpoints tp
                JOIN opportunities o ON o.last_touch_id = tp.id OR o.first_touch_id = tp.id
                JOIN bookings b ON b.opportunity_id = o.id AND b.is_split_parent = 0 AND b.fulfilment_status <> 'cancelled'
                LEFT JOIN financial_facts ff ON ff.booking_id = b.id
                WHERE tp.campaign_id = ?
                """,
                (c["id"],),
            ).fetchone()
            spend = int(c["total_spend_paise"])
            gbv = int(attr_row["attributed_gbv_paise"])
            c1 = int(attr_row["c1_before_ads_paise"])
            custs = int(attr_row["acquired_customers"])
            c["bookings"] = int(attr_row["bookings"])
            c["attributed_gbv_paise"] = gbv
            c["c1_before_ads_paise"] = c1
            c["roas"] = round(gbv / spend, 2) if spend > 0 else None
            c["margin_roas"] = round(c1 / spend, 2) if spend > 0 else None
            c["paid_media_cac_paise"] = int(round(spend / custs)) if custs > 0 else None

        exports = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM marketing_conversion_exports ORDER BY exported_at_utc DESC LIMIT 100"
            ).fetchall()
        ]
    return {"campaigns": campaigns, "conversion_exports": exports}


@router.post("/marketing/ad-spend", status_code=201)
def import_ad_spend(
    body: AdSpendImportRequest,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "MARKETING", "FINANCE")),
):
    with db.transaction() as conn:
        camp = conn.execute("SELECT id FROM campaigns WHERE external_campaign_id = ?", (body.external_campaign_id,)).fetchone()
        if not camp:
            raise HTTPException(status_code=404, detail="Campaign not found")
        now_iso = to_utc_iso(utc_now())
        conn.execute(
            """
            INSERT INTO ad_spend (id, campaign_id, spend_date_ist, currency, amount_paise, impressions, clicks, imported_at_utc)
            VALUES (?, ?, ?, 'INR', ?, ?, ?, ?)
            ON CONFLICT(campaign_id, spend_date_ist) DO UPDATE SET
                amount_paise = excluded.amount_paise, impressions = excluded.impressions, clicks = excluded.clicks, imported_at_utc = excluded.imported_at_utc
            """,
            (new_uuid(), camp["id"], body.spend_date_ist, body.amount_paise, body.impressions, body.clicks, now_iso),
        )
    return {"status": "imported", "campaign_id": camp["id"], "spend_date_ist": body.spend_date_ist}


# ---------------------------------------------------------------------------
# Targets, Scorecards & Incentives (Sections 06, 07)
# ---------------------------------------------------------------------------
@router.post("/targets", status_code=201)
def set_target(
    body: TargetUpsertRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "FINANCE")),
):
    with db.transaction() as conn:
        return upsert_target_in_tx(
            conn,
            period=body.period,
            department_code=body.department_code,
            owner_user_id=body.owner_user_id,
            metric_code=body.metric_code,
            target_value=body.target_value,
            weight_pct=body.weight_pct,
            effective_date=body.effective_date,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.get("/targets")
def list_targets(period: Optional[str] = None, department: Optional[str] = None, principal: AuthPrincipal = Depends(get_current_principal)):
    where_parts = ["t.active = 1"]
    params: list[Any] = []
    if principal.role in ("SALES_HEAD", "EXECUTIVE"):
        where_parts.append("t.department_code = ?")
        params.append(principal.department_code)
    elif department:
        where_parts.append("t.department_code = ?")
        params.append(department)
    if period:
        where_parts.append("t.period = ?")
        params.append(period)
    with db.read_conn() as conn:
        rows = conn.execute(
            f"""
            SELECT t.*, m.name AS metric_name, m.unit, m.direction, u.full_name AS owner_name
            FROM targets t
            JOIN metric_definitions m ON m.code = t.metric_code
            LEFT JOIN users u ON u.id = t.owner_user_id
            WHERE {' AND '.join(where_parts)}
            ORDER BY t.period DESC, t.department_code, t.weight_pct DESC
            """,
            params,
        ).fetchall()
    return {"items": [dict(r) for r in rows]}


@router.post("/scorecards/close", status_code=201)
def close_scorecard(
    body: CloseScorecardRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE")),
):
    with db.transaction() as conn:
        return close_month_scorecard_in_tx(
            conn,
            period=body.period,
            department_code=body.department_code,
            user_id=body.user_id,
            company_score=body.company_score,
            cooperation_score=body.cooperation_score,
            manual_actuals=body.manual_actuals,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.get("/scorecards")
def list_scorecards(principal: AuthPrincipal = Depends(get_current_principal)):
    where = "1=1"
    params: list[Any] = []
    if principal.role == "SALES_HEAD":
        where = "s.department_code = ?"
        params = [principal.department_code]
    elif principal.role == "EXECUTIVE":
        where = "s.user_id = ?"
        params = [principal.user_id]
    with db.read_conn() as conn:
        rows = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT s.*, u.full_name AS user_name
                FROM scorecards s
                LEFT JOIN users u ON u.id = s.user_id
                WHERE {where}
                ORDER BY s.period DESC, s.version DESC
                """,
                params,
            ).fetchall()
        ]
        for r in rows:
            r["metrics_snapshot"] = json.loads(r["metrics_snapshot_json"])
    return {"items": rows}


@router.get("/incentives")
def list_incentives(principal: AuthPrincipal = Depends(get_current_principal)):
    where = "1=1"
    params: list[Any] = []
    if principal.role == "EXECUTIVE":
        where = "ir.user_id = ?"
        params = [principal.user_id]
    elif principal.role == "SALES_HEAD":
        where = "ir.department_code = ?"
        params = [principal.department_code]
    elif principal.role in ("MARKETING", "OPERATIONS", "IT", "AI"):
        raise HTTPException(status_code=403, detail="Incentive payroll data restricted")

    with db.read_conn() as conn:
        runs = []
        for r in conn.execute(
            f"""
            SELECT ir.*, u.full_name AS user_name, s.final_score
            FROM incentive_runs ir
            JOIN users u ON u.id = ir.user_id
            JOIN scorecards s ON s.id = ir.scorecard_id
            WHERE {where}
            ORDER BY ir.created_at_utc DESC
            """,
            params,
        ).fetchall():
            d = dict(r)
            adjs = [dict(a) for a in conn.execute("SELECT * FROM adjustments WHERE incentive_run_id = ? ORDER BY version", (d["id"],)).fetchall()]
            d["adjustments"] = adjs
            d["net_payable_paise"] = int(d["computed_payout_paise"]) + sum(int(a["delta_paise"]) for a in adjs)
            runs.append(d)
    return {"items": runs}


@router.post("/incentives/{incentive_run_id}/approve")
def approve_or_advance_incentive(
    incentive_run_id: str,
    body: IncentiveActionRequest,
    request: Request,
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE", "HR", "EXECUTIVE", "SALES_HEAD")),
):
    with db.transaction() as conn:
        return advance_incentive_in_tx(
            conn,
            incentive_run_id=incentive_run_id,
            action=body.action,
            delta_paise=body.delta_paise,
            reason=body.reason,
            actor=principal,
            correlation_id=_corr_id(request),
        )


@router.get("/incentives/export")
def export_payroll_csv(principal: AuthPrincipal = Depends(get_current_principal)):
    assert_can_export(principal, "payroll")
    with db.read_conn() as conn:
        rows = conn.execute(
            """
            SELECT ir.*, u.full_name, u.email
            FROM incentive_runs ir
            JOIN users u ON u.id = ir.user_id
            WHERE ir.payroll_status IN ('APPROVED', 'EXPORTED')
            ORDER BY ir.period DESC, ir.department_code
            """
        ).fetchall()
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["incentive_run_id", "period", "employee", "email", "department", "target_p3_inr", "multiplier", "computed_payout_inr", "status"])
    for r in rows:
        w.writerow([
            r["id"],
            r["period"],
            r["full_name"],
            r["email"],
            r["department_code"],
            f"{r['target_p3_paise']/100:.2f}",
            r["multiplier"],
            f"{r['computed_payout_paise']/100:.2f}",
            r["payroll_status"],
        ])
    return Response(
        content=buf.getvalue(),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="wowgoa_p3_payroll_export.csv"'},
    )


# ---------------------------------------------------------------------------
# Outbox, Webhooks, P1 Automation, Audit & Backup (Sections 07, 08, 09)
# ---------------------------------------------------------------------------
@router.get("/ops/outbox")
def list_outbox(principal: AuthPrincipal = Depends(require_roles("FOUNDER", "IT", "FINANCE"))):
    with db.read_conn() as conn:
        items = [dict(r) for r in conn.execute("SELECT * FROM outbox ORDER BY created_at_utc DESC LIMIT 100").fetchall()]
        deliveries = [dict(r) for r in conn.execute("SELECT * FROM outbox_deliveries ORDER BY delivered_at_utc DESC LIMIT 200").fetchall()]
    return {"outbox": items, "deliveries": deliveries}


@router.post("/ops/outbox/dispatch")
def dispatch_outbox(body: OutboxDispatchRequest, principal: AuthPrincipal = Depends(require_roles("FOUNDER", "IT"))):
    with db.transaction() as conn:
        return dispatch_outbox_in_tx(
            conn,
            simulate_fail_outbox_id=body.simulate_fail_outbox_id,
            max_retries=body.max_retries,
        )


@router.post("/ops/outbox/replay")
def replay_outbox(outbox_id: Optional[str] = None, principal: AuthPrincipal = Depends(require_roles("FOUNDER", "IT"))):
    with db.transaction() as conn:
        return replay_dead_letter_outbox_in_tx(conn, outbox_id=outbox_id)


@router.get("/ops/webhooks")
def list_webhooks(principal: AuthPrincipal = Depends(require_roles("FOUNDER", "IT", "FINANCE"))):
    with db.read_conn() as conn:
        rows = [dict(r) for r in conn.execute("SELECT * FROM webhook_inbox ORDER BY received_at_utc DESC LIMIT 100").fetchall()]
    return {"items": rows}


@router.post("/ops/automation/sweep")
def trigger_automation_sweep(principal: AuthPrincipal = Depends(require_roles("FOUNDER", "SALES_HEAD", "IT", "AI"))):
    with db.transaction() as conn:
        return run_p1_automation_sweep_in_tx(conn)


@router.get("/ops/alerts")
def list_automation_alerts(principal: AuthPrincipal = Depends(get_current_principal)):
    with db.read_conn() as conn:
        if principal.role in ("FOUNDER", "FINANCE", "IT", "AI"):
            rows = conn.execute("SELECT * FROM automation_alerts ORDER BY created_at_utc DESC LIMIT 100").fetchall()
        elif principal.role == "SALES_HEAD":
            rows = conn.execute(
                "SELECT * FROM automation_alerts WHERE department_code IN (?, 'FOUNDER') ORDER BY created_at_utc DESC LIMIT 100",
                (principal.department_code,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM automation_alerts WHERE target_user_id = ? OR department_code = ? ORDER BY created_at_utc DESC LIMIT 50",
                (principal.user_id, principal.department_code),
            ).fetchall()
    return {"items": [dict(r) for r in rows]}


@router.get("/ops/audit-logs")
def list_audit_logs(
    entity_type: Optional[str] = None,
    limit: int = Query(default=100, ge=1, le=500),
    principal: AuthPrincipal = Depends(require_roles("FOUNDER", "FINANCE", "IT")),
):
    with db.read_conn() as conn:
        if entity_type:
            rows = conn.execute("SELECT * FROM audit_logs WHERE entity_type = ? ORDER BY created_at_utc DESC LIMIT ?", (entity_type, limit)).fetchall()
        else:
            rows = conn.execute("SELECT * FROM audit_logs ORDER BY created_at_utc DESC LIMIT ?", (limit,)).fetchall()
    return {"items": [dict(r) for r in rows]}


@router.post("/ops/backup")
def create_backup(principal: AuthPrincipal = Depends(require_roles("FOUNDER", "IT"))):
    backup_path = db.backup_to()
    with db.transaction() as conn:
        record_audit(
            conn,
            actor_user_id=principal.user_id,
            actor_role=principal.role,
            action="DATABASE_BACKUP_CREATED",
            entity_type="database",
            entity_id=backup_path.name,
        )
    return {"backup_file": str(backup_path), "status": "verified"}
