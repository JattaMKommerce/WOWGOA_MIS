-- ============================================================================
-- WOWGOA.in / SALES COMMAND CENTRE — SQLite Parity Schema (Local Runtime)
-- Mirrors PostgreSQL DDL 1:1 with UUID TEXT keys, INTEGER paise, UTC ISO-8601
-- ============================================================================

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS departments (
    id TEXT PRIMARY KEY,
    code TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    is_revenue_owner INTEGER NOT NULL DEFAULT 0,
    sla_calendar_json TEXT NOT NULL DEFAULT '{}',
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    full_name TEXT NOT NULL,
    department_id TEXT NOT NULL REFERENCES departments(id),
    manager_id TEXT REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('FOUNDER','SALES_HEAD','EXECUTIVE','MARKETING','OPERATIONS','FINANCE','HR','IT','AI')),
    active INTEGER NOT NULL DEFAULT 1,
    shift_code TEXT NOT NULL DEFAULT 'IST_DAY',
    skills_json TEXT NOT NULL DEFAULT '[]',
    password_hash TEXT NOT NULL,
    mfa_enabled INTEGER NOT NULL DEFAULT 1,
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
    role_code TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    permissions_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    full_name TEXT NOT NULL,
    primary_phone_e164 TEXT UNIQUE,
    primary_email TEXT UNIQUE,
    city TEXT,
    is_ambiguous_flag INTEGER NOT NULL DEFAULT 0,
    created_at_utc TEXT NOT NULL,
    updated_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id),
    account_id TEXT,
    contact_type TEXT NOT NULL CHECK (contact_type IN ('PHONE','EMAIL','WHATSAPP')),
    normalized_value TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 1,
    created_at_utc TEXT NOT NULL,
    UNIQUE (contact_type, normalized_value)
);

CREATE TABLE IF NOT EXISTS consents (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id),
    purpose TEXT NOT NULL,
    consent_version TEXT NOT NULL,
    granted INTEGER NOT NULL,
    opt_out INTEGER NOT NULL DEFAULT 0,
    source_channel TEXT NOT NULL,
    recorded_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    account_type TEXT NOT NULL CHECK (account_type IN ('B2B_AGENCY','CORPORATE','GROUP')),
    verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','verified','suspended','rejected')),
    gstin TEXT,
    city TEXT,
    contract_tier TEXT NOT NULL DEFAULT 'STANDARD',
    credit_limit_paise INTEGER NOT NULL DEFAULT 0,
    credit_days INTEGER NOT NULL DEFAULT 0,
    owner_user_id TEXT REFERENCES users(id),
    version INTEGER NOT NULL DEFAULT 1,
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS partners (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    contact_name TEXT NOT NULL,
    phone_e164 TEXT,
    email TEXT,
    contracted_commission_bps INTEGER NOT NULL DEFAULT 1000,
    verified_at_utc TEXT,
    active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS campaigns (
    id TEXT PRIMARY KEY,
    external_campaign_id TEXT UNIQUE NOT NULL,
    platform TEXT NOT NULL,
    name TEXT NOT NULL,
    utm_source TEXT,
    utm_medium TEXT,
    utm_campaign TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ad_spend (
    id TEXT PRIMARY KEY,
    campaign_id TEXT NOT NULL REFERENCES campaigns(id),
    spend_date_ist TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
    impressions INTEGER NOT NULL DEFAULT 0,
    clicks INTEGER NOT NULL DEFAULT 0,
    imported_at_utc TEXT NOT NULL,
    UNIQUE (campaign_id, spend_date_ist)
);

CREATE TABLE IF NOT EXISTS touchpoints (
    id TEXT PRIMARY KEY,
    customer_id TEXT REFERENCES customers(id),
    session_id TEXT,
    campaign_id TEXT REFERENCES campaigns(id),
    source TEXT NOT NULL,
    medium TEXT,
    campaign_name TEXT,
    utm_json TEXT NOT NULL DEFAULT '{}',
    click_id TEXT,
    external_id TEXT,
    touch_type TEXT NOT NULL CHECK (touch_type IN ('FIRST','LAST','INTERMEDIATE')),
    occurred_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS opportunities (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id),
    account_id TEXT REFERENCES accounts(id),
    department_code TEXT NOT NULL,
    owner_user_id TEXT REFERENCES users(id),
    product_code TEXT NOT NULL,
    product_category TEXT NOT NULL,
    requirement_summary TEXT NOT NULL,
    city TEXT NOT NULL DEFAULT 'Goa',
    travel_start_date TEXT NOT NULL,
    travel_end_date TEXT NOT NULL,
    pax_count INTEGER NOT NULL DEFAULT 2 CHECK (pax_count > 0),
    budget_paise INTEGER NOT NULL DEFAULT 0,
    estimated_value_paise INTEGER NOT NULL DEFAULT 0,
    estimated_contribution_paise INTEGER NOT NULL DEFAULT 0,
    stage TEXT NOT NULL DEFAULT 'NEW' CHECK (stage IN (
        'NEW','ASSIGNED','CONTACTED','QUALIFIED','QUOTED','NEGOTIATION',
        'PAYMENT_PENDING','WON','INVALID','DUPLICATE','LOST','DEFERRED'
    )),
    outcome_reason TEXT,
    reopen_at_utc TEXT,
    next_action TEXT,
    next_action_at_utc TEXT,
    source_channel TEXT NOT NULL,
    acquisition_source TEXT NOT NULL,
    first_touch_id TEXT REFERENCES touchpoints(id),
    last_touch_id TEXT REFERENCES touchpoints(id),
    score INTEGER NOT NULL DEFAULT 50,
    sla_assign_due_utc TEXT,
    sla_first_response_due_utc TEXT,
    sla_escalate_due_utc TEXT,
    first_human_response_at_utc TEXT,
    sla_paused INTEGER NOT NULL DEFAULT 0,
    sla_escalated INTEGER NOT NULL DEFAULT 0,
    is_review_queue INTEGER NOT NULL DEFAULT 0,
    review_reason TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at_utc TEXT NOT NULL,
    updated_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leads (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT NOT NULL REFERENCES opportunities(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),
    account_id TEXT REFERENCES accounts(id),
    provider TEXT NOT NULL,
    external_event_id TEXT NOT NULL,
    raw_source_channel TEXT NOT NULL,
    utm_source TEXT,
    utm_medium TEXT,
    utm_campaign TEXT,
    click_id TEXT,
    created_at_utc TEXT NOT NULL,
    UNIQUE (provider, external_event_id)
);

CREATE TABLE IF NOT EXISTS lead_assignments (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT NOT NULL REFERENCES opportunities(id),
    old_owner_user_id TEXT REFERENCES users(id),
    new_owner_user_id TEXT NOT NULL REFERENCES users(id),
    old_department_code TEXT,
    new_department_code TEXT NOT NULL,
    reason TEXT NOT NULL,
    assigned_by_user_id TEXT REFERENCES users(id),
    assigned_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage_history (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT NOT NULL REFERENCES opportunities(id),
    from_stage TEXT,
    to_stage TEXT NOT NULL,
    reason TEXT,
    actor_user_id TEXT REFERENCES users(id),
    changed_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activities (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT NOT NULL REFERENCES opportunities(id),
    activity_type TEXT NOT NULL CHECK (activity_type IN ('AUTO_ACK','CALL','WHATSAPP','EMAIL','MEETING','SYSTEM_NOTE')),
    counts_as_human_response INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL,
    contact_result TEXT,
    external_ref TEXT,
    actor_user_id TEXT REFERENCES users(id),
    occurred_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT NOT NULL REFERENCES opportunities(id),
    assigned_user_id TEXT NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    due_at_utc TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','COMPLETED','CANCELLED')),
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quotes (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT NOT NULL REFERENCES opportunities(id),
    quote_number TEXT UNIQUE NOT NULL,
    current_version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVAL_REQUIRED','APPROVED','SENT','ACCEPTED','EXPIRED','REJECTED')),
    accepted_version_id TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_by_user_id TEXT REFERENCES users(id),
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quote_versions (
    id TEXT PRIMARY KEY,
    quote_id TEXT NOT NULL REFERENCES quotes(id),
    version_number INTEGER NOT NULL,
    availability_status TEXT NOT NULL CHECK (availability_status IN ('ESTIMATE','CONFIRMED_AVAILABILITY')),
    currency TEXT NOT NULL DEFAULT 'INR',
    subtotal_paise INTEGER NOT NULL,
    discount_paise INTEGER NOT NULL DEFAULT 0,
    tax_paise INTEGER NOT NULL DEFAULT 0,
    total_paise INTEGER NOT NULL,
    estimated_cost_paise INTEGER NOT NULL DEFAULT 0,
    margin_bps INTEGER NOT NULL DEFAULT 0,
    payment_mode TEXT NOT NULL DEFAULT 'PREPAID',
    requires_approval INTEGER NOT NULL DEFAULT 0,
    approval_reason TEXT,
    approved_by_user_id TEXT REFERENCES users(id),
    approved_at_utc TEXT,
    cancellation_terms TEXT NOT NULL,
    valid_until_utc TEXT NOT NULL,
    is_immutable INTEGER NOT NULL DEFAULT 1,
    created_at_utc TEXT NOT NULL,
    UNIQUE (quote_id, version_number)
);

CREATE TABLE IF NOT EXISTS quote_items (
    id TEXT PRIMARY KEY,
    quote_version_id TEXT NOT NULL REFERENCES quote_versions(id),
    product_code TEXT NOT NULL,
    product_name TEXT NOT NULL,
    vendor_code TEXT,
    accounting_model TEXT NOT NULL CHECK (accounting_model IN ('AGENCY','PRINCIPAL')),
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_rate_paise INTEGER NOT NULL,
    tax_paise INTEGER NOT NULL DEFAULT 0,
    line_total_paise INTEGER NOT NULL,
    vendor_cost_paise INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS departures (
    id TEXT PRIMARY KEY,
    code TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    destination TEXT NOT NULL DEFAULT 'Goa',
    departure_date TEXT NOT NULL,
    return_date TEXT NOT NULL,
    sellable_capacity INTEGER NOT NULL CHECK (sellable_capacity > 0),
    paid_confirmed_seats INTEGER NOT NULL DEFAULT 0,
    captain_user_id TEXT REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','GUARANTEED','COMPLETED','CANCELLED')),
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_opportunities (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT UNIQUE NOT NULL REFERENCES opportunities(id),
    departure_id TEXT REFERENCES departures(id),
    corporate_account_id TEXT REFERENCES accounts(id),
    group_size INTEGER NOT NULL CHECK (group_size > 0),
    room_blocks INTEGER NOT NULL DEFAULT 0,
    event_requirements TEXT,
    payment_deadline TEXT,
    group_cost_paise INTEGER NOT NULL DEFAULT 0,
    target_margin_bps INTEGER NOT NULL DEFAULT 1500
);

CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    external_booking_id TEXT UNIQUE NOT NULL,
    parent_booking_id TEXT REFERENCES bookings(id),
    is_split_parent INTEGER NOT NULL DEFAULT 0,
    opportunity_id TEXT REFERENCES opportunities(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),
    account_id TEXT REFERENCES accounts(id),
    quote_version_id TEXT REFERENCES quote_versions(id),
    departure_id TEXT REFERENCES departures(id),
    department_code TEXT NOT NULL,
    city TEXT NOT NULL DEFAULT 'Goa',
    product_code TEXT NOT NULL,
    accounting_model TEXT NOT NULL CHECK (accounting_model IN ('AGENCY','PRINCIPAL')),
    fulfilment_status TEXT NOT NULL DEFAULT 'requested' CHECK (fulfilment_status IN ('requested','held','confirmed','fulfilled','cancelled')),
    payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','partial','paid','refunded','part-refunded','chargeback')),
    reconciliation_status TEXT NOT NULL DEFAULT 'pending' CHECK (reconciliation_status IN ('pending','matched','exception','closed')),
    currency TEXT NOT NULL DEFAULT 'INR',
    gross_amount_paise INTEGER NOT NULL,
    tax_amount_paise INTEGER NOT NULL DEFAULT 0,
    ex_tax_gbv_paise INTEGER NOT NULL,
    booked_at_utc TEXT NOT NULL,
    travel_start_date TEXT NOT NULL,
    travel_end_date TEXT NOT NULL,
    seat_count INTEGER NOT NULL DEFAULT 1,
    payment_link_url TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS booking_items (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    product_code TEXT NOT NULL,
    description TEXT NOT NULL,
    division_hint TEXT,
    accounting_model TEXT NOT NULL CHECK (accounting_model IN ('AGENCY','PRINCIPAL')),
    quantity INTEGER NOT NULL DEFAULT 1,
    ex_tax_amount_paise INTEGER NOT NULL,
    tax_amount_paise INTEGER NOT NULL DEFAULT 0,
    recognised_revenue_paise INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS attribution (
    id TEXT PRIMARY KEY,
    booking_id TEXT UNIQUE NOT NULL REFERENCES bookings(id),
    department_code TEXT NOT NULL,
    primary_owner_user_id TEXT REFERENCES users(id),
    assisting_team_json TEXT NOT NULL DEFAULT '[]',
    acquisition_source TEXT NOT NULL,
    conversion_method TEXT NOT NULL,
    rule_version TEXT NOT NULL DEFAULT 'v1.0',
    is_locked INTEGER NOT NULL DEFAULT 0,
    locked_at_utc TEXT,
    pending_change_json TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    provider TEXT NOT NULL,
    provider_reference TEXT UNIQUE NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
    gateway_fee_paise INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('paid','failed','pending')),
    reconciliation_status TEXT NOT NULL DEFAULT 'pending' CHECK (reconciliation_status IN ('pending','matched','exception','closed')),
    reconciliation_note TEXT,
    cash_date_utc TEXT NOT NULL,
    reconciled_at_utc TEXT
);

CREATE TABLE IF NOT EXISTS refunds (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL REFERENCES payments(id),
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    provider_reference TEXT UNIQUE NOT NULL,
    amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    reconciliation_status TEXT NOT NULL DEFAULT 'matched',
    refunded_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chargebacks (
    id TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL REFERENCES payments(id),
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    provider_reference TEXT UNIQUE NOT NULL,
    amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','lost','won')),
    reconciliation_status TEXT NOT NULL DEFAULT 'exception',
    opened_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS supplier_costs (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    booking_item_id TEXT REFERENCES booking_items(id),
    invoice_id TEXT,
    cost_type TEXT NOT NULL CHECK (cost_type IN ('FULFILMENT','GATEWAY_FEE','DISCOUNT','VARIABLE_COST','VENDOR_PAYOUT')),
    cost_status TEXT NOT NULL CHECK (cost_status IN ('provisional','final')),
    cost_version INTEGER NOT NULL DEFAULT 1,
    amount_paise INTEGER NOT NULL,
    accounting_period TEXT NOT NULL,
    verified_by_user_id TEXT REFERENCES users(id),
    recorded_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS allocations (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    campaign_id TEXT REFERENCES campaigns(id),
    allocation_type TEXT NOT NULL CHECK (allocation_type IN ('AD_SPEND','SALES_COST','OVERHEAD')),
    amount_paise INTEGER NOT NULL,
    accounting_period TEXT NOT NULL,
    rule_note TEXT,
    recorded_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS financial_facts (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    department_code TEXT NOT NULL,
    owner_user_id TEXT REFERENCES users(id),
    fact_type TEXT NOT NULL CHECK (fact_type IN ('BOOKING_CONFIRMED','COST_ACTUALIZED','CANCELLATION_REVERSAL','REFUND_REVERSAL','CHARGEBACK_REVERSAL','ADJUSTMENT')),
    margin_status TEXT NOT NULL CHECK (margin_status IN ('provisional','final')),
    accounting_period TEXT NOT NULL,
    booked_date_ist TEXT NOT NULL,
    travel_date_ist TEXT NOT NULL,
    cash_date_ist TEXT,
    net_gbv_paise INTEGER NOT NULL,
    recognised_revenue_paise INTEGER NOT NULL,
    direct_cost_paise INTEGER NOT NULL,
    gateway_fee_paise INTEGER NOT NULL,
    discount_paise INTEGER NOT NULL,
    variable_cost_paise INTEGER NOT NULL,
    c1_paise INTEGER NOT NULL,
    allocated_ad_cost_paise INTEGER NOT NULL,
    c2_paise INTEGER NOT NULL,
    eligible_for_incentive INTEGER NOT NULL DEFAULT 0,
    is_reversal INTEGER NOT NULL DEFAULT 0,
    created_at_utc TEXT NOT NULL
);

-- Enforce immutability: No hard delete of financial history
CREATE TRIGGER IF NOT EXISTS prevent_financial_facts_delete
BEFORE DELETE ON financial_facts
BEGIN
    SELECT RAISE(ABORT, 'Hard delete of financial_facts is forbidden; post a reversal instead.');
END;

CREATE TRIGGER IF NOT EXISTS prevent_payments_delete
BEFORE DELETE ON payments
BEGIN
    SELECT RAISE(ABORT, 'Hard delete of payments is forbidden.');
END;

CREATE TRIGGER IF NOT EXISTS prevent_refunds_delete
BEFORE DELETE ON refunds
BEGIN
    SELECT RAISE(ABORT, 'Hard delete of refunds is forbidden.');
END;

CREATE TRIGGER IF NOT EXISTS prevent_chargebacks_delete
BEFORE DELETE ON chargebacks
BEGIN
    SELECT RAISE(ABORT, 'Hard delete of chargebacks is forbidden.');
END;

CREATE TABLE IF NOT EXISTS metric_definitions (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    unit TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('HIGHER_IS_BETTER','LOWER_IS_BETTER')),
    min_sample_size INTEGER NOT NULL DEFAULT 1,
    zero_rule_score REAL NOT NULL DEFAULT 120.0,
    cap_score REAL NOT NULL DEFAULT 120.0,
    data_source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS targets (
    id TEXT PRIMARY KEY,
    period TEXT NOT NULL,
    department_code TEXT NOT NULL,
    owner_user_id TEXT REFERENCES users(id),
    metric_code TEXT NOT NULL REFERENCES metric_definitions(code),
    version INTEGER NOT NULL DEFAULT 1,
    target_value REAL NOT NULL,
    weight_pct REAL NOT NULL CHECK (weight_pct > 0 AND weight_pct <= 100),
    effective_date TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scorecards (
    id TEXT PRIMARY KEY,
    period TEXT NOT NULL,
    department_code TEXT NOT NULL,
    user_id TEXT REFERENCES users(id),
    version INTEGER NOT NULL DEFAULT 1,
    division_score REAL,
    company_score REAL NOT NULL DEFAULT 100.0,
    cooperation_score REAL NOT NULL DEFAULT 100.0,
    final_score REAL,
    p3_multiplier REAL,
    metrics_snapshot_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','CLOSED','VERIFIED','APPROVED')),
    closed_at_utc TEXT,
    closed_by_user_id TEXT REFERENCES users(id),
    UNIQUE (period, department_code, user_id, version)
);

CREATE TABLE IF NOT EXISTS incentive_runs (
    id TEXT PRIMARY KEY,
    scorecard_id TEXT NOT NULL REFERENCES scorecards(id),
    period TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id),
    department_code TEXT NOT NULL,
    target_p3_paise INTEGER NOT NULL,
    multiplier REAL NOT NULL,
    computed_payout_paise INTEGER NOT NULL,
    payroll_status TEXT NOT NULL DEFAULT 'FINANCE_PENDING' CHECK (payroll_status IN ('FINANCE_PENDING','FINANCE_VERIFIED','HR_PREPARED','APPROVED','EXPORTED','DISPUTED')),
    dispute_reason TEXT,
    approved_by_user_id TEXT REFERENCES users(id),
    approved_at_utc TEXT,
    exported_at_utc TEXT,
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS adjustments (
    id TEXT PRIMARY KEY,
    incentive_run_id TEXT NOT NULL REFERENCES incentive_runs(id),
    version INTEGER NOT NULL,
    delta_paise INTEGER NOT NULL,
    reason TEXT NOT NULL,
    actor_user_id TEXT NOT NULL REFERENCES users(id),
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT REFERENCES users(id),
    actor_role TEXT,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    reason TEXT,
    correlation_id TEXT,
    created_at_utc TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS prevent_audit_logs_delete
BEFORE DELETE ON audit_logs
BEGIN
    SELECT RAISE(ABORT, 'Hard delete of audit_logs is forbidden.');
END;

CREATE TABLE IF NOT EXISTS webhook_inbox (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    external_event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    signature_valid INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSED','FAILED')),
    error_message TEXT,
    received_at_utc TEXT NOT NULL,
    processed_at_utc TEXT,
    UNIQUE (provider, external_event_id)
);

CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    aggregate_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    correlation_id TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DELIVERED','DEAD_LETTER')),
    retry_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at_utc TEXT NOT NULL,
    delivered_at_utc TEXT
);

CREATE TABLE IF NOT EXISTS outbox_deliveries (
    id TEXT PRIMARY KEY,
    outbox_id TEXT NOT NULL REFERENCES outbox(id),
    consumer_name TEXT NOT NULL,
    delivered_at_utc TEXT NOT NULL,
    UNIQUE (outbox_id, consumer_name)
);

CREATE TABLE IF NOT EXISTS sync_runs (
    id TEXT PRIMARY KEY,
    source_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('RUNNING','SUCCESS','FAILED')),
    records_synced INTEGER NOT NULL DEFAULT 0,
    started_at_utc TEXT NOT NULL,
    finished_at_utc TEXT
);

-- Idempotency keys for mutating API requests
CREATE TABLE IF NOT EXISTS api_idempotency (
    idempotency_key TEXT PRIMARY KEY,
    route TEXT NOT NULL,
    response_status INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    created_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_opp_dept_stage_dates ON opportunities (department_code, stage, travel_start_date);
CREATE INDEX IF NOT EXISTS idx_opp_customer ON opportunities (customer_id);
CREATE INDEX IF NOT EXISTS idx_bookings_dept_booked ON bookings (department_code, booked_at_utc, travel_start_date);
CREATE INDEX IF NOT EXISTS idx_facts_period_dept ON financial_facts (accounting_period, department_code, booked_date_ist, travel_date_ist, cash_date_ist);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_logs (entity_type, entity_id, created_at_utc);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox (status, created_at_utc);
