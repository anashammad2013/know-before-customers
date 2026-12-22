// Runs the real processes with the real telemetry bootstrap and reads what they export.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

type Attribute = { key: string; value: { stringValue?: string } };
type ExportedSpan = { service: string; name: string; traceId: string; spanId: string; parentSpanId?: string };

const root = path.resolve(import.meta.dirname, '..');
const children: ChildProcess[] = [];
let receiver: Server | undefined;

afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  await new Promise((resolve) => (receiver ? receiver.close(resolve) : resolve(undefined)));
  receiver = undefined;
});

async function startReceiver() {
  const spans: ExportedSpan[] = [];
  const resourceKeys = new Set<string>();
  receiver = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    for (const { resource, scopeSpans } of JSON.parse(body).resourceSpans) {
      const attributes: Attribute[] = resource.attributes;
      for (const { key } of attributes) resourceKeys.add(key);
      const service = attributes.find(({ key }) => key === 'service.name')?.value.stringValue ?? '';
      for (const scope of scopeSpans) for (const span of scope.spans) spans.push({ ...span, service });
    }
    response.setHeader('content-type', 'application/json').end('{}');
  });
  await new Promise<void>((resolve) => receiver?.listen(0, '127.0.0.1', resolve));
  return { spans, resourceKeys, url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}` };
}

function startService(name: 'api' | 'payments', env: Record<string, string>): Promise<string> {
  const child = spawn(process.execPath, ['--import', '@shop/telemetry/register', `apps/${name}/src/server.ts`], {
    cwd: root,
    env: { ...process.env, OTEL_SERVICE_NAME: name, OTEL_BSP_SCHEDULE_DELAY: '100', ...env },
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    let output = '';
    const onData = (chunk: Buffer) => {
      output += chunk;
      const url = /listening on (http:\S+)/.exec(output)?.[1];
      if (url) resolve(url);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => reject(new Error(`${name} exited with ${code}: ${output}`)));
  });
}

async function startShop(otlpUrl: string) {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: otlpUrl, PAYMENTS_API_KEY: 'test-key' };
  const paymentsUrl = await startService('payments', { ...env, PAYMENTS_PORT: '0' });
  return startService('api', { ...env, API_PORT: '0', DB_PATH: ':memory:', PAYMENTS_URL: paymentsUrl });
}

const buy = (apiUrl: string, headers: Record<string, string> = {}) =>
  fetch(`${apiUrl}/api/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ items: [{ product_id: 'p1', quantity: 1 }], payment_token: 'tok_ok' }),
  });

it('continues the browser trace through api, the database and payments, even when it arrives unsampled', async () => {
  const { spans, resourceKeys, url } = await startReceiver();
  const apiUrl = await startShop(url);
  const traceId = randomBytes(16).toString('hex');
  const browserSpanId = randomBytes(8).toString('hex');

  const response = await buy(apiUrl, { traceparent: `00-${traceId}-${browserSpanId}-00` });
  expect(response.status).toBe(201);

  const inTrace = () => spans.filter((span) => span.traceId === traceId);
  await expect.poll(() => new Set(inTrace().map((span) => span.service)), { timeout: 5000 }).toEqual(new Set(['api', 'payments']));
  await expect.poll(() => inTrace().map((span) => span.name), { timeout: 5000 }).toContain('INSERT orders');

  // Every span must lead back to the browser span, otherwise the trace is broken somewhere.
  const byId = new Map(inTrace().map((span) => [span.spanId, span]));
  for (const span of inTrace()) {
    let current: ExportedSpan | undefined = span;
    while (current && current.parentSpanId !== browserSpanId) current = byId.get(current.parentSpanId ?? '');
    expect(current, `${span.service} "${span.name}" is not connected to the browser span`).toBeDefined();
  }

  expect([...resourceKeys].filter((key) => key.startsWith('process.') || key.startsWith('host.'))).toEqual([]);
});

it('keeps selling when the telemetry backend is down', async () => {
  const apiUrl = await startShop('http://127.0.0.1:9'); // Nothing listens on the discard port.

  for (let i = 0; i < 5; i++) expect((await buy(apiUrl)).status).toBe(201);
});
