import { config, ROLES } from '../config.js';
import { conflict, forbidden, notFound, unauthorized, unprocessable } from '../errors.js';
import { recordAudit } from '../db/common.js';
import { createAccessToken, generateTempPassword, hashPassword, validatePasswordStrength, verifyPassword } from '../auth.js';
import { newUuid, normalizeEmail, nowIso, safePhone } from '../utils.js';

const USER_ADMINS = ['FOUNDER', 'HR', 'IT'];
const SAFE_COLUMNS = `u.id, u.email, u.full_name, u.phone, u.role, u.active, u.shift_code, u.skills_json, u.manager_id, u.must_change_password,
  u.last_login_at_utc, u.created_at_utc, d.code AS department_code, d.name AS department_name, m.full_name AS manager_name`;

function shape(u) {
  if (!u) return u;
  let skills = [];
  try { skills = JSON.parse(u.skills_json || '[]'); } catch { /* ignore */ }
  const { skills_json: _s, ...rest } = u;
  return { ...rest, skills, active: Number(u.active), must_change_password: Number(u.must_change_password) };
}

export async function listUsers(db) {
  const rows = await db.all(`SELECT ${SAFE_COLUMNS} FROM users u JOIN departments d ON d.id = u.department_id LEFT JOIN users m ON m.id = u.manager_id ORDER BY u.active DESC, d.code, u.role, u.full_name`);
  return rows.map(shape);
}

async function deptId(t, code) {
  const d = await t.get('SELECT id FROM departments WHERE code = ?', [code]);
  if (!d) throw unprocessable(`Unknown department '${code}'`);
  return d.id;
}

function assertAdmin(actor, targetRole) {
  if (!USER_ADMINS.includes(actor.role)) throw forbidden('Only Founder, HR or IT can manage user accounts');
  if (targetRole === 'FOUNDER' && actor.role !== 'FOUNDER') throw forbidden('Only a Founder can create or modify Founder accounts');
}

export async function createUser(t, { email, fullName, phone, departmentCode, role, skills = [], managerId = null, password = null, actor }) {
  if (!ROLES.includes(role)) throw unprocessable(`Unknown role '${role}'`);
  if (actor) assertAdmin(actor, role);
  let normEmail;
  try { normEmail = normalizeEmail(email); } catch (e) { throw unprocessable(e.message); }
  if (!normEmail) throw unprocessable('Email is required');
  if (await t.get('SELECT id FROM users WHERE email = ?', [normEmail])) throw conflict('A user with this email already exists');
  if (['SALES_HEAD', 'EXECUTIVE'].includes(role) && !['ONLINE', 'ASSISTED', 'B2B', 'GROUPS_MICE_TRIBE'].includes(departmentCode)) {
    throw unprocessable('Sales Heads and Executives must belong to a revenue division (ONLINE, ASSISTED, B2B, GROUPS_MICE_TRIBE)');
  }
  let temp = null;
  if (password) {
    const err = validatePasswordStrength(password);
    if (err) throw unprocessable(err);
  } else {
    temp = generateTempPassword();
  }
  const id = newUuid();
  const now = nowIso();
  await t.insert('users', {
    id, email: normEmail, full_name: String(fullName).trim(), phone: safePhone(phone), department_id: await deptId(t, departmentCode), manager_id: managerId || null,
    role, active: 1, shift_code: 'IST_DAY', skills_json: JSON.stringify(skills || []), password_hash: hashPassword(password || temp),
    must_change_password: 1, mfa_enabled: 0, created_at_utc: now,
  });
  await recordAudit(t, { actorUserId: actor ? actor.userId : null, actorRole: actor ? actor.role : 'SYSTEM', action: 'USER_CREATED', entityType: 'user', entityId: id, after: { email: normEmail, role, department_code: departmentCode } });
  const user = shape(await t.get(`SELECT ${SAFE_COLUMNS} FROM users u JOIN departments d ON d.id = u.department_id LEFT JOIN users m ON m.id = u.manager_id WHERE u.id = ?`, [id]));
  return { user, temporary_password: temp };
}

export async function updateUser(t, { userId, changes, actor }) {
  const u = await t.get('SELECT u.*, d.code AS department_code FROM users u JOIN departments d ON d.id = u.department_id WHERE u.id = ?', [userId]);
  if (!u) throw notFound('User not found');
  assertAdmin(actor, u.role);
  if (changes.role) assertAdmin(actor, changes.role);
  if (changes.role && !ROLES.includes(changes.role)) throw unprocessable(`Unknown role '${changes.role}'`);
  if (userId === actor.userId && (changes.active === false || (changes.role && changes.role !== u.role))) throw conflict('You cannot deactivate yourself or change your own role');
  if (u.role === 'FOUNDER' && (changes.active === false || (changes.role && changes.role !== 'FOUNDER'))) {
    const founders = Number(await t.scalar("SELECT COUNT(1) AS n FROM users WHERE role = 'FOUNDER' AND active = 1"));
    if (founders <= 1) throw conflict('Cannot remove the last active Founder');
  }
  const sets = []; const vals = []; const after = {};
  if (changes.full_name !== undefined) { sets.push('full_name = ?'); vals.push(String(changes.full_name).trim()); after.full_name = changes.full_name; }
  if (changes.phone !== undefined) { sets.push('phone = ?'); vals.push(safePhone(changes.phone)); after.phone = '(changed)'; }
  if (changes.role !== undefined) { sets.push('role = ?'); vals.push(changes.role); after.role = changes.role; }
  if (changes.department_code !== undefined) { sets.push('department_id = ?'); vals.push(await deptId(t, changes.department_code)); after.department_code = changes.department_code; }
  if (changes.active !== undefined) { sets.push('active = ?'); vals.push(changes.active ? 1 : 0); after.active = Boolean(changes.active); }
  if (changes.skills !== undefined) { sets.push('skills_json = ?'); vals.push(JSON.stringify(changes.skills || [])); after.skills = changes.skills; }
  if (changes.manager_id !== undefined) { sets.push('manager_id = ?'); vals.push(changes.manager_id || null); after.manager_id = changes.manager_id; }
  if (sets.length) await t.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, [...vals, userId]);
  await recordAudit(t, { actorUserId: actor.userId, actorRole: actor.role, action: 'USER_UPDATED', entityType: 'user', entityId: userId, before: { role: u.role, department_code: u.department_code, active: Number(u.active) }, after });
  return shape(await t.get(`SELECT ${SAFE_COLUMNS} FROM users u JOIN departments d ON d.id = u.department_id LEFT JOIN users m ON m.id = u.manager_id WHERE u.id = ?`, [userId]));
}

export async function resetPassword(t, { userId, actor }) {
  const u = await t.get('SELECT id, role FROM users WHERE id = ?', [userId]);
  if (!u) throw notFound('User not found');
  assertAdmin(actor, u.role);
  const temp = generateTempPassword();
  await t.run('UPDATE users SET password_hash = ?, must_change_password = 1, password_changed_at_utc = ? WHERE id = ?', [hashPassword(temp), nowIso(), userId]);
  await recordAudit(t, { actorUserId: actor.userId, actorRole: actor.role, action: 'USER_PASSWORD_RESET', entityType: 'user', entityId: userId });
  return { user_id: userId, temporary_password: temp };
}

export async function changeOwnPassword(t, { actor, currentPassword, newPassword }) {
  const u = await t.get('SELECT id, password_hash FROM users WHERE id = ?', [actor.userId]);
  if (!u || !verifyPassword(currentPassword, u.password_hash)) throw unauthorized('Current password is incorrect');
  const err = validatePasswordStrength(newPassword);
  if (err) throw unprocessable(err);
  if (currentPassword === newPassword) throw unprocessable('New password must be different from the current one');
  // Backdate one second so the token issued right after this change is still valid.
  const changedAt = new Date(Date.now() - 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  await t.run('UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at_utc = ? WHERE id = ?', [hashPassword(newPassword), changedAt, actor.userId]);
  await recordAudit(t, { actorUserId: actor.userId, actorRole: actor.role, action: 'USER_PASSWORD_CHANGED', entityType: 'user', entityId: actor.userId });
  return { status: 'password_changed', access_token: createAccessToken({ id: actor.userId }) };
}

export async function login(db, { email, password }) {
  const u = await db.get(
    `SELECT u.*, d.code AS department_code, d.name AS department_name FROM users u JOIN departments d ON d.id = u.department_id
     WHERE LOWER(u.email) = LOWER(?)`, [String(email || '').trim()]);
  if (!u || !Number(u.active) || !verifyPassword(String(password || ''), u.password_hash)) throw unauthorized('Invalid email or password');
  await db.run('UPDATE users SET last_login_at_utc = ? WHERE id = ?', [nowIso(), u.id]);
  return {
    access_token: createAccessToken(u), token_type: 'bearer',
    user: {
      id: u.id, email: u.email, full_name: u.full_name, role: u.role, department_code: u.department_code, department_name: u.department_name,
      must_change_password: Boolean(Number(u.must_change_password)),
    },
  };
}

/** First run only: create the Founder from MIS_BOOTSTRAP_ADMIN_* env vars when there are no users. */
export async function bootstrapAdmin(db, log = console.log) {
  const count = Number(await db.scalar('SELECT COUNT(1) AS n FROM users'));
  if (count > 0) return null;
  const { email, name, password } = config.bootstrapAdmin;
  if (!email) {
    log('No users exist yet. Set MIS_BOOTSTRAP_ADMIN_EMAIL (+ optional MIS_BOOTSTRAP_ADMIN_PASSWORD) or run "npm run create-user" to create the first Founder.');
    return null;
  }
  const res = await db.tx((t) => createUser(t, { email, fullName: name, departmentCode: 'ONLINE', role: 'FOUNDER', password: password || null, actor: null }));
  if (res.temporary_password) log(`Created first Founder account ${email}. Temporary password (shown once): ${res.temporary_password}`);
  else log(`Created first Founder account ${email} using MIS_BOOTSTRAP_ADMIN_PASSWORD (must be changed on first login).`);
  return res;
}
