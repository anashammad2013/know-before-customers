import { setTimeout as sleep } from 'node:timers/promises';
import { metrics } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader, type DataPoint, type Histogram } from '@opentelemetry/sdk-metrics';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApiApp } from '../apps/api/src/app.ts';
import { openShopDb, type ShopDb } from '../apps/api/src/db.ts';
import { buildPaymentsApp, type FaultMode } from '../apps/payments/src/app.ts';
import { PROBE_KEY, silentLogger as logger } from './helpers.ts';

const API_KEY = 'test-key';
const cart = [{ product_id: 'p1', quantity: 1 }];

let exporter: InMemoryMetricExporter;
let provider: MeterProvider;
let db: ShopDb;
let payments: FastifyInstance;
let api: FastifyInstance;
let apiUrl: string;

beforeEach(async () => {
  exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  provider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })] });
  metrics.setGlobalMeterProvider(provider);

  db = openShopDb(':memory:');
  payments = buildPaymentsApp({ apiKey: API_KEY, faultInjectionEnabled: true, slowDelayMs: 1500, logger });
  const url = await payments.listen({ host: '127.0.0.1', port: 0 });
  api = buildApiApp({ db, payments: { url, apiKey: API_KEY, timeoutMs: 2000 }, logger, probeKey: PROBE_KEY });
  apiUrl = await api.listen({ host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
  await api.close();
  await payments.close();
  db.close();
  await provider.shutdown();
  metrics.disable();
});

const checkout = (payment_token: string, signal?: AbortSignal, headers?: Record<string, string>) =>
  fetch(`${apiUrl}/api/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ items: cart, payment_token }),
    signal,
  });
const setFault = (mode: FaultMode) =>
  payments.inject({ method: 'PUT', url: '/__faults', headers: { 'x-api-key': API_KEY }, payload: { mode } });

async function recorded() {
  exporter.reset();
  await provider.forceFlush();
  const points = exporter.getMetrics().flatMap((batch) => batch.scopeMetrics.flatMap((scope) => scope.metrics.flatMap((metric) => metric.dataPoints as DataPoint<Histogram>[])));
  return points.map(({ attributes, value }) => ({ ...attributes, count: value.count }));
}

it('separates our failures from declined cards and bad requests', async () => {
  await (await fetch(`${apiUrl}/api/products`)).text();
  await (await checkout('tok_ok')).text();
  await (await checkout('tok_declined')).text();
  await (await checkout('not a token')).text();
  await setFault('error');
  await (await checkout('tok_ok')).text();

  await expect.poll(recorded).toHaveLength(5);
  expect(await recorded()).toEqual(
    expect.arrayContaining([
      { journey: 'browse_catalog', outcome: 'success', synthetic: false, count: 1 },
      { journey: 'checkout', outcome: 'success', synthetic: false, count: 1 },
      { journey: 'checkout', outcome: 'declined', synthetic: false, count: 1 },
      { journey: 'checkout', outcome: 'rejected', synthetic: false, count: 1 },
      { journey: 'checkout', outcome: 'failed', synthetic: false, count: 1 },
    ]),
  );
});

it('counts a user who gave up after a long wait as a failure', async () => {
  await setFault('slow');
  await expect(checkout('tok_ok', AbortSignal.timeout(1150))).rejects.toThrow();

  await expect.poll(recorded).toEqual([{ journey: 'checkout', outcome: 'failed', synthetic: false, count: 1 }]);
  await sleep(600); // Payments answers now. The verdict must not change or be counted twice.
  expect(await recorded()).toEqual([{ journey: 'checkout', outcome: 'failed', synthetic: false, count: 1 }]);
});

it('ignores a user who left before we were slow', async () => {
  await setFault('slow');
  await expect(checkout('tok_ok', AbortSignal.timeout(200))).rejects.toThrow();

  await sleep(1600);
  expect(await recorded()).toEqual([]);
});

it('sets the probe apart from real users, but only with the right key', async () => {
  const orders: Record<string, string> = {};
  for (const key of [PROBE_KEY, 'a guess']) {
    const response = await checkout('tok_ok', undefined, { 'x-probe-key': key });
    orders[key] = ((await response.json()) as { order_id: string }).order_id;
  }

  expect(db.getOrder(orders[PROBE_KEY] ?? '')?.synthetic).toBe(1);
  expect(db.getOrder(orders['a guess'] ?? '')?.synthetic).toBe(0);
  await expect.poll(recorded).toHaveLength(2);
  expect(await recorded()).toEqual(
    expect.arrayContaining([
      { journey: 'checkout', outcome: 'success', synthetic: true, count: 1 },
      { journey: 'checkout', outcome: 'success', synthetic: false, count: 1 },
    ]),
  );
});

it('answers unknown and malformed urls without recording a journey', async () => {
  expect((await fetch(`${apiUrl}/nope`)).status).toBe(404);
  const malformed = await fetch(`${apiUrl}/%E0%A4%A`);
  expect(malformed.status).toBeGreaterThanOrEqual(400);
  expect(malformed.status).toBeLessThan(500);
  expect(await recorded()).toEqual([]);
});
