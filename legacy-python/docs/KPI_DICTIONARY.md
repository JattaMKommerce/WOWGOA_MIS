# KPI & Financial Metric Dictionary — WOWGOA.in Sales MIS

All currency amounts are stored in **integer paise** (`INR`, `₹1 = 100 paise`).
All reporting timestamps use **IST (`Asia/Kolkata`, UTC+05:30)** over explicit **booked-date**, **travel-date**, or **cash-date** views.

## 1. Financial & Operational Metrics (Section 05)

| Metric | Formula & Accounting Basis | Worked Example |
|---|---|---|
| **Net GBV** | `SUM(booking_items.ex_tax_amount_paise)` for atomic bookings (`is_split_parent = FALSE`), net of cancellations and refunds | ₹20,000 (`2,000,000` paise) ex-tax booking |
| **Recognised Revenue** | **Agency model**: earned commission/fee (`₹3,000`). **Principal model**: earned package revenue. Never treat full customer collection as revenue in an agency model! | `300,000` paise (agency commission) |
| **Booking Contribution (C1)** | `Recognised Revenue - Direct Fulfilment Costs (not already netted) - Payment Gateway Fees - Direct Discounts/Credits - Direct Variable Costs` | `3,000 - 0 - 400 - 0 - 200 = ₹2,400` (`240,000` paise) |
| **Channel Contribution (C2)** | `C1 - Allocated Acquisition Costs` (total allocations reconcile to actual `ad_spend`, with unattributed costs visible separately) | `2,400 - 500 = ₹1,900` (`190,000` paise) |
| **Operating Profit** | `C2 - Operating Overhead - Payroll - Incentives` (no double counting) | Reconciled P&L |
| **Conversion Rate** | `Unique WON eligible opportunities / Eligible opportunities received in cohort` (excludes `INVALID`, `DUPLICATE`; multi-booking opp counted once) | `12 / 60 = 20.0%` |
| **CAC** | `(Total Acquisition Spend + Approved Allocated Sales Cost) / Unique New Acquired Customers`; also report `Paid-Media-Only CAC = Ad Spend / New Customers` | Separate paid-media vs blended CAC |
| **ROAS / Marketing Return** | `ROAS = Attributed Net GBV / Ad Spend`; `Margin Return = C1 (before ad spend) / Ad Spend` | `20,000 / 500 = 40.0x` ROAS; `2,400 / 500 = 4.8x` margin return |
| **Collections & Receivables** | `Collected Cash = Successful Receipts - Refunds - Chargebacks`; `Outstanding Receivable = Contractual Amount Due - Applied Receipts/Credits` | Tracked on `cash-date` basis |
| **Tribe Occupancy** | `Paid Confirmed Seats / Sellable Departure Capacity`; separately report `Completed-Trip Occupancy` | `18 / 24 = 75.0%` |

## 2. Division KPI Weights (Section 06)

| Division | KPI Weight Breakdown (Sums to 100%) | Target P3 |
|---|---|---|
| **ONLINE** | Contribution `30%`, Bookings `20%`, Portal Conversion `15%`, CAC `15%`, Marketing Return `10%`, Repeat/Recovery `10%` | ₹15,000 |
| **ASSISTED** | Contribution `30%`, Conversion `20%`, Bookings `15%`, Response SLA `10%`, Follow-up/CRM `10%`, Cross-sell `10%`, Satisfaction `5%` | ₹15,000 |
| **B2B** | Contribution `30%`, Completed GBV `15%`, Activated Agents `15%`, Productive Agents `15%`, Retention `10%`, Collection `10%`, Markets `5%` | ₹20,000 |
| **GROUPS_MICE_TRIBE** | Contribution `30%`, Confirmed GBV `15%`, Corporate Accounts `10%`, Pipeline `10%`, Proposal Conversion `10%`, Tribe Occupancy `10%`, Satisfaction/Execution `10%`, Repeats `5%` | ₹20,000 |

## 3. Scoring & P3 Multiplier Rules

1. **Metric Score**:
   - Missing data or below minimum sample size -> status `PENDING` (NOT defaulted to 0 or 100).
   - `HIGHER_IS_BETTER`: `min(120, (actual / target) * 100)`
   - `LOWER_IS_BETTER`: if `actual == 0`, apply explicit zero rule (`min(120, zero_rule)` when favorable, e.g. 120 or configured); else `min(120, (target / actual) * 100)`
   - Hard cap at `120.0`.
2. **Blended Final Score**:
   `Final Score = 0.70 * Division Score + 0.20 * Company Score + 0.10 * Cooperation Score`
3. **Piecewise P3 Multiplier** (`maximum = 1.20`):
   - `score <= 60` -> `0.00`
   - `60 < score <= 80` -> `0.04 * (score - 60)` (at `80` -> `0.80`)
   - `80 < score <= 120` -> `score / 100` (at `100` -> `1.00`, at `120` -> `1.20`)
4. **Reversals & Payroll**:
   - Only `fulfilled`, `reconciled`, `eligible` bookings feed incentive contribution.
   - Cancelled/refunded bookings post negative reversal `financial_facts` preserving `owner_user_id`.
   - Month-close snapshots inputs reproducibly; post-payroll changes become versioned `adjustments`, never in-place edits.
