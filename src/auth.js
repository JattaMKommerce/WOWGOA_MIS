import crypto from 'node:crypto';
import { config } from './config.js';
import { HttpError, forbidden, unauthorized } from './errors.js';
import { maskEmail, maskPhone, parseUtc } from './utils.js';

// ---------------------------------------------------------------------------
// Passwords (scrypt) — never stored or logged in plain text
// ---------------------------------------------------------------------------
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const dk = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString('hex');
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt}$${dk}`;
}

export function verifyPassword(password, stored) {
  try {
    const [alg, N, r, p, salt, expected] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const dk = crypto.scryptSync(password, salt, expected.length / 2, { N: Number(N), r: Number(r), p: Number(p) });
    return crypto.timingSafeEqual(dk, Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

export function validatePasswordStrength(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Password must be at least 10 characters';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'Password must contain letters and numbers';
  return null;
}

/** Readable temporary password, e.g. "Wg-7kq4-m2xz-9tp3". */
export function generateTempPassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const pick = (n) => Array.from(crypto.randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
  return `Wg-${pick(4)}-${pick(4)}-${pick(4)}`;
}

// ---------------------------------------------------------------------------
// JWT (HS256)
// ---------------------------------------------------------------------------
const b64u = (buf) => Buffer.from(buf).toString('base64url');

export function createAccessToken(user) {
  if (!config.jwtSecret || config.jwtSecret.length < 32) throw new Error('MIS_JWT_SECRET must be set to at least 32 characters');
  const now = Math.floor(Date.now() / 1000);
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64u(JSON.stringify({ sub: user.id, iat: now, exp: now + config.jwtExpMinutes * 60 }));
  const sig = crypto.createHmac('sha256', config.jwtSecret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function verifyAccessToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw unauthorized('Invalid token');
  const [header, payload, sig] = parts;
  const expected = crypto.createHmac('sha256', config.jwtSecret).update(`${header}.${payload}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw unauthorized('Invalid token signature');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (!claims.exp || claims.exp < Math.floor(Date.now() / 1000)) throw unauthorized('Session expired; please sign in again');
  return claims;
}

// ---------------------------------------------------------------------------
// Rate limiting (in-memory sliding window per key)
// ---------------------------------------------------------------------------
export class RateLimiter {
  constructor(max, windowMs = 60000) { this.max = max; this.windowMs = windowMs; this.hits = new Map(); }
  check(key) {
    const now = Date.now();
    const arr = (this.hits.get(key) || []).filter((t) => t > now - this.windowMs);
    if (arr.length >= this.max) throw new HttpError(429, 'Rate limit exceeded; retry shortly');
    arr.push(now);
    this.hits.set(key, arr);
    if (this.hits.size > 10000) this.hits.clear();
  }
}

/** Load the live principal for a token (role/active changes take effect immediately). */
export async function principalFromToken(db, token) {
  const claims = verifyAccessToken(token);
  const u = await db.get(
    `SELECT u.id, u.email, u.full_name, u.role, u.active, u.must_change_password, u.password_changed_at_utc,
            u.department_id, d.code AS department_code, d.name AS department_name
     FROM users u JOIN departments d ON d.id = u.department_id WHERE u.id = ?`,
    [claims.sub],
  );
  if (!u || !Number(u.active)) throw unauthorized('Account disabled or not found');
  const changed = parseUtc(u.password_changed_at_utc);
  if (changed && claims.iat < Math.floor(changed.getTime() / 1000)) throw unauthorized('Password changed; please sign in again');
  return {
    userId: u.id, email: u.email, fullName: u.full_name, role: u.role, departmentCode: u.department_code,
    departmentName: u.department_name, departmentId: u.department_id, mustChangePassword: Boolean(Number(u.must_change_password)),
  };
}

export function requireRoles(principal, ...roles) {
  if (!roles.includes(principal.role)) throw forbidden(`Role '${principal.role}' does not have permission for this operation`);
}

// ---------------------------------------------------------------------------
// Server-side row scoping (spec section 08)
// ---------------------------------------------------------------------------
export function scopeOpportunities(p, a = 'o') {
  switch (p.role) {
    case 'FOUNDER': case 'FINANCE': case 'MARKETING': return { sql: '1=1', params: [] };
    case 'SALES_HEAD': return { sql: `${a}.department_code = ?`, params: [p.departmentCode] };
    case 'EXECUTIVE': return { sql: `${a}.department_code = ? AND ${a}.owner_user_id = ?`, params: [p.departmentCode, p.userId] };
    case 'OPERATIONS': return { sql: `EXISTS (SELECT 1 FROM bookings sb WHERE sb.opportunity_id = ${a}.id AND sb.fulfilment_status IN ('confirmed','fulfilled'))`, params: [] };
    case 'HR': throw forbidden('HR cannot browse CRM opportunities');
    default: throw forbidden(`Role '${p.role}' cannot query production customer opportunities`);
  }
}

export function scopeBookings(p, a = 'b') {
  switch (p.role) {
    case 'FOUNDER': case 'FINANCE': case 'MARKETING': return { sql: '1=1', params: [] };
    case 'SALES_HEAD': return { sql: `${a}.department_code = ?`, params: [p.departmentCode] };
    case 'EXECUTIVE': return {
      sql: `EXISTS (SELECT 1 FROM attribution sa WHERE sa.booking_id = ${a}.id AND sa.department_code = ? AND sa.primary_owner_user_id = ?)`,
      params: [p.departmentCode, p.userId],
    };
    case 'OPERATIONS': return { sql: `${a}.fulfilment_status IN ('confirmed','fulfilled')`, params: [] };
    default: throw forbidden(`Role '${p.role}' cannot access booking ledger records`);
  }
}

export function assertDivisionAccess(p, division) {
  if (division === 'ALL') {
    if (!['FOUNDER', 'FINANCE', 'MARKETING'].includes(p.role)) throw forbidden('Consolidated ALL-division view restricted to Founder/Finance/Marketing');
    return;
  }
  if (['FOUNDER', 'FINANCE', 'MARKETING', 'OPERATIONS'].includes(p.role)) return;
  if (['SALES_HEAD', 'EXECUTIVE'].includes(p.role)) {
    if (p.departmentCode !== division) throw forbidden(`Cross-division access denied: user belongs to ${p.departmentCode}, requested ${division}`);
    return;
  }
  throw forbidden(`Role '${p.role}' cannot access ${division} sales dashboard`);
}

export function assertCanExport(p, kind) {
  if (kind === 'payroll') {
    if (!['FOUNDER', 'HR'].includes(p.role)) throw forbidden('Payroll export restricted to HR and Founder');
    return;
  }
  if (kind === 'division') {
    if (!['FOUNDER', 'FINANCE', 'SALES_HEAD'].includes(p.role)) throw forbidden(`Role '${p.role}' is prohibited from unrestricted export`);
    return;
  }
  if (['EXECUTIVE', 'IT', 'AI', 'HR'].includes(p.role)) throw forbidden(`Role '${p.role}' is prohibited from unrestricted exports`);
}

/** Minimal contact access for Marketing; zero raw PII for IT/AI. */
export function sanitizePii(record, role) {
  const out = { ...record };
  if (role === 'MARKETING') {
    for (const k of ['primary_phone_e164', 'phone', 'phone_e164', 'customer_phone']) if (k in out) out[k] = maskPhone(out[k]);
    for (const k of ['primary_email', 'email', 'customer_email']) if (k in out) out[k] = maskEmail(out[k]);
    for (const k of ['customer_name', 'full_name']) if (k in out && out[k]) out[k] = `${String(out[k])[0]}***`;
  } else if (role === 'IT' || role === 'AI') {
    for (const k of ['primary_phone_e164', 'phone', 'phone_e164', 'primary_email', 'email', 'customer_name', 'full_name']) if (k in out) out[k] = '[REDACTED]';
  }
  return out;
}
