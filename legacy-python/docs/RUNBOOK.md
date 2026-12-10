# Operations Runbook & Rollback Guide — WOWGOA.in Sales MIS

## 1. Startup & Verification

```powershell
# Install dependencies (if not already present)
pip install -r requirements.txt

# Run server (initializes migrations + realistic seed data on first boot)
uvicorn app.main:app --host 127.0.0.1 --port 8000

# Run full acceptance test suite (all 13 mandatory acceptance gates)
python -m unittest discover -s tests -v
```

## 2. Outbox Processing & DLQ Replay

- Domain mutations insert events into `outbox` inside the same ACID transaction as the entity update.
- Background/on-demand worker (`POST /api/v1/mis/ops/outbox/process`) delivers pending events idempotently via `outbox_deliveries(outbox_id, consumer_name)`.
- Failed events exceeding max retries enter `DEAD_LETTER`. Operators (Founder / IT) inspect and replay via `POST /api/v1/mis/ops/outbox/{id}/replay` with zero duplicate side effects.

## 3. Month-Close & Reproducibility SOP

1. Ensure `GET /api/v1/mis/finance/exceptions` has zero unresolved critical payment mismatches for the period (`YYYY-MM`).
2. Verify all provisional supplier costs for fulfilled bookings are finalized where invoices arrived (`POST /api/v1/mis/finance/costs`).
3. Execute `POST /api/v1/mis/scorecards/close` for the target period. This persists a versioned, immutable `metrics_snapshot_json` with computed division/company/cooperation scores and exact P3 multipliers.
4. Finance verifies -> HR prepares -> Founder/Management approves (`POST /api/v1/mis/incentives/{id}/approve`) -> Payroll exports. Any subsequent discrepancy creates a versioned row in `adjustments` rather than mutating paid history.

## 4. Backup, Restore & Rollback

- **Backup**: `POST /api/v1/mis/ops/backup` creates a consistent snapshot (`sqlite3.Connection.backup` / `pg_dump` in RDS) with SHA-256 checksum in `./backups/`.
- **Restore**: `POST /api/v1/mis/ops/restore` verifies checksum and restores atomically, logging an audit event.
- **Application Rollback**: Re-deploy previous container tag; forward-only schema migrations maintain backward compatibility on additive columns. Never drop or truncate financial tables.
