import { setTimeout as sleep } from 'node:timers/promises';
import { metrics } from '@opentelemetry/api';
import { createLogger } from '@shop/telemetry/logger';
import { probeCheckout } from './checkout.ts';

const { API_URL, PROBE_INTERVAL_MS, PROBE_KEY } = process.env;
if (!PROBE_KEY) throw new Error('PROBE_KEY is required, run `npm run setup`');

const apiUrl = API_URL ?? 'http://127.0.0.1:4000';
const intervalMs = Number(PROBE_INTERVAL_MS ?? 60_000);
const options = { apiUrl, probeKey: PROBE_KEY, timeoutMs: 5000, logger: createLogger('probe') };

// Exported again every few seconds even between purchases, so a missing value means the probe itself is gone.
const success = metrics.getMeter('@shop/probe').createGauge('probe.success', {
  description: '1 if the last test purchase worked, otherwise 0',
});

console.log(`probe buying from ${apiUrl} every ${intervalMs} ms`);
while (true) {
  success.record((await probeCheckout(options)) ? 1 : 0, { journey: 'checkout' });
  await sleep(intervalMs);
}
