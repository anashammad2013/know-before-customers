import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApiApp } from '../apps/api/src/app.ts';
import { openShopDb, type ShopDb } from '../apps/api/src/db.ts';
import { buildPaymentsApp, type FaultMode } from '../apps/payments/src/app.ts';
import { PROBE_KEY, silentLogger as logger } from './helpers.ts';

const API_KEY = 'test-key';
const cart = [{ product_id: 'p1', quantity: 2 }];

let db: ShopDb;
let payments: FastifyInstance;
let api: FastifyInstance;

beforeEach(async () => {
  db = openShopDb(':memory:');
  payments = buildPaymentsApp({ apiKey: API_KEY, faultInjectionEnabled: true, slowDelayMs: 600, logger });
  const url = await payments.listen({ host: '127.0.0.1', port: 0 });
  api = buildApiApp({ db, payments: { url, apiKey: API_KEY, timeoutMs: 200 }, logger, probeKey: PROBE_KEY });
});

afterEach(async () => {
  await api.close();
  await payments.close();
  db.close();
});

const checkout = (payload: object) => api.inject({ method: 'POST', url: '/api/checkout', payload });
const setFault = (mode: FaultMode) =>
  payments.inject({ method: 'PUT', url: '/__faults', headers: { 'x-api-key': API_KEY }, payload: { mode } });

describe('POST /api/checkout', () => {
  it('returns 201 and stores a paid order priced by the server', async () => {
    const response = await checkout({ items: cart, payment_token: 'tok_ok' });

    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body).toEqual({ order_id: expect.stringMatching(/^ord_/), status: 'paid', total_cents: 17800 });
    expect(db.getOrder(body.order_id)).toEqual({ status: 'paid', total_cents: 17800, synthetic: 0 });
  });

  it('returns 402 when the card is declined', async () => {
    const response = await checkout({ items: cart, payment_token: 'tok_declined' });

    expect(response.statusCode).toBe(402);
    expect(response.json().error_code).toBe('payment_declined');
  });

  it('returns 502 when payments fails', async () => {
    await setFault('error');
    const response = await checkout({ items: cart, payment_token: 'tok_ok' });

    expect(response.statusCode).toBe(502);
    expect(response.json().error_code).toBe('payment_unavailable');
  });

  it('returns 502 when payments is down', async () => {
    await payments.close();
    const response = await checkout({ items: cart, payment_token: 'tok_ok' });

    expect(response.statusCode).toBe(502);
  });

  it('returns 504 when payments is too slow', async () => {
    await setFault('slow');
    const response = await checkout({ items: cart, payment_token: 'tok_ok' });

    expect(response.statusCode).toBe(504);
    expect(response.json().error_code).toBe('payment_timeout');
  });

  it.each([
    ['an empty cart', { items: [], payment_token: 'tok_ok' }],
    ['a zero quantity', { items: [{ product_id: 'p1', quantity: 0 }], payment_token: 'tok_ok' }],
    ['a missing token', { items: cart }],
    ['a price sent by the client', { items: [{ product_id: 'p1', quantity: 1, price_cents: 1 }], payment_token: 'tok_ok' }],
    ['an unknown product', { items: [{ product_id: 'nope', quantity: 1 }], payment_token: 'tok_ok' }],
  ])('returns 400 for %s', async (_case, payload) => {
    const response = await checkout(payload);

    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty('error_code');
  });
});

// The order id only reaches payments, so these tests read it from the charge request.
describe('order status after a charge', () => {
  it.each([
    ['tok_declined', 'none', 'declined'],
    ['tok_ok', 'error', 'payment_unknown'],
    ['tok_ok', 'slow', 'payment_unknown'],
  ] as const)('%s with fault %s leaves the order %s', async (payment_token, fault, expected) => {
    let orderId = '';
    const spy = buildPaymentsApp({ apiKey: API_KEY, faultInjectionEnabled: true, slowDelayMs: 600, logger });
    spy.addHook('preHandler', async (request) => {
      orderId = (request.body as { order_id?: string }).order_id ?? orderId;
    });
    const url = await spy.listen({ host: '127.0.0.1', port: 0 });
    await spy.inject({ method: 'PUT', url: '/__faults', headers: { 'x-api-key': API_KEY }, payload: { mode: fault } });
    const app = buildApiApp({ db, payments: { url, apiKey: API_KEY, timeoutMs: 200 }, logger, probeKey: PROBE_KEY });

    await app.inject({ method: 'POST', url: '/api/checkout', payload: { items: cart, payment_token } });

    expect(db.getOrder(orderId)?.status).toBe(expected);
    await app.close();
    await spy.close();
  });
});

describe('payments access', () => {
  it('rejects a charge without the shared key', async () => {
    const payload = { order_id: 'ord_1', amount_cents: 100, payment_token: 'tok_ok' };
    const response = await payments.inject({ method: 'POST', url: '/charges', payload });

    expect(response.statusCode).toBe(401);
  });

  it('has no fault route unless fault injection is enabled', async () => {
    const locked = buildPaymentsApp({ apiKey: API_KEY, faultInjectionEnabled: false, logger });
    const response = await locked.inject({
      method: 'PUT',
      url: '/__faults',
      headers: { 'x-api-key': API_KEY },
      payload: { mode: 'error' },
    });

    expect(response.statusCode).toBe(404);
    await locked.close();
  });
});
