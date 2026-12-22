import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createLogger } from '@shop/telemetry/logger';
import { buildApiApp } from './app.ts';
import { openShopDb } from './db.ts';

const { API_PORT, DB_PATH, PAYMENTS_API_KEY, PAYMENTS_TIMEOUT_MS, PAYMENTS_URL, PROBE_KEY } = process.env;
if (!PAYMENTS_API_KEY) throw new Error('PAYMENTS_API_KEY is required, run `npm run setup`');
if (!PROBE_KEY) throw new Error('PROBE_KEY is required, run `npm run setup`');

const dbPath = DB_PATH ?? '.data/shop.db';
mkdirSync(path.dirname(dbPath), { recursive: true });

const app = buildApiApp({
  db: openShopDb(dbPath),
  logger: createLogger('api'),
  probeKey: PROBE_KEY,
  payments: {
    url: PAYMENTS_URL ?? 'http://127.0.0.1:4001',
    apiKey: PAYMENTS_API_KEY,
    timeoutMs: Number(PAYMENTS_TIMEOUT_MS ?? 3000),
  },
});
console.log(`api listening on ${await app.listen({ host: '127.0.0.1', port: Number(API_PORT ?? 4000) })}`);
