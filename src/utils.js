import crypto from 'node:crypto';

export const IST_OFFSET_MIN = 330;
const DAY_MS = 86400000;

export const newUuid = () => crypto.randomUUID();
export const utcNow = () => new Date();

/** ISO-8601 UTC with second precision, e.g. 2026-12-01T10:28:12Z (sorts lexicographically). */
export function toUtcIso(d) {
  const dt = d instanceof Date ? d : parseUtc(d);
  return dt.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
export const nowIso = () => toUtcIso(new Date());

/** Parse ISO strings or 'YYYY-MM-DD HH:MM:SS' (treated as UTC). */
export function parseUtc(ts) {
  if (ts instanceof Date) return ts;
  if (ts === null || ts === undefined || ts === '') return null;
  let s = String(ts).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00Z';
  else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(' ', 'T') + 'Z';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Date shifted so getUTC* accessors return IST wall-clock values. */
const istShift = (d) => new Date(d.getTime() + IST_OFFSET_MIN * 60000);
const pad = (n, w = 2) => String(n).padStart(w, '0');

export function istDateStr(d) {
  const s = istShift(d instanceof Date ? d : parseUtc(d));
  return `${s.getUTCFullYear()}-${pad(s.getUTCMonth() + 1)}-${pad(s.getUTCDate())}`;
}
export function istPeriod(d) {
  return istDateStr(d).slice(0, 7);
}
/** UTC instant of 00:00 IST on the given IST calendar date. */
export function istDayStartUtc(dateStr) {
  const [y, m, dd] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd) - IST_OFFSET_MIN * 60000);
}
export function addDaysToDateStr(dateStr, days) {
  const [y, m, dd] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, dd) + days * DAY_MS);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
/** [startIso, endIsoExclusive) UTC bounds covering IST dates start..end inclusive. */
export function istRangeToUtcBounds(startDate, endDate) {
  return [toUtcIso(istDayStartUtc(startDate)), toUtcIso(istDayStartUtc(addDaysToDateStr(endDate, 1)))];
}
/** UTC bounds of an IST accounting period 'YYYY-MM'. */
export function periodUtcBounds(period) {
  const [y, m] = period.split('-').map(Number);
  const start = `${y}-${pad(m)}-01`;
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${pad(m + 1)}-01`;
  return [toUtcIso(istDayStartUtc(start)), toUtcIso(istDayStartUtc(next))];
}
export function periodDateBounds(period) {
  const [y, m] = period.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${pad(m + 1)}-01`;
  return [`${y}-${pad(m)}-01`, addDaysToDateStr(next, -1)];
}

export function normalizeEmail(email) {
  if (!email) return null;
  const cleaned = String(email).trim().toLowerCase();
  if (!cleaned) return null;
  if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(cleaned)) throw new Error(`Invalid email address: ${email}`);
  return cleaned;
}

export function normalizePhoneE164(phone, defaultCc = '+91') {
  if (!phone) return null;
  let raw = String(phone).trim().replace(/[\s\-().]/g, '');
  if (!raw) return null;
  if (raw.startsWith('00')) raw = '+' + raw.slice(2);
  if (raw.startsWith('+')) {
    const digits = raw.slice(1);
    if (!/^\d{8,15}$/.test(digits)) throw new Error(`Invalid E.164 phone number: ${phone}`);
    return '+' + digits;
  }
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid phone number: ${phone}`);
  if (raw.length === 10) return `${defaultCc}${raw}`;
  if (raw.length === 11 && raw.startsWith('0')) return `${defaultCc}${raw.slice(1)}`;
  if (raw.length === 12 && raw.startsWith('91')) return `+${raw}`;
  if (raw.length >= 8 && raw.length <= 15) return `+${raw}`;
  throw new Error(`Cannot normalize phone to E.164: ${phone}`);
}

/** Lenient variants used for imported data: return null instead of throwing. */
export const safeEmail = (e) => { try { return normalizeEmail(e); } catch { return null; } };
export const safePhone = (p, cc) => { try { return normalizePhoneE164(p, cc); } catch { return null; } };

export const sha256Hex = (v) => crypto.createHash('sha256').update(String(v), 'utf8').digest('hex');
export const signHmacSha256 = (secret, buf) => crypto.createHmac('sha256', secret).update(buf).digest('hex');
export function verifyHmacSha256(secret, buf, signature) {
  if (!secret || !signature) return false;
  let provided = String(signature).trim();
  if (provided.startsWith('sha256=')) provided = provided.slice(7);
  const expected = signHmacSha256(secret, buf);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function maskPhone(p) {
  if (!p) return null;
  if (p.length <= 6) return '***';
  return `${p.slice(0, 4)}****${p.slice(-2)}`;
}
export function maskEmail(e) {
  if (!e || !e.includes('@')) return null;
  const [local, domain] = e.split('@');
  return `${local.length >= 2 ? local.slice(0, 2) : local.slice(0, 1)}***@${domain}`;
}

/** Rupees (number or string such as "₹12,500") -> integer paise. Returns 0 for unparseable. */
export function rupeesToPaise(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : 0;
  const m = String(v).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return m ? Math.round(Number(m[0]) * 100) : 0;
}

export const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));
export const round = (v, dp) => { const f = 10 ** dp; return Math.round((v + Number.EPSILON) * f) / f; };

// ---------------------------------------------------------------------------
// Working-hours SLA calendar (IST)
// ---------------------------------------------------------------------------
function parseHhmm(h) { const [hh, mm] = h.split(':').map(Number); return hh * 60 + mm; }

/** Staffed window [startMs, endMs) for the IST calendar day starting at dayStartUtcMs, or null. */
function dayWindow(dayStartUtcMs, cfg) {
  const s = istShift(new Date(dayStartUtcMs));
  const weekday = (s.getUTCDay() + 6) % 7; // Mon=0
  const dateStr = `${s.getUTCFullYear()}-${pad(s.getUTCMonth() + 1)}-${pad(s.getUTCDate())}`;
  if (!(cfg.work_days || []).includes(weekday) || (cfg.holidays || []).includes(dateStr)) return null;
  const startMin = parseHhmm(cfg.start_hhmm || '09:00');
  const endMin = cfg.end_hhmm === '23:59' ? 1440 : parseHhmm(cfg.end_hhmm || '21:00');
  if (endMin <= startMin) return null;
  return [dayStartUtcMs + startMin * 60000, dayStartUtcMs + endMin * 60000];
}
const istDayStartMs = (ms) => istDayStartUtc(istDateStr(new Date(ms))).getTime();

export function addStaffedMinutes(startUtc, minutes, cfg) {
  const start = startUtc instanceof Date ? startUtc : parseUtc(startUtc);
  if (minutes <= 0) return start;
  let remaining = minutes * 60000;
  let cursor = start.getTime();
  for (let i = 0; i < 60; i++) {
    const dayStart = istDayStartMs(cursor);
    const win = dayWindow(dayStart, cfg);
    if (win) {
      const eff = Math.max(cursor, win[0]);
      if (eff < win[1]) {
        const avail = win[1] - eff;
        if (remaining <= avail) return new Date(eff + remaining);
        remaining -= avail;
      }
    }
    cursor = dayStart + DAY_MS;
  }
  return new Date(start.getTime() + minutes * 60000);
}

export function elapsedStaffedMinutes(startUtc, endUtc, cfg) {
  const s = (startUtc instanceof Date ? startUtc : parseUtc(startUtc)).getTime();
  const e = (endUtc instanceof Date ? endUtc : parseUtc(endUtc)).getTime();
  if (e <= s) return 0;
  let total = 0;
  for (let day = istDayStartMs(s); day <= istDayStartMs(e); day += DAY_MS) {
    const win = dayWindow(day, cfg);
    if (!win) continue;
    const os = Math.max(s, win[0]);
    const oe = Math.min(e, win[1]);
    if (oe > os) total += oe - os;
  }
  return round(total / 60000, 2);
}

/**
 * Section 06 P3 payout multiplier:
 *  0 at <=60; 0.04 x (score-60) from 60..80; score/100 from 80..120; max 1.20
 */
export function computeP3Multiplier(score) {
  const capped = Math.min(Number(score), 120);
  if (capped <= 60) return 0;
  if (capped <= 80) return round(0.04 * (capped - 60), 6);
  return round(Math.min(capped / 100, 1.2), 6);
}
