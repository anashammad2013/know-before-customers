import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Logger } from '@shop/telemetry/logger';

export type ProbeOptions = { apiUrl: string; probeKey: string; timeoutMs: number; logger: Logger };

/** Buys one product the way a user would, and returns whether it worked. */
export function probeCheckout({ apiUrl, probeKey, timeoutMs, logger }: ProbeOptions): Promise<boolean> {
  // The span ties the failure log to the trace of the purchase, so an alert leads straight to the cause.
  return trace.getTracer('@shop/probe').startActiveSpan('probe checkout', async (span) => {
    const fail = (fields: { http_status?: number; error_code?: string }) => {
      span.setStatus({ code: SpanStatusCode.ERROR });
      logger.error('probe_failed', { journey: 'checkout', ...fields });
      return false;
    };
    try {
      const response = await fetch(new URL('/api/checkout', apiUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-probe-key': probeKey },
        body: JSON.stringify({ items: [{ product_id: 'p1', quantity: 1 }], payment_token: 'tok_ok' }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.body?.cancel();
      return response.status === 201 || fail({ http_status: response.status });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      return fail({ error_code: timedOut ? 'probe_timeout' : 'api_unreachable' });
    } finally {
      span.end();
    }
  });
}
