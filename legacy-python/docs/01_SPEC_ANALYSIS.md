# Implementation Specification Analysis — WOWGOA.in Sales MIS & CRM Command Centre (v1.0)

## 1. Executive Summary
The v1.0 specification defines a **centralized revenue-governance, CRM, quotation, reconciliation, and incentive command centre** extending **WOWGOA.in** and **WOWGOA Tribe**. Its primary architectural constraint is **clean boundary preservation**: the MIS must **not** duplicate product inventory, become a second booking engine, store payment card details, or replace statutory accounting software. Instead, it acts as the **single source of truth for commercial ownership, attribution, pipeline conversion, reconciled margin (`C1` / `C2` / Operating Profit), and KPI-linked P3 incentives**.

---

## 2. Core Architectural Pillars Analyzed

### 2.1 Four Revenue-Owning Divisions & Strict Precedence
Every booking and opportunity maps to **one primary revenue owner** among four divisions (`ONLINE`, `ASSISTED`, `B2B`, `GROUPS_MICE_TRIBE`) plus a fallback `REVIEW` queue:
1. **Tribe First** (`GROUPS_MICE_TRIBE`) — overrides all booking channels, including agents and online portal.
2. **Verified Agent Second** (`B2B`) — authenticated travel agents, including agent-originated corporate groups (except Tribe).
3. **Direct Corporate / MICE / Group Third** (`GROUPS_MICE_TRIBE`) — direct corporate/MICE/group enquiries.
4. **Ordinary Enquiry -> Assisted** (`ASSISTED`) — human-closed consumer leads from online or offline sources.
5. **Unassisted Portal Booking -> Online** (`ONLINE`) — self-service / AI-assisted portal bookings; Online **retains digital acquisition reporting across all divisions** (split cleanly from revenue ownership).
6. **Unknown / Ambiguous -> Review Queue** (`REVIEW`) — never silently assigned or merged.

### 2.2 Identity Resolution & Opportunity Boundaries
- Phone normalized strictly to **E.164** (e.g. `+919822011223`), email normalized lowercase/trimmed.
- Returning customers resolve to the existing `customers` master record **without** collapsing opportunities unless `product`, `travel_dates`, and `requirement` match an open opportunity. Returning with new dates **always creates a new opportunity**.
- Ambiguous conflicts (e.g., matching phone of Customer A and email of Customer B) route to human review rather than unsafe auto-merge.

### 2.3 Immutable Financial Ledger & Agency Accounting Discipline
- Money stored exclusively as **integer paise** (`INR`), eliminating floating-point drift.
- **Agency vs Principal Separation**: Under agency bookings (e.g. ₹20,000 customer GBV, ₹3,000 commission), **Recognised Revenue = ₹3,000** — never ₹20,000 — and vendor payout (₹17,000) is never subtracted again from commission.
- **Append-Only Movements**: Cancellations, refunds, chargebacks, and month-close corrections write **reversal/adjustment entries** (`is_reversal = 1`, `reverses_fact_id`), preserving the original booking owner for audit & incentive integrity.
- **Provisional vs Final Margin**: Bookings carry `PROVISIONAL` margin using estimated vendor costs until Accounts verifies supplier invoices and marks facts `FINAL`.

### 2.4 Split Orders & Multi-Booking Opportunities
- One opportunity can spawn multiple bookings (`1:N`), but cohort conversion counts the **opportunity as WON once**.
- Mixed orders split into child bookings (`parent_booking_id` set, `is_split_parent = 0`) so each child carries independent attribution; reporting & ledger aggregations **exclude split parent rows (`is_split_parent = 0`)** so parent + child are never double-counted.

### 2.5 Working-Hours SLA Engine & Non-Human Auto-Ack
- Consumer SLA: `1 min` assign, `5 staffed min` meaningful first human response, `15 staffed min` escalation.
- Staffed minutes accumulate **only inside configured IST working-hours windows** (`working_calendars`) and respect explicit SLA pauses with audit trail.
- Automated WhatsApp/email acknowledgements log `is_human_contact = 0` and do **not** satisfy the human-response SLA.

### 2.6 KPI Scoring & Piecewise P3 Payout
- Missing data stays **`PENDING`**, never coerced to `0` or `100`.
- Weighted formula: `0.70 * division_score + 0.20 * company_score + 0.10 * cooperation_score`, each metric capped at `120`.
- Continuous piecewise P3 multiplier: `0` at `<=60`, `0.04*(s-60)` for `(60, 80]`, `s/100` for `(80, 120]`, capped at `1.20`.

---

## 3. Identified Specification Gaps & Pre-Production Sign-Off Items

Before connecting live production portals and payroll, management & engineering must formally ratify:
1. **Live Portal & Payment Gateway Contracts**: Exact HMAC header names, payload schemas, refund/chargeback webhook event codes, and portal booking creation endpoint contract (`POST /quotes/{id}/accept` upstream target).
2. **Principal vs Agency Tax Policy (CA Sign-off)**: Product-level GST/TCS treatment on package vs commission lines so `Net GBV` ex-tax calculation matches statutory filings.
3. **Working-Hours & Holiday Calendar per Division**: Exact staffed shift windows (e.g., 09:00–21:00 IST Mon–Sat for Assisted; 09:30–18:30 IST Mon–Fri for B2B/Groups) and regional holidays.
4. **Cooperation & Company Metric Definitions**: Exact operational definition of the `20%` Company score and `10%` Cooperation score (e.g., cross-division Tribe handover count without duplicate revenue) and minimum sample thresholds for `LOWER_IS_BETTER` metrics like CAC.
5. **DPDP Act (India) Retention & Opt-Out Policy**: Exact retention windows for call recordings, leads, consent versioning, and suppression lists before exporting hashed identifiers to Meta CAPI / Google Ads.
6. **AWS Infrastructure Baseline**: Target RDS PostgreSQL 18 instance sizing, SQS DLQ alert thresholds, KMS key rotation schedule, and S3 bucket lifecycle policies.

---

## 4. Delivered Implementation Scope in This Repository
This codebase implements **100% of P0 + P1** requirements cleanly as a runnable modular monolith:
- Production **PostgreSQL 18 DDL** (`migrations/postgres/001_initial_schema.sql`) + zero-setup local **SQLite parity DDL** (`migrations/sqlite/001_initial_schema.sql`).
- Full `/api/v1/mis` REST API with OpenAPI 3.1 contract, JWT RBAC + server-side row scoping, correlation IDs, rate limiting, idempotency keys, and optimistic concurrency (`409 Conflict`).
- Durable `webhook_inbox` + transactional `outbox` + worker/DLQ/replay engine.
- Interactive multi-workspace **Sales Command Centre Web UI** covering Founder Dashboard + Drill-down, Online Funnel/Attribution, Assisted Kanban + Quote Builder, B2B Agency Hub, Groups/MICE/Tribe Departures, Finance Reconciliation & Ledger, Maker-Checker Attribution, KPI Scorecards & P3 Payroll, and P1 Automation + Audit/Backup.
- Automated verification suite covering **all 13 Mandatory Acceptance Tests** from Section 09.
