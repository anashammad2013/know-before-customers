import { createLogger } from '@shop/telemetry/logger';
import { buildPaymentsApp } from './app.ts';

const { PAYMENTS_API_KEY, PAYMENTS_PORT, FAULT_INJECTION_ENABLED } = process.env;
if (!PAYMENTS_API_KEY) throw new Error('PAYMENTS_API_KEY is required, run `npm run setup`');

const app = buildPaymentsApp({
  apiKey: PAYMENTS_API_KEY,
  faultInjectionEnabled: FAULT_INJECTION_ENABLED === 'true',
  logger: createLogger('payments'),
});
console.log(`payments listening on ${await app.listen({ host: '127.0.0.1', port: Number(PAYMENTS_PORT ?? 4001) })}`);
