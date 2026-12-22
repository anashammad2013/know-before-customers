// Plants sensitive values at every entrance, runs them through the real Collector with its real config,
// and checks that none of them comes out on the side where Tempo, Loki and Prometheus would be.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { freePort, start, startReceiver, startShop, stopEverything, toolPath } from './helpers.ts';

const PLANTED = [
  'planted.person', // The local part of an email, in any encoding.
  'planted-query-secret',
  'planted-bearer',
  'planted-cookie',
  'planted-probe-key',
  'planted-agent',
  'planted-password',
  'planted-broken-json',
  'planted-crash-dump',
  'planted_card_token',
  'planted-browser-field',
  '4111 1111 1111 1111',
  '4111111111111111',
  '5555-5555-5555-4444',
  '3782 822463 10005',
];
// Its last two groups look like a card number with a dash in it.
const DIGITS_ONLY_ORDER = 'ord_3f2b8c1a-9d4e-4a6b-8123-123456789012';

const directory = mkdtempSync(path.join(tmpdir(), 'shop-privacy-'));
const logFile = (name: string) => path.join(directory, `${name}.log`);
const traceId = randomBytes(16).toString('hex');
const forgedTraceId = randomBytes(16).toString('hex');
let received: Array<{ path: string; body: string }> = [];
const sentTo = (signal: string) => received.filter((request) => request.path === `/v1/${signal}`).map((request) => request.body).join('\n');

beforeAll(async () => {
  const backend = await startReceiver();
  received = backend.received;
  const [servicesPort = 0, browserPort = 0, healthPort = 0] = await Promise.all([freePort(), freePort(), freePort()]);
  for (const name of ['api', 'payments']) writeFileSync(logFile(name), '');

  // Only addresses change. Every processor under test comes from the real file.
  const pipeline = { exporters: ['otlp_http/test'] };
  const overrides = path.join(directory, 'overrides.json');
  writeFileSync(
    overrides,
    JSON.stringify({
      extensions: {
        health_check: { endpoint: `127.0.0.1:${healthPort}` },
        'file_storage/offsets': { directory: path.join(directory, 'offsets') },
      },
      receivers: {
        'otlp/services': { protocols: { http: { endpoint: `127.0.0.1:${servicesPort}` } } },
        'otlp/browser': { protocols: { http: { endpoint: `127.0.0.1:${browserPort}` } } },
        'file_log/services': { include: [logFile('api'), logFile('payments')] },
      },
      exporters: { 'otlp_http/test': { endpoint: backend.url, encoding: 'json', compression: 'none' } },
      service: {
        pipelines: { 'traces/services': pipeline, 'traces/browser': pipeline, 'metrics/services': pipeline, 'logs/services': pipeline },
      },
    }),
  );
  const collector = start(toolPath('otelcol-contrib', 'otelcol-contrib.exe'), [
    '--config',
    'observability/collector/config.yaml',
    '--config',
    overrides,
  ]);
  await vi.waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${healthPort}`).catch(() => null);
      if (response?.status !== 200) throw new Error(`The Collector is not ready: ${collector.output.text}`);
    },
    { timeout: 20_000, interval: 200 },
  );

  const apiUrl = await startShop(`http://127.0.0.1:${servicesPort}`, {
    api: (text) => appendFileSync(logFile('api'), text),
    payments: (text) => appendFileSync(logFile('payments'), text),
  });

  // A user whose request carries personal data everywhere a request can.
  const query = new URLSearchParams({ email: 'planted.person@example.com', session: 'planted-query-secret' });
  const send = (body: string) =>
    fetch(`${apiUrl}/api/checkout?${query}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer planted-bearer',
        cookie: 'sid=planted-cookie',
        'x-probe-key': 'planted-probe-key',
        'user-agent': 'planted-agent',
        traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01`,
      },
      body,
    });
  const items = [{ product_id: 'p1', quantity: 1 }];
  expect((await send(JSON.stringify({ items, payment_token: 'tok_planted_card_token' }))).status).toBe(402);
  expect((await send(JSON.stringify({ items, payment_token: 'tok_ok', email: 'planted.person@example.com' }))).status).toBe(400);
  expect((await send('planted-broken-json')).status).toBe(400); // Parser errors like to quote their input.

  // Someone forging browser telemetry, with a stolen service name.
  const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const forged = {
    resourceSpans: [
      {
        resource: { attributes: [attribute('service.name', 'payments'), attribute('user.name', 'planted-browser-field')] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: forgedTraceId,
                spanId: randomBytes(8).toString('hex'),
                name: 'forged',
                kind: 3,
                startTimeUnixNano: `${Date.now()}000000`,
                endTimeUnixNano: `${Date.now()}000000`,
                attributes: [attribute('url.path', '/users/planted.person@example.com'), attribute('note', 'planted-browser-field')],
              },
            ],
          },
        ],
      },
    ],
  };
  const browserResponse = await fetch(`http://127.0.0.1:${browserPort}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(forged),
  });
  expect(browserResponse.status).toBe(200);

  // A developer who went around the logger, and a crash dump.
  const careless = {
    level: 'info',
    time: new Date().toISOString(),
    service: 'api',
    event: 'careless_line',
    error_code: 'card 4111 1111 1111 1111 of planted.person@example.com',
    route: 'Bearer planted-bearer',
    outcome: '5555-5555-5555-4444',
    error_type: '3782 822463 10005',
    order_id: DIGITS_ONLY_ORDER,
    password: 'planted-password',
  };
  appendFileSync(logFile('api'), `${JSON.stringify(careless)}\nError: planted-crash-dump 4111111111111111\n    at somewhere\n`);

  // Wait for proof that each signal arrived. Otherwise finding nothing would prove nothing.
  await vi.waitFor(
    () => {
      expect(sentTo('logs')).toContain('careless_line');
      expect(sentTo('logs')).toContain('charge_completed');
      expect(sentTo('traces')).toContain(forgedTraceId);
      expect(sentTo('traces')).toContain('POST /charges');
      expect(sentTo('metrics')).toContain('"declined"');
    },
    { timeout: 20_000, interval: 200 },
  );
}, 60_000);

afterAll(async () => {
  await stopEverything();
  rmSync(directory, { recursive: true, force: true });
});

it.each(PLANTED)('never stores %s', (value) => {
  const leaks = received.flatMap(({ path: signal, body }) => {
    const at = body.indexOf(value);
    return at === -1 ? [] : [`${signal}: …${body.slice(Math.max(0, at - 160), at + value.length)}`];
  });
  expect(leaks).toEqual([]);
});

it('drops addresses, user agents and query strings from traces', () => {
  const traces = sentTo('traces');
  for (const key of ['url.query', 'client.address', 'network.peer.address', 'user_agent.original']) expect(traces).not.toContain(`"${key}"`);
});

it('labels forged browser telemetry as web', () => {
  const resources = received
    .filter((request) => request.path === '/v1/traces')
    .flatMap((request) => JSON.parse(request.body).resourceSpans)
    .filter((resourceSpan) => JSON.stringify(resourceSpan.scopeSpans).includes(forgedTraceId))
    .map((resourceSpan) => resourceSpan.resource.attributes);

  expect(resources).toEqual([[{ key: 'service.name', value: { stringValue: 'web' } }]]);
});

it('keeps what connects a log line to its trace and its order', () => {
  const records = received
    .filter((request) => request.path === '/v1/logs')
    .flatMap((request) => JSON.parse(request.body).resourceLogs)
    .flatMap((resourceLog) => resourceLog.scopeLogs.flatMap((scope: { logRecords: object[] }) => scope.logRecords));
  const declined = records.find((record) => record.body.stringValue === 'journey_completed' && record.traceId === traceId && JSON.stringify(record).includes('declined'));

  expect(declined).toBeDefined();
  expect(declined.severityText).toBe('info');
  const keys = declined.attributes.map((attribute: { key: string }) => attribute.key);
  expect(keys).toEqual(expect.arrayContaining(['order_id', 'journey', 'outcome', 'route', 'http_status', 'duration_ms', 'error_code']));
});

it('does not mistake an order id for a card number', () => {
  expect(sentTo('logs')).toContain(DIGITS_ONLY_ORDER);
});

it('sends only our own metric, not the ones libraries create', () => {
  const names = received
    .filter((request) => request.path === '/v1/metrics')
    .flatMap((request) => JSON.parse(request.body).resourceMetrics)
    .flatMap((resource) => resource.scopeMetrics.flatMap((scope: { metrics: Array<{ name: string }> }) => scope.metrics.map((metric) => metric.name)));

  expect([...new Set(names)]).toEqual(['journey.duration']);
});
