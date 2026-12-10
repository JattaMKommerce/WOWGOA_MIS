from typing import Any, Literal, Optional
from pydantic import BaseModel, Field


class LoginRequest(BaseModel):
    email: str
    password: str


class LeadCreateRequest(BaseModel):
    external_event_id: Optional[str] = None
    provider: str = "crm_manual"
    full_name: str = Field(min_length=1)
    phone: Optional[str] = None
    email: Optional[str] = None
    city: str = "Goa"
    account_id: Optional[str] = None
    departure_id: Optional[str] = None
    product_code: str = Field(min_length=1)
    product_category: Literal["TRIBE", "STAY", "ACTIVITY", "TRANSFER", "PACKAGE", "MICE", "CORPORATE"] = "PACKAGE"
    requirement_summary: Optional[str] = None
    travel_start_date: str
    travel_end_date: str
    pax_count: int = Field(default=2, gt=0)
    budget_paise: int = Field(default=0, ge=0)
    estimated_value_paise: Optional[int] = Field(default=None, ge=0)
    source_channel: str = "PORTAL_ENQUIRY"
    utm_source: Optional[str] = None
    utm_medium: Optional[str] = None
    utm_campaign: Optional[str] = None
    external_campaign_id: Optional[str] = None
    session_id: Optional[str] = None
    click_id: Optional[str] = None
    consent_purpose: str = "MARKETING_TRACKING"
    consent_version: str = "v1.0"
    consent_granted: bool = True
    is_tribe: bool = False
    is_group: bool = False
    self_service: bool = False
    explicit_unknown: bool = False
    auto_assign: bool = True
    occurred_at_utc: Optional[str] = None
    room_blocks: int = 0
    event_requirements: Optional[str] = None
    payment_deadline: Optional[str] = None
    group_cost_paise: int = 0


class AssignLeadRequest(BaseModel):
    new_owner_user_id: Optional[str] = None
    new_department_code: Optional[str] = None
    reason: str = "Lead assignment"
    expected_version: Optional[int] = None
    authorized_transfer: bool = False


class TransitionLeadRequest(BaseModel):
    to_stage: Literal[
        "NEW", "ASSIGNED", "CONTACTED", "QUALIFIED", "QUOTED",
        "NEGOTIATION", "PAYMENT_PENDING", "WON", "INVALID", "DUPLICATE", "LOST", "DEFERRED"
    ]
    reason: Optional[str] = None
    reopen_at_utc: Optional[str] = None
    expected_version: Optional[int] = None


class ActivityCreateRequest(BaseModel):
    activity_type: Literal["AUTO_ACK", "CALL", "WHATSAPP", "EMAIL", "MEETING", "SYSTEM_NOTE"]
    summary: str
    contact_result: Optional[str] = None
    external_ref: Optional[str] = None
    occurred_at_utc: Optional[str] = None


class TaskCreateRequest(BaseModel):
    title: str
    due_at_utc: str
    assigned_user_id: Optional[str] = None


class QuoteItemIn(BaseModel):
    product_code: str
    product_name: str
    vendor_code: Optional[str] = None
    accounting_model: Literal["AGENCY", "PRINCIPAL"] = "AGENCY"
    quantity: int = Field(default=1, gt=0)
    unit_rate_paise: int = Field(ge=0)
    tax_paise: int = Field(default=0, ge=0)
    vendor_cost_paise: int = Field(default=0, ge=0)


class CreateQuoteRequest(BaseModel):
    quote_id: Optional[str] = None
    availability_status: Literal["ESTIMATE", "CONFIRMED_AVAILABILITY"] = "CONFIRMED_AVAILABILITY"
    items: list[QuoteItemIn]
    discount_paise: int = Field(default=0, ge=0)
    payment_mode: Literal["PREPAID", "CREDIT"] = "PREPAID"
    cancellation_terms: str = "Standard WOWGOA 7-day cancellation policy"
    valid_until_utc: str


class ApproveQuoteRequest(BaseModel):
    version_number: Optional[int] = None


class SplitChildBookingIn(BaseModel):
    department_code: str
    product_code: str
    product_category: str = "PACKAGE"
    description: Optional[str] = None
    accounting_model: Literal["AGENCY", "PRINCIPAL"] = "AGENCY"
    ex_tax_gbv_paise: int = Field(gt=0)
    tax_amount_paise: int = Field(default=0, ge=0)
    vendor_cost_paise: int = Field(default=0, ge=0)
    gateway_fee_paise: int = Field(default=0, ge=0)
    discount_paise: int = Field(default=0, ge=0)
    variable_cost_paise: int = Field(default=0, ge=0)
    allocated_ad_cost_paise: int = Field(default=0, ge=0)
    owner_user_id: Optional[str] = None
    departure_id: Optional[str] = None
    conversion_method: Optional[str] = None
    seat_count: int = Field(default=1, gt=0)


class AcceptQuoteRequest(BaseModel):
    version_number: Optional[int] = None
    external_booking_id: Optional[str] = None
    split_children: Optional[list[SplitChildBookingIn]] = None


class PaymentRecordRequest(BaseModel):
    booking_id: Optional[str] = None
    external_booking_id: Optional[str] = None
    provider: str = "razorpay"
    provider_reference: str
    amount_paise: int = Field(gt=0)
    gateway_fee_paise: int = Field(default=0, ge=0)
    currency: str = "INR"
    status: Literal["paid", "failed", "pending"] = "paid"
    cash_date_utc: Optional[str] = None


class RefundRecordRequest(BaseModel):
    booking_id: str
    payment_id: Optional[str] = None
    provider_reference: str
    amount_paise: int = Field(gt=0)
    reason: str


class ChargebackRecordRequest(BaseModel):
    booking_id: str
    payment_id: Optional[str] = None
    provider_reference: str
    amount_paise: int = Field(gt=0)
    reason: str


class SupplierCostRequest(BaseModel):
    booking_id: str
    invoice_id: Optional[str] = None
    cost_type: Literal["FULFILMENT", "GATEWAY_FEE", "DISCOUNT", "VARIABLE_COST", "VENDOR_PAYOUT"]
    cost_status: Literal["provisional", "final"] = "final"
    amount_paise: int = Field(ge=0)
    accounting_period: str


class CancelBookingRequest(BaseModel):
    reason: str = "Customer requested cancellation"


class ResolveExceptionRequest(BaseModel):
    resolution_note: str
    new_status: Literal["matched", "closed"] = "matched"


class AttributionChangeRequest(BaseModel):
    requested_department_code: str
    requested_owner_user_id: Optional[str] = None
    requested_conversion_method: str
    reason: str


class AttributionDecisionRequest(BaseModel):
    approve: bool
    decision_notes: str
    expected_version: Optional[int] = None


class TargetUpsertRequest(BaseModel):
    period: str
    department_code: str
    owner_user_id: Optional[str] = None
    metric_code: str
    target_value: float
    weight_pct: float = Field(gt=0, le=100)
    effective_date: str


class CloseScorecardRequest(BaseModel):
    period: str
    department_code: str
    user_id: Optional[str] = None
    company_score: float = 100.0
    cooperation_score: float = 100.0
    manual_actuals: Optional[dict[str, float]] = None


class IncentiveActionRequest(BaseModel):
    action: Literal["FINANCE_VERIFY", "HR_PREPARE", "APPROVE", "EXPORT", "DISPUTE", "ADJUST"]
    delta_paise: int = 0
    reason: Optional[str] = None


class AgencyCreateRequest(BaseModel):
    name: str
    account_type: Literal["B2B_AGENCY", "CORPORATE", "GROUP"] = "B2B_AGENCY"
    city: str = "Mumbai"
    gstin: Optional[str] = None
    contract_tier: str = "SILVER"
    credit_limit_paise: int = 0
    credit_days: int = 0
    contact_name: str
    phone: str
    email: str
    contracted_commission_bps: int = 1000


class DepartureCreateRequest(BaseModel):
    code: str
    title: str
    destination: str = "Goa"
    departure_date: str
    return_date: str
    sellable_capacity: int = Field(gt=0)
    captain_user_id: Optional[str] = None


class AdSpendImportRequest(BaseModel):
    external_campaign_id: str
    spend_date_ist: str
    amount_paise: int = Field(ge=0)
    impressions: int = 0
    clicks: int = 0


class OutboxDispatchRequest(BaseModel):
    simulate_fail_outbox_id: Optional[str] = None
    max_retries: int = 3
