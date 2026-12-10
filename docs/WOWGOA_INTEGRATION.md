# How wowgoa.in is connected to the MIS

wowgoa.in remains the booking system: it owns inventory, prices, checkout and payments. The MIS only reads from it. It never writes to the portal database and it never takes payments.

```
wowgoa.in (PHP + SQLite)                         MIS (Node.js + MySQL)
backend/database.sqlite  ──read-only, every 5 min──▶  sync engine ──▶ CRM, bookings, ledger, dashboards
api.php ──(optional) signed "changed" ping──────────▶  /api/v1/mis/webhooks/wowgoa ──▶ sync now
```

## 1. Scheduled sync (works with no change to wowgoa.in)

Both sites run on the same Hostinger account. Every `WOWGOA_SYNC_INTERVAL_MIN` minutes (default 5), the MIS opens `WOWGOA_SQLITE_PATH` read-only and does the following:

| wowgoa.in data | Becomes in the MIS |
|---|---|
| `users` with role `b2b` | B2B agent account and contact. Verified KYC becomes a verified agent. Passwords are never read. |
| `leads`, `ai_leads`, `custom_enquiries`, `storefront_leads` | Customer and an open opportunity in **Direct & Assisted**, auto-assigned by workload. Leads older than 24 hours on first import are history, so no SLA clock starts. The portal status maps to a stage (Booked → Won). |
| `bookings` | Booking, ledger entry, payment(s), confirmation, completion, cancellation, refund and vendor payout. |

How it decides whether something is new or changed:
- **Each record is tracked.** Every row is keyed in `external_refs` together with a hash of its important fields. Unchanged rows are skipped, so a sync with no changes takes about a second.
- **Changes go through the normal finance logic.** For example, the amount paid goes from ₹2,500 to ₹10,000, or the status changes to Cancelled. Each change is posted the same way an action taken in the MIS would be, so the ledger stays append-only.
- **Payments can't be counted twice.** Each payment uses the reference `wowgoa:<booking id>:paid:<cumulative paise>`.

### Revenue rules for portal bookings (agency model)

1. If the booking has `wow_goa_platform_fee`, that is the revenue. This covers about 98% of bookings.
2. If not, revenue is the customer price minus `vendor_service_amount` or `vendor_base_price`.
3. If neither is available, revenue is `WOWGOA_DEFAULT_COMMISSION_PCT` (10%) of the booking value, marked **provisional**.
4. B2B agent commission is deducted as a channel cost.

The full booking value is never treated as revenue.

### Who gets credit for a portal booking

The spec's precedence order is applied in this sequence:
- **Tribe:** the package mentions Tribe.
- **Verified B2B agent:** `b2b_partner_id` points to a verified agent. An unknown or unverified agent goes to the review queue.
- **Group / MICE / corporate.**
- **Human-assisted:** the customer (matched by phone or email) has an opportunity in the last 60 days that a salesperson owns and has worked, meaning a logged call/WhatsApp/email or a quote. The booking is credited to that division and person, and the opportunity is marked Won.
- **Self-service:** everything else goes to Online.

When `MIS_BOOKING_MODE=portal_sync`, accepting a quote in the MIS **does not** create a second booking. It moves the lead to *Payment pending*. Staff then book in wowgoa.in, and the sync links the booking back to the lead.

### Packages and their parts

- **Zero-value parts are line items.** wowgoa.in records package parts (hotel, car, driver) as ₹0 child rows. These become line items on the package booking.
- **Priced parts are their own bookings.** If the parts carry the money instead, the package becomes a "split parent" that is never counted, and each part is counted as its own booking.

## 2. Instant updates (optional; needs one line in wowgoa.in)

`integrations/wowgoa-php/MisNotifier.php` sends a signed ping after any wowgoa.in request that changes data. That way the MIS updates within seconds instead of within 5 minutes.
- **No customer data is sent.** The ping only says "something changed".
- **It can't slow or break the portal.** It runs after the customer's response is sent, with a 2-second timeout, and all errors are ignored.

Install steps (do them on a copy or staging first):

1. Copy `MisNotifier.php` to `public_html/backend/` on wowgoa.in.
2. In `backend/api.php`, right after `require_once __DIR__ . '/config.php';`, add:
   ```php
   require_once __DIR__ . '/MisNotifier.php';
   MisNotifier::pingOnShutdown();
   ```
3. In `backend/.env` on wowgoa.in, add:
   ```
   MIS_WEBHOOK_URL=https://mis.wowgoa.in/api/v1/mis/webhooks/wowgoa
   MIS_WEBHOOK_SECRET=<a long random string>
   ```
4. Set the same secret in the MIS as `MIS_WEBHOOK_SECRET_WOWGOA` and redeploy.

The scheduled sync keeps running as a safety net.

## 3. Checking the connection

Go to **Admin → wowgoa.in sync** in the MIS. It shows:
- the last run and its status;
- record counts per type;
- errors, and warnings such as "booking value changed in the portal; Finance to review".

If a sync fails, the Founder gets an alert, which clears itself after the next good run.

## Known data-quality points in wowgoa.in (as of Dec 2026)

- **Payment amounts are often blank.** Many bookings are marked `Paid` but have `amount_paid = 0`. The MIS treats `Paid` as paid in full.
- **GST is not stored separately.** Net GBV therefore includes any tax built into the price until the portal stores tax.
- **`users.plain_password` holds readable passwords.** This should be removed from wowgoa.in. The MIS never reads that column.
