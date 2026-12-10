// Usage: npm run create-user -- --email you@wowgoa.in --name "Full Name" --role FOUNDER --dept ONLINE [--password "..."]
// Prints a one-time temporary password when --password is omitted. The user must change it on first login.
import { config } from '../src/config.js';
import { openDatabase, migrate } from '../src/db/index.js';
import { ensureReferenceData } from '../src/db/common.js';
import { createUser } from '../src/services/users.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
  return acc;
}, []));
if (!args.email || !args.name) {
  console.error('Usage: npm run create-user -- --email you@wowgoa.in --name "Full Name" [--role FOUNDER] [--dept ONLINE] [--password "..."]');
  process.exit(1);
}
const db = await openDatabase(config);
await migrate(db);
await ensureReferenceData(db);
try {
  const res = await db.tx((t) => createUser(t, {
    email: args.email, fullName: args.name, phone: args.phone, role: (args.role || 'FOUNDER').toUpperCase(),
    departmentCode: (args.dept || 'ONLINE').toUpperCase(), password: args.password || null, actor: null,
  }));
  console.log(`Created ${res.user.role} ${res.user.email} in ${res.user.department_code}.`);
  if (res.temporary_password) console.log(`Temporary password (shown once): ${res.temporary_password}`);
} catch (e) {
  console.error('Failed:', e.detail || e.message);
  process.exitCode = 1;
} finally {
  await db.close();
}
