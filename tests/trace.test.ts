// Runs the real processes with the real telemetry bootstrap and reads what they export.
import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { startReceiver, startShop, stopEverything, type ExportedSpan } from './helpers.ts';

afterEach(stopEverything);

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
