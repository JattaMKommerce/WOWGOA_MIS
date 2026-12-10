import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const BASE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Local .env support (Hostinger injects real environment variables instead).
const envFile = process.env.MIS_ENV_FILE || path.join(BASE_DIR, '.env');
if (fs.existsSync(envFile)) {
  try { process.loadEnvFile(envFile); } catch { /* ignore malformed .env */ }
}

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const envInt = (k, d) => Number.parseInt(env(k, String(d)), 10);
const envBool = (k, d) => ['1', 'true', 'yes', 'on'].includes(String(env(k, d ? 'true' : 'false')).toLowerCase());

export const IS_PRODUCTION = env('NODE_ENV', 'development') === 'production';

export const config = {
  port: envInt('PORT', envInt('MIS_PORT', 8088)),
  host: env('MIS_HOST', '0.0.0.0'),

  // Database: "sqlite" (local/dev/tests) or "mysql" (Hostinger production).
  dbDriver: env('DB_DRIVER', env('DATABASE_URL', '').startsWith('mysql') ? 'mysql' : 'sqlite'),
  sqlitePath: env('MIS_SQLITE_PATH', path.join(BASE_DIR, 'data', 'wowgoa_mis.db')),
  mysql: {
    uri: env('DATABASE_URL', ''),
    host: env('DB_HOST', '127.0.0.1'),
    port: envInt('DB_PORT', 3306),
    user: env('DB_USER', ''),
    password: env('DB_PASSWORD', ''),
    database: env('DB_NAME', ''),
    connectionLimit: envInt('DB_POOL_SIZE', 8),
  },

  jwtSecret: env('MIS_JWT_SECRET', IS_PRODUCTION ? '' : 'dev-only-insecure-jwt-secret-change-me-0000'),
  jwtExpMinutes: envInt('MIS_JWT_EXPIRE_MINUTES', 600),
  rateLimitPerMin: envInt('MIS_RATE_LIMIT_PER_MIN', 300),
  loginRateLimitPerMin: envInt('MIS_LOGIN_RATE_LIMIT_PER_MIN', 10),

  // First-run bootstrap of the Founder account (only used while the users table is empty).
  bootstrapAdmin: {
    email: env('MIS_BOOTSTRAP_ADMIN_EMAIL', ''),
    name: env('MIS_BOOTSTRAP_ADMIN_NAME', 'Founder'),
    password: env('MIS_BOOTSTRAP_ADMIN_PASSWORD', ''),
  },

  // "portal_sync": bookings come from wowgoa.in (accepting a quote does NOT create a booking in MIS).
  // "standalone": accepting a quote creates the booking inside MIS (tests / no portal).
  bookingMode: env('MIS_BOOKING_MODE', 'portal_sync'),

  webhookSecrets: {
    wowgoa: env('MIS_WEBHOOK_SECRET_WOWGOA', ''),
    portal: env('MIS_WEBHOOK_SECRET_PORTAL', ''),
    google_ads: env('MIS_WEBHOOK_SECRET_GOOGLE', ''),
    meta: env('MIS_WEBHOOK_SECRET_META', ''),
    whatsapp: env('MIS_WEBHOOK_SECRET_WHATSAPP', ''),
    razorpay: env('MIS_WEBHOOK_SECRET_RAZORPAY', ''),
    b2b_api: env('MIS_WEBHOOK_SECRET_B2B', ''),
  },

  wowgoa: {
    enabled: envBool('WOWGOA_SYNC_ENABLED', false),
    driver: env('WOWGOA_DB_DRIVER', 'sqlite'),
    sqlitePath: env('WOWGOA_SQLITE_PATH', ''),
    intervalMinutes: envInt('WOWGOA_SYNC_INTERVAL_MIN', 5),
    // Used only when a booking has no platform-fee/vendor-cost data (clearly marked provisional).
    defaultCommissionPct: Number(env('WOWGOA_DEFAULT_COMMISSION_PCT', '10')),
    // Leads older than this at import time do not start an SLA clock (prevents a flood of stale breaches).
    historicalLeadHours: envInt('WOWGOA_HISTORICAL_LEAD_HOURS', 24),
  },

  automationIntervalMinutes: envInt('MIS_AUTOMATION_INTERVAL_MIN', 10),
  backupDir: env('MIS_BACKUP_DIR', path.join(BASE_DIR, 'backups')),
};

export const REVENUE_DIVISIONS = ['ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE'];
export const ALL_DEPARTMENTS = [...REVENUE_DIVISIONS, 'REVIEW', 'OPERATIONS', 'FINANCE', 'MARKETING', 'HR', 'IT'];
export const ROLES = ['FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'MARKETING', 'OPERATIONS', 'FINANCE', 'HR', 'IT', 'AI'];

export const DEPARTMENT_DEFS = [
  ['ONLINE', 'Online Sales & Growth', 1],
  ['ASSISTED', 'Direct & Assisted Sales', 1],
  ['B2B', 'B2B & Channel Sales', 1],
  ['GROUPS_MICE_TRIBE', 'Groups, MICE & Tribe', 1],
  ['REVIEW', 'Identity & Attribution Review Queue', 0],
  ['OPERATIONS', 'Supply & Trip Operations', 0],
  ['FINANCE', 'Finance & Accounts', 0],
  ['MARKETING', 'Growth & Performance Marketing', 0],
  ['HR', 'Human Resources & Payroll', 0],
  ['IT', 'IT & Platform Governance', 0],
];

export const ROLE_DEFS = [
  ['FOUNDER', 'All divisions, consolidated finances and approval'],
  ['SALES_HEAD', 'Own division, team, targets and permitted costs'],
  ['EXECUTIVE', 'Assigned leads, quotes, tasks; no payroll or unrestricted export'],
  ['MARKETING', 'Campaigns and aggregate attribution; minimal contact access'],
  ['OPERATIONS', 'Confirmed booking fulfilment, supplier and trip data'],
  ['FINANCE', 'Finance reconciliation, ledger and month close'],
  ['HR', 'Approved scorecards and payroll export'],
  ['IT', 'Least privilege platform/service governance; no unrestricted PII'],
  ['AI', 'Scoped automation agent; logged actions only'],
];

// Section 03 attribution precedence
export const ATTRIBUTION_PRECEDENCE = ['TRIBE', 'AUTH_B2B', 'DIRECT_GROUP', 'VERIFIED_ASSISTED', 'SELF_SERVICE', 'REVIEW'];

// Section 06 target P3 (paise)
export const TARGET_P3_PAISE = {
  ONLINE: 1500000,
  ASSISTED: 1500000,
  B2B: 2000000,
  GROUPS_MICE_TRIBE: 2000000,
};

// Section 06 recommended KPI weights
export const DIVISION_KPI_WEIGHTS = {
  ONLINE: { CONTRIBUTION: 30, BOOKINGS: 20, PORTAL_CONVERSION: 15, CAC: 15, MARKETING_RETURN: 10, REPEAT_RECOVERY: 10 },
  ASSISTED: { CONTRIBUTION: 30, CONVERSION: 20, BOOKINGS: 15, RESPONSE_SLA: 10, FOLLOWUP_CRM: 10, CROSS_SELL: 10, SATISFACTION: 5 },
  B2B: { CONTRIBUTION: 30, COMPLETED_GBV: 15, ACTIVATED_AGENTS: 15, PRODUCTIVE_AGENTS: 15, RETENTION: 10, COLLECTION: 10, MARKETS: 5 },
  GROUPS_MICE_TRIBE: {
    CONTRIBUTION: 30, CONFIRMED_GBV: 15, CORPORATE_ACCOUNTS: 10, PIPELINE: 10,
    PROPOSAL_CONVERSION: 10, TRIBE_OCCUPANCY: 10, SATISFACTION_EXECUTION: 10, REPEATS: 5,
  },
};

export const METRIC_CATALOG = [
  ['CONTRIBUTION', 'Net Contribution (C1)', 'INR', 'HIGHER_IS_BETTER', 1, 'financial_facts'],
  ['BOOKINGS', 'Confirmed/Fulfilled Bookings', 'count', 'HIGHER_IS_BETTER', 1, 'bookings'],
  ['PORTAL_CONVERSION', 'Portal Checkout Conversion', '%', 'HIGHER_IS_BETTER', 3, 'opportunities'],
  ['CONVERSION', 'Lead Conversion Rate', '%', 'HIGHER_IS_BETTER', 3, 'opportunities'],
  ['CAC', 'Customer Acquisition Cost', 'INR', 'LOWER_IS_BETTER', 2, 'ad_spend/bookings'],
  ['MARKETING_RETURN', 'Margin ROAS', 'ratio', 'HIGHER_IS_BETTER', 1, 'financial_facts/ad_spend'],
  ['REPEAT_RECOVERY', 'Repeat & Recovery Share', '%', 'HIGHER_IS_BETTER', 1, 'bookings'],
  ['RESPONSE_SLA', '5-Min Response SLA Compliance', '%', 'HIGHER_IS_BETTER', 3, 'opportunities.sla'],
  ['FOLLOWUP_CRM', 'CRM Task & Follow-up Hygiene', '%', 'HIGHER_IS_BETTER', 3, 'tasks/activities'],
  ['CROSS_SELL', 'Cross-sell Attach Rate', '%', 'HIGHER_IS_BETTER', 2, 'booking_items'],
  ['SATISFACTION', 'Customer CSAT Score', 'score', 'HIGHER_IS_BETTER', 2, 'reviews'],
  ['COMPLETED_GBV', 'Completed B2B Net GBV', 'INR', 'HIGHER_IS_BETTER', 1, 'financial_facts'],
  ['ACTIVATED_AGENTS', 'Activated Travel Agents', 'count', 'HIGHER_IS_BETTER', 1, 'partners'],
  ['PRODUCTIVE_AGENTS', 'Productive Repeat Agents', 'count', 'HIGHER_IS_BETTER', 1, 'bookings'],
  ['RETENTION', 'Agent Retention Rate', '%', 'HIGHER_IS_BETTER', 1, 'partners'],
  ['COLLECTION', 'Credit Collection Efficiency', '%', 'HIGHER_IS_BETTER', 1, 'payments'],
  ['MARKETS', 'Source Markets Covered', 'count', 'HIGHER_IS_BETTER', 1, 'accounts'],
  ['CONFIRMED_GBV', 'Confirmed Groups/Tribe GBV', 'INR', 'HIGHER_IS_BETTER', 1, 'financial_facts'],
  ['CORPORATE_ACCOUNTS', 'Active Corporate Accounts', 'count', 'HIGHER_IS_BETTER', 1, 'accounts'],
  ['PIPELINE', 'Qualified Group Pipeline', 'INR', 'HIGHER_IS_BETTER', 1, 'opportunities'],
  ['PROPOSAL_CONVERSION', 'Proposal Win Rate', '%', 'HIGHER_IS_BETTER', 2, 'quotes'],
  ['TRIBE_OCCUPANCY', 'Tribe Departure Seat Occupancy', '%', 'HIGHER_IS_BETTER', 1, 'departures'],
  ['SATISFACTION_EXECUTION', 'Trip Execution & CSAT', 'score', 'HIGHER_IS_BETTER', 1, 'departures'],
  ['REPEATS', 'Repeat Corporate / Tribe Ratio', '%', 'HIGHER_IS_BETTER', 1, 'bookings'],
];

// Section 03 lifecycle
export const VALID_STAGE_TRANSITIONS = {
  NEW: ['ASSIGNED', 'CONTACTED', 'INVALID', 'DUPLICATE', 'LOST', 'DEFERRED'],
  ASSIGNED: ['CONTACTED', 'QUALIFIED', 'INVALID', 'DUPLICATE', 'LOST', 'DEFERRED'],
  CONTACTED: ['QUALIFIED', 'QUOTED', 'INVALID', 'DUPLICATE', 'LOST', 'DEFERRED'],
  QUALIFIED: ['QUOTED', 'NEGOTIATION', 'INVALID', 'DUPLICATE', 'LOST', 'DEFERRED'],
  QUOTED: ['NEGOTIATION', 'PAYMENT_PENDING', 'WON', 'LOST', 'DEFERRED'],
  NEGOTIATION: ['QUOTED', 'PAYMENT_PENDING', 'WON', 'LOST', 'DEFERRED'],
  PAYMENT_PENDING: ['WON', 'LOST', 'DEFERRED', 'NEGOTIATION'],
  WON: [],
  INVALID: [],
  DUPLICATE: [],
  LOST: ['CONTACTED'],
  DEFERRED: ['CONTACTED', 'QUALIFIED', 'QUOTED'],
};
export const OPEN_STAGES_EXCLUDE = ['WON', 'LOST', 'INVALID', 'DUPLICATE'];

// Section 02 SLA calendars (weekday numbers: Mon=0 .. Sun=6)
const STD_HOLIDAYS = ['2026-01-26', '2026-08-15', '2026-10-02', '2027-01-26', '2027-08-15', '2027-10-02'];
export const DEFAULT_SLA_CONFIG = {
  ASSISTED: { assign_minutes: 1, first_response_staffed_minutes: 5, escalate_staffed_minutes: 15, work_days: [0, 1, 2, 3, 4, 5], start_hhmm: '09:00', end_hhmm: '21:00', holidays: STD_HOLIDAYS },
  ONLINE: { assign_minutes: 1, first_response_staffed_minutes: 5, escalate_staffed_minutes: 15, work_days: [0, 1, 2, 3, 4, 5, 6], start_hhmm: '00:00', end_hhmm: '23:59', holidays: [] },
  B2B: { assign_minutes: 5, first_response_staffed_minutes: 30, escalate_staffed_minutes: 60, work_days: [0, 1, 2, 3, 4, 5], start_hhmm: '09:30', end_hhmm: '19:30', holidays: STD_HOLIDAYS },
  GROUPS_MICE_TRIBE: { assign_minutes: 5, first_response_staffed_minutes: 20, escalate_staffed_minutes: 45, work_days: [0, 1, 2, 3, 4, 5], start_hhmm: '09:30', end_hhmm: '20:00', holidays: STD_HOLIDAYS },
  REVIEW: { assign_minutes: 10, first_response_staffed_minutes: 30, escalate_staffed_minutes: 60, work_days: [0, 1, 2, 3, 4, 5], start_hhmm: '09:00', end_hhmm: '21:00', holidays: STD_HOLIDAYS },
};

export const MIN_MARGIN_BPS_NO_APPROVAL = 1000; // 10.00%
export const MAX_DISCOUNT_PCT_EXEC = 5.0;
