import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { describeError, type Logger } from '@shop/telemetry/logger';
import Fastify, { type FastifyInstance } from 'fastify';

export type FaultMode = 'none' | 'error' | 'slow';

export type PaymentsOptions = {
  apiKey: string;
  faultInjectionEnabled: boolean;
  logger: Logger;
  slowDelayMs?: number;
};

type ChargeBody = { order_id: string; amount_cents: number; payment_token: string };

const digest = (value: string) => createHash('sha256').update(value).digest();

export function buildPaymentsApp(options: PaymentsOptions): FastifyInstance {
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  const expectedKey = digest(options.apiKey);
  const { logger } = options;
  let fault: FaultMode = 'none';

  app.addHook('onError', async (_request, _reply, error) => {
    logger.error('unhandled_error', describeError(error));
  });

  app.addHook('onRequest', async (request, reply) => {
    const provided = request.headers['x-api-key'];
    if (typeof provided !== 'string' || !timingSafeEqual(digest(provided), expectedKey)) {
      return reply.code(401).send({ error_code: 'unauthorized' });
    }
  });

  app.post<{ Body: ChargeBody }>(
    '/charges',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['order_id', 'amount_cents', 'payment_token'],
          properties: {
            order_id: { type: 'string' },
            amount_cents: { type: 'integer', minimum: 1 },
            payment_token: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const { order_id, payment_token } = request.body;
      if (fault === 'error') {
        logger.error('charge_failed', { order_id, error_code: 'injected_fault' });
        return reply.code(500).send({ error_code: 'injected_fault' });
      }
      if (fault === 'slow') await sleep(options.slowDelayMs ?? 5000);

      const status = payment_token === 'tok_ok' ? 'approved' : 'declined';
      logger.info('charge_completed', { order_id, outcome: status });
      return { status };
    },
  );

  // The route does not exist at all unless it was enabled explicitly.
  if (options.faultInjectionEnabled) {
    app.put<{ Body: { mode: FaultMode } }>(
      '/__faults',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['mode'],
            properties: { mode: { enum: ['none', 'error', 'slow'] } },
          },
        },
      },
      async (request) => {
        fault = request.body.mode;
        return { mode: fault };
      },
    );
  }

  return app;
}
