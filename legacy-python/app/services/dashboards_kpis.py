import json
import sqlite3
from datetime import date, datetime, timedelta
from typing import Any, Optional

from fastapi import HTTPException

from app.config import DIVISION_KPI_WEIGHTS, IST_TZ, TARGET_P3_PAISE
from app.db import enqueue_outbox, record_audit
from app.security import (
    AuthPrincipal,
    assert_division_access,
    sanitize_pii_for_role,
    scope_bookings_sql,
    scope_opportunities_sql,
)
from app.utils import compute_p3_multiplier, new_uuid, to_ist_datetime, to_utc_iso, utc_now


def _resolve_date_window_ist(
    range_preset: str,
    start_date_ist: Optional[str] = None,
    end_date_ist: Optional[str] = None,
) -> tuple[str, str]:
    today_ist = to_ist_datetime(utc_now()).date()
    preset = (range_preset or "mtd").lower()
    if start_date_ist and end_date_ist:
        return start_date_ist, end_date_ist
    if preset == "today":
        return today_ist.isoformat(), today_ist.isoformat()
    if preset == "mtd":
        return today_ist.replace(day=1).isoformat(), today_ist.isoformat()
    if preset == "qtd":
        q_month = ((today_ist.month - 1) // 3) * 3 + 1
        return today_ist.replace(month=q_month, day=1).isoformat(), today_ist.isoformat()
    if preset == "ytd":
        # Indian financial year starts April 1; allow calendar or FY cleanly
        fy_year = today_ist.year if today_ist.month >= 4 else today_ist.year - 1
        return date(fy_year, 4, 1).isoformat(), today_ist.isoformat()
    if preset == "all":
        return "2020-01-01", "2099-12-31"
    return today_ist.replace(day=1).isoformat(), today_ist.isoformat()


def query_dashboard(
    conn: sqlite3.Connection,
    *,
    principal: AuthPrincipal,
    division: str = "ALL",
    range_preset: str = "mtd",
    date_basis: str = "booked_date",
    start_date_ist: Optional[str] = None,
    end_date_ist: Optional[str] = None,
    channel: Optional[str] = None,
    city: Optional[str] = None,
    product_code: Optional[str] = None,
    owner_user_id: Optional[str] = None,
    account_id: Optional[str] = None,
) -> dict[str, Any]:
    div = division.upper()
    assert_division_access(principal, div)

    win_start, win_end = _resolve_date_window_ist(range_preset, start_date_ist, end_date_ist)
    basis_col = {
        "booked_date": "ff.booked_date_ist",
        "travel_date": "ff.travel_date_ist",
        "cash_date": "COALESCE(ff.cash_date_ist, ff.booked_date_ist)",
    }.get(date_basis, "ff.booked_date_ist")

    opp_scope_sql, opp_scope_params = scope_opportunities_sql(principal, "o")
    bk_scope_sql, bk_scope_params = scope_bookings_sql(principal, "b")

    opp_filters = [opp_scope_sql]
    opp_params: list[Any] = list(opp_scope_params)
    bk_filters = ["b.is_split_parent = 0", bk_scope_sql]
    bk_params: list[Any] = list(bk_scope_params)

    if div != "ALL":
        opp_filters.append("o.department_code = ?")
        opp_params.append(div)
        bk_filters.append("b.department_code = ?")
        bk_params.append(div)
    if channel:
        opp_filters.append("o.acquisition_source = ?")
        opp_params.append(channel)
        bk_filters.append("EXISTS (SELECT 1 FROM attribution att WHERE att.booking_id = b.id AND att.acquisition_source = ?)")
        bk_params.append(channel)
    if city:
        opp_filters.append("o.city = ?")
        opp_params.append(city)
        bk_filters.append("b.city = ?")
        bk_params.append(city)
    if product_code:
        opp_filters.append("o.product_code = ?")
        opp_params.append(product_code)
        bk_filters.append("b.product_code = ?")
        bk_params.append(product_code)
    if owner_user_id:
        opp_filters.append("o.owner_user_id = ?")
        opp_params.append(owner_user_id)
        bk_filters.append("EXISTS (SELECT 1 FROM attribution att WHERE att.booking_id = b.id AND att.primary_owner_user_id = ?)")
        bk_params.append(owner_user_id)
    if account_id:
        opp_filters.append("o.account_id = ?")
        opp_params.append(account_id)
        bk_filters.append("b.account_id = ?")
        bk_params.append(account_id)

    opp_where = " AND ".join(opp_filters)
    bk_where = " AND ".join(bk_filters)

    # Opportunities counts (IST date projection via +05:30 offset)
    opp_stats = conn.execute(
        f"""
        SELECT
            COUNT(1) AS total_leads,
            SUM(CASE WHEN o.stage IN ('QUALIFIED','QUOTED','NEGOTIATION','PAYMENT_PENDING','WON') THEN 1 ELSE 0 END) AS qualified_opps,
            SUM(CASE WHEN o.stage = 'WON' THEN 1 ELSE 0 END) AS won_opps,
            COALESCE(SUM(CASE WHEN o.stage IN ('QUALIFIED','QUOTED','NEGOTIATION','PAYMENT_PENDING') THEN o.estimated_value_paise ELSE 0 END), 0) AS pipeline_value_paise,
            COALESCE(SUM(CASE WHEN o.stage IN ('QUALIFIED','QUOTED','NEGOTIATION','PAYMENT_PENDING') THEN ROUND(o.estimated_contribution_paise * (o.score / 100.0)) ELSE 0 END), 0) AS forecast_contribution_paise
        FROM opportunities o
        WHERE {opp_where}
          AND date(datetime(o.created_at_utc, '+330 minutes')) BETWEEN ? AND ?
        """,
        (*opp_params, win_start, win_end),
    ).fetchone()

    # Bookings status counts (excluding split parents!)
    bk_stats = conn.execute(
        f"""
        SELECT
            SUM(CASE WHEN b.fulfilment_status IN ('confirmed','fulfilled') THEN 1 ELSE 0 END) AS confirmed_bookings,
            SUM(CASE WHEN b.fulfilment_status = 'fulfilled' THEN 1 ELSE 0 END) AS fulfilled_bookings,
            SUM(CASE WHEN b.fulfilment_status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_bookings,
            COALESCE(SUM(CASE WHEN b.fulfilment_status <> 'cancelled' THEN b.gross_amount_paise ELSE 0 END), 0) AS contractual_gross_paise
        FROM bookings b
        WHERE {bk_where}
          AND date(datetime(b.booked_at_utc, '+330 minutes')) BETWEEN ? AND ?
        """,
        (*bk_params, win_start, win_end),
    ).fetchone()

    # Financial facts aggregation (single source of truth tied directly to ledger!)
    ff_row = conn.execute(
        f"""
        SELECT
            COALESCE(SUM(ff.net_gbv_paise), 0) AS net_gbv_paise,
            COALESCE(SUM(ff.recognised_revenue_paise), 0) AS recognised_revenue_paise,
            COALESCE(SUM(ff.c1_paise), 0) AS c1_paise,
            COALESCE(SUM(ff.c2_paise), 0) AS c2_paise,
            SUM(CASE WHEN ff.margin_status = 'provisional' THEN 1 ELSE 0 END) AS provisional_facts,
            SUM(CASE WHEN ff.margin_status = 'final' THEN 1 ELSE 0 END) AS final_facts
        FROM financial_facts ff
        JOIN bookings b ON b.id = ff.booking_id
        WHERE {bk_where}
          AND {basis_col} BETWEEN ? AND ?
        """,
        (*bk_params, win_start, win_end),
    ).fetchone()

    # Payments / Refunds / Chargebacks tied directly to scoped bookings
    cash_row = conn.execute(
        f"""
        SELECT
            COALESCE((SELECT SUM(p.amount_paise) FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE {bk_where} AND p.status = 'paid' AND date(datetime(p.cash_date_utc, '+330 minutes')) BETWEEN ? AND ?), 0) AS receipts_paise,
            COALESCE((SELECT SUM(r.amount_paise) FROM refunds r JOIN bookings b ON b.id = r.booking_id WHERE {bk_where} AND r.status = 'completed' AND date(datetime(r.refunded_at_utc, '+330 minutes')) BETWEEN ? AND ?), 0) AS refunds_paise,
            COALESCE((SELECT SUM(cb.amount_paise) FROM chargebacks cb JOIN bookings b ON b.id = cb.booking_id WHERE {bk_where} AND cb.status <> 'won' AND date(datetime(cb.opened_at_utc, '+330 minutes')) BETWEEN ? AND ?), 0) AS chargebacks_paise
        """,
        (*bk_params, win_start, win_end, *bk_params, win_start, win_end, *bk_params, win_start, win_end),
    ).fetchone()

    receipts = int(cash_row["receipts_paise"])
    refunds_amt = int(cash_row["refunds_paise"])
    chargebacks_amt = int(cash_row["chargebacks_paise"])
    collected_cash = receipts - refunds_amt - chargebacks_amt
    receivables = max(0, int(bk_stats["contractual_gross_paise"]) - receipts)

    # Operating overhead + payroll allocation (no double-counting!)
    overhead_row = conn.execute(
        f"""
        SELECT COALESCE(SUM(al.amount_paise), 0) AS oh_paise
        FROM allocations al
        JOIN bookings b ON b.id = al.booking_id
        WHERE {bk_where}
          AND al.allocation_type IN ('SALES_COST', 'OVERHEAD')
          AND date(datetime(b.booked_at_utc, '+330 minutes')) BETWEEN ? AND ?
        """,
        (*bk_params, win_start, win_end),
    ).fetchone()
    operating_profit = int(ff_row["c2_paise"]) - int(overhead_row["oh_paise"])

    # Unattributed ad spend visibility (Section 05)
    total_ad_spend = int(
        conn.execute(
            "SELECT COALESCE(SUM(amount_paise), 0) FROM ad_spend WHERE spend_date_ist BETWEEN ? AND ?",
            (win_start, win_end),
        ).fetchone()[0]
    )
    allocated_ad_spend = int(
        conn.execute(
            f"""
            SELECT COALESCE(SUM(ff.allocated_ad_cost_paise), 0)
            FROM financial_facts ff
            JOIN bookings b ON b.id = ff.booking_id
            WHERE {bk_where} AND {basis_col} BETWEEN ? AND ?
            """,
            (*bk_params, win_start, win_end),
        ).fetchone()[0]
    )

    last_sync = conn.execute(
        "SELECT COALESCE(MAX(finished_at_utc), MAX(started_at_utc)) FROM sync_runs"
    ).fetchone()[0]

    # Division breakdown
    div_rows = [
        dict(r)
        for r in conn.execute(
            f"""
            SELECT ff.department_code,
                   COUNT(DISTINCT ff.booking_id) AS bookings_count,
                   COALESCE(SUM(ff.net_gbv_paise), 0) AS net_gbv_paise,
                   COALESCE(SUM(ff.recognised_revenue_paise), 0) AS recognised_revenue_paise,
                   COALESCE(SUM(ff.c1_paise), 0) AS c1_paise,
                   COALESCE(SUM(ff.c2_paise), 0) AS c2_paise
            FROM financial_facts ff
            JOIN bookings b ON b.id = ff.booking_id
            WHERE {bk_where} AND {basis_col} BETWEEN ? AND ?
            GROUP BY ff.department_code
            """,
            (*bk_params, win_start, win_end),
        ).fetchall()
    ]

    # Permitted drill-down records
    drill_rows = [
        sanitize_pii_for_role(dict(r), principal.role)
        for r in conn.execute(
            f"""
            SELECT b.id AS booking_id, b.external_booking_id, b.department_code, b.product_code,
                   b.city, b.fulfilment_status, b.payment_status, b.reconciliation_status,
                   b.booked_at_utc, b.travel_start_date, c.full_name AS customer_name,
                   c.primary_phone_e164, c.primary_email,
                   COALESCE(SUM(ff.net_gbv_paise), 0) AS net_gbv_paise,
                   COALESCE(SUM(ff.recognised_revenue_paise), 0) AS recognised_revenue_paise,
                   COALESCE(SUM(ff.c1_paise), 0) AS c1_paise,
                   COALESCE(SUM(ff.c2_paise), 0) AS c2_paise
            FROM bookings b
            JOIN customers c ON c.id = b.customer_id
            LEFT JOIN financial_facts ff ON ff.booking_id = b.id
            WHERE {bk_where}
              AND date(datetime(b.booked_at_utc, '+330 minutes')) BETWEEN ? AND ?
            GROUP BY b.id
            ORDER BY b.booked_at_utc DESC
            LIMIT 100
            """,
            (*bk_params, win_start, win_end),
        ).fetchall()
    ]

    return {
        "division": div,
        "range_preset": range_preset,
        "date_basis": date_basis,
        "window_ist": {"start": win_start, "end": win_end},
        "last_sync_at_utc": last_sync,
        "tiles": {
            "leads": int(opp_stats["total_leads"] or 0),
            "qualified_opportunities": int(opp_stats["qualified_opps"] or 0),
            "won_opportunities": int(opp_stats["won_opps"] or 0),
            "confirmed_bookings": int(bk_stats["confirmed_bookings"] or 0),
            "fulfilled_bookings": int(bk_stats["fulfilled_bookings"] or 0),
            "cancellations": int(bk_stats["cancelled_bookings"] or 0),
            "net_gbv_paise": int(ff_row["net_gbv_paise"] or 0),
            "recognised_revenue_paise": int(ff_row["recognised_revenue_paise"] or 0),
            "contribution_c1_paise": int(ff_row["c1_paise"] or 0),
            "contribution_c2_paise": int(ff_row["c2_paise"] or 0),
            "collected_cash_paise": collected_cash,
            "receivables_paise": receivables,
            "refunds_paise": refunds_amt,
            "chargebacks_paise": chargebacks_amt,
            "operating_profit_paise": operating_profit,
            "forecast_contribution_paise": int(opp_stats["forecast_contribution_paise"] or 0),
            "pipeline_value_paise": int(opp_stats["pipeline_value_paise"] or 0),
            "total_ad_spend_paise": total_ad_spend,
            "unattributed_ad_spend_paise": max(0, total_ad_spend - allocated_ad_spend),
            "provisional_facts_count": int(ff_row["provisional_facts"] or 0),
            "final_facts_count": int(ff_row["final_facts"] or 0),
        },
        "division_breakdown": div_rows,
        "drilldown": drill_rows,
    }


def upsert_target_in_tx(
    conn: sqlite3.Connection,
    *,
    period: str,
    department_code: str,
    owner_user_id: Optional[str],
    metric_code: str,
    target_value: float,
    weight_pct: float,
    effective_date: str,
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    if actor.role not in ("FOUNDER", "SALES_HEAD", "FINANCE"):
        raise HTTPException(status_code=403, detail="Only Founder, Sales Head, or Finance can configure targets")
    if actor.role == "SALES_HEAD" and actor.department_code != department_code:
        raise HTTPException(status_code=403, detail="Sales Head can only set targets for own division")

    md = conn.execute("SELECT * FROM metric_definitions WHERE code = ?", (metric_code,)).fetchone()
    if not md:
        raise HTTPException(status_code=404, detail=f"Metric definition '{metric_code}' not found")

    prev = conn.execute(
        """
        SELECT COALESCE(MAX(version), 0) FROM targets
        WHERE period = ? AND department_code = ? AND COALESCE(owner_user_id, '') = COALESCE(?, '') AND metric_code = ?
        """,
        (period, department_code, owner_user_id, metric_code),
    ).fetchone()[0]
    if prev > 0:
        conn.execute(
            """
            UPDATE targets SET active = 0
            WHERE period = ? AND department_code = ? AND COALESCE(owner_user_id, '') = COALESCE(?, '') AND metric_code = ?
            """,
            (period, department_code, owner_user_id, metric_code),
        )

    tid = new_uuid()
    now_iso = to_utc_iso(utc_now())
    conn.execute(
        """
        INSERT INTO targets (
            id, period, department_code, owner_user_id, metric_code,
            version, target_value, weight_pct, effective_date, active, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        """,
        (
            tid,
            period,
            department_code,
            owner_user_id,
            metric_code,
            int(prev) + 1,
            float(target_value),
            float(weight_pct),
            effective_date,
            now_iso,
        ),
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="TARGET_SET",
        entity_type="target",
        entity_id=tid,
        after={"period": period, "department_code": department_code, "metric": metric_code, "target_value": target_value, "version": int(prev) + 1},
        correlation_id=correlation_id,
    )
    return dict(conn.execute("SELECT * FROM targets WHERE id = ?", (tid,)).fetchone())


def _measure_actual_metric(
    conn: sqlite3.Connection,
    *,
    metric_code: str,
    period: str,
    department_code: str,
    user_id: Optional[str],
) -> tuple[Optional[float], int]:
    """Compute actual metric & sample size from ledger/CRM. Returns (None, 0) when missing -> PENDING."""
    owner_filter_ff = "AND ff.owner_user_id = ?" if user_id else ""
    owner_filter_o = "AND o.owner_user_id = ?" if user_id else ""
    params_ff: tuple[Any, ...] = (period, department_code, user_id) if user_id else (period, department_code)
    params_o: tuple[Any, ...] = (period, department_code, user_id) if user_id else (period, department_code)

    if metric_code == "CONTRIBUTION":
        row = conn.execute(
            f"""
            SELECT COUNT(1) AS cnt, COALESCE(SUM(ff.c1_paise), 0) AS val
            FROM financial_facts ff
            JOIN bookings b ON b.id = ff.booking_id
            WHERE ff.accounting_period = ? AND ff.department_code = ?
              AND ff.eligible_for_incentive = 1 AND b.is_split_parent = 0 {owner_filter_ff}
            """,
            params_ff,
        ).fetchone()
        if int(row["cnt"]) == 0:
            return None, 0
        return round(int(row["val"]) / 100.0, 2), int(row["cnt"])

    if metric_code == "BOOKINGS":
        row = conn.execute(
            f"""
            SELECT COUNT(DISTINCT b.id) AS cnt
            FROM bookings b
            LEFT JOIN attribution a ON a.booking_id = b.id
            WHERE strftime('%Y-%m', datetime(b.booked_at_utc, '+330 minutes')) = ?
              AND b.department_code = ? AND b.is_split_parent = 0
              AND b.fulfilment_status IN ('confirmed','fulfilled')
              {"AND a.primary_owner_user_id = ?" if user_id else ""}
            """,
            params_ff,
        ).fetchone()
        return float(row["cnt"]), int(row["cnt"])

    if metric_code in ("CONVERSION", "PORTAL_CONVERSION", "PROPOSAL_CONVERSION"):
        row = conn.execute(
            f"""
            SELECT COUNT(1) AS total,
                   SUM(CASE WHEN o.stage = 'WON' THEN 1 ELSE 0 END) AS won
            FROM opportunities o
            WHERE strftime('%Y-%m', datetime(o.created_at_utc, '+330 minutes')) = ?
              AND o.department_code = ?
              AND o.stage NOT IN ('INVALID','DUPLICATE') {owner_filter_o}
            """,
            params_o,
        ).fetchone()
        total = int(row["total"] or 0)
        if total == 0:
            return None, 0
        return round((int(row["won"] or 0) / total) * 100.0, 2), total

    if metric_code in ("COMPLETED_GBV", "CONFIRMED_GBV"):
        status_cond = "b.fulfilment_status = 'fulfilled'" if metric_code == "COMPLETED_GBV" else "b.fulfilment_status IN ('confirmed','fulfilled')"
        row = conn.execute(
            f"""
            SELECT COUNT(1) AS cnt, COALESCE(SUM(ff.net_gbv_paise), 0) AS gbv
            FROM financial_facts ff
            JOIN bookings b ON b.id = ff.booking_id
            WHERE ff.accounting_period = ? AND ff.department_code = ? AND {status_cond}
              AND b.is_split_parent = 0 {owner_filter_ff}
            """,
            params_ff,
        ).fetchone()
        if int(row["cnt"]) == 0:
            return None, 0
        return round(int(row["gbv"]) / 100.0, 2), int(row["cnt"])

    if metric_code == "CAC":
        spend = int(
            conn.execute(
                "SELECT COALESCE(SUM(amount_paise), 0) FROM ad_spend WHERE substr(spend_date_ist, 1, 7) = ?",
                (period,),
            ).fetchone()[0]
        )
        cust_cnt = int(
            conn.execute(
                """
                SELECT COUNT(DISTINCT b.customer_id)
                FROM bookings b
                WHERE strftime('%Y-%m', datetime(b.booked_at_utc, '+330 minutes')) = ?
                  AND b.is_split_parent = 0 AND b.fulfilment_status IN ('confirmed','fulfilled')
                """,
                (period,),
            ).fetchone()[0]
        )
        if cust_cnt == 0:
            return None, 0
        return round((spend / 100.0) / cust_cnt, 2), cust_cnt

    if metric_code == "TRIBE_OCCUPANCY":
        row = conn.execute(
            """
            SELECT COUNT(1) AS cnt,
                   COALESCE(SUM(paid_confirmed_seats), 0) AS paid,
                   COALESCE(SUM(sellable_capacity), 0) AS cap
            FROM departures
            WHERE substr(departure_date, 1, 7) = ? AND status <> 'CANCELLED'
            """,
            (period,),
        ).fetchone()
        if int(row["cnt"]) == 0 or int(row["cap"]) == 0:
            return None, 0
        return round((int(row["paid"]) / int(row["cap"])) * 100.0, 2), int(row["cnt"])

    # Fallback: check if any explicit target actual exists or mark PENDING
    return None, 0


def close_month_scorecard_in_tx(
    conn: sqlite3.Connection,
    *,
    period: str,
    department_code: str,
    user_id: Optional[str],
    company_score: float,
    cooperation_score: float,
    manual_actuals: Optional[dict[str, float]],
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    if actor.role not in ("FOUNDER", "FINANCE"):
        raise HTTPException(status_code=403, detail="Month close restricted to Finance or Founder")

    # Fetch active targets for period + division (user-specific or division-level fallback)
    targets = conn.execute(
        """
        SELECT t.*, m.name AS metric_name, m.unit, m.direction, m.min_sample_size, m.zero_rule_score, m.cap_score, m.data_source
        FROM targets t
        JOIN metric_definitions m ON m.code = t.metric_code
        WHERE t.period = ? AND t.department_code = ? AND t.active = 1
          AND (t.owner_user_id = ? OR t.owner_user_id IS NULL)
        ORDER BY CASE WHEN t.owner_user_id IS NOT NULL THEN 0 ELSE 1 END, t.metric_code
        """,
        (period, department_code, user_id),
    ).fetchall()

    # Deduplicate by metric_code keeping user-specific override if present
    by_metric: dict[str, sqlite3.Row] = {}
    for t in targets:
        if t["metric_code"] not in by_metric:
            by_metric[t["metric_code"]] = t

    if not by_metric:
        raise HTTPException(status_code=404, detail=f"No active targets configured for {department_code} in {period}")

    snapshot: list[dict[str, Any]] = []
    weighted_sum = 0.0
    measured_weight = 0.0
    manual_map = manual_actuals or {}

    for m_code, t in by_metric.items():
        if m_code in manual_map:
            actual_val: Optional[float] = float(manual_map[m_code])
            sample_sz = max(1, int(t["min_sample_size"]))
        else:
            actual_val, sample_sz = _measure_actual_metric(
                conn, metric_code=m_code, period=period, department_code=department_code, user_id=user_id
            )

        cap = float(t["cap_score"])
        if actual_val is None or sample_sz < int(t["min_sample_size"]):
            metric_status = "PENDING"
            score_val: Optional[float] = None
        else:
            metric_status = "MEASURED"
            target_v = float(t["target_value"])
            if t["direction"] == "HIGHER_IS_BETTER":
                raw = (actual_val / target_v * 100.0) if target_v > 0 else 0.0
            else:
                if actual_val == 0:
                    raw = float(t["zero_rule_score"])
                else:
                    raw = (target_v / actual_val) * 100.0
            score_val = round(min(raw, cap), 4)
            weighted_sum += score_val * float(t["weight_pct"])
            measured_weight += float(t["weight_pct"])

        snapshot.append({
            "metric_code": m_code,
            "metric_name": t["metric_name"],
            "unit": t["unit"],
            "direction": t["direction"],
            "weight_pct": float(t["weight_pct"]),
            "target_value": float(t["target_value"]),
            "actual_value": actual_val,
            "sample_size": sample_sz,
            "status": metric_status,
            "score": score_val,
        })

    div_score = round(weighted_sum / measured_weight, 4) if measured_weight > 0 else 0.0
    final_score = round((0.70 * div_score) + (0.20 * float(company_score)) + (0.10 * float(cooperation_score)), 4)
    multiplier = compute_p3_multiplier(final_score)

    prev_ver = int(
        conn.execute(
            "SELECT COALESCE(MAX(version), 0) FROM scorecards WHERE period = ? AND department_code = ? AND COALESCE(user_id,'') = COALESCE(?,'')",
            (period, department_code, user_id),
        ).fetchone()[0]
    )
    sc_id = new_uuid()
    now_iso = to_utc_iso(utc_now())
    conn.execute(
        """
        INSERT INTO scorecards (
            id, period, department_code, user_id, version,
            division_score, company_score, cooperation_score, final_score, p3_multiplier,
            metrics_snapshot_json, status, closed_at_utc, closed_by_user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CLOSED', ?, ?)
        """,
        (
            sc_id,
            period,
            department_code,
            user_id,
            prev_ver + 1,
            div_score,
            float(company_score),
            float(cooperation_score),
            final_score,
            multiplier,
            json.dumps(snapshot),
            now_iso,
            actor.user_id,
        ),
    )

    incentive_run = None
    if user_id:
        target_p3 = TARGET_P3_PAISE.get(department_code, 1500000)
        payout = int(round(target_p3 * multiplier))
        ir_id = new_uuid()
        conn.execute(
            """
            INSERT INTO incentive_runs (
                id, scorecard_id, period, user_id, department_code,
                target_p3_paise, multiplier, computed_payout_paise,
                payroll_status, created_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'FINANCE_PENDING', ?)
            """,
            (ir_id, sc_id, period, user_id, department_code, target_p3, multiplier, payout, now_iso),
        )
        incentive_run = dict(conn.execute("SELECT * FROM incentive_runs WHERE id = ?", (ir_id,)).fetchone())

    enqueue_outbox(
        conn,
        event_type="period.closed",
        aggregate_type="scorecard",
        aggregate_id=sc_id,
        payload={"period": period, "department_code": department_code, "user_id": user_id, "final_score": final_score, "multiplier": multiplier},
        correlation_id=correlation_id,
    )
    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action="PERIOD_CLOSED",
        entity_type="scorecard",
        entity_id=sc_id,
        after={"period": period, "department_code": department_code, "final_score": final_score, "p3_multiplier": multiplier},
        correlation_id=correlation_id,
    )
    sc_row = dict(conn.execute("SELECT * FROM scorecards WHERE id = ?", (sc_id,)).fetchone())
    sc_row["metrics_snapshot"] = snapshot
    sc_row["incentive_run"] = incentive_run
    return sc_row


def advance_incentive_in_tx(
    conn: sqlite3.Connection,
    *,
    incentive_run_id: str,
    action: str,
    delta_paise: int,
    reason: Optional[str],
    actor: AuthPrincipal,
    correlation_id: Optional[str],
) -> dict[str, Any]:
    run = conn.execute("SELECT * FROM incentive_runs WHERE id = ?", (incentive_run_id,)).fetchone()
    if not run:
        raise HTTPException(status_code=404, detail="Incentive run not found")

    now_iso = to_utc_iso(utc_now())
    act = action.upper()

    if act == "FINANCE_VERIFY":
        if actor.role not in ("FINANCE", "FOUNDER"):
            raise HTTPException(status_code=403, detail="Only Finance or Founder can verify incentive run")
        conn.execute("UPDATE incentive_runs SET payroll_status = 'FINANCE_VERIFIED' WHERE id = ?", (incentive_run_id,))
    elif act == "HR_PREPARE":
        if actor.role not in ("HR", "FOUNDER"):
            raise HTTPException(status_code=403, detail="Only HR or Founder can prepare payroll")
        if run["payroll_status"] not in ("FINANCE_VERIFIED", "DISPUTED"):
            raise HTTPException(status_code=409, detail="Finance verification required before HR preparation")
        conn.execute("UPDATE incentive_runs SET payroll_status = 'HR_PREPARED' WHERE id = ?", (incentive_run_id,))
    elif act == "APPROVE":
        if actor.role != "FOUNDER":
            raise HTTPException(status_code=403, detail="Management (Founder) approval required")
        if run["payroll_status"] not in ("HR_PREPARED", "FINANCE_VERIFIED"):
            raise HTTPException(status_code=409, detail="HR preparation required before management approval")
        conn.execute(
            "UPDATE incentive_runs SET payroll_status = 'APPROVED', approved_by_user_id = ?, approved_at_utc = ? WHERE id = ?",
            (actor.user_id, now_iso, incentive_run_id),
        )
    elif act == "EXPORT":
        if actor.role not in ("HR", "FOUNDER"):
            raise HTTPException(status_code=403, detail="Only HR or Founder can export payroll")
        if run["payroll_status"] != "APPROVED":
            raise HTTPException(status_code=409, detail="Incentive run must be APPROVED before payroll export")
        conn.execute(
            "UPDATE incentive_runs SET payroll_status = 'EXPORTED', exported_at_utc = ? WHERE id = ?",
            (now_iso, incentive_run_id),
        )
    elif act == "DISPUTE":
        if actor.user_id != run["user_id"] and actor.role not in ("FOUNDER", "HR"):
            raise HTTPException(status_code=403, detail="Only the incentive owner, HR, or Founder can raise a dispute")
        conn.execute(
            "UPDATE incentive_runs SET payroll_status = 'DISPUTED', dispute_reason = ? WHERE id = ?",
            (reason or "Employee disputed payout computation", incentive_run_id),
        )
    elif act == "ADJUST":
        if actor.role not in ("FINANCE", "HR", "FOUNDER"):
            raise HTTPException(status_code=403, detail="Only Finance, HR, or Founder can post versioned adjustments")
        if not reason:
            raise HTTPException(status_code=422, detail="Adjustment reason is required")
        # Never edit paid/exported payout directly — append versioned adjustment entry!
        prev_v = int(
            conn.execute("SELECT COALESCE(MAX(version), 0) FROM adjustments WHERE incentive_run_id = ?", (incentive_run_id,)).fetchone()[0]
        )
        conn.execute(
            "INSERT INTO adjustments (id, incentive_run_id, version, delta_paise, reason, actor_user_id, created_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (new_uuid(), incentive_run_id, prev_v + 1, int(delta_paise), reason, actor.user_id, now_iso),
        )
    else:
        raise HTTPException(status_code=422, detail=f"Unsupported incentive action '{action}'")

    record_audit(
        conn,
        actor_user_id=actor.user_id,
        actor_role=actor.role,
        action=f"INCENTIVE_{act}",
        entity_type="incentive_run",
        entity_id=incentive_run_id,
        after={"action": act, "delta_paise": delta_paise, "reason": reason},
        reason=reason,
        correlation_id=correlation_id,
    )
    row = dict(conn.execute("SELECT * FROM incentive_runs WHERE id = ?", (incentive_run_id,)).fetchone())
    adjs = [dict(a) for a in conn.execute("SELECT * FROM adjustments WHERE incentive_run_id = ? ORDER BY version", (incentive_run_id,)).fetchall()]
    row["adjustments"] = adjs
    row["net_payable_paise"] = int(row["computed_payout_paise"]) + sum(int(a["delta_paise"]) for a in adjs)
    return row
