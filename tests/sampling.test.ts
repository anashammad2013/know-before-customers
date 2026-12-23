// Sends known traffic through the real Collector with its real sampling rules and counts what comes out.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { startCollector, startReceiver, stopEverything, type ExportedSpan } from './helpers.ts';

type Request = {
  journey: 'checkout' | 'browse_catalog';
  ms: number;
  /** How long the browser says it took. */
  browserMs?: number;
  failedIn?: 'api' | 'payments' | 'web';
};
const SERVICES = ['web', 'api', 'payments'] as const;

const directory = mkdtempSync(path.join(tmpdir(), 'shop-sampling-'));
let stored: ExportedSpan[] = [];
let send: (service: string, spans: object[]) => Promise<void>;

/** The spans of one request, as each service would report them. */
function spansOf(traceId: string, { journey, ms, browserMs = ms, failedIn }: Request) {
  const startedAt = Date.now();
  return SERVICES.map((service) => ({
    service,
    span: {
      traceId,
      spanId: randomBytes(8).toString('hex'),
      name: `${service} span`,
      kind: 2,
      startTimeUnixNano: `${startedAt}000000`,
      endTimeUnixNano: `${startedAt + (service === 'web' ? browserMs : service === 'api' ? ms : ms / 2)}000000`,
      attributes: service === 'api' ? [{ key: 'app.journey', value: { stringValue: journey } }] : [],
      status: service === failedIn ? { code: 2 } : {},
    },
  }));
}

async function sendRequests(count: number, request: Request): Promise<string[]> {
  const traceIds = Array.from({ length: count }, () => randomBytes(16).toString('hex'));
  const spans = traceIds.flatMap((traceId) => spansOf(traceId, request));
  await Promise.all(
    SERVICES.map((service) => send(service, spans.filter((item) => item.service === service).map((item) => item.span))),
  );
  return traceIds;
}

const servicesIn = (traceId: string) => stored.filter((span) => span.traceId === traceId).map((span) => span.service).sort();
const COMPLETE = [...SERVICES].sort();

const REQUESTS = {
  'a failure in api': [40, { journey: 'checkout', ms: 50, failedIn: 'api' }],
  'an outage that fails thousands at once': [3000, { journey: 'checkout', ms: 50, failedIn: 'api' }],
  'a failure that only payments saw': [40, { journey: 'checkout', ms: 50, failedIn: 'payments' }],
  'a failure that only the browser saw': [40, { journey: 'checkout', ms: 50, failedIn: 'web' }],
  'a checkout slower than 1s': [40, { journey: 'checkout', ms: 1200 }],
  'a catalog slower than 0.5s': [40, { journey: 'browse_catalog', ms: 600 }],
  'a normal request': [2000, { journey: 'checkout', ms: 50 }],
  'a checkout within its limit': [1000, { journey: 'checkout', ms: 600 }],
  'a browser that claims an hour': [1000, { journey: 'checkout', ms: 50, browserMs: 3_600_000 }],
} satisfies Record<string, [number, Request]>;
const sent = new Map<string, string[]>();

beforeAll(async () => {
  const backend = await startReceiver();
  stored = backend.spans;
  // The policies are the real ones. Only the wait is shorter, because all spans are sent at once.
  const { servicesUrl, browserUrl } = await startCollector(directory, backend.url, { decision_wait: '3s' });
  send = async (service, spans) => {
    for (let from = 0; from < spans.length; from += 500) {
      const resource = { attributes: [{ key: 'service.name', value: { stringValue: service } }] };
      const response = await fetch(`${service === 'web' ? browserUrl : servicesUrl}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ spans: spans.slice(from, from + 500) }] }] }),
      });
      expect(response.status).toBe(200);
    }
  };

  await Promise.all(Object.entries(REQUESTS).map(async ([name, [count, request]]) => sent.set(name, await sendRequests(count, request as Request))));
  // Decisions are made in order, so once a failure sent last is stored, all the others were decided.
  // They are exported in parallel though, so wait until nothing new arrives.
  const [last = ''] = await sendRequests(1, { journey: 'checkout', ms: 50, failedIn: 'api' });
  await vi.waitFor(() => expect(servicesIn(last)).toEqual(COMPLETE), { timeout: 20_000, interval: 200 });
  for (let seen = 0; seen !== stored.length; await sleep(1500)) seen = stored.length;
}, 60_000);

afterAll(async () => {
  await stopEverything();
  rmSync(directory, { recursive: true, force: true });
});

it.each([
  'a failure in api',
  'an outage that fails thousands at once',
  'a failure that only payments saw',
  'a failure that only the browser saw',
  'a checkout slower than 1s',
  'a catalog slower than 0.5s',
])('keeps every trace of %s', (name) => {
  const incomplete = sent.get(name)?.filter((traceId) => servicesIn(traceId).join() !== COMPLETE.join());
  expect(incomplete).toEqual([]);
});

// Chance decides, so the limits are more than 4 standard deviations away from 10%.
it.each([
  ['a normal request', 0.07, 0.13],
  ['a checkout within its limit', 0.057, 0.143],
  ['a browser that claims an hour', 0.057, 0.143],
])('keeps about one in ten traces of %s', (name, least, most) => {
  const traceIds = sent.get(name) ?? [];
  const kept = traceIds.filter((traceId) => servicesIn(traceId).length > 0).length / traceIds.length;
  expect(kept).toBeGreaterThan(least);
  expect(kept).toBeLessThan(most);
});

it('never stores a part of a trace', () => {
  const ids = [...new Set(stored.map((span) => span.traceId))];
  expect(ids.filter((traceId) => servicesIn(traceId).join() !== COMPLETE.join())).toEqual([]);
});

it('adds spans that arrive after the decision to a trace that was kept', async () => {
  const traceId = randomBytes(16).toString('hex');
  const spans = spansOf(traceId, { journey: 'checkout', ms: 50, failedIn: 'api' });
  const sendFrom = (name: string) => send(name, spans.filter(({ service }) => service === name).map(({ span }) => span));

  await sendFrom('api');
  await expect.poll(() => servicesIn(traceId), { timeout: 10_000, interval: 200 }).toEqual(['api']);
  await sendFrom('payments');
  await expect.poll(() => servicesIn(traceId), { timeout: 5000, interval: 200 }).toEqual(['api', 'payments']);
}, 20_000);
