# WOWGOA.in — Sales MIS & CRM Command Centre (v1.0)

Central Sales Command Centre implementing the **WOWGOA.in / WOWGOA Tribe Sales MIS & CRM Architecture Specification (Developer Handover v1.0)**.

## Architecture Highlights
- **Four Revenue-Owning Divisions**:
  1. `ONLINE` — Online Sales & Growth (self-service & digital acquisition reporting owner)
  2. `ASSISTED` — Direct & Assisted Sales (human-closed consumer enquiries)
  3. `B2B` — B2B & Channel Sales (verified travel agents & agent-originated corporate groups, excluding Tribe)
  4. `GROUPS_MICE_TRIBE` — Groups, MICE & Tribe (direct groups, corporate, MICE, and **all** Tribe departures regardless of booking channel)
- **One Customer Master & Reconciled Booking Ledger**:
  - E.164 phone + normalized email deduplication with human review queue for identity ambiguity
  - Separate opportunities per travel dates/product/requirement (never blindly merged on return)
  - Integer paise (`INR`) storage, append-only `financial_facts` ledger (zero hard deletes), provisional vs final margins, and reversal entries preserving booking owner
- **Event-Driven Modular Monolith (`/api/v1/mis`)**:
  - HMAC-SHA256 webhook verification + durable `webhook_inbox` unique `(provider, external_event_id)`
  - Transactional `outbox` with delivery attempt tracking, Dead-Letter Queue (`DEAD_LETTER`), and idempotent replay
  - Working-hours IST (`Asia/Kolkata`) SLA calendar where `AUTO_ACK` never counts as human response
  - Strict attribution precedence (`Tribe > Authenticated B2B > Direct Group > Verified Human-Assisted > Self-Service > Review`), frozen on confirmation, with Maker-Checker change workflow
  - Piecewise P3 KPI & incentive scoring engine (60 -> 0.00, 80 -> 0.80, 100 -> 1.00, 120 -> 1.20) with reproducible month-close snapshots and Finance -> HR -> Management payroll workflow
  - Server-side RBAC + row-level scoping across all 8 roles (`FOUNDER`, `SALES_HEAD`, `EXECUTIVE`, `MARKETING`, `OPERATIONS`, `FINANCE`, `HR`, `IT`/`AI`)

## Quick Start

```powershell
# 1. Install dependencies (Python 3.11+)
pip install -r requirements.txt

# 2. Start the API & Web UI. On first start the SQLite DB (data/wowgoa_mis.db)
#    is migrated and seeded with sample data automatically.
python -m uvicorn app.main:app --host 127.0.0.1 --port 8088
```

Open http://127.0.0.1:8088 — API docs at http://127.0.0.1:8088/docs.

Demo logins (password `wowgoa-mis-2026`, sample data only — replace before real use):
`founder@wowgoa.in`, `head.assisted@wowgoa.in`, `exec1.assisted@wowgoa.in`, `head.b2b@wowgoa.in`,
`head.tribe@wowgoa.in`, `marketing@wowgoa.in`, `ops@wowgoa.in`, `finance@wowgoa.in`, `hr@wowgoa.in`.

> Not yet built: automated acceptance-test suite (`tests/`), helper scripts (`scripts/`), `docs/openapi.json`.

## Documentation
- [Specification Analysis](docs/01_SPEC_ANALYSIS.md)
- [System Architecture](docs/ARCHITECTURE.md)
- [Entity-Relationship Diagram](docs/ERD.md)
- [KPI & Finance Dictionary](docs/KPI_DICTIONARY.md)
- [Security & RBAC Review](docs/SECURITY_REVIEW.md)
- [Configuration Guide](docs/CONFIGURATION.md)
- [Operations Runbook & Rollback](docs/RUNBOOK.md)
- OpenAPI: served live at `/openapi.json` and `/docs`
