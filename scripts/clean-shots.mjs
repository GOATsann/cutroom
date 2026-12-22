// Empties screenshots/ (review screenshots from the e2e tests). The folder itself stays.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'screenshots');
mkdirSync(dir, { recursive: true });
let n = 0;
for (const name of readdirSync(dir)) {
  rmSync(join(dir, name), { recursive: true, force: true });
  n += 1;
}
console.log(`Removed ${n} item(s) from ${dir}`);
