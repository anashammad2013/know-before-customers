// Creates .env from .env.example and fills the empty secrets with random values.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const target = path.join(root, '.env');

if (existsSync(target)) {
  console.log('.env already exists, leaving it unchanged');
} else {
  const example = readFileSync(path.join(root, '.env.example'), 'utf8');
  const filled = example.replace(/^([A-Z_]+_KEY)=$/gm, (_line, name: string) => `${name}=${randomBytes(32).toString('hex')}`);
  writeFileSync(target, filled);
  console.log('.env created with generated secrets');
}
