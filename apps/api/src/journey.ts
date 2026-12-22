import { createHash, timingSafeEqual } from 'node:crypto';
import { context, metrics, trace } from '@opentelemetry/api';
import type { Logger } from '@shop/telemetry/logger';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export type Journey = 'checkout' | 'browse_catalog';

/**
 * success   the user got what they asked for
 * declined  the card was refused, which is a correct answer
 * rejected  the request itself was wrong, so it says nothing about our health
 * failed    we let the user down
 */
export type Outcome = 'success' | 'declined' | 'rejected' | 'failed';

declare module 'fastify' {
  interface FastifyContextConfig {
    journey?: Journey;
  }
  interface FastifyRequest {
    /** Sent by our own probe. Kept apart so it neither hides nor dilutes what real users see. */
    synthetic: boolean;
    result: { outcome: Outcome; errorCode?: string; orderId?: string; gaveUp?: boolean };
  }
}

// The slowest answer that still counts as good. Each value must also be a bucket boundary,
// because Prometheus can only count requests under a boundary exactly.
const GOOD_WITHIN_MS: Record<Journey, number> = { checkout: 1000, browse_catalog: 500 };
const BUCKETS_SECONDS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const digest = (value: string) => createHash('sha256').update(value).digest();
const outcomeOf = ({ result }: FastifyRequest): Outcome => (result.gaveUp ? 'failed' : result.outcome);

/** Records one metric point and one log line for every request to a route with `config.journey`. */
export function trackJourneys(app: FastifyInstance, logger: Logger, probeKey: string): void {
  const expectedKey = digest(probeKey);
  const duration = metrics.getMeter('@shop/api').createHistogram('journey.duration', {
    description: 'Time until the user got an answer, or gave up waiting for one',
    unit: 's',
    advice: { explicitBucketBoundaries: BUCKETS_SECONDS },
  });

  app.addHook('onRequest', async (request, reply) => {
    request.result = { outcome: 'success' };
    // Anyone can send the header, so only the right key counts. With a wrong one the request is an ordinary user's.
    const key = request.headers['x-probe-key'];
    request.synthetic = typeof key === 'string' && timingSafeEqual(digest(key), expectedKey);
    const { journey } = request.routeOptions.config;
    if (!journey) return;

    const startedAt = performance.now();
    const requestContext = context.active();

    // Fastify's onResponse hook waits for a finished response, so it would miss users who left early.
    // 'close' always fires, and leaving after a long wait is a failure we must count.
    reply.raw.once('close', () => {
      const durationMs = performance.now() - startedAt;
      const answered = reply.raw.writableFinished;
      if (!answered) {
        if (durationMs <= GOOD_WITHIN_MS[journey]) return; // Left before we were slow, so there is no verdict.
        request.result.gaveUp = true;
      }

      const outcome = outcomeOf(request);
      duration.record(durationMs / 1000, { journey, outcome, synthetic: request.synthetic });
      context.with(requestContext, () => {
        logger[outcome === 'failed' ? 'error' : 'info']('journey_completed', {
          journey,
          outcome,
          synthetic: request.synthetic,
          route: request.routeOptions.url,
          duration_ms: Math.round(durationMs),
          order_id: request.result.orderId,
          error_code: request.result.gaveUp ? 'user_gave_up' : request.result.errorCode,
          http_status: answered ? reply.statusCode : undefined,
        });
      });
    });
  });

  // Lets Grafana find the traces behind a metric by searching for the same journey and outcome.
  app.addHook('onSend', async (request) => {
    const { journey } = request.routeOptions.config;
    if (!journey) return;
    trace.getActiveSpan()?.setAttributes({
      'app.journey': journey,
      'app.outcome': outcomeOf(request),
      'app.synthetic': request.synthetic,
    });
  });
}
