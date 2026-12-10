-- WOWGOA.in / SALES COMMAND CENTRE — Migration 002 (PostgreSQL)
-- P1 Marketing conversion export deduplication & P1 Automation alerts

CREATE TABLE IF NOT EXISTS marketing_conversion_exports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      UUID NOT NULL REFERENCES bookings(id),
    platform        VARCHAR(32) NOT NULL CHECK (platform IN ('GA4','META_CAPI','GOOGLE_ADS')),
    event_name      VARCHAR(32) NOT NULL CHECK (event_name IN ('Purchase','Refund','Adjustment')),
    transaction_id  VARCHAR(120) NOT NULL,
    event_id        VARCHAR(120) NOT NULL,
    hashed_identifier VARCHAR(128),
    click_id        VARCHAR(180),
    value_paise     BIGINT NOT NULL,
    currency        CHAR(3) NOT NULL DEFAULT 'INR',
    status          VARCHAR(32) NOT NULL DEFAULT 'EXPORTED' CHECK (status IN ('EXPORTED','SKIPPED_OPTOUT','FAILED')),
    payload_json    JSONB NOT NULL,
    exported_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (platform, event_name, transaction_id)
);

CREATE TABLE IF NOT EXISTS automation_alerts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    alert_type      VARCHAR(48) NOT NULL CHECK (alert_type IN ('AUTO_ACK','SLA_BREACH','SLA_ESCALATION','PAYMENT_REMINDER','FOLLOW_UP_SUGGESTION','DAILY_SUMMARY','DROP_RECOVERY')),
    opportunity_id  UUID REFERENCES opportunities(id),
    booking_id      UUID REFERENCES bookings(id),
    department_code VARCHAR(32),
    target_user_id  UUID REFERENCES users(id),
    counts_as_human BOOLEAN NOT NULL DEFAULT FALSE,
    title           VARCHAR(200) NOT NULL,
    message         TEXT NOT NULL,
    status          VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ACKNOWLEDGED','RESOLVED')),
    created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Immutability guards in PostgreSQL
CREATE OR REPLACE FUNCTION prevent_immutable_delete() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Hard delete prohibited on immutable table %', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_no_delete_financial_facts ON financial_facts;
CREATE TRIGGER trg_no_delete_financial_facts BEFORE DELETE ON financial_facts FOR EACH ROW EXECUTE FUNCTION prevent_immutable_delete();

DROP TRIGGER IF EXISTS trg_no_delete_audit_logs ON audit_logs;
CREATE TRIGGER trg_no_delete_audit_logs BEFORE DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION prevent_immutable_delete();
