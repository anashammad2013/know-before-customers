// Creates .env from .env.example, or adds the variables a later version introduced. Existing values never change.
// Empty secrets are filled with random values.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

const root = path.resolve(import.meta.dirname, '..');
const target = path.join(root, '.env');

const example = readFileSync(path.join(root, '.env.example'), 'utf8');
const filled = example.replace(/^([A-Z_]+_KEY)=$/gm, (_line, name: string) => `${name}=${randomBytes(32).toString('hex')}`);

if (!existsSync(target)) {
  writeFileSync(target, filled);
  console.log('.env created with generated secrets');
} else {
  const existing = parseEnv(readFileSync(target, 'utf8'));
  const missing = Object.entries(parseEnv(filled)).filter(([name]) => !(name in existing));
  if (missing.length > 0) appendFileSync(target, `\n${missing.map(([name, value]) => `${name}=${value}`).join('\n')}\n`);
  console.log(missing.length > 0 ? `.env: added ${missing.map(([name]) => name).join(', ')}` : '.env is already complete');
}
