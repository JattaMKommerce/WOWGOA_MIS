# Entity Relationship Diagram & Data Model — WOWGOA.in Sales MIS

All monetary columns store **integer paise** (`BIGINT`, currency `INR`). Primary keys use **UUIDs**. All timestamps store **UTC** (`TIMESTAMPTZ` in PostgreSQL / ISO-8601 UTC in SQLite) and convert to **IST (`Asia/Kolkata`)** in reporting views. Financial history is immutable (no hard delete).

```mermaid
erDiagram
    departments ||--o{ users : "contains"
    departments ||--o{ targets : "owns"
    customers ||--o{ contacts : "has"
    customers ||--o{ consents : "records"
    customers ||--o{ opportunities : "initiates"
    accounts ||--o{ opportunities : "linked_to"
    campaigns ||--o{ ad_spend : "incurs"
    campaigns ||--o{ touchpoints : "generates"
    customers ||--o{ touchpoints : "interacts"

    opportunities ||--o{ lead_assignments : "assigned_via"
    opportunities ||--o{ stage_history : "transitions"
    opportunities ||--o{ activities : "logs"
    opportunities ||--o{ tasks : "schedules"
    opportunities ||--o{ quotes : "receives"
    quotes ||--o{ quote_versions : "versions"
    quote_versions ||--o{ quote_items : "contains"

    opportunities ||--o{ bookings : "produces"
    bookings ||--o{ bookings : "splits_to"
    bookings ||--o{ booking_items : "details"
    bookings ||--o{ attribution : "owned_by_one_current"
    bookings ||--o{ payments : "collects"
    payments ||--o{ refunds : "reverses"
    payments ||--o{ chargebacks : "disputes"
    bookings ||--o{ supplier_costs : "incurs"
    bookings ||--o{ allocations : "allocates"
    bookings ||--o{ financial_facts : "ledgers"

    departures ||--o{ group_opportunities : "hosts"
    departures ||--o{ bookings : "books"

    targets ||--o{ metric_definitions : "uses"
    scorecards ||--o{ incentive_runs : "pays"
    scorecards ||--o{ adjustments : "corrects"
```

## Entity Groups (Section 04 Specification Mapping)

| Group | Tables | Key Invariants |
|---|---|---|
| Identity & Org | `departments`, `users`, `roles`, `working_calendars`, `sla_policies` | Active shift/skill flags, scoped permissions, IST staffed calendars |
| Customer Master | `customers`, `contacts`, `consents`, `identity_review_queue` | E.164 phone & normalized email unique indexes, consent purpose/version/timestamp |
| Partners & B2B | `accounts`, `partners` | Agent verification status, contracted rate card, credit terms & aging |
| Marketing & Spend | `campaigns`, `ad_spend`, `touchpoints`, `conversion_exports` | Daily spend in paise, consent-linked click IDs (`gclid`/`fbclid`), deduped exports |
| Pipeline & CRM | `leads`, `opportunities`, `lead_assignments`, `stage_history`, `activities`, `tasks` | `leads` view/alias + `opportunities` with optimistic `version`; `is_human_contact` flag |
| Quotations | `quotes`, `quote_versions`, `quote_items` | Immutable snapshots, `ESTIMATE` vs `CONFIRMED_AVAILABILITY`, margin approval gate |
| Bookings & Attribution | `bookings`, `booking_items`, `attribution`, `attribution_change_requests` | `is_split_parent` excluded from totals; partial unique index `WHERE is_current = 1`; maker-checker audit |
| Payments & Ledger | `payments`, `refunds`, `chargebacks`, `supplier_costs`, `allocations`, `financial_facts` | Unique `provider_reference`, append-only reversals, `PROVISIONAL` vs `FINAL`, no hard delete |
| Groups & Tribe | `departures`, `group_opportunities` | Sellable capacity, paid confirmed seats, completed seats, captain, room blocks |
| KPI & Payroll | `metric_definitions`, `targets`, `scorecards`, `incentive_runs`, `adjustments`, `audit_logs` | Cap 120, `PENDING` missing state, reproducible month-close snapshots, versioned adjustments |
| Integration Reliability | `webhook_inbox`, `outbox`, `outbox_deliveries`, `sync_runs`, `idempotency_keys` | Unique `(provider, external_event_id)`, retry tracking & DLQ replay |
