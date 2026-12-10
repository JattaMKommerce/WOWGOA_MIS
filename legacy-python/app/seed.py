import json
import sqlite3
from datetime import timedelta

from app.config import DEFAULT_SLA_CONFIG, DIVISION_KPI_WEIGHTS
from app.db import db
from app.security import AuthPrincipal, hash_password
from app.services.dashboards_kpis import close_month_scorecard_in_tx
from app.services.finance_reconciliation import fulfil_booking_in_tx, ingest_payment_event_in_tx
from app.services.ingestion_routing import (
    create_or_ingest_lead,
    log_opportunity_activity_in_tx,
    transition_opportunity_stage_in_tx,
)
from app.services.quotes_bookings import (
    accept_quote_and_create_booking_in_tx,
    create_quote_version_in_tx,
)
from app.services.workers_automation import dispatch_outbox_in_tx, run_p1_automation_sweep_in_tx
from app.utils import ist_period_from_utc, new_uuid, to_ist_datetime, to_utc_iso, utc_now

DEMO_PASSWORD = "wowgoa-mis-2026"

METRIC_CATALOG = [
    ("CONTRIBUTION", "Net Contribution (C1)", "INR", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "financial_facts"),
    ("BOOKINGS", "Confirmed/Fulfilled Bookings", "count", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "bookings"),
    ("PORTAL_CONVERSION", "Portal Checkout Conversion", "%", "HIGHER_IS_BETTER", 3, 120.0, 120.0, "opportunities"),
    ("CONVERSION", "Lead Conversion Rate", "%", "HIGHER_IS_BETTER", 3, 120.0, 120.0, "opportunities"),
    ("CAC", "Customer Acquisition Cost", "INR", "LOWER_IS_BETTER", 2, 120.0, 120.0, "ad_spend/bookings"),
    ("MARKETING_RETURN", "Margin ROAS", "ratio", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "financial_facts/ad_spend"),
    ("REPEAT_RECOVERY", "Repeat & Recovery Share", "%", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "bookings"),
    ("RESPONSE_SLA", "5-Min Response SLA Compliance", "%", "HIGHER_IS_BETTER", 3, 120.0, 120.0, "opportunities.sla"),
    ("FOLLOWUP_CRM", "CRM Task & Follow-up Hygiene", "%", "HIGHER_IS_BETTER", 3, 120.0, 120.0, "tasks/activities"),
    ("CROSS_SELL", "Cross-sell Attach Rate", "%", "HIGHER_IS_BETTER", 2, 120.0, 120.0, "booking_items"),
    ("SATISFACTION", "Customer CSAT Score", "score", "HIGHER_IS_BETTER", 2, 120.0, 120.0, "reviews"),
    ("COMPLETED_GBV", "Completed B2B Net GBV", "INR", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "financial_facts"),
    ("ACTIVATED_AGENTS", "Activated Travel Agents", "count", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "partners"),
    ("PRODUCTIVE_AGENTS", "Productive Repeat Agents", "count", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "bookings"),
    ("RETENTION", "Agent Retention Rate", "%", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "partners"),
    ("COLLECTION", "Credit Collection Efficiency", "%", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "payments"),
    ("MARKETS", "Source Markets Covered", "count", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "accounts"),
    ("CONFIRMED_GBV", "Confirmed Groups/Tribe GBV", "INR", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "financial_facts"),
    ("CORPORATE_ACCOUNTS", "Active Corporate Accounts", "count", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "accounts"),
    ("PIPELINE", "Qualified Group Pipeline", "INR", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "opportunities"),
    ("PROPOSAL_CONVERSION", "Proposal Win Rate", "%", "HIGHER_IS_BETTER", 2, 120.0, 120.0, "quotes"),
    ("TRIBE_OCCUPANCY", "Tribe Departure Seat Occupancy", "%", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "departures"),
    ("SATISFACTION_EXECUTION", "Trip Execution & CSAT", "score", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "departures"),
    ("REPEATS", "Repeat Corporate / Tribe Ratio", "%", "HIGHER_IS_BETTER", 1, 120.0, 120.0, "bookings"),
]


def seed_if_empty(force_reset: bool = False) -> dict[str, str]:
    if force_reset and db.db_path.exists():
        db.db_path.unlink()
    db.run_migrations()

    with db.read_conn() as conn:
        count = int(conn.execute("SELECT COUNT(1) FROM users").fetchone()[0])
        if count > 0:
            return {"status": "already_seeded"}

    now_dt = utc_now()
    now_iso = to_utc_iso(now_dt)
    ist_today = to_ist_datetime(now_dt).date()
    period = ist_period_from_utc(now_dt)
    pw_hash = hash_password(DEMO_PASSWORD)

    with db.transaction() as conn:
        # 1. Departments
        dept_defs = [
            ("ONLINE", "Online Sales & Growth", 1),
            ("ASSISTED", "Direct & Assisted Sales", 1),
            ("B2B", "B2B & Channel Sales", 1),
            ("GROUPS_MICE_TRIBE", "Groups, MICE & Tribe", 1),
            ("REVIEW", "Identity & Attribution Review Queue", 0),
            ("OPERATIONS", "Supply & Trip Operations", 0),
            ("FINANCE", "Finance & Accounts", 0),
            ("MARKETING", "Growth & Performance Marketing", 0),
            ("HR", "Human Resources & Payroll", 0),
            ("IT", "IT & Platform Governance", 0),
        ]
        dept_ids: dict[str, str] = {}
        for code, name, is_rev in dept_defs:
            did = new_uuid()
            dept_ids[code] = did
            cal = DEFAULT_SLA_CONFIG.get(code, {})
            conn.execute(
                "INSERT INTO departments (id, code, name, is_revenue_owner, sla_calendar_json, created_at_utc) VALUES (?, ?, ?, ?, ?, ?)",
                (did, code, name, is_rev, json.dumps(cal), now_iso),
            )

        # 2. Roles
        for r_code, desc in [
            ("FOUNDER", "All divisions, consolidated finances and approval"),
            ("SALES_HEAD", "Own division, team, targets and permitted costs"),
            ("EXECUTIVE", "Assigned leads, quotes, tasks; no payroll or unrestricted export"),
            ("MARKETING", "Campaigns and aggregate attribution; minimal contact access"),
            ("OPERATIONS", "Confirmed booking fulfilment, supplier and trip data"),
            ("FINANCE", "Finance reconciliation, ledger and month close"),
            ("HR", "Approved scorecards and payroll export"),
            ("IT", "Least privilege platform/service governance; no unrestricted PII"),
            ("AI", "Scoped automation agent; logged actions only"),
        ]:
            conn.execute(
                "INSERT INTO roles (role_code, description, permissions_json) VALUES (?, ?, '[]')",
                (r_code, desc),
            )

        # 3. Users across all 8 roles & 4 divisions
        users_spec = [
            ("founder@wowgoa.in", "Aarav Naik (Founder)", "ONLINE", "FOUNDER", ["ALL"]),
            ("head.online@wowgoa.in", "Rhea D'Souza (Head - Online)", "ONLINE", "SALES_HEAD", ["STAY", "ACTIVITY"]),
            ("head.assisted@wowgoa.in", "Vikram Kamat (Head - Assisted)", "ASSISTED", "SALES_HEAD", ["PACKAGE", "STAY"]),
            ("exec1.assisted@wowgoa.in", "Neha Sawant (Assisted Exec 1)", "ASSISTED", "EXECUTIVE", ["PACKAGE", "STAY", "ACTIVITY"]),
            ("exec2.assisted@wowgoa.in", "Rohan Dessai (Assisted Exec 2)", "ASSISTED", "EXECUTIVE", ["PACKAGE", "TRANSFER"]),
            ("head.b2b@wowgoa.in", "Meera Shirodkar (Head - B2B)", "B2B", "SALES_HEAD", ["PACKAGE", "CORPORATE"]),
            ("exec.b2b@wowgoa.in", "Karan Prabhudesai (B2B Exec)", "B2B", "EXECUTIVE", ["PACKAGE", "STAY"]),
            ("head.tribe@wowgoa.in", "Siddharth Vernekar (Head - Tribe & MICE)", "GROUPS_MICE_TRIBE", "SALES_HEAD", ["TRIBE", "MICE"]),
            ("exec.tribe@wowgoa.in", "Ananya Gaonkar (Tribe Captain & Sales)", "GROUPS_MICE_TRIBE", "EXECUTIVE", ["TRIBE", "CORPORATE"]),
            ("marketing@wowgoa.in", "Priya Kulkarni (Growth Marketing)", "MARKETING", "MARKETING", []),
            ("ops@wowgoa.in", "Suresh Borkar (Trip Operations)", "OPERATIONS", "OPERATIONS", []),
            ("finance@wowgoa.in", "Deepak Pai (Finance Controller)", "FINANCE", "FINANCE", []),
            ("hr@wowgoa.in", "Kavita Nadkarni (HR & Payroll)", "HR", "HR", []),
            ("it@wowgoa.in", "Nikhil Joshi (IT Service Admin)", "IT", "IT", []),
        ]
        user_ids: dict[str, str] = {}
        principals: dict[str, AuthPrincipal] = {}
        for email, full_name, dept_code, role, skills in users_spec:
            uid = new_uuid()
            user_ids[email] = uid
            conn.execute(
                """
                INSERT INTO users (id, email, full_name, department_id, role, active, shift_code, skills_json, password_hash, mfa_enabled, created_at_utc)
                VALUES (?, ?, ?, ?, ?, 1, 'IST_DAY', ?, ?, 1, ?)
                """,
                (uid, email, full_name, dept_ids[dept_code], role, json.dumps(skills), pw_hash, now_iso),
            )
            principals[email] = AuthPrincipal(
                user_id=uid,
                email=email,
                full_name=full_name,
                role=role,
                department_id=dept_ids[dept_code],
                department_code=dept_code,
            )

        founder = principals["founder@wowgoa.in"]
        finance = principals["finance@wowgoa.in"]
        ops = principals["ops@wowgoa.in"]

        # 4. Campaigns & Ad Spend
        camp_google_id = new_uuid()
        camp_meta_id = new_uuid()
        conn.execute(
            "INSERT INTO campaigns (id, external_campaign_id, platform, name, utm_source, utm_medium, utm_campaign, active, created_at_utc) VALUES (?, 'GADS-GOA-2026', 'GOOGLE_ADS', 'Google Search - Goa Packages', 'google', 'cpc', 'goa_escape_2026', 1, ?)",
            (camp_google_id, now_iso),
        )
        conn.execute(
            "INSERT INTO campaigns (id, external_campaign_id, platform, name, utm_source, utm_medium, utm_campaign, active, created_at_utc) VALUES (?, 'META-TRIBE-2026', 'META', 'Meta Reels - WOWGOA Tribe', 'meta', 'paid_social', 'tribe_community_2026', 1, ?)",
            (camp_meta_id, now_iso),
        )
        conn.execute(
            "INSERT INTO ad_spend (id, campaign_id, spend_date_ist, currency, amount_paise, impressions, clicks, imported_at_utc) VALUES (?, ?, ?, 'INR', 150000, 18500, 620, ?)",
            (new_uuid(), camp_google_id, ist_today.isoformat(), now_iso),
        )
        conn.execute(
            "INSERT INTO ad_spend (id, campaign_id, spend_date_ist, currency, amount_paise, impressions, clicks, imported_at_utc) VALUES (?, ?, ?, 'INR', 120000, 24000, 740, ?)",
            (new_uuid(), camp_meta_id, ist_today.isoformat(), now_iso),
        )

        # 5. B2B & Corporate Accounts
        b2b_verified_id = new_uuid()
        b2b_pending_id = new_uuid()
        corp_id = new_uuid()
        conn.execute(
            "INSERT INTO accounts (id, name, account_type, verification_status, gstin, city, contract_tier, credit_limit_paise, credit_days, owner_user_id, created_at_utc) VALUES (?, 'GoaHorizon Travels Pvt Ltd', 'B2B_AGENCY', 'verified', '30AABCG1234F1Z5', 'Mumbai', 'GOLD', 50000000, 15, ?, ?)",
            (b2b_verified_id, user_ids["exec.b2b@wowgoa.in"], now_iso),
        )
        conn.execute(
            "INSERT INTO partners (id, account_id, contact_name, phone_e164, email, contracted_commission_bps, verified_at_utc, active) VALUES (?, ?, 'Rajesh Mehta', '+919820011223', 'ops@goahorizon.in', 1200, ?, 1)",
            (new_uuid(), b2b_verified_id, now_iso),
        )
        conn.execute(
            "INSERT INTO accounts (id, name, account_type, verification_status, gstin, city, contract_tier, credit_limit_paise, credit_days, owner_user_id, created_at_utc) VALUES (?, 'Konkan Escapes Agency', 'B2B_AGENCY', 'pending', '27AABCK8821D1Z2', 'Pune', 'STANDARD', 0, 0, ?, ?)",
            (b2b_pending_id, user_ids["exec.b2b@wowgoa.in"], now_iso),
        )
        conn.execute(
            "INSERT INTO partners (id, account_id, contact_name, phone_e164, email, contracted_commission_bps, active) VALUES (?, ?, 'Sneha Kulkarni', '+919822998877', 'hello@konkanescapes.in', 1000, 1)",
            (new_uuid(), b2b_pending_id),
        )
        conn.execute(
            "INSERT INTO accounts (id, name, account_type, verification_status, gstin, city, contract_tier, credit_limit_paise, credit_days, owner_user_id, created_at_utc) VALUES (?, 'FinTech Labs India Pvt Ltd', 'CORPORATE', 'verified', '29AABCF4410K1Z9', 'Bengaluru', 'ENTERPRISE', 100000000, 30, ?, ?)",
            (corp_id, user_ids["head.tribe@wowgoa.in"], now_iso),
        )

        # 6. Tribe Departures
        dep_dec01 = new_uuid()
        dep_dec15 = new_uuid()
        conn.execute(
            "INSERT INTO departures (id, code, title, destination, departure_date, return_date, sellable_capacity, paid_confirmed_seats, captain_user_id, status, created_at_utc) VALUES (?, 'TRIBE-GOA-DEC01', 'WOWGOA Tribe: South Goa Coastal Drift', 'South Goa', ?, ?, 20, 8, ?, 'GUARANTEED', ?)",
            (dep_dec01, (ist_today + timedelta(days=10)).isoformat(), (ist_today + timedelta(days=14)).isoformat(), user_ids["exec.tribe@wowgoa.in"], now_iso),
        )
        conn.execute(
            "INSERT INTO departures (id, code, title, destination, departure_date, return_date, sellable_capacity, paid_confirmed_seats, captain_user_id, status, created_at_utc) VALUES (?, 'TRIBE-GOA-DEC15', 'WOWGOA Tribe: Dudhsagar & Heritage Trail', 'North & East Goa', ?, ?, 24, 4, ?, 'OPEN', ?)",
            (dep_dec15, (ist_today + timedelta(days=24)).isoformat(), (ist_today + timedelta(days=28)).isoformat(), user_ids["exec.tribe@wowgoa.in"], now_iso),
        )

        # 7. Seed Worked Financial Example from Spec Page 5 (Assisted + Google Ads)
        # Rs. 20,000 ex-tax GBV | Rs. 3,000 Agency Commission | Rs. 400 Gateway | Rs. 200 Var Cost -> C1 = Rs. 2,400 | Rs. 500 Ads -> C2 = Rs. 1,900
        lead_a = create_or_ingest_lead(
            conn,
            payload={
                "full_name": "Aditi Sharma",
                "phone": "9820112233",
                "email": "aditi.sharma@example.com",
                "city": "Mumbai",
                "product_code": "GOA-LUX-3N",
                "product_category": "PACKAGE",
                "requirement_summary": "3N North Goa Boutique Villa Stay",
                "travel_start_date": (ist_today + timedelta(days=12)).isoformat(),
                "travel_end_date": (ist_today + timedelta(days=15)).isoformat(),
                "pax_count": 2,
                "budget_paise": 2000000,
                "source_channel": "GOOGLE_ADS",
                "utm_source": "google",
                "utm_medium": "cpc",
                "utm_campaign": "goa_escape_2026",
                "external_campaign_id": "GADS-GOA-2026",
                "click_id": "gclid_demo_1001",
            },
            provider="google_ads",
            external_event_id="seed-lead-assisted-1",
            actor_user_id=founder.user_id,
            actor_role="FOUNDER",
            correlation_id="seed-1",
            auto_assign=True,
        )
        opp_a = lead_a["opportunity_id"]
        log_opportunity_activity_in_tx(
            conn,
            opportunity_id=opp_a,
            activity_type="CALL",
            summary="Spoke with Aditi, confirmed Candolim villa availability",
            contact_result="CONNECTED",
            external_ref="call-seed-1",
            occurred_at_utc=now_iso,
            actor=principals["exec1.assisted@wowgoa.in"],
            correlation_id="seed-1",
        )
        q_a = create_quote_version_in_tx(
            conn,
            opportunity_id=opp_a,
            quote_id=None,
            availability_status="CONFIRMED_AVAILABILITY",
            items=[{
                "product_code": "GOA-LUX-3N",
                "product_name": "3N Candolim Boutique Villa (Agency)",
                "vendor_code": "VND-CANDOLIM-01",
                "accounting_model": "AGENCY",
                "quantity": 1,
                "unit_rate_paise": 2000000,  # Rs. 20,000 ex-tax
                "tax_paise": 240000,         # Rs. 2,400 GST
                "vendor_cost_paise": 1700000 # Rs. 17,000 vendor payout -> Rs. 3,000 commission!
            }],
            discount_paise=0,
            payment_mode="PREPAID",
            cancellation_terms="Free cancellation up to 7 days prior",
            valid_until_utc=to_utc_iso(now_dt + timedelta(days=5)),
            actor=principals["exec1.assisted@wowgoa.in"],
            correlation_id="seed-1",
        )
        bk_a = accept_quote_and_create_booking_in_tx(
            conn,
            quote_id=q_a["id"],
            version_number=1,
            external_booking_id="WG-2026-1001",
            split_children=None,
            actor=principals["exec1.assisted@wowgoa.in"],
            correlation_id="seed-1",
        )["bookings"][0]
        ingest_payment_event_in_tx(
            conn,
            booking_id=bk_a["id"],
            external_booking_id=None,
            provider="razorpay",
            provider_reference="pay_rzp_seed_1001",
            amount_paise=2240000,
            gateway_fee_paise=40000, # Rs. 400 gateway fee
            currency="INR",
            status_val="paid",
            cash_date_utc=now_iso,
            actor=finance,
            correlation_id="seed-1",
        )
        # Add Rs. 200 variable cost & Rs. 500 allocated ad spend -> C1 = Rs. 2,400, C2 = Rs. 1,900!
        from app.services.finance_reconciliation import _post_cost_delta_fact
        _post_cost_delta_fact(
            conn,
            booking_id=bk_a["id"],
            variable_cost_delta=20000,
            ad_cost_delta=50000,
            margin_status="final",
            now_iso=now_iso,
        )
        conn.execute(
            "INSERT INTO allocations (id, booking_id, campaign_id, allocation_type, amount_paise, accounting_period, rule_note, recorded_at_utc) VALUES (?, ?, ?, 'AD_SPEND', 50000, ?, 'Proportional Google Ads allocation', ?)",
            (new_uuid(), bk_a["id"], camp_google_id, period, now_iso),
        )
        fulfil_booking_in_tx(conn, booking_id=bk_a["id"], actor=ops, correlation_id="seed-1")

        # 8. Seed Verified B2B Booking
        lead_b2b = create_or_ingest_lead(
            conn,
            payload={
                "full_name": "Rajesh Mehta (GoaHorizon Client)",
                "phone": "9820011223",
                "email": "ops@goahorizon.in",
                "city": "Mumbai",
                "account_id": b2b_verified_id,
                "product_code": "GOA-RESORT-4N",
                "product_category": "PACKAGE",
                "requirement_summary": "4N South Goa Luxury Resort Group of 8",
                "travel_start_date": (ist_today + timedelta(days=18)).isoformat(),
                "travel_end_date": (ist_today + timedelta(days=22)).isoformat(),
                "pax_count": 8,
                "budget_paise": 12000000,
                "source_channel": "B2B_API",
            },
            provider="b2b_api",
            external_event_id="seed-lead-b2b-1",
            actor_user_id=founder.user_id,
            actor_role="FOUNDER",
            correlation_id="seed-2",
            auto_assign=True,
        )
        q_b2b = create_quote_version_in_tx(
            conn,
            opportunity_id=lead_b2b["opportunity_id"],
            quote_id=None,
            availability_status="CONFIRMED_AVAILABILITY",
            items=[{
                "product_code": "GOA-RESORT-4N",
                "product_name": "4N Resort Contracted B2B Allotment",
                "accounting_model": "AGENCY",
                "quantity": 1,
                "unit_rate_paise": 12000000,
                "tax_paise": 1440000,
                "vendor_cost_paise": 10200000,
            }],
            discount_paise=0,
            payment_mode="PREPAID",
            cancellation_terms="B2B 14-day contracted release",
            valid_until_utc=to_utc_iso(now_dt + timedelta(days=7)),
            actor=principals["exec.b2b@wowgoa.in"],
            correlation_id="seed-2",
        )
        bk_b2b = accept_quote_and_create_booking_in_tx(
            conn,
            quote_id=q_b2b["id"],
            version_number=1,
            external_booking_id="WG-2026-B2B-2001",
            split_children=None,
            actor=principals["exec.b2b@wowgoa.in"],
            correlation_id="seed-2",
        )["bookings"][0]
        ingest_payment_event_in_tx(
            conn,
            booking_id=bk_b2b["id"],
            external_booking_id=None,
            provider="razorpay",
            provider_reference="pay_rzp_b2b_2001",
            amount_paise=13440000,
            gateway_fee_paise=180000,
            currency="INR",
            status_val="paid",
            cash_date_utc=now_iso,
            actor=finance,
            correlation_id="seed-2",
        )
        fulfil_booking_in_tx(conn, booking_id=bk_b2b["id"], actor=ops, correlation_id="seed-2")

        # 9. Seed WOWGOA Tribe Booking (even if originated via Meta/Agent -> Tribe wins!)
        lead_tribe = create_or_ingest_lead(
            conn,
            payload={
                "full_name": "Kabir Malhotra",
                "phone": "9811223344",
                "email": "kabir.m@example.com",
                "city": "Delhi",
                "departure_id": dep_dec01,
                "product_code": "TRIBE-GOA-DEC01",
                "product_category": "TRIBE",
                "requirement_summary": "WOWGOA Tribe South Goa Dec Batch - 2 Seats",
                "travel_start_date": (ist_today + timedelta(days=10)).isoformat(),
                "travel_end_date": (ist_today + timedelta(days=14)).isoformat(),
                "pax_count": 2,
                "budget_paise": 3800000,
                "source_channel": "META",
                "utm_source": "meta",
                "utm_medium": "paid_social",
                "external_campaign_id": "META-TRIBE-2026",
                "click_id": "fbclid_tribe_3001",
                "is_tribe": True,
            },
            provider="meta",
            external_event_id="seed-lead-tribe-1",
            actor_user_id=founder.user_id,
            actor_role="FOUNDER",
            correlation_id="seed-3",
            auto_assign=True,
        )
        q_tribe = create_quote_version_in_tx(
            conn,
            opportunity_id=lead_tribe["opportunity_id"],
            quote_id=None,
            availability_status="CONFIRMED_AVAILABILITY",
            items=[{
                "product_code": "TRIBE-GOA-DEC01",
                "product_name": "WOWGOA Tribe Coastal Drift (Principal Package)",
                "accounting_model": "PRINCIPAL",
                "quantity": 2,
                "unit_rate_paise": 1900000,
                "tax_paise": 190000,
                "vendor_cost_paise": 1200000,
            }],
            discount_paise=0,
            payment_mode="PREPAID",
            cancellation_terms="Tribe fixed-departure non-refundable within 10 days",
            valid_until_utc=to_utc_iso(now_dt + timedelta(days=5)),
            actor=principals["exec.tribe@wowgoa.in"],
            correlation_id="seed-3",
        )
        bk_tribe = accept_quote_and_create_booking_in_tx(
            conn,
            quote_id=q_tribe["id"],
            version_number=1,
            external_booking_id="WG-2026-TRB-3001",
            split_children=None,
            actor=principals["exec.tribe@wowgoa.in"],
            correlation_id="seed-3",
        )["bookings"][0]
        ingest_payment_event_in_tx(
            conn,
            booking_id=bk_tribe["id"],
            external_booking_id=None,
            provider="razorpay",
            provider_reference="pay_rzp_tribe_3001",
            amount_paise=3990000,
            gateway_fee_paise=60000,
            currency="INR",
            status_val="paid",
            cash_date_utc=now_iso,
            actor=finance,
            correlation_id="seed-3",
        )

        # 10. Seed Online Self-Service Booking + Unmatched Payment Exception for Finance Queue
        lead_online = create_or_ingest_lead(
            conn,
            payload={
                "full_name": "Nisha Menon",
                "phone": "9900112233",
                "email": "nisha.menon@example.com",
                "city": "Bengaluru",
                "product_code": "ACT-SCUBA-GRANDE",
                "product_category": "ACTIVITY",
                "requirement_summary": "Grande Island Scuba + Watersports Self-Service",
                "travel_start_date": (ist_today + timedelta(days=6)).isoformat(),
                "travel_end_date": (ist_today + timedelta(days=6)).isoformat(),
                "pax_count": 2,
                "budget_paise": 900000,
                "source_channel": "PORTAL_SELF_SERVICE",
                "utm_source": "google",
                "utm_medium": "cpc",
                "external_campaign_id": "GADS-GOA-2026",
                "self_service": True,
            },
            provider="portal",
            external_event_id="seed-lead-online-1",
            actor_user_id=founder.user_id,
            actor_role="FOUNDER",
            correlation_id="seed-4",
            auto_assign=False,
        )
        q_on = create_quote_version_in_tx(
            conn,
            opportunity_id=lead_online["opportunity_id"],
            quote_id=None,
            availability_status="CONFIRMED_AVAILABILITY",
            items=[{
                "product_code": "ACT-SCUBA-GRANDE",
                "product_name": "Grande Island Scuba Combo (x2)",
                "accounting_model": "AGENCY",
                "quantity": 2,
                "unit_rate_paise": 450000,
                "tax_paise": 81000,
                "vendor_cost_paise": 340000,
            }],
            discount_paise=0,
            payment_mode="PREPAID",
            cancellation_terms="24h reschedule permitted",
            valid_until_utc=to_utc_iso(now_dt + timedelta(days=2)),
            actor=principals["head.online@wowgoa.in"],
            correlation_id="seed-4",
        )
        bk_on = accept_quote_and_create_booking_in_tx(
            conn,
            quote_id=q_on["id"],
            version_number=1,
            external_booking_id="WG-2026-ONL-4001",
            split_children=None,
            actor=principals["head.online@wowgoa.in"],
            correlation_id="seed-4",
        )["bookings"][0]
        ingest_payment_event_in_tx(
            conn,
            booking_id=bk_on["id"],
            external_booking_id=None,
            provider="razorpay",
            provider_reference="pay_rzp_online_4001",
            amount_paise=981000,
            gateway_fee_paise=19000,
            currency="INR",
            status_val="paid",
            cash_date_utc=now_iso,
            actor=finance,
            correlation_id="seed-4",
        )

        # 11. Seed Open Pipeline Leads across Kanban & Corporate MICE
        lead_open = create_or_ingest_lead(
            conn,
            payload={
                "full_name": "Devansh Kapoor",
                "phone": "9845009845",
                "email": "devansh.k@example.com",
                "city": "Pune",
                "product_code": "GOA-HONEYMOON-5N",
                "product_category": "PACKAGE",
                "requirement_summary": "5N Private Pool Villa + Yacht Sunset",
                "travel_start_date": (ist_today + timedelta(days=25)).isoformat(),
                "travel_end_date": (ist_today + timedelta(days=30)).isoformat(),
                "pax_count": 2,
                "budget_paise": 8500000,
                "source_channel": "WHATSAPP",
            },
            provider="whatsapp",
            external_event_id="seed-lead-open-1",
            actor_user_id=founder.user_id,
            actor_role="FOUNDER",
            correlation_id="seed-5",
            auto_assign=True,
        )
        transition_opportunity_stage_in_tx(
            conn,
            opportunity_id=lead_open["opportunity_id"],
            to_stage="QUALIFIED",
            reason="Budget and travel dates verified via WhatsApp",
            reopen_at_utc=None,
            expected_version=2,
            actor=principals["exec2.assisted@wowgoa.in"],
            correlation_id="seed-5",
        )

        create_or_ingest_lead(
            conn,
            payload={
                "full_name": "FinTech Labs Annual Offsite",
                "phone": "9880112233",
                "email": "events@fintechlabs.in",
                "city": "Bengaluru",
                "account_id": corp_id,
                "product_code": "MICE-GOA-OFFSITE",
                "product_category": "MICE",
                "requirement_summary": "80-pax Corporate Offsite + Gala Dinner",
                "travel_start_date": (ist_today + timedelta(days=40)).isoformat(),
                "travel_end_date": (ist_today + timedelta(days=43)).isoformat(),
                "pax_count": 80,
                "room_blocks": 40,
                "event_requirements": "AV conference hall + beach gala",
                "payment_deadline": (ist_today + timedelta(days=20)).isoformat(),
                "group_cost_paise": 28000000,
                "budget_paise": 35000000,
                "source_channel": "CORPORATE_FORM",
                "is_group": True,
            },
            provider="crm_manual",
            external_event_id="seed-lead-mice-1",
            actor_user_id=founder.user_id,
            actor_role="FOUNDER",
            correlation_id="seed-6",
            auto_assign=True,
        )

        # 12. Metric definitions & Targets for current period across all 4 divisions
        for code, name, unit, direction, min_samp, zero_s, cap_s, src in METRIC_CATALOG:
            conn.execute(
                "INSERT INTO metric_definitions (code, name, unit, direction, min_sample_size, zero_rule_score, cap_score, data_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (code, name, unit, direction, min_samp, zero_s, cap_s, src),
            )

        default_targets = {
            "CONTRIBUTION": 2500.0,
            "BOOKINGS": 2.0,
            "PORTAL_CONVERSION": 25.0,
            "CONVERSION": 35.0,
            "CAC": 2000.0,
            "MARKETING_RETURN": 2.5,
            "REPEAT_RECOVERY": 15.0,
            "RESPONSE_SLA": 90.0,
            "FOLLOWUP_CRM": 90.0,
            "CROSS_SELL": 15.0,
            "SATISFACTION": 4.5,
            "COMPLETED_GBV": 100000.0,
            "ACTIVATED_AGENTS": 2.0,
            "PRODUCTIVE_AGENTS": 1.0,
            "RETENTION": 85.0,
            "COLLECTION": 95.0,
            "MARKETS": 2.0,
            "CONFIRMED_GBV": 30000.0,
            "CORPORATE_ACCOUNTS": 1.0,
            "PIPELINE": 250000.0,
            "PROPOSAL_CONVERSION": 40.0,
            "TRIBE_OCCUPANCY": 60.0,
            "SATISFACTION_EXECUTION": 4.6,
            "REPEATS": 10.0,
        }
        for div, weights in DIVISION_KPI_WEIGHTS.items():
            for m_code, w_pct in weights.items():
                conn.execute(
                    "INSERT INTO targets (id, period, department_code, owner_user_id, metric_code, version, target_value, weight_pct, effective_date, active, created_at_utc) VALUES (?, ?, ?, NULL, ?, 1, ?, ?, ?, 1, ?)",
                    (new_uuid(), period, div, m_code, default_targets[m_code], w_pct, ist_today.replace(day=1).isoformat(), now_iso),
                )

        # Close sample Assisted Executive scorecard so Payroll workflow is populated out of box!
        close_month_scorecard_in_tx(
            conn,
            period=period,
            department_code="ASSISTED",
            user_id=user_ids["exec1.assisted@wowgoa.in"],
            company_score=96.0,
            cooperation_score=100.0,
            manual_actuals={"RESPONSE_SLA": 95.0, "FOLLOWUP_CRM": 92.0, "CROSS_SELL": 18.0, "SATISFACTION": 4.7},
            actor=finance,
            correlation_id="seed-scorecard",
        )

        dispatch_outbox_in_tx(conn)
        run_p1_automation_sweep_in_tx(conn)

    return {"status": "seeded", "period": period, "demo_password": DEMO_PASSWORD}
