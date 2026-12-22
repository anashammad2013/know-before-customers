// Preloaded with `node --import @shop/telemetry/register` so that http is patched before Fastify loads it.
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { AggregationType, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { AlwaysOnSampler } from '@opentelemetry/sdk-trace';
import { FastifyOtelInstrumentation } from '@fastify/otel';

const serviceName = process.env.OTEL_SERVICE_NAME;
if (!serviceName) throw new Error('OTEL_SERVICE_NAME is required');

// These libraries add a time series for every method, status and peer. journey.duration answers the same
// questions with a small, fixed number of series, so theirs are dropped to keep storage cheap.
const UNUSED_METERS = ['@opentelemetry/instrumentation-http', '@opentelemetry/instrumentation-undici'];

const sdk = new NodeSDK({
  serviceName,
  // The default detectors publish host and process details, including the OS user name.
  autoDetectResources: false,
  // A client can send sampled=0. Honouring it would let anyone hide their own errors from us,
  // so every service records everything and the Collector alone decides what to keep.
  sampler: new AlwaysOnSampler(),
  // Trace context only. Baggage would carry arbitrary browser-supplied values between services.
  textMapPropagator: new W3CTraceContextPropagator(),
  traceExporter: new OTLPTraceExporter(),
  metricReaders: [
    new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter(),
      exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL ?? 10_000),
    }),
  ],
  views: UNUSED_METERS.map((meterName) => ({ meterName, aggregation: { type: AggregationType.DROP } })),
  logRecordProcessors: [],
  instrumentations: [
    new HttpInstrumentation(),
    new UndiciInstrumentation(),
    new FastifyOtelInstrumentation({ registerOnInitialization: true, instrumentHooks: false, instrumentHandler: false }),
  ],
});
sdk.start();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    sdk.shutdown().catch(console.error).finally(() => process.exit(0));
  });
}
