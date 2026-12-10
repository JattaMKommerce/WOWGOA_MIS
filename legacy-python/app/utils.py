import hashlib
import hmac
import re
import uuid
from datetime import date, datetime, time, timedelta
from typing import Iterable, Optional

from app.config import IST_TZ, UTC_TZ


def new_uuid() -> str:
    return str(uuid.uuid4())


def utc_now() -> datetime:
    return datetime.now(UTC_TZ)


def to_utc_iso(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC_TZ)
    else:
        dt = dt.astimezone(UTC_TZ)
    return dt.isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_utc(ts: str) -> datetime:
    if ts.endswith("Z"):
        ts = ts[:-1] + "+00:00"
    dt = datetime.fromisoformat(ts)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC_TZ)
    return dt.astimezone(UTC_TZ)


def to_ist_datetime(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC_TZ)
    return dt.astimezone(IST_TZ)


def to_ist_date_str(dt: datetime) -> str:
    return to_ist_datetime(dt).date().isoformat()


def ist_period_from_utc(dt: datetime) -> str:
    ist_dt = to_ist_datetime(dt)
    return f"{ist_dt.year:04d}-{ist_dt.month:02d}"


def normalize_email(email: Optional[str]) -> Optional[str]:
    if not email:
        return None
    cleaned = email.strip().lower()
    if not re.match(r"^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$", cleaned):
        raise ValueError(f"Invalid email address: {email}")
    return cleaned


def normalize_phone_e164(phone: Optional[str], default_country_code: str = "+91") -> Optional[str]:
    if not phone:
        return None
    raw = re.sub(r"[\s\-().]", "", phone.strip())
    if not raw:
        return None
    if raw.startswith("00"):
        raw = "+" + raw[2:]
    if raw.startswith("+"):
        digits = raw[1:]
        if not digits.isdigit() or not (8 <= len(digits) <= 15):
            raise ValueError(f"Invalid E.164 phone number: {phone}")
        return "+" + digits
    if not raw.isdigit():
        raise ValueError(f"Invalid phone number: {phone}")
    if len(raw) == 10:
        return f"{default_country_code}{raw}"
    if len(raw) == 11 and raw.startswith("0"):
        return f"{default_country_code}{raw[1:]}"
    if len(raw) == 12 and raw.startswith("91"):
        return f"+{raw}"
    if 8 <= len(raw) <= 15:
        return f"+{raw}"
    raise ValueError(f"Cannot normalize phone to E.164: {phone}")


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def sign_hmac_sha256(secret: str, payload_bytes: bytes) -> str:
    return hmac.new(secret.encode("utf-8"), payload_bytes, hashlib.sha256).hexdigest()


def verify_hmac_sha256(secret: str, payload_bytes: bytes, signature: str) -> bool:
    if not signature:
        return False
    provided = signature.strip()
    if provided.startswith("sha256="):
        provided = provided[7:]
    expected = sign_hmac_sha256(secret, payload_bytes)
    return hmac.compare_digest(expected, provided)


def mask_phone(phone: Optional[str]) -> Optional[str]:
    if not phone:
        return None
    if len(phone) <= 6:
        return "***"
    return f"{phone[:4]}****{phone[-2:]}"


def mask_email(email: Optional[str]) -> Optional[str]:
    if not email or "@" not in email:
        return None
    local, domain = email.split("@", 1)
    prefix = local[:2] if len(local) >= 2 else local[:1]
    return f"{prefix}***@{domain}"


def _parse_hhmm(hhmm: str) -> time:
    hh, mm = hhmm.split(":")
    return time(int(hh), int(mm))


def _day_staffed_window_ist(
    d: date,
    work_days: Iterable[int],
    start_hhmm: str,
    end_hhmm: str,
    holidays: Iterable[str],
) -> Optional[tuple[datetime, datetime]]:
    if d.weekday() not in set(work_days) or d.isoformat() in set(holidays):
        return None
    start_t = _parse_hhmm(start_hhmm)
    end_t = _parse_hhmm(end_hhmm)
    w_start = datetime.combine(d, start_t, tzinfo=IST_TZ)
    w_end = datetime.combine(d, end_t, tzinfo=IST_TZ)
    if end_hhmm == "23:59":
        w_end = datetime.combine(d, time(23, 59, 59), tzinfo=IST_TZ) + timedelta(seconds=1)
    if w_end <= w_start:
        return None
    return w_start, w_end


def add_staffed_minutes(
    start_utc: datetime,
    staffed_minutes: int,
    work_days: Iterable[int],
    start_hhmm: str,
    end_hhmm: str,
    holidays: Iterable[str],
) -> datetime:
    """Advance forward from start_utc counting only staffed minutes in IST working hours."""
    if staffed_minutes <= 0:
        return start_utc.astimezone(UTC_TZ)
    remaining_seconds = staffed_minutes * 60.0
    cursor = to_ist_datetime(start_utc)
    for _ in range(60):  # bounded up to 60 calendar days
        win = _day_staffed_window_ist(cursor.date(), work_days, start_hhmm, end_hhmm, holidays)
        if win is not None:
            w_start, w_end = win
            eff_start = max(cursor, w_start)
            if eff_start < w_end:
                avail_sec = (w_end - eff_start).total_seconds()
                if remaining_seconds <= avail_sec:
                    return (eff_start + timedelta(seconds=remaining_seconds)).astimezone(UTC_TZ)
                remaining_seconds -= avail_sec
        next_day = cursor.date() + timedelta(days=1)
        cursor = datetime.combine(next_day, time(0, 0), tzinfo=IST_TZ)
    return (to_ist_datetime(start_utc) + timedelta(minutes=staffed_minutes)).astimezone(UTC_TZ)


def elapsed_staffed_minutes(
    start_utc: datetime,
    end_utc: datetime,
    work_days: Iterable[int],
    start_hhmm: str,
    end_hhmm: str,
    holidays: Iterable[str],
) -> float:
    """Compute exact staffed minutes between two UTC timestamps in IST working hours."""
    if end_utc <= start_utc:
        return 0.0
    s_ist = to_ist_datetime(start_utc)
    e_ist = to_ist_datetime(end_utc)
    total_sec = 0.0
    cur_date = s_ist.date()
    end_date = e_ist.date()
    while cur_date <= end_date:
        win = _day_staffed_window_ist(cur_date, work_days, start_hhmm, end_hhmm, holidays)
        if win is not None:
            w_start, w_end = win
            overlap_start = max(s_ist, w_start)
            overlap_end = min(e_ist, w_end)
            if overlap_end > overlap_start:
                total_sec += (overlap_end - overlap_start).total_seconds()
        cur_date += timedelta(days=1)
    return round(total_sec / 60.0, 2)


def compute_p3_multiplier(score: float) -> float:
    """
    Section 06 exact piecewise payout multiplier:
      * 0 at score <= 60
      * 0.04 * (score - 60) from 60 to 80
      * score / 100 from 80 to 120
      * capped at maximum 1.20
    """
    capped = min(float(score), 120.0)
    if capped <= 60.0:
        return 0.0
    if capped <= 80.0:
        return round(0.04 * (capped - 60.0), 6)
    return round(min(capped / 100.0, 1.20), 6)
