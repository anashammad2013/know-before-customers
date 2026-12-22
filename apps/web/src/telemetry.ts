import { ROOT_CONTEXT, SpanKind, SpanStatusCode, defaultTextMapSetter, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

const provider = new TracerProvider({
  resource: resourceFromAttributes({ 'service.name': 'web' }),
  spanProcessors: [
    new BatchSpanProcessor({
      exporter: new OTLPTraceExporter({ url: new URL('/otlp/v1/traces', location.origin).href }),
      scheduledDelayMillis: 1000,
    }),
  ],
});
const tracer = provider.getTracer('@shop/web');
const propagator = new W3CTraceContextPropagator();

// The last chance to send spans before the tab is closed or put in the background.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') void provider.forceFlush().catch(() => {});
});

/** fetch that starts a trace here and lets the server continue it through the traceparent header. */
export async function tracedFetch(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
  const span = tracer.startSpan(`${method} ${path}`, {
    kind: SpanKind.CLIENT,
    attributes: { 'http.request.method': method, 'url.path': path },
  });
  const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json' };
  propagator.inject(trace.setSpan(ROOT_CONTEXT, span), headers, defaultTextMapSetter);

  try {
    const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    span.setAttribute('http.response.status_code', response.status);
    // A declined card (402) is a normal answer. Only server failures mark the trace as an error.
    if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    return response;
  } catch (error) {
    span.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}
