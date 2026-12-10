// Builds a clean deploy folder (no local data, tests, legacy code or secrets): ./deploy-build
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'deploy-build');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
for (const item of ['src', 'public', 'scripts', 'integrations', 'docs', 'package.json', 'package-lock.json', 'README.md', '.env.example']) {
  const from = path.join(root, item);
  if (fs.existsSync(from)) fs.cpSync(from, path.join(out, item), { recursive: true });
}
fs.rmSync(path.join(out, 'scripts', 'build-deploy.js'), { force: true });
console.log(`Deploy folder ready: ${out}`);
