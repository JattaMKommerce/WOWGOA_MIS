# Architecture & System Topology — WOWGOA.in Sales Command Centre

## 1. System Boundaries & Modular Monolith Design

```mermaid
flowchart LR
    Portal["WOWGOA.in Portal & Tribe Engine"] -->|Signed Events / API| Ingress["Authenticated Webhook Ingress"]
    Ads["Google / Meta Ad Platforms"] -->|UTM, Click IDs, Spend| Ingress
    Msg["WhatsApp / Telephony / Email"] -->|Official Webhooks / Manual| Ingress
    B2B["B2B Agents & Corporate Forms"] -->|Partner API / Forms| Ingress
    PG["Payment Gateway & Accounting"] -->|Signed Payment & Settlement Events| Ingress

    Ingress --> Inbox["Durable webhook_inbox (provider + external_event_id unique)"]
    Inbox -->|Async Worker| Core["Modular Monolith Core (/api/v1/mis)"]

    subgraph Core ["Sales MIS & CRM Modular Monolith"]
        CRM["Identity, Lead Ingestion & Routing"]
        Pipe["Pipeline, Kanban & Tasks"]
        Quote["Versioned Quotations & Margin Approvals"]
        Attr["Attribution Lock & Maker-Checker"]
        Fin["Bookings, Payments, Supplier Costs & C1/C2 Ledger"]
        KPI["KPI Engine, Month Close & Incentives"]
        Auto["P1 Rule Automation & Audit Log"]
    end

    Core --> DB[("PostgreSQL / RDS (SQLite parity dev)\nInteger Paise • UUIDs • UTC+IST")]
    Core --> Outbox["Transactional Outbox"]
    Outbox -->|SQS / Worker| Consumers["Idempotent Consumers\n(Notifications, GA4/Meta/Ads Exports, Read Models, DLQ)"]
    Core --> UI["Sales Command Centre SPA\n(Founder + 4 Division Workspaces + Finance/HR/Ops)"]
```

## 2. Transactional Inbox / Outbox Guarantees

1. **Webhook Ingress (`POST /api/v1/mis/webhooks/{provider}`)**:
   - Validates HMAC signature (`X-Webhook-Signature`), schema, and timestamp.
   - Performs atomic `INSERT ... ON CONFLICT DO NOTHING` on `(provider, external_event_id)` in `webhook_inbox`.
   - Returns `202 Accepted` immediately after durable write (`duplicate: true` if already seen, preventing duplicate lead/payment creation).
2. **Transactional Outbox (`outbox`)**:
   - Domain mutations (`lead.created`, `lead.assigned`, `quote.accepted`, `booking.confirmed`, `booking.fulfilled`, `payment.reconciled`, `refund.completed`, `attribution.changed`, `period.closed`) write outbox rows inside the **same database transaction** as state changes.
   - Worker tracks `delivery_attempts`, `next_retry_at`, and moves permanently failing events to `DEAD_LETTER` (`DLQ`), supporting safe replay without duplicate side effects.

## 3. AWS Target Deployment Topology

- **Edge**: CloudFront + AWS WAF -> Application Load Balancer (ALB)
- **Compute**: ECS Fargate / Private App Services running `/api/v1/mis` + Worker Queue consumers
- **Data**: Amazon RDS PostgreSQL 18 (Multi-AZ, automated snapshots), ElastiCache Redis (rate limiting / read cache), Private S3 (quote PDFs, supplier invoices, signed presigned URLs), Secrets Manager + KMS
- **Observability**: CloudWatch structured JSON logs keyed by `X-Correlation-Id`, DLQ alarms, `sync_runs` freshness gauges
