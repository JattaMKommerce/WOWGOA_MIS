# Configuration Guide — WOWGOA.in Sales Command Centre

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `MIS_ENV` | `development` | `development` / `staging` / `production` |
| `MIS_DB_ENGINE` | `sqlite` | `sqlite` (local runtime) or `postgres` (RDS PostgreSQL 18) |
| `MIS_SQLITE_PATH` | `./data/wowgoa_mis.db` | Local SQLite database file |
| `DATABASE_URL` | `""` | PostgreSQL DSN when `MIS_DB_ENGINE=postgres` |
| `MIS_JWT_SECRET` | `dev-change-me-in-prod-secrets-manager` | Signing key for JWT bearer tokens (override via Secrets Manager in prod) |
| `MIS_WEBHOOK_SECRET` | `wowgoa-webhook-secret-v1` | Shared HMAC-SHA256 verification secret for webhook providers |
| `MIS_RATE_LIMIT_PER_MIN` | `240` | Per-IP sliding window rate limit |

## Working Hours & SLA Policy Defaults (IST / Asia/Kolkata)

- **Staffed Consumer Hours (`ONLINE`, `ASSISTED`)**: Monday–Saturday `09:00` to `21:00` IST (`+05:30`).
  - Assignment SLA: `1` minute
  - First Human Response SLA: `5` staffed minutes (auto-acknowledgement excluded!)
  - Escalation Threshold: `15` staffed minutes
- **B2B & Groups/MICE/Tribe Hours (`B2B`, `GROUPS_MICE_TRIBE`)**: Monday–Saturday `09:30` to `19:30` IST.
  - Assignment SLA: `5` minutes
  - First Human Response SLA: `30` staffed minutes
  - Escalation Threshold: `60` staffed minutes

## Attribution Hierarchy (`rule_version = v1.0`)

1. `TRIBE` (any Tribe departure, regardless of booking channel -> `GROUPS_MICE_TRIBE`)
2. `AUTH_B2B` (authenticated verified travel agent, excluding Tribe -> `B2B`)
3. `DIRECT_GROUP` (direct corporate / MICE / group -> `GROUPS_MICE_TRIBE`)
4. `VERIFIED_ASSISTED` (human-closed consumer enquiry -> `ASSISTED`)
5. `SELF_SERVICE` (unassisted portal/AI checkout -> `ONLINE`)
6. `REVIEW` (ambiguous identity or unclassifiable source -> `REVIEW` queue)

## Target P3 Defaults (INR)

- `ONLINE`: ₹15,000 (`1,500,000` paise)
- `ASSISTED`: ₹15,000 (`1,500,000` paise)
- `B2B`: ₹20,000 (`2,000,000` paise)
- `GROUPS_MICE_TRIBE`: ₹20,000 (`2,000,000` paise)
