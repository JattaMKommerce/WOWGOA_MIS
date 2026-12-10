import hashlib
import hmac
import os
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Optional

import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.config import JWT_ALGORITHM, JWT_EXP_MINUTES, JWT_SECRET
from app.utils import mask_email, mask_phone, utc_now

bearer_scheme = HTTPBearer(auto_error=False)


def hash_password(password: str, salt: Optional[str] = None) -> str:
    salt_hex = salt or os.urandom(16).hex()
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt_hex.encode("utf-8"), 100_000)
    return f"pbkdf2_sha256${salt_hex}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        alg, salt_hex, expected_hex = stored_hash.split("$", 2)
        if alg != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt_hex.encode("utf-8"), 100_000)
        return hmac.compare_digest(dk.hex(), expected_hex)
    except ValueError:
        return False


def create_access_token(user_row: dict[str, Any]) -> str:
    now = utc_now()
    payload = {
        "sub": user_row["id"],
        "email": user_row["email"],
        "full_name": user_row["full_name"],
        "role": user_row["role"],
        "department_code": user_row["department_code"],
        "department_id": user_row["department_id"],
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=JWT_EXP_MINUTES)).timestamp()),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


@dataclass
class AuthPrincipal:
    user_id: str
    email: str
    full_name: str
    role: str
    department_code: str
    department_id: str


class RateLimiter:
    def __init__(self, max_requests: int = 600, window_seconds: int = 60):
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def check(self, key: str) -> None:
        now = time.monotonic()
        q = self._hits[key]
        cutoff = now - self.window_seconds
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= self.max_requests:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Rate limit exceeded; retry shortly",
            )
        q.append(now)


rate_limiter = RateLimiter()


def get_current_principal(
    request: Request,
    creds: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> AuthPrincipal:
    if not creds or not creds.credentials:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Missing bearer token")
    try:
        payload = jwt.decode(creds.credentials, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    except jwt.PyJWTError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=f"Invalid token: {exc}") from exc

    principal = AuthPrincipal(
        user_id=payload["sub"],
        email=payload["email"],
        full_name=payload["full_name"],
        role=payload["role"],
        department_code=payload["department_code"],
        department_id=payload["department_id"],
    )
    rate_limiter.check(f"user:{principal.user_id}:{request.url.path}")
    return principal


def require_roles(*allowed_roles: str):
    def _dep(principal: AuthPrincipal = Depends(get_current_principal)) -> AuthPrincipal:
        if principal.role not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Role '{principal.role}' does not have permission for this operation",
            )
        return principal

    return _dep


# ---------------------------------------------------------------------------
# Server-side RBAC + Row-Level Scoping Helpers (Section 08)
# ---------------------------------------------------------------------------
def scope_opportunities_sql(principal: AuthPrincipal, alias: str = "o") -> tuple[str, list[Any]]:
    role = principal.role
    if role in ("FOUNDER", "FINANCE"):
        return "1=1", []
    if role == "SALES_HEAD":
        return f"{alias}.department_code = ?", [principal.department_code]
    if role == "EXECUTIVE":
        return f"{alias}.department_code = ? AND {alias}.owner_user_id = ?", [
            principal.department_code,
            principal.user_id,
        ]
    if role == "OPERATIONS":
        return (
            f"EXISTS (SELECT 1 FROM bookings b WHERE b.opportunity_id = {alias}.id AND b.fulfilment_status IN ('confirmed','fulfilled'))",
            [],
        )
    if role == "MARKETING":
        return "1=1", []  # Contact PII masked on serialization
    if role == "HR":
        raise HTTPException(status_code=403, detail="HR cannot browse CRM opportunities")
    if role in ("IT", "AI"):
        raise HTTPException(status_code=403, detail="IT/AI service roles cannot query production customer opportunities")
    return "1=0", []


def scope_bookings_sql(principal: AuthPrincipal, alias: str = "b") -> tuple[str, list[Any]]:
    role = principal.role
    if role in ("FOUNDER", "FINANCE"):
        return "1=1", []
    if role == "SALES_HEAD":
        return f"{alias}.department_code = ?", [principal.department_code]
    if role == "EXECUTIVE":
        return (
            f"EXISTS (SELECT 1 FROM attribution a WHERE a.booking_id = {alias}.id AND a.department_code = ? AND a.primary_owner_user_id = ?)",
            [principal.department_code, principal.user_id],
        )
    if role == "OPERATIONS":
        return f"{alias}.fulfilment_status IN ('confirmed','fulfilled')", []
    if role == "MARKETING":
        return "1=1", []  # PII masked
    if role in ("HR", "IT", "AI"):
        raise HTTPException(status_code=403, detail=f"Role '{role}' cannot access booking ledger records")
    return "1=0", []


def assert_division_access(principal: AuthPrincipal, division: str) -> None:
    if division == "ALL":
        if principal.role not in ("FOUNDER", "FINANCE", "MARKETING"):
            raise HTTPException(
                status_code=403,
                detail="Consolidated ALL-division view restricted to Founder/Finance/Marketing",
            )
        return
    if principal.role in ("FOUNDER", "FINANCE", "MARKETING", "OPERATIONS"):
        return
    if principal.role in ("SALES_HEAD", "EXECUTIVE"):
        if principal.department_code != division:
            raise HTTPException(
                status_code=403,
                detail=f"Cross-division access denied: user belongs to {principal.department_code}, requested {division}",
            )
        return
    if principal.role in ("HR", "IT", "AI"):
        raise HTTPException(status_code=403, detail=f"Role '{principal.role}' cannot access {division} sales dashboard")


def assert_can_export(principal: AuthPrincipal, export_kind: str) -> None:
    if export_kind == "payroll":
        if principal.role not in ("FOUNDER", "HR"):
            raise HTTPException(status_code=403, detail="Payroll export restricted to HR and Founder")
        return
    if export_kind == "division":
        if principal.role in ("FOUNDER", "FINANCE", "SALES_HEAD"):
            return
        raise HTTPException(status_code=403, detail=f"Role '{principal.role}' is prohibited from unrestricted export")
    if principal.role in ("EXECUTIVE", "IT", "AI", "HR"):
        raise HTTPException(status_code=403, detail=f"Role '{principal.role}' is prohibited from unrestricted exports")


def sanitize_pii_for_role(record: dict[str, Any], role: str) -> dict[str, Any]:
    """Minimal contact access for Marketing; zero raw production PII for IT/AI."""
    out = dict(record)
    if role == "MARKETING":
        for k in ("primary_phone_e164", "phone", "phone_e164", "customer_phone"):
            if k in out:
                out[k] = mask_phone(out[k])
        for k in ("primary_email", "email", "customer_email"):
            if k in out:
                out[k] = mask_email(out[k])
        for k in ("customer_name", "full_name"):
            if k in out and out[k]:
                out[k] = str(out[k])[:1] + "***"
    elif role in ("IT", "AI"):
        for k in ("primary_phone_e164", "phone", "phone_e164", "primary_email", "email", "customer_name", "full_name"):
            if k in out:
                out[k] = "[REDACTED]"
    return out
