import { z } from 'zod';
import { unprocessable } from './errors.js';

const str = z.string().trim();
const short = z.string().trim().max(60);
const mid = z.string().trim().max(200);
const optStr = z.string().trim().optional().nullable();
const paise = z.coerce.number().int();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
const period = z.string().regex(/^\d{4}-\d{2}$/, 'Expected YYYY-MM');
const DIV = z.enum(['ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE']);
const DEPT = z.enum(['ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE', 'REVIEW', 'OPERATIONS', 'FINANCE', 'MARKETING', 'HR', 'IT']);
const ROLE = z.enum(['FOUNDER', 'SALES_HEAD', 'EXECUTIVE', 'MARKETING', 'OPERATIONS', 'FINANCE', 'HR', 'IT', 'AI']);

export const S = {
  login: z.object({ email: str.min(3), password: z.string().min(1) }),
  changePassword: z.object({ current_password: z.string().min(1), new_password: z.string().min(10) }),
  userCreate: z.object({
    email: mid.email(), full_name: mid.min(2), phone: optStr, department_code: DEPT, role: ROLE,
    skills: z.array(str).optional().default([]), manager_id: optStr, password: z.string().optional().nullable(),
  }),
  userUpdate: z.object({
    full_name: str.min(2).optional(), phone: optStr, department_code: DEPT.optional(), role: ROLE.optional(),
    active: z.boolean().optional(), skills: z.array(str).optional(), manager_id: optStr,
  }),
  leadCreate: z.object({
    external_event_id: optStr, provider: short.default('crm_manual'), full_name: mid.min(1), phone: optStr, email: optStr, city: str.default('Goa'),
    account_id: optStr, departure_id: optStr, product_code: mid.min(1),
    product_category: z.enum(['TRIBE', 'STAY', 'ACTIVITY', 'TRANSFER', 'PACKAGE', 'MICE', 'CORPORATE']).default('PACKAGE'),
    requirement_summary: optStr, travel_start_date: date.optional().nullable(), travel_end_date: date.optional().nullable(),
    pax_count: z.coerce.number().int().positive().default(2), budget_paise: paise.nonnegative().default(0), estimated_value_paise: paise.nonnegative().optional().nullable(),
    source_channel: short.default('PORTAL_ENQUIRY'), utm_source: mid.optional().nullable(), utm_medium: mid.optional().nullable(), utm_campaign: mid.optional().nullable(), external_campaign_id: mid.optional().nullable(),
    session_id: mid.optional().nullable(), click_id: mid.optional().nullable(), consent_purpose: short.default('MARKETING_TRACKING'), consent_version: short.default('v1.0'),
    consent_granted: z.boolean().default(true), is_tribe: z.boolean().default(false), is_group: z.boolean().default(false),
    self_service: z.boolean().default(false), explicit_unknown: z.boolean().default(false), auto_assign: z.boolean().default(true),
    occurred_at_utc: optStr, room_blocks: z.coerce.number().int().nonnegative().default(0), event_requirements: optStr, payment_deadline: optStr,
    group_cost_paise: paise.nonnegative().default(0), next_action: optStr,
  }).refine((v) => v.phone || v.email, { message: 'At least one of phone or email is required' }),
  assign: z.object({
    new_owner_user_id: optStr, new_department_code: DEPT.optional().nullable(), reason: str.min(1).default('Lead assignment'),
    expected_version: z.coerce.number().int().optional().nullable(), authorized_transfer: z.boolean().default(false),
  }),
  transition: z.object({
    to_stage: z.enum(['NEW', 'ASSIGNED', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NEGOTIATION', 'PAYMENT_PENDING', 'WON', 'INVALID', 'DUPLICATE', 'LOST', 'DEFERRED']),
    reason: optStr, reopen_at_utc: optStr, expected_version: z.coerce.number().int().optional().nullable(),
  }),
  activity: z.object({
    activity_type: z.enum(['CALL', 'WHATSAPP', 'EMAIL', 'MEETING', 'SYSTEM_NOTE']), summary: str.min(1),
    contact_result: optStr, external_ref: optStr, occurred_at_utc: optStr,
  }),
  task: z.object({ title: mid.min(1), due_at_utc: str.min(10), assigned_user_id: optStr }),
  quoteCreate: z.object({
    quote_id: optStr, availability_status: z.enum(['ESTIMATE', 'CONFIRMED_AVAILABILITY']).default('CONFIRMED_AVAILABILITY'),
    items: z.array(z.object({
      product_code: mid.min(1), product_name: mid.min(1), vendor_code: mid.optional().nullable(), accounting_model: z.enum(['AGENCY', 'PRINCIPAL']).default('AGENCY'),
      quantity: z.coerce.number().int().positive().default(1), unit_rate_paise: paise.nonnegative(), tax_paise: paise.nonnegative().default(0),
      vendor_cost_paise: paise.nonnegative().default(0),
    })).min(1),
    discount_paise: paise.nonnegative().default(0), payment_mode: z.enum(['PREPAID', 'CREDIT']).default('PREPAID'),
    cancellation_terms: str.default('Standard WOWGOA 7-day cancellation policy'), valid_until_utc: str.min(10),
  }),
  quoteApprove: z.object({ version_number: z.coerce.number().int().optional().nullable() }),
  quoteAccept: z.object({
    version_number: z.coerce.number().int().optional().nullable(), external_booking_id: optStr,
    split_children: z.array(z.object({
      department_code: DIV, product_code: str.min(1), product_category: str.default('PACKAGE'), description: optStr,
      accounting_model: z.enum(['AGENCY', 'PRINCIPAL']).default('AGENCY'), ex_tax_gbv_paise: paise.positive(), tax_amount_paise: paise.nonnegative().default(0),
      vendor_cost_paise: paise.nonnegative().default(0), gateway_fee_paise: paise.nonnegative().default(0), discount_paise: paise.nonnegative().default(0),
      variable_cost_paise: paise.nonnegative().default(0), allocated_ad_cost_paise: paise.nonnegative().default(0), owner_user_id: optStr,
      departure_id: optStr, conversion_method: optStr, seat_count: z.coerce.number().int().positive().default(1), quantity: z.coerce.number().int().positive().default(1),
    })).optional().nullable(),
  }),
  payment: z.object({
    booking_id: optStr, external_booking_id: optStr, provider: short.default('manual'), provider_reference: mid.min(1), amount_paise: paise.positive(),
    gateway_fee_paise: paise.nonnegative().default(0), currency: str.default('INR'), status: z.enum(['paid', 'failed', 'pending']).default('paid'), cash_date_utc: optStr,
  }).refine((v) => v.booking_id || v.external_booking_id, { message: 'booking_id or external_booking_id is required' }),
  refund: z.object({ booking_id: str.min(1), payment_id: optStr, provider_reference: mid.min(1), amount_paise: paise.positive(), reason: str.min(1) }),
  supplierCost: z.object({
    booking_id: str.min(1), invoice_id: optStr, cost_type: z.enum(['FULFILMENT', 'GATEWAY_FEE', 'DISCOUNT', 'VARIABLE_COST', 'VENDOR_PAYOUT']),
    cost_status: z.enum(['provisional', 'final']).default('final'), amount_paise: paise.nonnegative(), accounting_period: period,
  }),
  cancel: z.object({ reason: str.min(1).default('Customer requested cancellation') }),
  resolveException: z.object({ resolution_note: str.min(1), new_status: z.enum(['matched', 'closed']).default('matched') }),
  attributionChange: z.object({ requested_department_code: DIV, requested_owner_user_id: optStr, requested_conversion_method: str.min(1), reason: str.min(3) }),
  attributionDecision: z.object({ approve: z.boolean(), decision_notes: str.min(1), expected_version: z.coerce.number().int().optional().nullable() }),
  target: z.object({
    period, department_code: DIV, owner_user_id: optStr, metric_code: str.min(1), target_value: z.coerce.number(),
    weight_pct: z.coerce.number().gt(0).lte(100), effective_date: date,
  }),
  closeScorecard: z.object({
    period, department_code: DIV, user_id: optStr, company_score: z.coerce.number().min(0).max(120).default(100),
    cooperation_score: z.coerce.number().min(0).max(120).default(100), manual_actuals: z.record(z.coerce.number()).optional().nullable(),
  }),
  incentiveAction: z.object({
    action: z.enum(['FINANCE_VERIFY', 'HR_PREPARE', 'APPROVE', 'EXPORT', 'DISPUTE', 'ADJUST']), delta_paise: paise.default(0), reason: optStr,
  }),
  agency: z.object({
    name: mid.min(2), account_type: z.enum(['B2B_AGENCY', 'CORPORATE', 'GROUP']).default('B2B_AGENCY'), city: str.default(''), gstin: optStr,
    contract_tier: str.default('STANDARD'), credit_limit_paise: paise.nonnegative().default(0), credit_days: z.coerce.number().int().nonnegative().default(0),
    contact_name: mid.min(1), phone: optStr, email: optStr, contracted_commission_bps: z.coerce.number().int().nonnegative().default(1000),
  }),
  departure: z.object({
    code: short.min(2), title: mid.min(2), destination: str.default('Goa'), departure_date: date, return_date: date,
    sellable_capacity: z.coerce.number().int().positive(), captain_user_id: optStr,
  }),
  campaign: z.object({
    external_campaign_id: mid.min(1), platform: z.enum(['GOOGLE_ADS', 'META', 'OTHER']), name: mid.min(1), utm_source: optStr, utm_medium: optStr, utm_campaign: optStr,
  }),
  adSpend: z.object({
    external_campaign_id: str.min(1), spend_date_ist: date, amount_paise: paise.nonnegative(), impressions: z.coerce.number().int().nonnegative().default(0),
    clicks: z.coerce.number().int().nonnegative().default(0),
  }),
  outboxDispatch: z.object({ simulate_fail_outbox_id: optStr, max_retries: z.coerce.number().int().min(1).max(10).default(3) }),
};

export function parse(schema, body) {
  const r = schema.safeParse(body ?? {});
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw unprocessable(msg);
  }
  return r.data;
}
