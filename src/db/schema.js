/**
 * Single schema definition rendered to SQLite (local/dev/tests) and MySQL/MariaDB (Hostinger).
 * Conventions (spec section 04): UUID keys, integer paise, UTC ISO-8601 text timestamps,
 * IST reporting dates, version columns, unique external IDs, no hard delete of financial history.
 */

const T = {
  id: { sqlite: 'TEXT', mysql: 'VARCHAR(64)' },
  code: { sqlite: 'TEXT', mysql: 'VARCHAR(64)' },
  str: { sqlite: 'TEXT', mysql: 'VARCHAR(255)' },
  text: { sqlite: 'TEXT', mysql: 'TEXT' },
  json: { sqlite: 'TEXT', mysql: 'LONGTEXT' },
  int: { sqlite: 'INTEGER', mysql: 'BIGINT' },
  real: { sqlite: 'REAL', mysql: 'DOUBLE' },
  bool: { sqlite: 'INTEGER', mysql: 'TINYINT' },
  ts: { sqlite: 'TEXT', mysql: 'VARCHAR(32)' },
  date: { sqlite: 'TEXT', mysql: 'VARCHAR(10)' },
};

// column helper: c(name, type, opts)
const c = (name, type, opts = {}) => ({ name, type, ...opts });
const pk = (name = 'id') => c(name, 'id', { pk: true });
const ref = (name, table, opts = {}) => c(name, 'id', { ref: table, ...opts });
const createdAt = c('created_at_utc', 'ts', { notNull: true });

const STAGES = ['NEW', 'ASSIGNED', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NEGOTIATION', 'PAYMENT_PENDING', 'WON', 'INVALID', 'DUPLICATE', 'LOST', 'DEFERRED'];
const RECON = ['pending', 'matched', 'exception', 'closed'];
const MODEL = ['AGENCY', 'PRINCIPAL'];

export const TABLES = [
  {
    name: 'departments',
    columns: [pk(), c('code', 'code', { notNull: true, unique: true }), c('name', 'str', { notNull: true }),
      c('is_revenue_owner', 'bool', { notNull: true, default: 0 }), c('sla_calendar_json', 'json', { notNull: true, default: "'{}'" }), createdAt],
  },
  {
    name: 'users',
    columns: [pk(), c('email', 'str', { notNull: true, unique: true }), c('full_name', 'str', { notNull: true }),
      c('phone', 'code'), ref('department_id', 'departments', { notNull: true }), ref('manager_id', 'users'),
      c('role', 'code', { notNull: true, check: ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'MARKETING', 'OPERATIONS', 'FINANCE', 'HR', 'IT', 'AI'] }),
      c('active', 'bool', { notNull: true, default: 1 }), c('shift_code', 'code', { notNull: true, default: "'IST_DAY'" }),
      c('skills_json', 'json', { notNull: true, default: "'[]'" }), c('password_hash', 'str', { notNull: true }),
      c('must_change_password', 'bool', { notNull: true, default: 0 }), c('mfa_enabled', 'bool', { notNull: true, default: 0 }),
      c('last_login_at_utc', 'ts'), c('password_changed_at_utc', 'ts'), createdAt],
  },
  { name: 'roles', columns: [c('role_code', 'code', { pk: true }), c('description', 'str', { notNull: true }), c('permissions_json', 'json', { notNull: true, default: "'[]'" })] },
  {
    name: 'customers',
    columns: [pk(), c('full_name', 'str', { notNull: true }), c('primary_phone_e164', 'code', { unique: true }), c('primary_email', 'str', { unique: true }),
      c('city', 'str'), c('is_ambiguous_flag', 'bool', { notNull: true, default: 0 }), createdAt, c('updated_at_utc', 'ts', { notNull: true })],
  },
  {
    name: 'contacts',
    columns: [pk(), ref('customer_id', 'customers', { notNull: true }), c('account_id', 'id'),
      c('contact_type', 'code', { notNull: true, check: ['PHONE', 'EMAIL', 'WHATSAPP'] }), c('normalized_value', 'str', { notNull: true }),
      c('is_primary', 'bool', { notNull: true, default: 1 }), createdAt],
    unique: [['contact_type', 'normalized_value']],
  },
  {
    name: 'consents',
    columns: [pk(), ref('customer_id', 'customers', { notNull: true }), c('purpose', 'code', { notNull: true }), c('consent_version', 'code', { notNull: true }),
      c('granted', 'bool', { notNull: true }), c('opt_out', 'bool', { notNull: true, default: 0 }), c('source_channel', 'code', { notNull: true }), c('recorded_at_utc', 'ts', { notNull: true })],
    indexes: [['customer_id', 'recorded_at_utc']],
  },
  {
    name: 'accounts',
    columns: [pk(), c('name', 'str', { notNull: true }), c('account_type', 'code', { notNull: true, check: ['B2B_AGENCY', 'CORPORATE', 'GROUP'] }),
      c('verification_status', 'code', { notNull: true, default: "'pending'", check: ['pending', 'verified', 'suspended', 'rejected'] }),
      c('gstin', 'code'), c('city', 'str'), c('contract_tier', 'code', { notNull: true, default: "'STANDARD'" }),
      c('credit_limit_paise', 'int', { notNull: true, default: 0 }), c('credit_days', 'int', { notNull: true, default: 0 }),
      ref('owner_user_id', 'users'), c('source_system', 'code', { notNull: true, default: "'MIS'" }), c('version', 'int', { notNull: true, default: 1 }), createdAt],
  },
  {
    name: 'partners',
    columns: [pk(), ref('account_id', 'accounts', { notNull: true }), c('contact_name', 'str', { notNull: true }), c('phone_e164', 'code'), c('email', 'str'),
      c('contracted_commission_bps', 'int', { notNull: true, default: 1000 }), c('verified_at_utc', 'ts'), c('active', 'bool', { notNull: true, default: 1 })],
  },
  {
    name: 'campaigns',
    columns: [pk(), c('external_campaign_id', 'str', { notNull: true, unique: true }), c('platform', 'code', { notNull: true }), c('name', 'str', { notNull: true }),
      c('utm_source', 'str'), c('utm_medium', 'str'), c('utm_campaign', 'str'), c('active', 'bool', { notNull: true, default: 1 }), createdAt],
  },
  {
    name: 'ad_spend',
    columns: [pk(), ref('campaign_id', 'campaigns', { notNull: true }), c('spend_date_ist', 'date', { notNull: true }), c('currency', 'code', { notNull: true, default: "'INR'" }),
      c('amount_paise', 'int', { notNull: true }), c('impressions', 'int', { notNull: true, default: 0 }), c('clicks', 'int', { notNull: true, default: 0 }), c('imported_at_utc', 'ts', { notNull: true })],
    unique: [['campaign_id', 'spend_date_ist']],
  },
  {
    name: 'touchpoints',
    columns: [pk(), ref('customer_id', 'customers'), c('session_id', 'str'), ref('campaign_id', 'campaigns'), c('source', 'str', { notNull: true }),
      c('medium', 'str'), c('campaign_name', 'str'), c('utm_json', 'json', { notNull: true, default: "'{}'" }), c('click_id', 'str'), c('external_id', 'str'),
      c('touch_type', 'code', { notNull: true, check: ['FIRST', 'LAST', 'INTERMEDIATE'] }), c('occurred_at_utc', 'ts', { notNull: true })],
    indexes: [['customer_id', 'occurred_at_utc']],
  },
  {
    name: 'opportunities',
    columns: [pk(), ref('customer_id', 'customers', { notNull: true }), ref('account_id', 'accounts'), c('department_code', 'code', { notNull: true }),
      ref('owner_user_id', 'users'), c('product_code', 'str', { notNull: true }), c('product_category', 'code', { notNull: true }),
      c('requirement_summary', 'text', { notNull: true }), c('city', 'str', { notNull: true, default: "'Goa'" }),
      c('travel_start_date', 'date', { notNull: true }), c('travel_end_date', 'date', { notNull: true }), c('travel_dates_provided', 'bool', { notNull: true, default: 1 }),
      c('pax_count', 'int', { notNull: true, default: 2 }), c('budget_paise', 'int', { notNull: true, default: 0 }),
      c('estimated_value_paise', 'int', { notNull: true, default: 0 }), c('estimated_contribution_paise', 'int', { notNull: true, default: 0 }),
      c('stage', 'code', { notNull: true, default: "'NEW'", check: STAGES }), c('outcome_reason', 'text'), c('reopen_at_utc', 'ts'),
      c('next_action', 'str'), c('next_action_at_utc', 'ts'), c('source_channel', 'code', { notNull: true }), c('acquisition_source', 'str', { notNull: true }),
      ref('first_touch_id', 'touchpoints'), ref('last_touch_id', 'touchpoints'), c('score', 'int', { notNull: true, default: 50 }),
      c('sla_assign_due_utc', 'ts'), c('sla_first_response_due_utc', 'ts'), c('sla_escalate_due_utc', 'ts'), c('first_human_response_at_utc', 'ts'),
      c('sla_paused', 'bool', { notNull: true, default: 0 }), c('sla_escalated', 'bool', { notNull: true, default: 0 }),
      c('is_review_queue', 'bool', { notNull: true, default: 0 }), c('review_reason', 'text'),
      c('source_system', 'code', { notNull: true, default: "'MIS'" }), c('source_ref', 'str'),
      c('version', 'int', { notNull: true, default: 1 }), createdAt, c('updated_at_utc', 'ts', { notNull: true })],
    indexes: [['department_code', 'stage', 'travel_start_date'], ['customer_id'], ['owner_user_id', 'stage'], ['created_at_utc'], ['updated_at_utc']],
  },
  {
    name: 'leads',
    columns: [pk(), ref('opportunity_id', 'opportunities', { notNull: true }), ref('customer_id', 'customers', { notNull: true }), ref('account_id', 'accounts'),
      c('provider', 'code', { notNull: true }), c('external_event_id', 'str', { notNull: true }), c('raw_source_channel', 'code', { notNull: true }),
      c('utm_source', 'str'), c('utm_medium', 'str'), c('utm_campaign', 'str'), c('click_id', 'str'), createdAt],
    unique: [['provider', 'external_event_id']],
  },
  {
    name: 'lead_assignments',
    columns: [pk(), ref('opportunity_id', 'opportunities', { notNull: true }), ref('old_owner_user_id', 'users'), ref('new_owner_user_id', 'users', { notNull: true }),
      c('old_department_code', 'code'), c('new_department_code', 'code', { notNull: true }), c('reason', 'text', { notNull: true }),
      ref('assigned_by_user_id', 'users'), c('assigned_at_utc', 'ts', { notNull: true })],
    indexes: [['opportunity_id'], ['new_owner_user_id', 'assigned_at_utc']],
  },
  {
    name: 'stage_history',
    columns: [pk(), ref('opportunity_id', 'opportunities', { notNull: true }), c('from_stage', 'code'), c('to_stage', 'code', { notNull: true }), c('reason', 'text'),
      ref('actor_user_id', 'users'), c('changed_at_utc', 'ts', { notNull: true })],
    indexes: [['opportunity_id']],
  },
  {
    name: 'activities',
    columns: [pk(), ref('opportunity_id', 'opportunities', { notNull: true }),
      c('activity_type', 'code', { notNull: true, check: ['AUTO_ACK', 'CALL', 'WHATSAPP', 'EMAIL', 'MEETING', 'SYSTEM_NOTE'] }),
      c('counts_as_human_response', 'bool', { notNull: true, default: 0 }), c('summary', 'text', { notNull: true }), c('contact_result', 'str'), c('external_ref', 'str'),
      ref('actor_user_id', 'users'), c('occurred_at_utc', 'ts', { notNull: true })],
    indexes: [['opportunity_id']],
  },
  {
    name: 'tasks',
    columns: [pk(), ref('opportunity_id', 'opportunities', { notNull: true }), ref('assigned_user_id', 'users', { notNull: true }), c('title', 'str', { notNull: true }),
      c('due_at_utc', 'ts', { notNull: true }), c('status', 'code', { notNull: true, default: "'OPEN'", check: ['OPEN', 'COMPLETED', 'CANCELLED'] }),
      c('completed_at_utc', 'ts'), createdAt],
    indexes: [['opportunity_id'], ['assigned_user_id', 'status']],
  },
  {
    name: 'quotes',
    columns: [pk(), ref('opportunity_id', 'opportunities', { notNull: true }), c('quote_number', 'code', { notNull: true, unique: true }),
      c('current_version', 'int', { notNull: true, default: 1 }),
      c('status', 'code', { notNull: true, default: "'DRAFT'", check: ['DRAFT', 'APPROVAL_REQUIRED', 'APPROVED', 'SENT', 'ACCEPTED', 'EXPIRED', 'REJECTED'] }),
      c('accepted_version_id', 'id'), c('version', 'int', { notNull: true, default: 1 }), ref('created_by_user_id', 'users'), createdAt],
    indexes: [['opportunity_id']],
  },
  {
    name: 'quote_versions',
    columns: [pk(), ref('quote_id', 'quotes', { notNull: true }), c('version_number', 'int', { notNull: true }),
      c('availability_status', 'code', { notNull: true, check: ['ESTIMATE', 'CONFIRMED_AVAILABILITY'] }), c('currency', 'code', { notNull: true, default: "'INR'" }),
      c('subtotal_paise', 'int', { notNull: true }), c('discount_paise', 'int', { notNull: true, default: 0 }), c('tax_paise', 'int', { notNull: true, default: 0 }),
      c('total_paise', 'int', { notNull: true }), c('estimated_cost_paise', 'int', { notNull: true, default: 0 }), c('margin_bps', 'int', { notNull: true, default: 0 }),
      c('payment_mode', 'code', { notNull: true, default: "'PREPAID'" }), c('requires_approval', 'bool', { notNull: true, default: 0 }), c('approval_reason', 'text'),
      ref('approved_by_user_id', 'users'), c('approved_at_utc', 'ts'), c('cancellation_terms', 'text', { notNull: true }), c('valid_until_utc', 'ts', { notNull: true }),
      c('is_immutable', 'bool', { notNull: true, default: 1 }), createdAt],
    unique: [['quote_id', 'version_number']],
  },
  {
    name: 'quote_items',
    columns: [pk(), ref('quote_version_id', 'quote_versions', { notNull: true }), c('product_code', 'str', { notNull: true }), c('product_name', 'str', { notNull: true }),
      c('vendor_code', 'str'), c('accounting_model', 'code', { notNull: true, check: MODEL }), c('quantity', 'int', { notNull: true }),
      c('unit_rate_paise', 'int', { notNull: true }), c('tax_paise', 'int', { notNull: true, default: 0 }), c('line_total_paise', 'int', { notNull: true }),
      c('vendor_cost_paise', 'int', { notNull: true, default: 0 })],
    indexes: [['quote_version_id']],
  },
  {
    name: 'departures',
    columns: [pk(), c('code', 'code', { notNull: true, unique: true }), c('title', 'str', { notNull: true }), c('destination', 'str', { notNull: true, default: "'Goa'" }),
      c('departure_date', 'date', { notNull: true }), c('return_date', 'date', { notNull: true }), c('sellable_capacity', 'int', { notNull: true }),
      c('paid_confirmed_seats', 'int', { notNull: true, default: 0 }), ref('captain_user_id', 'users'),
      c('status', 'code', { notNull: true, default: "'OPEN'", check: ['OPEN', 'GUARANTEED', 'COMPLETED', 'CANCELLED'] }), createdAt],
  },
  {
    name: 'group_opportunities',
    columns: [pk(), ref('opportunity_id', 'opportunities', { notNull: true, unique: true }), ref('departure_id', 'departures'), ref('corporate_account_id', 'accounts'),
      c('group_size', 'int', { notNull: true }), c('room_blocks', 'int', { notNull: true, default: 0 }), c('event_requirements', 'text'), c('payment_deadline', 'str'),
      c('group_cost_paise', 'int', { notNull: true, default: 0 }), c('target_margin_bps', 'int', { notNull: true, default: 1500 })],
  },
  {
    name: 'bookings',
    columns: [pk(), c('external_booking_id', 'str', { notNull: true, unique: true }), ref('parent_booking_id', 'bookings'),
      c('is_split_parent', 'bool', { notNull: true, default: 0 }), ref('opportunity_id', 'opportunities'), ref('customer_id', 'customers', { notNull: true }),
      ref('account_id', 'accounts'), ref('quote_version_id', 'quote_versions'), ref('departure_id', 'departures'),
      c('department_code', 'code', { notNull: true }), c('city', 'str', { notNull: true, default: "'Goa'" }), c('product_code', 'str', { notNull: true }),
      c('product_name', 'str'), c('accounting_model', 'code', { notNull: true, check: MODEL }),
      c('fulfilment_status', 'code', { notNull: true, default: "'requested'", check: ['requested', 'held', 'confirmed', 'fulfilled', 'cancelled'] }),
      c('payment_status', 'code', { notNull: true, default: "'unpaid'", check: ['unpaid', 'partial', 'paid', 'refunded', 'part-refunded', 'chargeback'] }),
      c('reconciliation_status', 'code', { notNull: true, default: "'pending'", check: RECON }), c('currency', 'code', { notNull: true, default: "'INR'" }),
      c('gross_amount_paise', 'int', { notNull: true }), c('tax_amount_paise', 'int', { notNull: true, default: 0 }), c('ex_tax_gbv_paise', 'int', { notNull: true }),
      c('booked_at_utc', 'ts', { notNull: true }), c('travel_start_date', 'date', { notNull: true }), c('travel_end_date', 'date', { notNull: true }),
      c('seat_count', 'int', { notNull: true, default: 1 }), c('payment_link_url', 'str'), c('payment_method', 'str'),
      c('source_system', 'code', { notNull: true, default: "'MIS'" }), c('source_status', 'str'), c('source_payment_status', 'str'),
      c('version', 'int', { notNull: true, default: 1 }), createdAt],
    indexes: [['department_code', 'booked_at_utc', 'travel_start_date'], ['customer_id'], ['opportunity_id'], ['account_id'], ['parent_booking_id'], ['departure_id']],
  },
  {
    name: 'booking_items',
    columns: [pk(), ref('booking_id', 'bookings', { notNull: true }), c('product_code', 'str', { notNull: true }), c('description', 'str', { notNull: true }),
      c('division_hint', 'code'), c('accounting_model', 'code', { notNull: true, check: MODEL }), c('quantity', 'int', { notNull: true, default: 1 }),
      c('ex_tax_amount_paise', 'int', { notNull: true }), c('tax_amount_paise', 'int', { notNull: true, default: 0 }), c('recognised_revenue_paise', 'int', { notNull: true, default: 0 })],
    indexes: [['booking_id']],
  },
  {
    name: 'attribution',
    columns: [pk(), ref('booking_id', 'bookings', { notNull: true, unique: true }), c('department_code', 'code', { notNull: true }), ref('primary_owner_user_id', 'users'),
      c('assisting_team_json', 'json', { notNull: true, default: "'[]'" }), c('acquisition_source', 'str', { notNull: true }), c('conversion_method', 'code', { notNull: true }),
      c('rule_version', 'code', { notNull: true, default: "'v1.0'" }), c('is_locked', 'bool', { notNull: true, default: 0 }), c('locked_at_utc', 'ts'),
      c('pending_change_json', 'json'), c('version', 'int', { notNull: true, default: 1 }), c('updated_at_utc', 'ts', { notNull: true })],
  },
  {
    name: 'payments',
    columns: [pk(), ref('booking_id', 'bookings', { notNull: true }), c('provider', 'code', { notNull: true }), c('provider_reference', 'str', { notNull: true, unique: true }),
      c('currency', 'code', { notNull: true, default: "'INR'" }), c('amount_paise', 'int', { notNull: true }), c('gateway_fee_paise', 'int', { notNull: true, default: 0 }),
      c('status', 'code', { notNull: true, check: ['paid', 'failed', 'pending'] }), c('reconciliation_status', 'code', { notNull: true, default: "'pending'", check: RECON }),
      c('reconciliation_note', 'text'), c('cash_date_utc', 'ts', { notNull: true }), c('reconciled_at_utc', 'ts')],
    indexes: [['booking_id'], ['cash_date_utc']],
  },
  {
    name: 'refunds',
    columns: [pk(), ref('payment_id', 'payments', { notNull: true }), ref('booking_id', 'bookings', { notNull: true }), c('provider_reference', 'str', { notNull: true, unique: true }),
      c('amount_paise', 'int', { notNull: true }), c('reason', 'text', { notNull: true }), c('status', 'code', { notNull: true, default: "'completed'" }),
      c('reconciliation_status', 'code', { notNull: true, default: "'matched'" }), c('refunded_at_utc', 'ts', { notNull: true })],
    indexes: [['booking_id']],
  },
  {
    name: 'chargebacks',
    columns: [pk(), ref('payment_id', 'payments', { notNull: true }), ref('booking_id', 'bookings', { notNull: true }), c('provider_reference', 'str', { notNull: true, unique: true }),
      c('amount_paise', 'int', { notNull: true }), c('reason', 'text', { notNull: true }), c('status', 'code', { notNull: true, default: "'open'", check: ['open', 'lost', 'won'] }),
      c('reconciliation_status', 'code', { notNull: true, default: "'exception'" }), c('opened_at_utc', 'ts', { notNull: true })],
    indexes: [['booking_id']],
  },
  {
    name: 'supplier_costs',
    columns: [pk(), ref('booking_id', 'bookings', { notNull: true }), ref('booking_item_id', 'booking_items'), c('invoice_id', 'str'),
      c('cost_type', 'code', { notNull: true, check: ['FULFILMENT', 'GATEWAY_FEE', 'DISCOUNT', 'VARIABLE_COST', 'VENDOR_PAYOUT'] }),
      c('cost_status', 'code', { notNull: true, check: ['provisional', 'final'] }), c('cost_version', 'int', { notNull: true, default: 1 }),
      c('amount_paise', 'int', { notNull: true }), c('accounting_period', 'code', { notNull: true }), ref('verified_by_user_id', 'users'), c('recorded_at_utc', 'ts', { notNull: true })],
    indexes: [['booking_id', 'cost_type']],
  },
  {
    name: 'allocations',
    columns: [pk(), ref('booking_id', 'bookings', { notNull: true }), ref('campaign_id', 'campaigns'),
      c('allocation_type', 'code', { notNull: true, check: ['AD_SPEND', 'SALES_COST', 'OVERHEAD'] }), c('amount_paise', 'int', { notNull: true }),
      c('accounting_period', 'code', { notNull: true }), c('rule_note', 'text'), c('recorded_at_utc', 'ts', { notNull: true })],
    indexes: [['booking_id']],
  },
  {
    name: 'financial_facts',
    columns: [pk(), ref('booking_id', 'bookings', { notNull: true }), c('department_code', 'code', { notNull: true }), ref('owner_user_id', 'users'),
      c('fact_type', 'code', { notNull: true, check: ['BOOKING_CONFIRMED', 'COST_ACTUALIZED', 'CANCELLATION_REVERSAL', 'REFUND_REVERSAL', 'CHARGEBACK_REVERSAL', 'ADJUSTMENT'] }),
      c('margin_status', 'code', { notNull: true, check: ['provisional', 'final'] }), c('accounting_period', 'code', { notNull: true }),
      c('booked_date_ist', 'date', { notNull: true }), c('travel_date_ist', 'date', { notNull: true }), c('cash_date_ist', 'date'),
      c('net_gbv_paise', 'int', { notNull: true }), c('recognised_revenue_paise', 'int', { notNull: true }), c('direct_cost_paise', 'int', { notNull: true }),
      c('gateway_fee_paise', 'int', { notNull: true }), c('discount_paise', 'int', { notNull: true }), c('variable_cost_paise', 'int', { notNull: true }),
      c('c1_paise', 'int', { notNull: true }), c('allocated_ad_cost_paise', 'int', { notNull: true }), c('c2_paise', 'int', { notNull: true }),
      c('eligible_for_incentive', 'bool', { notNull: true, default: 0 }), c('is_reversal', 'bool', { notNull: true, default: 0 }), c('note', 'str'), createdAt],
    indexes: [['booking_id'], ['accounting_period', 'department_code'], ['booked_date_ist'], ['travel_date_ist'], ['cash_date_ist']],
    noDelete: true,
  },
  {
    name: 'metric_definitions',
    columns: [c('code', 'code', { pk: true }), c('name', 'str', { notNull: true }), c('unit', 'code', { notNull: true }),
      c('direction', 'code', { notNull: true, check: ['HIGHER_IS_BETTER', 'LOWER_IS_BETTER'] }), c('min_sample_size', 'int', { notNull: true, default: 1 }),
      c('zero_rule_score', 'real', { notNull: true, default: 120 }), c('cap_score', 'real', { notNull: true, default: 120 }), c('data_source', 'str', { notNull: true })],
  },
  {
    name: 'targets',
    columns: [pk(), c('period', 'code', { notNull: true }), c('department_code', 'code', { notNull: true }), ref('owner_user_id', 'users'),
      c('metric_code', 'code', { notNull: true, ref: 'metric_definitions', refCol: 'code' }), c('version', 'int', { notNull: true, default: 1 }),
      c('target_value', 'real', { notNull: true }), c('weight_pct', 'real', { notNull: true }), c('effective_date', 'date', { notNull: true }),
      c('active', 'bool', { notNull: true, default: 1 }), ref('created_by_user_id', 'users'), createdAt],
    indexes: [['period', 'department_code', 'active']],
  },
  {
    name: 'scorecards',
    columns: [pk(), c('period', 'code', { notNull: true }), c('department_code', 'code', { notNull: true }), ref('user_id', 'users'), c('version', 'int', { notNull: true, default: 1 }),
      c('division_score', 'real'), c('company_score', 'real', { notNull: true, default: 100 }), c('cooperation_score', 'real', { notNull: true, default: 100 }),
      c('final_score', 'real'), c('p3_multiplier', 'real'), c('metrics_snapshot_json', 'json', { notNull: true }),
      c('status', 'code', { notNull: true, default: "'DRAFT'", check: ['DRAFT', 'CLOSED', 'VERIFIED', 'APPROVED'] }), c('closed_at_utc', 'ts'), ref('closed_by_user_id', 'users')],
    indexes: [['period', 'department_code']],
  },
  {
    name: 'incentive_runs',
    columns: [pk(), ref('scorecard_id', 'scorecards', { notNull: true }), c('period', 'code', { notNull: true }), ref('user_id', 'users', { notNull: true }),
      c('department_code', 'code', { notNull: true }), c('target_p3_paise', 'int', { notNull: true }), c('multiplier', 'real', { notNull: true }),
      c('computed_payout_paise', 'int', { notNull: true }),
      c('payroll_status', 'code', { notNull: true, default: "'FINANCE_PENDING'", check: ['FINANCE_PENDING', 'FINANCE_VERIFIED', 'HR_PREPARED', 'APPROVED', 'EXPORTED', 'DISPUTED'] }),
      c('dispute_reason', 'text'), ref('approved_by_user_id', 'users'), c('approved_at_utc', 'ts'), c('exported_at_utc', 'ts'), createdAt],
  },
  {
    name: 'adjustments',
    columns: [pk(), ref('incentive_run_id', 'incentive_runs', { notNull: true }), c('version', 'int', { notNull: true }), c('delta_paise', 'int', { notNull: true }),
      c('reason', 'text', { notNull: true }), ref('actor_user_id', 'users', { notNull: true }), createdAt],
    noDelete: true,
  },
  {
    name: 'audit_logs',
    columns: [pk(), ref('actor_user_id', 'users'), c('actor_role', 'code'), c('action', 'code', { notNull: true }), c('entity_type', 'code', { notNull: true }),
      c('entity_id', 'str', { notNull: true }), c('before_json', 'json'), c('after_json', 'json'), c('reason', 'text'), c('correlation_id', 'str'), createdAt],
    indexes: [['entity_type', 'entity_id', 'created_at_utc'], ['created_at_utc']],
    noDelete: true,
  },
  {
    name: 'webhook_inbox',
    columns: [pk(), c('provider', 'code', { notNull: true }), c('external_event_id', 'str', { notNull: true }), c('event_type', 'code', { notNull: true }),
      c('payload_json', 'json', { notNull: true }), c('signature_valid', 'bool', { notNull: true }),
      c('status', 'code', { notNull: true, default: "'PENDING'", check: ['PENDING', 'PROCESSED', 'FAILED'] }), c('error_message', 'text'),
      c('received_at_utc', 'ts', { notNull: true }), c('processed_at_utc', 'ts')],
    unique: [['provider', 'external_event_id']],
  },
  {
    name: 'outbox',
    columns: [pk(), c('event_type', 'code', { notNull: true }), c('aggregate_type', 'code', { notNull: true }), c('aggregate_id', 'str', { notNull: true }),
      c('payload_json', 'json', { notNull: true }), c('correlation_id', 'str'),
      c('status', 'code', { notNull: true, default: "'PENDING'", check: ['PENDING', 'DELIVERED', 'DEAD_LETTER'] }), c('retry_count', 'int', { notNull: true, default: 0 }),
      c('last_error', 'text'), createdAt, c('delivered_at_utc', 'ts')],
    indexes: [['status', 'created_at_utc']],
  },
  {
    name: 'outbox_deliveries',
    columns: [pk(), ref('outbox_id', 'outbox', { notNull: true }), c('consumer_name', 'code', { notNull: true }), c('delivered_at_utc', 'ts', { notNull: true })],
    unique: [['outbox_id', 'consumer_name']],
  },
  {
    name: 'sync_runs',
    columns: [pk(), c('source_name', 'code', { notNull: true }), c('status', 'code', { notNull: true, check: ['RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED'] }),
      c('records_synced', 'int', { notNull: true, default: 0 }), c('error_count', 'int', { notNull: true, default: 0 }), c('details_json', 'json'),
      c('started_at_utc', 'ts', { notNull: true }), c('finished_at_utc', 'ts')],
    indexes: [['source_name', 'started_at_utc']],
  },
  {
    name: 'sync_errors',
    columns: [pk(), ref('sync_run_id', 'sync_runs'), c('source_name', 'code', { notNull: true }), c('entity', 'code', { notNull: true }), c('external_id', 'str', { notNull: true }),
      c('error_message', 'text', { notNull: true }), createdAt],
    indexes: [['sync_run_id']],
  },
  {
    name: 'external_refs',
    columns: [pk(), c('source', 'code', { notNull: true }), c('entity', 'code', { notNull: true }), c('external_id', 'str', { notNull: true }),
      c('mis_id', 'id', { notNull: true }), c('row_hash', 'code'), c('state_json', 'json'), c('synced_at_utc', 'ts', { notNull: true })],
    unique: [['source', 'entity', 'external_id']],
    indexes: [['mis_id']],
  },
  {
    // Read-only mirror of everything that happens in wowgoa.in (bookings incl. test/₹0, every payment & wallet
    // movement, partner/hotel/driver onboarding, enquiries, inventory, reviews). Sensitive columns are never copied.
    name: 'portal_records',
    columns: [pk(), c('source_table', 'code', { notNull: true }), c('source_id', 'str', { notNull: true }), c('category', 'code', { notNull: true }), c('kind', 'code'),
      c('title', 'str'), c('party', 'str'), c('amount_paise', 'int'), c('status', 'str'), c('occurred_at_utc', 'ts'),
      c('data_json', 'json', { notNull: true }), c('row_hash', 'code', { notNull: true }), c('change_count', 'int', { notNull: true, default: 0 }),
      c('first_seen_at_utc', 'ts', { notNull: true }), c('updated_at_utc', 'ts', { notNull: true })],
    unique: [['source_table', 'source_id']],
    indexes: [['category', 'occurred_at_utc'], ['kind', 'occurred_at_utc'], ['occurred_at_utc'], ['updated_at_utc']],
  },
  {
    name: 'api_idempotency',
    columns: [c('idempotency_key', 'str', { pk: true }), c('route', 'str', { notNull: true }), c('response_status', 'int', { notNull: true }),
      c('response_json', 'json', { notNull: true }), createdAt],
  },
  {
    name: 'marketing_conversion_exports',
    columns: [pk(), ref('booking_id', 'bookings', { notNull: true }), c('platform', 'code', { notNull: true, check: ['GA4', 'META_CAPI', 'GOOGLE_ADS'] }),
      c('event_name', 'code', { notNull: true, check: ['Purchase', 'Refund', 'Adjustment'] }), c('transaction_id', 'str', { notNull: true }), c('event_id', 'str', { notNull: true }),
      c('hashed_identifier', 'code'), c('click_id', 'str'), c('value_paise', 'int', { notNull: true }), c('currency', 'code', { notNull: true, default: "'INR'" }),
      c('status', 'code', { notNull: true, default: "'EXPORTED'", check: ['EXPORTED', 'SKIPPED_OPTOUT', 'FAILED'] }), c('payload_json', 'json', { notNull: true }),
      c('exported_at_utc', 'ts', { notNull: true })],
    unique: [['platform', 'event_name', 'transaction_id']],
  },
  {
    name: 'automation_alerts',
    columns: [pk(),
      c('alert_type', 'code', { notNull: true, check: ['AUTO_ACK', 'SLA_BREACH', 'SLA_ESCALATION', 'PAYMENT_REMINDER', 'FOLLOW_UP_SUGGESTION', 'DAILY_SUMMARY', 'DROP_RECOVERY', 'SYNC_FAILURE'] }),
      ref('opportunity_id', 'opportunities'), ref('booking_id', 'bookings'), c('department_code', 'code'), ref('target_user_id', 'users'),
      c('counts_as_human', 'bool', { notNull: true, default: 0 }), c('title', 'str', { notNull: true }), c('message', 'text', { notNull: true }),
      c('status', 'code', { notNull: true, default: "'ACTIVE'", check: ['ACTIVE', 'ACKNOWLEDGED', 'RESOLVED'] }), createdAt],
    indexes: [['status', 'created_at_utc'], ['opportunity_id'], ['booking_id']],
  },
];

export function columnDdl(col, dialect) {
  const type = T[col.type][dialect];
  const parts = [`${col.name} ${type}`];
  // MySQL cannot default TEXT/LONGTEXT columns portably: app always supplies those values.
  const textual = dialect === 'mysql' && ['json', 'text'].includes(col.type);
  if (col.pk) parts.push('PRIMARY KEY');
  if (col.notNull && !col.pk && !(textual && col.default !== undefined)) parts.push('NOT NULL');
  if (col.default !== undefined && !textual) parts.push(`DEFAULT ${col.default}`);
  if (col.unique) parts.push('UNIQUE');
  if (col.check) parts.push(`CHECK (${col.name} IN (${col.check.map((v) => `'${v}'`).join(',')}))`);
  return parts.join(' ');
}

export function createTableSql(table, dialect) {
  const lines = table.columns.map((col) => columnDdl(col, dialect));
  for (const u of table.unique || []) lines.push(`UNIQUE (${u.join(', ')})`);
  for (const col of table.columns) {
    if (col.ref) lines.push(`FOREIGN KEY (${col.name}) REFERENCES ${col.ref}(${col.refCol || 'id'})`);
  }
  const suffix = dialect === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci' : '';
  return `CREATE TABLE IF NOT EXISTS ${table.name} (\n  ${lines.join(',\n  ')}\n)${suffix}`;
}

export function indexSqls(table, dialect) {
  return (table.indexes || []).map((cols) => {
    const name = `idx_${table.name}_${cols.join('_')}`.slice(0, 60);
    return dialect === 'mysql'
      ? { name, sql: `CREATE INDEX ${name} ON ${table.name} (${cols.join(', ')})` }
      : { name, sql: `CREATE INDEX IF NOT EXISTS ${name} ON ${table.name} (${cols.join(', ')})` };
  });
}

export function noDeleteTriggerSql(table, dialect) {
  if (!table.noDelete) return null;
  const name = `prevent_${table.name}_delete`;
  const msg = `Hard delete of ${table.name} is forbidden; post a reversal/correction instead.`;
  return dialect === 'mysql'
    ? { name, sql: `CREATE TRIGGER ${name} BEFORE DELETE ON ${table.name} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${msg}'` }
    : { name, sql: `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE DELETE ON ${table.name} BEGIN SELECT RAISE(ABORT, '${msg}'); END` };
}

/** Tables whose rows must never be hard deleted (also enforced in SQLite/MySQL triggers where permitted). */
export const NO_DELETE_TABLES = ['financial_facts', 'payments', 'refunds', 'chargebacks', 'audit_logs', 'adjustments'];
for (const t of TABLES) if (NO_DELETE_TABLES.includes(t.name)) t.noDelete = true;
