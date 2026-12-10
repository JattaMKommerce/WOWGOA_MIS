/**
 * Mirrors EVERY record of interest from wowgoa.in into `portal_records` so the MIS shows everything that
 * happens on the portal (including test and ₹0 records): bookings, payments & wallets, onboarding, enquiries,
 * inventory, reviews. Sensitive columns (passwords, OTPs, bank/ID documents, secrets) are never copied.
 */
import { newUuid, nowIso, parseUtc, rupeesToPaise, sha256Hex, toUtcIso } from '../../utils.js';

// Bump when the presentation logic changes: rows are recomputed once without counting as a portal change.
const HASH_VERSION = 'v2';

const SENSITIVE = /pass|otp|token|secret|hash|aadhaar|pan_card|license_card|license_number|account_number|ifsc|upi_id|bank_details|payment_proof|screenshot|wifi|idempotency|documents_json|profile_photo|razorpay|api_key|_key$/i;

const pick = (row, keys) => { for (const k of keys) if (row[k] !== null && row[k] !== undefined && String(row[k]).trim() !== '') return row[k]; return null; };

/** table -> how to present it */
export const PORTAL_TABLES = {
  bookings: { category: 'BOOKING', title: ['item_name', 'hotel_name', 'package_name', 'vehicle_name', 'package_type', 'type'], party: ['name', 'b2b_partner_name'], amount: ['customer_price', 'total_amount'], status: ['status'], status2: ['payment_status'], time: ['created_at', 'payment_verified_at'] },
  flight_bookings: { category: 'BOOKING', title: ['booking_reference', 'pnr'], party: [], amount: ['total_amount'], status: [], time: ['created_at'] },
  taxi_dispatches: { category: 'BOOKING', title: ['service_type', 'pickup_location'], party: ['customer_name'], amount: ['fare_amount'], status: ['status'], status2: ['payment_status'], time: ['created_at'] },
  driver_assignments: { category: 'OPERATIONS', title: ['pickup_loc', 'driver_service_type'], party: ['customer_name'], amount: [], status: ['status'], time: ['assigned_at', 'date'] },
  wallet_transactions: { category: 'PAYMENT', title: ['description', 'type'], party: ['vendor_id'], amount: ['amount'], status: ['status'], status2: ['type'], time: ['created_at'] },
  b2b_wallet_transactions: { category: 'PAYMENT', title: ['description', 'transaction_type'], party: ['partner_id'], amount: ['amount'], status: ['status'], status2: ['flow_type'], time: ['created_at'] },
  customer_wallet_transactions: { category: 'PAYMENT', title: ['description', 'transaction_type'], party: ['customer_phone', 'customer_id'], amount: ['amount'], status: ['status'], time: ['created_at', 'earned_at'] },
  settlements: { category: 'PAYMENT', title: ['remarks', 'method'], party: ['vendor_id'], amount: ['amount'], status: ['status'], time: ['created_at'] },
  driver_monthly_settlements: { category: 'PAYMENT', title: ['month_year'], party: ['driver_id'], amount: ['total_amount'], status: ['status'], time: ['paid_at', 'created_at'] },
  admin_subscriptions: { category: 'PAYMENT', title: ['billing_cycle', 'plan_id'], party: ['admin_id'], amount: [], status: ['status'], time: ['created_at'] },
  vendor_wallets: { category: 'WALLET', title: ['vendor_id'], party: ['vendor_id'], amount: ['balance'], status: ['services_suspended'], time: ['updated_at', 'created_at'] },
  users: { category: 'ONBOARDING', title: ['company_name', 'name', 'username'], party: ['role'], amount: ['credit_limit'], status: ['status'], status2: ['kyc_status'], time: ['created_at', 'approved_at'] },
  vendors: { category: 'ONBOARDING', title: ['name'], party: ['role', 'city'], amount: [], status: [], time: ['created_at'] },
  hotels: { category: 'ONBOARDING', title: ['name'], party: ['city', 'area'], amount: ['price'], status: ['hotel_status'], status2: ['is_available'], time: [] },
  drivers: { category: 'ONBOARDING', title: ['name'], party: ['phone'], amount: [], status: ['status'], time: ['created_at'] },
  vendor_websites: { category: 'ONBOARDING', title: ['site_title', 'slug'], party: ['vendor_type', 'city_region'], amount: [], status: ['is_published'], time: ['created_at'] },
  leads: { category: 'ENQUIRY', title: ['service', 'source'], party: ['name'], amount: ['deal_value', 'budget'], status: ['status'], time: ['created_at'] },
  ai_leads: { category: 'ENQUIRY', title: ['service', 'destination'], party: ['name'], amount: ['budget'], status: ['status'], time: ['created_at'] },
  custom_enquiries: { category: 'ENQUIRY', title: ['destinations', 'trip_type'], party: ['customer_name'], amount: [], status: ['status'], time: ['created_at'], id: 'enquiry_id' },
  storefront_leads: { category: 'ENQUIRY', title: ['vendor_title'], party: ['name'], amount: ['discount_amount'], status: ['status'], time: ['created_at'] },
  lead_comments: { category: 'ENQUIRY', title: ['comment'], party: ['user_name'], amount: [], status: ['user_role'], time: ['created_at'] },
  enquiry_timeline: { category: 'ENQUIRY', title: ['action_type', 'notes'], party: ['created_by'], amount: [], status: [], time: ['created_at'] },
  customer_reviews: { category: 'REVIEW', title: ['service_name', 'review_text'], party: ['customer_name'], amount: [], status: ['rating'], time: ['created_at'] },
  hotel_reviews: { category: 'REVIEW', title: ['review_text', 'comment'], party: ['customer_name', 'guest_name'], amount: [], status: ['rating'], time: ['created_at'] },
  hotel_room_types: { category: 'INVENTORY', title: ['name'], party: ['hotel_id'], amount: ['selling_price', 'base_price', 'price'], status: ['status'], time: ['created_at'] },
  packages: { category: 'INVENTORY', title: ['name'], party: ['destination'], amount: ['price'], status: ['status'], time: [] },
  cars: { category: 'INVENTORY', title: ['name'], party: ['location'], amount: ['price'], status: ['is_available'], time: [] },
  bikes: { category: 'INVENTORY', title: ['name'], party: ['location'], amount: ['price'], status: ['is_available'], time: [] },
  vehicle_units: { category: 'INVENTORY', title: ['unit_name', 'registration_no'], party: ['vendor_id'], amount: [], status: ['status'], time: ['created_at'] },
  coupons: { category: 'INVENTORY', title: ['code'], party: [], amount: ['discount_value'], status: ['is_active'], time: [] },
};

export const CATEGORY_LABELS = {
  BOOKING: 'Bookings & trips', PAYMENT: 'Payments & wallet transactions', WALLET: 'Vendor wallet balances', ONBOARDING: 'Onboarding (users, vendors, hotels, drivers)',
  ENQUIRY: 'Enquiries & lead notes', INVENTORY: 'Inventory & pricing', REVIEW: 'Reviews', OPERATIONS: 'Operations',
};

/** First non-zero amount among the candidate columns (portal often leaves one price column at 0). */
function amountOf(raw, keys) {
  if (!keys || !keys.length) return null;
  let sawZero = false;
  for (const k of keys) {
    if (raw[k] === null || raw[k] === undefined || String(raw[k]).trim() === '') continue;
    const p = rupeesToPaise(raw[k]);
    if (p !== 0) return p;
    sawZero = true;
  }
  return sawZero ? 0 : null;
}

/** Finer grouping used by the separate menu pages (vehicle vs room bookings, partner type…). */
export function kindOf(table, raw) {
  const t = String(raw.type || raw.package_type || raw.service_type || '').toLowerCase();
  if (table === 'bookings') {
    if (/hotel|room|stay/.test(t)) return 'ROOM';
    if (/car|bike|vehicle|driver|taxi|cab|scooter|self drive/.test(t)) return 'VEHICLE';
    if (/flight/.test(t)) return 'FLIGHT';
    if (/package|trip/.test(t)) return 'PACKAGE';
    if (/sightseeing|activity|tour/.test(t)) return 'ACTIVITY';
    return 'OTHER';
  }
  if (table === 'taxi_dispatches' || table === 'driver_assignments') return 'VEHICLE';
  if (table === 'flight_bookings') return 'FLIGHT';
  if (table === 'users') return String(raw.role || 'user').toUpperCase().slice(0, 60);
  if (table === 'hotels') return 'HOTEL';
  if (table === 'drivers') return 'DRIVER';
  if (table === 'vendors') return String(raw.role || 'VENDOR').toUpperCase().slice(0, 60);
  return table.toUpperCase().slice(0, 60);
}

function safeData(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (SENSITIVE.test(k)) continue;
    if (typeof v === 'string' && v.length > 2000) out[k] = `${v.slice(0, 2000)}…`;
    else out[k] = typeof v === 'bigint' ? Number(v) : v;
  }
  return out;
}

/** Sync every configured portal table. Returns { tableName: {created, updated, unchanged} }. */
export async function syncPortalRecords(db, src) {
  const existing = new Map();
  for (const r of await db.all('SELECT source_table, source_id, row_hash FROM portal_records')) existing.set(`${r.source_table}\u0000${r.source_id}`, r.row_hash);
  const counts = {};
  for (const [table, spec] of Object.entries(PORTAL_TABLES)) {
    const cols = src.columns(table);
    if (!cols) continue;
    const rows = src.conn.prepare(`SELECT * FROM "${table}"`).all();
    const idCol = spec.id || (cols.has('id') ? 'id' : null);
    const changes = [];
    const seen = new Map();
    let unchanged = 0;
    for (const raw of rows) {
      const row = safeData({ ...raw });
      // Some portal tables contain repeated/empty IDs: keep every row by suffixing duplicates.
      const baseId = String(idCol && raw[idCol] !== null && raw[idCol] !== '' ? raw[idCol] : sha256Hex(JSON.stringify(row)).slice(0, 24));
      const n = (seen.get(baseId) || 0) + 1;
      seen.set(baseId, n);
      const sourceId = n === 1 ? baseId : `${baseId}#${n}`;
      const hash = `${HASH_VERSION}:${sha256Hex(JSON.stringify(row)).slice(0, 36)}`;
      const prev = existing.get(`${table}\u0000${sourceId}`);
      if (prev === hash) { unchanged += 1; continue; }
      const st = [pick(raw, spec.status || []), pick(raw, spec.status2 || [])].filter((x) => x !== null).join(' / ');
      const when = parseUtc(pick(raw, spec.time || []));
      changes.push({
        isNew: prev === undefined, realChange: Boolean(prev && prev.startsWith(`${HASH_VERSION}:`)), sourceId, hash, data: row, kind: kindOf(table, raw),
        title: String(pick(raw, spec.title) ?? `${table} ${sourceId}`).slice(0, 250),
        party: pick(raw, spec.party || []) === null ? null : String(pick(raw, spec.party)).slice(0, 250),
        amount: amountOf(raw, spec.amount),
        status: st ? st.slice(0, 250) : null, occurred: when ? toUtcIso(when) : null,
      });
    }
    if (changes.length) {
      await db.tx(async (t) => {
        const now = nowIso();
        for (const c of changes) {
          if (c.isNew) {
            await t.insert('portal_records', {
              id: newUuid(), source_table: table, source_id: c.sourceId, category: spec.category, kind: c.kind, title: c.title, party: c.party, amount_paise: c.amount,
              status: c.status, occurred_at_utc: c.occurred, data_json: JSON.stringify(c.data), row_hash: c.hash, change_count: 0, first_seen_at_utc: now, updated_at_utc: now,
            });
          } else {
            await t.run(`UPDATE portal_records SET kind = ?, title = ?, party = ?, amount_paise = ?, status = ?, occurred_at_utc = ?, data_json = ?, row_hash = ?,
              change_count = change_count + ?, updated_at_utc = CASE WHEN ? = 1 THEN ? ELSE updated_at_utc END WHERE source_table = ? AND source_id = ?`,
            [c.kind, c.title, c.party, c.amount, c.status, c.occurred, JSON.stringify(c.data), c.hash, c.realChange ? 1 : 0, c.realChange ? 1 : 0, now, table, c.sourceId]);
          }
        }
      });
    }
    counts[table] = { created: changes.filter((c) => c.isNew).length, updated: changes.filter((c) => c.realChange).length, unchanged };
  }
  return counts;
}
