import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { probeCheckout } from '../apps/probe/src/checkout.ts';
import type { LogFields } from '../packages/telemetry/src/logger.ts';
import { PROBE_KEY, start, startReceiver, stopEverything } from './helpers.ts';

let answer: RequestListener;
let shop: Server;
let shopUrl: string;

beforeEach(async () => {
  shop = createServer((request, response) => answer(request, response));
  await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
  shopUrl = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});

const closeShop = () =>
  new Promise((resolve) => {
    shop.close(resolve);
    shop.closeAllConnections();
  });

afterEach(async () => {
  await stopEverything();
  await closeShop();
});

const answerWith = (status: number): RequestListener => (_request, response) => void response.writeHead(status).end('{}');

async function probe() {
  const failures: Array<[string, LogFields | undefined]> = [];
  const logger = { info: () => {}, error: (event: string, fields?: LogFields) => void failures.push([event, fields]) };
  const worked = await probeCheckout({ apiUrl: shopUrl, probeKey: PROBE_KEY, timeoutMs: 300, logger });
  return { worked, failures };
}

it('succeeds only when the purchase went through', async () => {
  answer = answerWith(201);
  expect(await probe()).toEqual({ worked: true, failures: [] });

  // A 200 page from a proxy, or a declined card for a token that always works, means something is broken.
  for (const status of [200, 402, 502]) {
    answer = answerWith(status);
    expect(await probe()).toEqual({ worked: false, failures: [['probe_failed', { journey: 'checkout', http_status: status }]] });
  }
});

it('tells a shop that hangs from one that is down', async () => {
  answer = () => {};
  expect(await probe()).toEqual({ worked: false, failures: [['probe_failed', { journey: 'checkout', error_code: 'probe_timeout' }]] });

  await closeShop();
  expect(await probe()).toEqual({ worked: false, failures: [['probe_failed', { journey: 'checkout', error_code: 'api_unreachable' }]] });
});

it('keeps buying and reporting while the shop breaks and recovers', async () => {
  const receiver = await startReceiver();
  const seen: Array<{ key: unknown; traceparent: unknown }> = [];
  let status = 201;
  answer = (request, response) => {
    seen.push({ key: request.headers['x-probe-key'], traceparent: request.headers.traceparent });
    answerWith(status)(request, response);
  };
  const { output } = start(process.execPath, ['--import', '@shop/telemetry/register', 'apps/probe/src/probe.ts'], {
    OTEL_SERVICE_NAME: 'probe',
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url,
    OTEL_METRIC_EXPORT_INTERVAL: '200',
    PROBE_INTERVAL_MS: '100',
    PROBE_KEY,
    API_URL: shopUrl,
  });
  const reported = () => {
    const body = receiver.received.findLast((request) => request.path === '/v1/metrics')?.body;
    if (!body) return output.text;
    const [metric] = JSON.parse(body).resourceMetrics[0].scopeMetrics[0].metrics;
    const [point] = metric.gauge.dataPoints;
    return { name: metric.name, value: point.asDouble ?? Number(point.asInt) };
  };

  await expect.poll(reported, { timeout: 8000 }).toEqual({ name: 'probe.success', value: 1 });
  expect(seen[0]).toEqual({ key: PROBE_KEY, traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/) });
  status = 502;
  await expect.poll(reported).toEqual({ name: 'probe.success', value: 0 });
  status = 201;
  await expect.poll(reported).toEqual({ name: 'probe.success', value: 1 });
});
