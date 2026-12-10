# Security Review & Access Control Matrix — WOWGOA.in Sales MIS

## 1. Server-Side RBAC & Row-Level Scoping (Section 08)

Every `/api/v1/mis/*` list, detail, drill-down, and export endpoint enforces role and row-level authorization server-side inside `app/auth.py` and the service query builders:

| Role | Division / Row Scope | Finance & Payroll Visibility | PII Access | Exports |
|---|---|---|---|---|
| `FOUNDER` | All divisions, all records | Full consolidated finances, approvals, month-close | Full | Full scoped exports |
| `SALES_HEAD` | Own division + direct/division team only | Own division contribution & permitted costs; no company payroll | Division customers | Division scoped only (`403` on other divisions) |
| `EXECUTIVE` | Assigned leads, quotes, tasks, own bookings | Estimated contribution on own deals only; NO payroll or ledger export | Assigned customers only | Restricted (`403` on bulk/payroll export) |
| `MARKETING` | Campaigns, spend, aggregate attribution | Ad spend, CAC, ROAS, C2 aggregates; no raw payroll/vendor payouts | **Masked PII** (phone/email masked) | Aggregate / click-ID consented only |
| `OPERATIONS` | Confirmed/fulfilled bookings, departures, supplier fulfillment | Vendor costs & fulfilment status; no payroll | Operational guest contact for confirmed trips | Fulfilment manifests only |
| `FINANCE` | All bookings, payments, refunds, chargebacks, ledger | Full reconciliation, supplier costs, exceptions, verify incentives | Billing/GST identifiers | Financial audit & GST/ledger exports |
| `HR` | Approved scorecards & incentive runs | Approved payouts, disputes, payroll export; no raw ad/CRM ops | Employee payroll details | Controlled payroll export |
| `IT` / `AI` | Service health, outbox/DLQ, audit metadata, rule logs | None (`403`) | **No unrestricted production PII** (masked) | System diagnostics only |

## 2. Webhook, API & Data Protection Controls

- **Webhook Verification**: HMAC-SHA256 verification (`X-Webhook-Signature`) per provider (`portal`, `google_ads`, `meta`, `whatsapp`, `b2b_api`, `razorpay_pg`). Invalid signatures are logged with `signature_valid=false` and rejected (`401`).
- **Payment Card Isolation**: Zero PAN/CVV/card fields exist in schema or API models; payment links use provider-hosted redirect/checkout URLs only.
- **Privacy & Consent**: Explicit `consents` rows track `purpose`, `consent_version`, `granted`, `opt_out`, and `recorded_at_utc`. Opted-out customers are blocked from outbound marketing/ad conversion exports.
- **Optimistic Concurrency & Maker-Checker**: Leads, quotes, accounts, bookings, and attribution use `version` checks returning `409 Conflict` on stale concurrent updates. Attribution changes after confirmation require a separate maker-checker approver (`requested_by != approved_by`).
- **Immutable Audit Trail**: Database triggers block `DELETE` on `financial_facts`, `payments`, `refunds`, `chargebacks`, `adjustments`, and `audit_logs`. All mutations record `actor_user_id`, `actor_role`, `correlation_id`, `before_json`, `after_json`, and `reason`.
