-- WOWGOA.in / SALES COMMAND CENTRE — Migration 002 (SQLite)
-- P1 Marketing conversion export deduplication & P1 Automation alerts

CREATE TABLE IF NOT EXISTS marketing_conversion_exports (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    platform TEXT NOT NULL CHECK (platform IN ('GA4','META_CAPI','GOOGLE_ADS')),
    event_name TEXT NOT NULL CHECK (event_name IN ('Purchase','Refund','Adjustment')),
    transaction_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    hashed_identifier TEXT,
    click_id TEXT,
    value_paise INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    status TEXT NOT NULL DEFAULT 'EXPORTED' CHECK (status IN ('EXPORTED','SKIPPED_OPTOUT','FAILED')),
    payload_json TEXT NOT NULL,
    exported_at_utc TEXT NOT NULL,
    UNIQUE (platform, event_name, transaction_id)
);

CREATE TABLE IF NOT EXISTS automation_alerts (
    id TEXT PRIMARY KEY,
    alert_type TEXT NOT NULL CHECK (alert_type IN ('AUTO_ACK','SLA_BREACH','SLA_ESCALATION','PAYMENT_REMINDER','FOLLOW_UP_SUGGESTION','DAILY_SUMMARY','DROP_RECOVERY')),
    opportunity_id TEXT REFERENCES opportunities(id),
    booking_id TEXT REFERENCES bookings(id),
    department_code TEXT,
    target_user_id TEXT REFERENCES users(id),
    counts_as_human INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ACKNOWLEDGED','RESOLVED')),
    created_at_utc TEXT NOT NULL
);
