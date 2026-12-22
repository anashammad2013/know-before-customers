import { trace } from '@opentelemetry/api';
import { describeError, type Logger } from '@shop/telemetry/logger';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply } from 'fastify';
import type { OrderItem, OrderStatus, ShopDb } from './db.ts';
import { trackJourneys, type Outcome } from './journey.ts';
import { chargeCard, type ChargeResult, type PaymentsConfig } from './payments-client.ts';

type CheckoutBody = { items: OrderItem[]; payment_token: string };
type ApiError = { status: number; code: string; message: string; outcome: Outcome };

const ERRORS = {
  invalid_request: {
    status: 400,
    code: 'invalid_request',
    message: 'The request is not valid.',
    outcome: 'rejected',
  },
  unknown_product: {
    status: 400,
    code: 'unknown_product',
    message: 'A product in the cart does not exist.',
    outcome: 'rejected',
  },
  payment_declined: {
    status: 402,
    code: 'payment_declined',
    message: 'The card was declined.',
    outcome: 'declined',
  },
  not_found: { status: 404, code: 'not_found', message: 'Not found.', outcome: 'rejected' },
  internal_error: {
    status: 500,
    code: 'internal_error',
    message: 'Something went wrong on our side.',
    outcome: 'failed',
  },
  payment_unavailable: {
    status: 502,
    code: 'payment_unavailable',
    message: 'Payment is not available right now.',
    outcome: 'failed',
  },
  payment_timeout: {
    status: 504,
    code: 'payment_timeout',
    message: 'Payment took too long. Do not pay again yet.',
    outcome: 'failed',
  },
} satisfies Record<string, ApiError>;

// An unanswered charge is not a failed charge: the card may have been debited.
const CHARGE_OUTCOMES: Record<ChargeResult, { orderStatus: OrderStatus; error?: ApiError }> = {
  approved: { orderStatus: 'paid' },
  declined: { orderStatus: 'declined', error: ERRORS.payment_declined },
  unavailable: { orderStatus: 'payment_unknown', error: ERRORS.payment_unavailable },
  timeout: { orderStatus: 'payment_unknown', error: ERRORS.payment_timeout },
};

const errorSchema = {
  type: 'object',
  properties: {
    error_code: { type: 'string' },
    message: { type: 'string' },
    trace_id: { type: ['string', 'null'] },
  },
};

const checkoutSchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['items', 'payment_token'],
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['product_id', 'quantity'],
          properties: {
            product_id: { type: 'string', maxLength: 40 },
            quantity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
      payment_token: { type: 'string', pattern: '^tok_[a-z0-9_]{1,40}$' },
    },
  },
  response: {
    201: {
      type: 'object',
      properties: {
        order_id: { type: 'string' },
        status: { type: 'string' },
        total_cents: { type: 'integer' },
      },
    },
    '4xx': errorSchema,
    '5xx': errorSchema,
  },
};

function sendError(reply: FastifyReply, error: ApiError) {
  Object.assign(reply.request.result, { outcome: error.outcome, errorCode: error.code });
  const traceId = trace.getActiveSpan()?.spanContext().traceId ?? null;
  return reply.code(error.status).send({ error_code: error.code, message: error.message, trace_id: traceId });
}

export type ApiOptions = { db: ShopDb; payments: PaymentsConfig; logger: Logger; probeKey: string };

export function buildApiApp({ db, payments, logger, probeKey }: ApiOptions): FastifyInstance {
  // Fastify's defaults silently drop unknown fields and convert types. The contract is strict instead.
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  trackJourneys(app, logger, probeKey);

  app.setNotFoundHandler((_request, reply) => sendError(reply, ERRORS.not_found));
  app.setErrorHandler<FastifyError>((error, _request, reply) => {
    const isClientError = error.statusCode !== undefined && error.statusCode < 500;
    if (!isClientError) {
      trace.getActiveSpan()?.setAttribute('error.type', error.name);
      logger.error('unhandled_error', describeError(error));
    }
    return sendError(reply, isClientError ? ERRORS.invalid_request : ERRORS.internal_error);
  });

  app.get('/api/products', { config: { journey: 'browse_catalog' } }, async () => db.listProducts());

  const checkoutRoute = { schema: checkoutSchema, config: { journey: 'checkout' as const } };
  app.post<{ Body: CheckoutBody }>('/api/checkout', checkoutRoute, async (request, reply) => {
    const order = db.createOrder(request.body.items, request.synthetic);
    if (!order) return sendError(reply, ERRORS.unknown_product);
    request.result.orderId = order.orderId;
    trace.getActiveSpan()?.setAttribute('app.order.id', order.orderId);

    const result = await chargeCard(payments, {
      order_id: order.orderId,
      amount_cents: order.totalCents,
      payment_token: request.body.payment_token,
    });
    const { orderStatus, error } = CHARGE_OUTCOMES[result];
    db.setOrderStatus(order.orderId, orderStatus);

    if (error) return sendError(reply, error);
    return reply.code(201).send({ order_id: order.orderId, status: orderStatus, total_cents: order.totalCents });
  });

  return app;
}
