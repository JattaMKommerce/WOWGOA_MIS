import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/**
 * Read-only access to the wowgoa.in portal database (SQLite file used by the PHP backend).
 * The MIS NEVER writes to the portal database. Missing tables/columns are tolerated so a
 * portal schema change degrades the sync instead of breaking it.
 */
export class WowgoaSqliteSource {
  constructor(file) {
    this.file = file;
    this.conn = null;
    this.colCache = new Map();
  }

  open() {
    if (!this.file) throw new Error('WOWGOA_SQLITE_PATH is not configured');
    if (!fs.existsSync(this.file)) throw new Error(`wowgoa.in database not found at ${this.file}`);
    this.conn = new DatabaseSync(this.file, { readOnly: true });
    this.conn.exec('PRAGMA busy_timeout = 8000; PRAGMA query_only = ON;');
    return this;
  }

  close() {
    if (this.conn) { this.conn.close(); this.conn = null; }
  }

  columns(table) {
    if (!this.colCache.has(table)) {
      const exists = this.conn.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      this.colCache.set(table, exists ? new Set(this.conn.prepare(`PRAGMA table_info("${table}")`).all().map((r) => r.name)) : null);
    }
    return this.colCache.get(table);
  }

  /** SELECT only the wanted columns that exist (others come back as null). */
  select(table, wanted, where = '', params = []) {
    const cols = this.columns(table);
    if (!cols) return [];
    const list = wanted.map((c) => (cols.has(c) ? `"${c}"` : `NULL AS "${c}"`)).join(', ');
    return this.conn.prepare(`SELECT ${list} FROM "${table}" ${where}`).all(...params).map((r) => ({ ...r }));
  }

  // ---- entities -----------------------------------------------------------
  agents() {
    return this.select('users', ['id', 'name', 'email', 'phone', 'city', 'state', 'role', 'status', 'kyc_status', 'company_name', 'contact_name',
      'contact_email', 'contact_phone', 'gst_number', 'credit_limit', 'default_commission_rate', 'created_at', 'approved_at'],
    "WHERE LOWER(COALESCE(role,'')) IN ('b2b','agent','travel_agent','b2b_agent')");
  }

  static LEAD_TABLES = {
    leads: ['id', 'name', 'phone', 'email', 'source', 'service', 'status', 'budget', 'notes', 'pax', 'created_at', 'updated_at', 'deal_value', 'next_action'],
    ai_leads: ['id', 'name', 'phone', 'email', 'destination', 'dates', 'budget', 'pax', 'status', 'source', 'service', 'notes', 'created_at'],
    custom_enquiries: ['enquiry_id', 'customer_name', 'phone', 'email', 'whatsapp', 'departure_city', 'destinations', 'travel_dates', 'adults', 'children',
      'budget_range', 'trip_type', 'status', 'special_requests', 'created_at', 'customer_country'],
    storefront_leads: ['id', 'name', 'phone', 'email', 'vendor_title', 'vendor_type', 'status', 'converted_booking_id', 'notes', 'created_at', 'updated_at'],
  };

  leads(table) {
    return this.select(table, WowgoaSqliteSource.LEAD_TABLES[table]);
  }

  static BOOKING_COLUMNS = ['id', 'name', 'phone', 'email', 'item_id', 'item_name', 'package_name', 'hotel_name', 'vehicle_name', 'type', 'package_type',
    'total_amount', 'customer_price', 'amount_paid', 'total_paid', 'remaining_amount', 'status', 'payment_status', 'payment_method', 'created_at',
    'pickup_date', 'drop_date', 'check_in_date', 'check_out_date', 'departure_date', 'return_date', 'booking_channel', 'b2b_partner_id',
    'b2b_commission_amount', 'parent_booking_id', 'vendor_id', 'vendor_base_price', 'vendor_service_amount', 'wow_goa_platform_fee',
    'vendor_payout_status', 'vendor_payout_amount', 'vendor_payout_date', 'payment_verified_at', 'payment_reference', 'customer_payment_utr',
    'cancellation_status', 'cancellation_refund_amount', 'cancellation_requested_at', 'customer_country', 'customer_currency', 'customer_category'];

  bookings() {
    return this.select('bookings', WowgoaSqliteSource.BOOKING_COLUMNS);
  }
}

export function openWowgoaSource(cfg) {
  if (cfg.driver !== 'sqlite') throw new Error(`Unsupported WOWGOA_DB_DRIVER '${cfg.driver}' (supported: sqlite)`);
  return new WowgoaSqliteSource(cfg.sqlitePath).open();
}
