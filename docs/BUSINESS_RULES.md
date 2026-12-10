# Business rules implemented (spec sections 02–06)

All money is stored as integer **paise** (INR). Timestamps are stored in UTC; reporting dates are IST. Every figure below can be traced back to rows in `financial_facts`.

## Lead routing and SLA
- **Routing precedence:** Tribe → verified B2B agent → direct group/MICE/corporate → human-assisted enquiry → self-service (Online) → review queue. Unverified agents and ambiguous customer identities (phone and email belong to different customers) go to the **Review** queue.
- **Assignment:** active Executives and Sales Heads of the division are ranked by skill match, then open workload, then who was assigned longest ago (round robin). Assignment is atomic: if two people assign at once, one succeeds and the other gets a 409. An owned lead only changes hands through an authorised transfer, which is audited.
- **Matching repeat enquiries:** a returning customer is matched to an open opportunity only if the product, travel dates and requirement all match. Otherwise a new opportunity is created.
- **SLA calendars per division** (staffed minutes, IST, holidays excluded):

| Division | First response | Escalation | Hours |
|---|---|---|---|
| Assisted | 5 min | 15 min | Mon–Sat 09:00–21:00 |
| Online | 5 min | 15 min | 24×7 |
| B2B | 30 min | 60 min | Mon–Sat 09:30–19:30 |
| Groups | 20 min | 45 min | Mon–Sat 09:30–20:00 |

  Auto-acknowledgements never count as a human response; a logged call, WhatsApp, email or meeting does.

## Pipeline and quotes
- **Stages:** New → Assigned → Contacted → Qualified → Quoted → Negotiation → Payment pending → Won, with Lost, Invalid, Duplicate and Deferred as exits. Deferred needs a reopen date; Lost, Invalid and Duplicate need a reason.
- **Quote versions:** every revision is a new version that can't be edited. A quote needs Sales Head or Founder approval when the margin is below 10%, the discount is above 5%, or credit terms are requested. A quote based on an estimate can't be accepted.

## Finance
| Metric | Definition |
|---|---|
| Net GBV | Booking value (ex-tax where tax is known), net of cancellations and refunds |
| Revenue | Agency model: commission or platform fee earned. Principal model: package revenue. |
| C1 | Revenue − direct costs − gateway fees − discounts/commissions − variable costs |
| C2 | C1 − allocated acquisition (ad) cost. Unallocated ad spend is shown separately. |
| Operating profit | C2 − allocated sales cost and overhead |
| Cash collected | Receipts − refunds − chargebacks (by cash date) |
| Receivables | Amount due on non-cancelled bookings − receipts applied |
| Conversion | Won ÷ eligible opportunities created in the same period (invalid and duplicates excluded) |
| CAC | Ad spend ÷ new customers acquired |
| ROAS / margin ROAS | Attributed GBV ÷ spend; C1 ÷ spend |
| Tribe occupancy | Paid confirmed seats ÷ sellable capacity |

- **Credit is locked at confirmation.** Who gets credit for a sale (division and person) is frozen once the booking is confirmed. Changing it needs a request by one person and approval by a different one. The ledger is then moved with a reversal entry and an adjustment entry.
- **Reversals keep the original owner.** Cancellations, refunds and chargebacks are posted as reversal entries against the person who made the sale. A refund on an already-cancelled booking only moves cash; it doesn't reverse revenue twice.
- **Mixed orders count once.** In a split order, the parent booking is never counted.
- **Nothing is deleted.** Payments, refunds, chargebacks, ledger entries, adjustments and the audit log can't be hard-deleted.
- **Margins start provisional.** A margin is *provisional* until Finance records a final cost.

## Targets, scores and P3 incentives
- **Metric score:** actual ÷ target × 100 for higher-is-better metrics; target ÷ actual × 100 for lower-is-better metrics. Scores are capped at 120. Missing data is **pending**, never counted as 0 or 100.
- **Final score:** 70% division score + 20% company score + 10% cooperation score.
- **P3 multiplier:**
  - 0 at a score of 60 or below;
  - 0.04 × (score − 60) between 60 and 80;
  - score ÷ 100 between 80 and 120;
  - capped at 1.20.
- **Target P3 per person:** Online ₹15,000, Assisted ₹15,000, B2B ₹20,000, Groups ₹20,000.
- **Approval flow:** Finance verifies → HR prepares → Founder approves → HR exports. Employees can dispute their figure. Corrections are posted as new versioned adjustments; exported payroll is never edited.
- **Recommended KPI weights per division** (section 06) can be loaded from the Targets & Incentives screen.

> Assumptions that still need management or CA sign-off: the agency accounting model, the 10% fallback commission, the SLA calendars and holidays, the targets, and the P3 amounts.
