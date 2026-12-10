-- ============================================================================
-- WOWGOA.in / SALES COMMAND CENTRE — PostgreSQL 18 / RDS Production Schema
-- Specification v1.0 | All monetary columns stored as integer paise (BIGINT)
-- All timestamps stored in UTC (TIMESTAMPTZ); reports project to IST (+05:30)
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ----------------------------------------------------------------------------
-- 1. departments, users, roles
-- ----------------------------------------------------------------------------
CREATE TABLE departments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            VARCHAR(32) UNIQUE NOT NULL, -- ONLINE, ASSISTED, B2B, GROUPS_MICE_TRIBE, REVIEW, OPERATIONS, FINANCE, MARKETING, HR, IT_AI
    name            VARCHAR(120) NOT NULL,
    is_revenue_owner BOOLEAN NOT NULL DEFAULT FALSE,
    sla_calendar_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE users (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email           VARCHAR(180) UNIQUE NOT NULL,
    full_name       VARCHAR(160) NOT NULL,
    department_id   UUID NOT NULL REFERENCES departments(id),
    manager_id      UUID REFERENCES users(id),
    role            VARCHAR(32) NOT NULL CHECK (role IN ('FOUNDER','SALES_HEAD','EXECUTIVE','MARKETING','OPERATIONS','FINANCE','HR','IT','AI')),
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    shift_code      VARCHAR(32) NOT NULL DEFAULT 'IST_DAY', -- IST_DAY, IST_LATE, B2B_SHIFT
    skills_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    password_hash   VARCHAR(255) NOT NULL,
    mfa_enabled     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE roles (
    role_code       VARCHAR(32) PRIMARY KEY,
    description     TEXT NOT NULL,
    permissions_json JSONB NOT NULL
);

-- ----------------------------------------------------------------------------
-- 2. customers, contacts, consents
-- ----------------------------------------------------------------------------
CREATE TABLE customers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name       VARCHAR(180) NOT NULL,
    primary_phone_e164 VARCHAR(32) UNIQUE,
    primary_email   VARCHAR(180) UNIQUE,
    city            VARCHAR(100),
    is_ambiguous_flag BOOLEAN NOT NULL DEFAULT FALSE,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE contacts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id     UUID NOT NULL REFERENCES customers(id),
    account_id      UUID,
    contact_type    VARCHAR(16) NOT NULL CHECK (contact_type IN ('PHONE','EMAIL','WHATSAPP')),
    normalized_value VARCHAR(180) NOT NULL,
    is_primary      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (contact_type, normalized_value)
);

CREATE TABLE consents (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id     UUID NOT NULL REFERENCES customers(id),
    purpose         VARCHAR(64) NOT NULL, -- MARKETING_TRACKING, WHATSAPP_UPDATES, CALL_RECORDING, AD_CONVERSION_EXPORT
    consent_version VARCHAR(32) NOT NULL,
    granted         BOOLEAN NOT NULL,
    opt_out         BOOLEAN NOT NULL DEFAULT FALSE,
    source_channel  VARCHAR(64) NOT NULL,
    recorded_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 3. accounts, partners
-- ----------------------------------------------------------------------------
CREATE TABLE accounts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name            VARCHAR(200) NOT NULL,
    account_type    VARCHAR(32) NOT NULL CHECK (account_type IN ('B2B_AGENCY','CORPORATE','GROUP')),
    verification_status VARCHAR(32) NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','verified','suspended','rejected')),
    gstin           VARCHAR(32),
    city            VARCHAR(100),
    contract_tier   VARCHAR(32) NOT NULL DEFAULT 'STANDARD',
    credit_limit_paise BIGINT NOT NULL DEFAULT 0,
    credit_days     INTEGER NOT NULL DEFAULT 0,
    owner_user_id   UUID REFERENCES users(id),
    version         INTEGER NOT NULL DEFAULT 1,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE partners (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id      UUID NOT NULL REFERENCES accounts(id),
    contact_name    VARCHAR(160) NOT NULL,
    phone_e164      VARCHAR(32),
    email           VARCHAR(180),
    contracted_commission_bps INTEGER NOT NULL DEFAULT 1000,
    verified_at_utc TIMESTAMPTZ,
    active          BOOLEAN NOT NULL DEFAULT TRUE
);

-- ----------------------------------------------------------------------------
-- 4. touchpoints, campaigns, ad_spend
-- ----------------------------------------------------------------------------
CREATE TABLE campaigns (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_campaign_id VARCHAR(120) UNIQUE NOT NULL,
    platform        VARCHAR(32) NOT NULL, -- GOOGLE_ADS, META, ORGANIC, DIRECT, AFFILIATE
    name            VARCHAR(200) NOT NULL,
    utm_source      VARCHAR(100),
    utm_medium      VARCHAR(100),
    utm_campaign    VARCHAR(150),
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE ad_spend (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id     UUID NOT NULL REFERENCES campaigns(id),
    spend_date_ist  DATE NOT NULL,
    currency        CHAR(3) NOT NULL DEFAULT 'INR',
    amount_paise    BIGINT NOT NULL CHECK (amount_paise >= 0),
    impressions     INTEGER NOT NULL DEFAULT 0,
    clicks          INTEGER NOT NULL DEFAULT 0,
    imported_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (campaign_id, spend_date_ist)
);

CREATE TABLE touchpoints (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id     UUID REFERENCES customers(id),
    session_id      VARCHAR(128),
    campaign_id     UUID REFERENCES campaigns(id),
    source          VARCHAR(80) NOT NULL,
    medium          VARCHAR(80),
    campaign_name   VARCHAR(150),
    utm_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    click_id        VARCHAR(180), -- gclid / fbclid (stored only when consent permits)
    external_id     VARCHAR(180),
    touch_type      VARCHAR(16) NOT NULL CHECK (touch_type IN ('FIRST','LAST','INTERMEDIATE')),
    occurred_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 5. leads, opportunities
-- ----------------------------------------------------------------------------
CREATE TABLE opportunities (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id     UUID NOT NULL REFERENCES customers(id),
    account_id      UUID REFERENCES accounts(id),
    department_code VARCHAR(32) NOT NULL,
    owner_user_id   UUID REFERENCES users(id),
    product_code    VARCHAR(80) NOT NULL,
    product_category VARCHAR(64) NOT NULL, -- TRIBE, STAY, ACTIVITY, PACKAGE, TRANSFER, MICE
    requirement_summary TEXT NOT NULL,
    city            VARCHAR(100) NOT NULL DEFAULT 'Goa',
    travel_start_date DATE NOT NULL,
    travel_end_date   DATE NOT NULL,
    pax_count       INTEGER NOT NULL DEFAULT 2 CHECK (pax_count > 0),
    budget_paise    BIGINT NOT NULL DEFAULT 0,
    estimated_value_paise BIGINT NOT NULL DEFAULT 0,
    estimated_contribution_paise BIGINT NOT NULL DEFAULT 0,
    stage           VARCHAR(32) NOT NULL DEFAULT 'NEW' CHECK (stage IN (
        'NEW','ASSIGNED','CONTACTED','QUALIFIED','QUOTED','NEGOTIATION',
        'PAYMENT_PENDING','WON','INVALID','DUPLICATE','LOST','DEFERRED'
    )),
    outcome_reason  TEXT,
    reopen_at_utc   TIMESTAMPTZ, -- Mandatory when stage = 'DEFERRED'
    next_action     VARCHAR(255),
    next_action_at_utc TIMESTAMPTZ,
    source_channel  VARCHAR(64) NOT NULL,
    acquisition_source VARCHAR(64) NOT NULL,
    first_touch_id  UUID REFERENCES touchpoints(id),
    last_touch_id   UUID REFERENCES touchpoints(id),
    score           INTEGER NOT NULL DEFAULT 50,
    sla_assign_due_utc TIMESTAMPTZ,
    sla_first_response_due_utc TIMESTAMPTZ,
    sla_escalate_due_utc TIMESTAMPTZ,
    first_human_response_at_utc TIMESTAMPTZ,
    sla_paused      BOOLEAN NOT NULL DEFAULT FALSE,
    sla_escalated   BOOLEAN NOT NULL DEFAULT FALSE,
    is_review_queue BOOLEAN NOT NULL DEFAULT FALSE,
    review_reason   TEXT,
    version         INTEGER NOT NULL DEFAULT 1,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE leads (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    opportunity_id  UUID NOT NULL REFERENCES opportunities(id),
    customer_id     UUID NOT NULL REFERENCES customers(id),
    account_id      UUID REFERENCES accounts(id),
    provider        VARCHAR(64) NOT NULL,
    external_event_id VARCHAR(180) NOT NULL,
    raw_source_channel VARCHAR(64) NOT NULL,
    utm_source      VARCHAR(100),
    utm_medium      VARCHAR(100),
    utm_campaign    VARCHAR(150),
    click_id        VARCHAR(180),
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (provider, external_event_id)
);

-- ----------------------------------------------------------------------------
-- 6. lead_assignments, stage_history, activities, tasks
-- ----------------------------------------------------------------------------
CREATE TABLE lead_assignments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    opportunity_id  UUID NOT NULL REFERENCES opportunities(id),
    old_owner_user_id UUID REFERENCES users(id),
    new_owner_user_id UUID NOT NULL REFERENCES users(id),
    old_department_code VARCHAR(32),
    new_department_code VARCHAR(32) NOT NULL,
    reason          TEXT NOT NULL,
    assigned_by_user_id UUID REFERENCES users(id),
    assigned_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE stage_history (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    opportunity_id  UUID NOT NULL REFERENCES opportunities(id),
    from_stage      VARCHAR(32),
    to_stage        VARCHAR(32) NOT NULL,
    reason          TEXT,
    actor_user_id   UUID REFERENCES users(id),
    changed_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE activities (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    opportunity_id  UUID NOT NULL REFERENCES opportunities(id),
    activity_type   VARCHAR(32) NOT NULL CHECK (activity_type IN ('AUTO_ACK','CALL','WHATSAPP','EMAIL','MEETING','SYSTEM_NOTE')),
    counts_as_human_response BOOLEAN NOT NULL DEFAULT FALSE,
    summary         TEXT NOT NULL,
    contact_result  VARCHAR(64),
    external_ref    VARCHAR(180),
    actor_user_id   UUID REFERENCES users(id),
    occurred_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE tasks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    opportunity_id  UUID NOT NULL REFERENCES opportunities(id),
    assigned_user_id UUID NOT NULL REFERENCES users(id),
    title           VARCHAR(200) NOT NULL,
    due_at_utc      TIMESTAMPTZ NOT NULL,
    status          VARCHAR(32) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','COMPLETED','CANCELLED')),
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 7. quotes, quote_versions, quote_items
-- ----------------------------------------------------------------------------
CREATE TABLE quotes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    opportunity_id  UUID NOT NULL REFERENCES opportunities(id),
    quote_number    VARCHAR(40) UNIQUE NOT NULL,
    current_version INTEGER NOT NULL DEFAULT 1,
    status          VARCHAR(32) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVAL_REQUIRED','APPROVED','SENT','ACCEPTED','EXPIRED','REJECTED')),
    accepted_version_id UUID,
    version         INTEGER NOT NULL DEFAULT 1,
    created_by_user_id UUID REFERENCES users(id),
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE quote_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    quote_id        UUID NOT NULL REFERENCES quotes(id),
    version_number  INTEGER NOT NULL,
    availability_status VARCHAR(32) NOT NULL CHECK (availability_status IN ('ESTIMATE','CONFIRMED_AVAILABILITY')),
    currency        CHAR(3) NOT NULL DEFAULT 'INR',
    subtotal_paise  BIGINT NOT NULL,
    discount_paise  BIGINT NOT NULL DEFAULT 0,
    tax_paise       BIGINT NOT NULL DEFAULT 0,
    total_paise     BIGINT NOT NULL,
    estimated_cost_paise BIGINT NOT NULL DEFAULT 0,
    margin_bps      INTEGER NOT NULL DEFAULT 0,
    payment_mode    VARCHAR(32) NOT NULL DEFAULT 'PREPAID', -- PREPAID, CREDIT
    requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
    approval_reason TEXT,
    approved_by_user_id UUID REFERENCES users(id),
    approved_at_utc TIMESTAMPTZ,
    cancellation_terms TEXT NOT NULL,
    valid_until_utc TIMESTAMPTZ NOT NULL,
    is_immutable    BOOLEAN NOT NULL DEFAULT TRUE,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (quote_id, version_number)
);

CREATE TABLE quote_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    quote_version_id UUID NOT NULL REFERENCES quote_versions(id),
    product_code    VARCHAR(80) NOT NULL,
    product_name    VARCHAR(180) NOT NULL,
    vendor_code     VARCHAR(80),
    accounting_model VARCHAR(16) NOT NULL CHECK (accounting_model IN ('AGENCY','PRINCIPAL')),
    quantity        INTEGER NOT NULL CHECK (quantity > 0),
    unit_rate_paise BIGINT NOT NULL,
    tax_paise       BIGINT NOT NULL DEFAULT 0,
    line_total_paise BIGINT NOT NULL,
    vendor_cost_paise BIGINT NOT NULL DEFAULT 0
);

-- ----------------------------------------------------------------------------
-- 8. bookings, booking_items, attribution
-- ----------------------------------------------------------------------------
CREATE TABLE bookings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_booking_id VARCHAR(120) UNIQUE NOT NULL,
    parent_booking_id UUID REFERENCES bookings(id),
    is_split_parent BOOLEAN NOT NULL DEFAULT FALSE,
    opportunity_id  UUID REFERENCES opportunities(id),
    customer_id     UUID NOT NULL REFERENCES customers(id),
    account_id      UUID REFERENCES accounts(id),
    quote_version_id UUID REFERENCES quote_versions(id),
    departure_id    UUID,
    department_code VARCHAR(32) NOT NULL,
    city            VARCHAR(100) NOT NULL DEFAULT 'Goa',
    product_code    VARCHAR(80) NOT NULL,
    accounting_model VARCHAR(16) NOT NULL CHECK (accounting_model IN ('AGENCY','PRINCIPAL')),
    fulfilment_status VARCHAR(32) NOT NULL DEFAULT 'requested' CHECK (fulfilment_status IN ('requested','held','confirmed','fulfilled','cancelled')),
    payment_status  VARCHAR(32) NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','partial','paid','refunded','part-refunded','chargeback')),
    reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'pending' CHECK (reconciliation_status IN ('pending','matched','exception','closed')),
    currency        CHAR(3) NOT NULL DEFAULT 'INR',
    gross_amount_paise BIGINT NOT NULL,
    tax_amount_paise BIGINT NOT NULL DEFAULT 0,
    ex_tax_gbv_paise BIGINT NOT NULL,
    booked_at_utc   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    travel_start_date DATE NOT NULL,
    travel_end_date DATE NOT NULL,
    seat_count      INTEGER NOT NULL DEFAULT 1,
    payment_link_url VARCHAR(500), -- Provider-hosted URL; NEVER store card details
    version         INTEGER NOT NULL DEFAULT 1,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE booking_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      UUID NOT NULL REFERENCES bookings(id),
    product_code    VARCHAR(80) NOT NULL,
    description     VARCHAR(250) NOT NULL,
    division_hint   VARCHAR(32),
    accounting_model VARCHAR(16) NOT NULL CHECK (accounting_model IN ('AGENCY','PRINCIPAL')),
    quantity        INTEGER NOT NULL DEFAULT 1,
    ex_tax_amount_paise BIGINT NOT NULL,
    tax_amount_paise BIGINT NOT NULL DEFAULT 0,
    recognised_revenue_paise BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE attribution (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      UUID UNIQUE NOT NULL REFERENCES bookings(id), -- Exactly one current primary owner per atomic booking
    department_code VARCHAR(32) NOT NULL,
    primary_owner_user_id UUID REFERENCES users(id),
    assisting_team_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    acquisition_source VARCHAR(64) NOT NULL,
    conversion_method VARCHAR(64) NOT NULL, -- TRIBE, AUTH_B2B, DIRECT_GROUP, VERIFIED_ASSISTED, SELF_SERVICE, REVIEW
    rule_version    VARCHAR(32) NOT NULL DEFAULT 'v1.0',
    is_locked       BOOLEAN NOT NULL DEFAULT FALSE,
    locked_at_utc   TIMESTAMPTZ,
    pending_change_json JSONB, -- Maker-checker request payload
    version         INTEGER NOT NULL DEFAULT 1,
    updated_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 9. payments, refunds, chargebacks
-- ----------------------------------------------------------------------------
CREATE TABLE payments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      UUID NOT NULL REFERENCES bookings(id),
    provider        VARCHAR(64) NOT NULL,
    provider_reference VARCHAR(160) UNIQUE NOT NULL,
    currency        CHAR(3) NOT NULL DEFAULT 'INR',
    amount_paise    BIGINT NOT NULL CHECK (amount_paise > 0),
    gateway_fee_paise BIGINT NOT NULL DEFAULT 0,
    status          VARCHAR(32) NOT NULL CHECK (status IN ('paid','failed','pending')),
    reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'pending' CHECK (reconciliation_status IN ('pending','matched','exception','closed')),
    reconciliation_note TEXT,
    cash_date_utc   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reconciled_at_utc TIMESTAMPTZ
);

CREATE TABLE refunds (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id      UUID NOT NULL REFERENCES payments(id),
    booking_id      UUID NOT NULL REFERENCES bookings(id),
    provider_reference VARCHAR(160) UNIQUE NOT NULL,
    amount_paise    BIGINT NOT NULL CHECK (amount_paise > 0),
    reason          TEXT NOT NULL,
    status          VARCHAR(32) NOT NULL DEFAULT 'completed',
    reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'matched',
    refunded_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE chargebacks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id      UUID NOT NULL REFERENCES payments(id),
    booking_id      UUID NOT NULL REFERENCES bookings(id),
    provider_reference VARCHAR(160) UNIQUE NOT NULL,
    amount_paise    BIGINT NOT NULL CHECK (amount_paise > 0),
    reason          TEXT NOT NULL,
    status          VARCHAR(32) NOT NULL DEFAULT 'open' CHECK (status IN ('open','lost','won')),
    reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'exception',
    opened_at_utc   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 10. supplier_costs, allocations, financial_facts (APPEND-ONLY LEDGER)
-- ----------------------------------------------------------------------------
CREATE TABLE supplier_costs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      UUID NOT NULL REFERENCES bookings(id),
    booking_item_id UUID REFERENCES booking_items(id),
    invoice_id      VARCHAR(120),
    cost_type       VARCHAR(32) NOT NULL CHECK (cost_type IN ('FULFILMENT','GATEWAY_FEE','DISCOUNT','VARIABLE_COST','VENDOR_PAYOUT')),
    cost_status     VARCHAR(16) NOT NULL CHECK (cost_status IN ('provisional','final')),
    cost_version    INTEGER NOT NULL DEFAULT 1,
    amount_paise    BIGINT NOT NULL,
    accounting_period VARCHAR(7) NOT NULL, -- YYYY-MM
    verified_by_user_id UUID REFERENCES users(id),
    recorded_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE allocations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      UUID NOT NULL REFERENCES bookings(id),
    campaign_id     UUID REFERENCES campaigns(id),
    allocation_type VARCHAR(32) NOT NULL CHECK (allocation_type IN ('AD_SPEND','SALES_COST','OVERHEAD')),
    amount_paise    BIGINT NOT NULL,
    accounting_period VARCHAR(7) NOT NULL,
    rule_note       TEXT,
    recorded_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE financial_facts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      UUID NOT NULL REFERENCES bookings(id),
    department_code VARCHAR(32) NOT NULL,
    owner_user_id   UUID REFERENCES users(id), -- Preserved through reversals!
    fact_type       VARCHAR(32) NOT NULL CHECK (fact_type IN ('BOOKING_CONFIRMED','COST_ACTUALIZED','CANCELLATION_REVERSAL','REFUND_REVERSAL','CHARGEBACK_REVERSAL','ADJUSTMENT')),
    margin_status   VARCHAR(16) NOT NULL CHECK (margin_status IN ('provisional','final')),
    accounting_period VARCHAR(7) NOT NULL,
    booked_date_ist DATE NOT NULL,
    travel_date_ist DATE NOT NULL,
    cash_date_ist   DATE,
    net_gbv_paise   BIGINT NOT NULL,
    recognised_revenue_paise BIGINT NOT NULL,
    direct_cost_paise BIGINT NOT NULL,
    gateway_fee_paise BIGINT NOT NULL,
    discount_paise  BIGINT NOT NULL,
    variable_cost_paise BIGINT NOT NULL,
    c1_paise        BIGINT NOT NULL,
    allocated_ad_cost_paise BIGINT NOT NULL,
    c2_paise        BIGINT NOT NULL,
    eligible_for_incentive BOOLEAN NOT NULL DEFAULT FALSE,
    is_reversal     BOOLEAN NOT NULL DEFAULT FALSE,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 11. departures, group_opportunities
-- ----------------------------------------------------------------------------
CREATE TABLE departures (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            VARCHAR(64) UNIQUE NOT NULL,
    title           VARCHAR(180) NOT NULL,
    destination     VARCHAR(100) NOT NULL DEFAULT 'Goa',
    departure_date  DATE NOT NULL,
    return_date     DATE NOT NULL,
    sellable_capacity INTEGER NOT NULL CHECK (sellable_capacity > 0),
    paid_confirmed_seats INTEGER NOT NULL DEFAULT 0,
    captain_user_id UUID REFERENCES users(id),
    status          VARCHAR(32) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','GUARANTEED','COMPLETED','CANCELLED')),
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE group_opportunities (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    opportunity_id  UUID UNIQUE NOT NULL REFERENCES opportunities(id),
    departure_id    UUID REFERENCES departures(id),
    corporate_account_id UUID REFERENCES accounts(id),
    group_size      INTEGER NOT NULL CHECK (group_size > 0),
    room_blocks     INTEGER NOT NULL DEFAULT 0,
    event_requirements TEXT,
    payment_deadline DATE,
    group_cost_paise BIGINT NOT NULL DEFAULT 0,
    target_margin_bps INTEGER NOT NULL DEFAULT 1500
);

-- ----------------------------------------------------------------------------
-- 12. metric_definitions, targets, scorecards
-- ----------------------------------------------------------------------------
CREATE TABLE metric_definitions (
    code            VARCHAR(64) PRIMARY KEY,
    name            VARCHAR(160) NOT NULL,
    unit            VARCHAR(32) NOT NULL,
    direction       VARCHAR(24) NOT NULL CHECK (direction IN ('HIGHER_IS_BETTER','LOWER_IS_BETTER')),
    min_sample_size INTEGER NOT NULL DEFAULT 1,
    zero_rule_score NUMERIC(5,2) NOT NULL DEFAULT 120.00,
    cap_score       NUMERIC(5,2) NOT NULL DEFAULT 120.00,
    data_source     VARCHAR(120) NOT NULL
);

CREATE TABLE targets (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    period          VARCHAR(7) NOT NULL, -- YYYY-MM
    department_code VARCHAR(32) NOT NULL,
    owner_user_id   UUID REFERENCES users(id),
    metric_code     VARCHAR(64) NOT NULL REFERENCES metric_definitions(code),
    version         INTEGER NOT NULL DEFAULT 1,
    target_value    DOUBLE PRECISION NOT NULL,
    weight_pct      DOUBLE PRECISION NOT NULL CHECK (weight_pct > 0 AND weight_pct <= 100),
    effective_date  DATE NOT NULL,
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE scorecards (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    period          VARCHAR(7) NOT NULL,
    department_code VARCHAR(32) NOT NULL,
    user_id         UUID REFERENCES users(id),
    version         INTEGER NOT NULL DEFAULT 1,
    division_score  DOUBLE PRECISION,
    company_score   DOUBLE PRECISION NOT NULL DEFAULT 100.0,
    cooperation_score DOUBLE PRECISION NOT NULL DEFAULT 100.0,
    final_score     DOUBLE PRECISION,
    p3_multiplier   DOUBLE PRECISION,
    metrics_snapshot_json JSONB NOT NULL,
    status          VARCHAR(32) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','CLOSED','VERIFIED','APPROVED')),
    closed_at_utc   TIMESTAMPTZ,
    closed_by_user_id UUID REFERENCES users(id),
    UNIQUE (period, department_code, user_id, version)
);

-- ----------------------------------------------------------------------------
-- 13. incentive_runs, adjustments, audit_logs
-- ----------------------------------------------------------------------------
CREATE TABLE incentive_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scorecard_id    UUID NOT NULL REFERENCES scorecards(id),
    period          VARCHAR(7) NOT NULL,
    user_id         UUID NOT NULL REFERENCES users(id),
    department_code VARCHAR(32) NOT NULL,
    target_p3_paise BIGINT NOT NULL,
    multiplier      DOUBLE PRECISION NOT NULL,
    computed_payout_paise BIGINT NOT NULL,
    payroll_status  VARCHAR(32) NOT NULL DEFAULT 'FINANCE_PENDING' CHECK (payroll_status IN ('FINANCE_PENDING','FINANCE_VERIFIED','HR_PREPARED','APPROVED','EXPORTED','DISPUTED')),
    dispute_reason  TEXT,
    approved_by_user_id UUID REFERENCES users(id),
    approved_at_utc TIMESTAMPTZ,
    exported_at_utc TIMESTAMPTZ,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE adjustments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    incentive_run_id UUID NOT NULL REFERENCES incentive_runs(id),
    version         INTEGER NOT NULL,
    delta_paise     BIGINT NOT NULL,
    reason          TEXT NOT NULL,
    actor_user_id   UUID NOT NULL REFERENCES users(id),
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE audit_logs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_user_id   UUID REFERENCES users(id),
    actor_role      VARCHAR(32),
    action          VARCHAR(100) NOT NULL,
    entity_type     VARCHAR(64) NOT NULL,
    entity_id       VARCHAR(120) NOT NULL,
    before_json     JSONB,
    after_json      JSONB,
    reason          TEXT,
    correlation_id  VARCHAR(120),
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 14. webhook_inbox, outbox, sync_runs
-- ----------------------------------------------------------------------------
CREATE TABLE webhook_inbox (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider        VARCHAR(64) NOT NULL,
    external_event_id VARCHAR(180) NOT NULL,
    event_type      VARCHAR(80) NOT NULL,
    payload_json    JSONB NOT NULL,
    signature_valid BOOLEAN NOT NULL,
    status          VARCHAR(32) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSED','FAILED')),
    error_message   TEXT,
    received_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at_utc TIMESTAMPTZ,
    UNIQUE (provider, external_event_id)
);

CREATE TABLE outbox (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type      VARCHAR(80) NOT NULL,
    aggregate_type  VARCHAR(64) NOT NULL,
    aggregate_id    VARCHAR(120) NOT NULL,
    payload_json    JSONB NOT NULL,
    correlation_id  VARCHAR(120),
    status          VARCHAR(32) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DELIVERED','DEAD_LETTER')),
    retry_count     INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    delivered_at_utc TIMESTAMPTZ
);

CREATE TABLE outbox_deliveries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    outbox_id       UUID NOT NULL REFERENCES outbox(id),
    consumer_name   VARCHAR(80) NOT NULL,
    delivered_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (outbox_id, consumer_name)
);

CREATE TABLE sync_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_name     VARCHAR(80) NOT NULL,
    status          VARCHAR(32) NOT NULL CHECK (status IN ('RUNNING','SUCCESS','FAILED')),
    records_synced  INTEGER NOT NULL DEFAULT 0,
    started_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at_utc TIMESTAMPTZ
);

-- Indexes per Section 04: department, date, stage fields
CREATE INDEX idx_opp_dept_stage_dates ON opportunities (department_code, stage, travel_start_date);
CREATE INDEX idx_opp_customer ON opportunities (customer_id);
CREATE INDEX idx_bookings_dept_booked ON bookings (department_code, booked_at_utc, travel_start_date);
CREATE INDEX idx_facts_period_dept ON financial_facts (accounting_period, department_code, booked_date_ist, travel_date_ist, cash_date_ist);
CREATE INDEX idx_audit_entity ON audit_logs (entity_type, entity_id, created_at_utc);
CREATE INDEX idx_outbox_status ON outbox (status, created_at_utc);
