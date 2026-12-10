import os
from datetime import timedelta, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
SQLITE_MIGRATIONS_DIR = BASE_DIR / "migrations" / "sqlite"
POSTGRES_MIGRATIONS_DIR = BASE_DIR / "migrations" / "postgres"

DB_PATH = Path(os.environ.get("MIS_DB_PATH", str(DATA_DIR / "wowgoa_mis.db")))
JWT_SECRET = os.environ.get("MIS_JWT_SECRET", "wowgoa-mis-dev-jwt-secret-change-in-prod-2026")
JWT_ALGORITHM = "HS256"
JWT_EXP_MINUTES = int(os.environ.get("MIS_JWT_EXP_MINUTES", "720"))

WEBHOOK_SECRETS = {
    "portal": os.environ.get("MIS_WEBHOOK_SECRET_PORTAL", "whsec_wowgoa_portal_2026"),
    "google_ads": os.environ.get("MIS_WEBHOOK_SECRET_GOOGLE", "whsec_wowgoa_google_2026"),
    "meta": os.environ.get("MIS_WEBHOOK_SECRET_META", "whsec_wowgoa_meta_2026"),
    "whatsapp": os.environ.get("MIS_WEBHOOK_SECRET_WHATSAPP", "whsec_wowgoa_whatsapp_2026"),
    "razorpay": os.environ.get("MIS_WEBHOOK_SECRET_RAZORPAY", "whsec_wowgoa_razorpay_2026"),
    "b2b_api": os.environ.get("MIS_WEBHOOK_SECRET_B2B", "whsec_wowgoa_b2b_2026"),
}

IST_TZ = timezone(timedelta(hours=5, minutes=30), name="Asia/Kolkata")
UTC_TZ = timezone.utc

REVENUE_DIVISIONS = ("ONLINE", "ASSISTED", "B2B", "GROUPS_MICE_TRIBE")
ALL_DEPARTMENTS = REVENUE_DIVISIONS + ("REVIEW", "OPERATIONS", "FINANCE", "MARKETING", "HR", "IT")

# Section 03 Attribution lock precedence
ATTRIBUTION_PRECEDENCE = (
    "TRIBE",
    "AUTH_B2B",
    "DIRECT_GROUP",
    "VERIFIED_ASSISTED",
    "SELF_SERVICE",
    "REVIEW",
)

# Section 06 Target P3 incentives stored in integer paise
TARGET_P3_PAISE = {
    "ONLINE": 1500000,            # Rs. 15,000
    "ASSISTED": 1500000,          # Rs. 15,000
    "B2B": 2000000,               # Rs. 20,000
    "GROUPS_MICE_TRIBE": 2000000, # Rs. 20,000
}

# Section 06 Recommended KPI weights within division score (each sums to 100%)
DIVISION_KPI_WEIGHTS = {
    "ONLINE": {
        "CONTRIBUTION": 30.0,
        "BOOKINGS": 20.0,
        "PORTAL_CONVERSION": 15.0,
        "CAC": 15.0,
        "MARKETING_RETURN": 10.0,
        "REPEAT_RECOVERY": 10.0,
    },
    "ASSISTED": {
        "CONTRIBUTION": 30.0,
        "CONVERSION": 20.0,
        "BOOKINGS": 15.0,
        "RESPONSE_SLA": 10.0,
        "FOLLOWUP_CRM": 10.0,
        "CROSS_SELL": 10.0,
        "SATISFACTION": 5.0,
    },
    "B2B": {
        "CONTRIBUTION": 30.0,
        "COMPLETED_GBV": 15.0,
        "ACTIVATED_AGENTS": 15.0,
        "PRODUCTIVE_AGENTS": 15.0,
        "RETENTION": 10.0,
        "COLLECTION": 10.0,
        "MARKETS": 5.0,
    },
    "GROUPS_MICE_TRIBE": {
        "CONTRIBUTION": 30.0,
        "CONFIRMED_GBV": 15.0,
        "CORPORATE_ACCOUNTS": 10.0,
        "PIPELINE": 10.0,
        "PROPOSAL_CONVERSION": 10.0,
        "TRIBE_OCCUPANCY": 10.0,
        "SATISFACTION_EXECUTION": 10.0,
        "REPEATS": 5.0,
    },
}

# Section 03 Lifecycle valid transitions
VALID_STAGE_TRANSITIONS = {
    "NEW": {"ASSIGNED", "CONTACTED", "INVALID", "DUPLICATE", "LOST", "DEFERRED"},
    "ASSIGNED": {"CONTACTED", "QUALIFIED", "INVALID", "DUPLICATE", "LOST", "DEFERRED"},
    "CONTACTED": {"QUALIFIED", "QUOTED", "INVALID", "DUPLICATE", "LOST", "DEFERRED"},
    "QUALIFIED": {"QUOTED", "NEGOTIATION", "INVALID", "DUPLICATE", "LOST", "DEFERRED"},
    "QUOTED": {"NEGOTIATION", "PAYMENT_PENDING", "WON", "LOST", "DEFERRED"},
    "NEGOTIATION": {"QUOTED", "PAYMENT_PENDING", "WON", "LOST", "DEFERRED"},
    "PAYMENT_PENDING": {"WON", "LOST", "DEFERRED", "NEGOTIATION"},
    "WON": set(),
    "INVALID": set(),
    "DUPLICATE": set(),
    "LOST": {"CONTACTED"},
    "DEFERRED": {"CONTACTED", "QUALIFIED", "QUOTED"},
}

# Section 02 SLA calendars & thresholds (Mon=0 .. Sat=5)
DEFAULT_SLA_CONFIG = {
    "ASSISTED": {
        "assign_minutes": 1,
        "first_response_staffed_minutes": 5,
        "escalate_staffed_minutes": 15,
        "work_days": [0, 1, 2, 3, 4, 5],
        "start_hhmm": "09:00",
        "end_hhmm": "21:00",
        "holidays": ["2026-01-26", "2026-08-15", "2026-10-02"],
    },
    "ONLINE": {
        "assign_minutes": 1,
        "first_response_staffed_minutes": 5,
        "escalate_staffed_minutes": 15,
        "work_days": [0, 1, 2, 3, 4, 5, 6],
        "start_hhmm": "00:00",
        "end_hhmm": "23:59",
        "holidays": [],
    },
    "B2B": {
        "assign_minutes": 5,
        "first_response_staffed_minutes": 30,
        "escalate_staffed_minutes": 60,
        "work_days": [0, 1, 2, 3, 4, 5],
        "start_hhmm": "09:30",
        "end_hhmm": "19:30",
        "holidays": ["2026-01-26", "2026-08-15", "2026-10-02"],
    },
    "GROUPS_MICE_TRIBE": {
        "assign_minutes": 5,
        "first_response_staffed_minutes": 20,
        "escalate_staffed_minutes": 45,
        "work_days": [0, 1, 2, 3, 4, 5],
        "start_hhmm": "09:30",
        "end_hhmm": "20:00",
        "holidays": ["2026-01-26", "2026-08-15", "2026-10-02"],
    },
    "REVIEW": {
        "assign_minutes": 10,
        "first_response_staffed_minutes": 30,
        "escalate_staffed_minutes": 60,
        "work_days": [0, 1, 2, 3, 4, 5],
        "start_hhmm": "09:00",
        "end_hhmm": "21:00",
        "holidays": ["2026-01-26", "2026-08-15", "2026-10-02"],
    },
}

MIN_MARGIN_BPS_NO_APPROVAL = 1000  # 10.00% minimum margin without Sales Head / Founder approval
MAX_DISCOUNT_PCT_EXEC = 5.0        # >5% discount requires approval
