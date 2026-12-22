import { pathToFileURL } from 'node:url';
import { trace } from '@opentelemetry/api';
import pino, { type DestinationStream } from 'pino';

/** Everything a service may log besides time, level, service, event and trace ids. */
export type LogFields = {
  order_id?: string;
  journey?: string;
  outcome?: string;
  synthetic?: boolean;
  route?: string;
  http_status?: number;
  duration_ms?: number;
  error_code?: string;
  error_type?: string;
  error_stack?: string;
};

// Checked at runtime too, because types do not stop a spread object from carrying extra fields.
// The Record type makes the compiler insist that this list and LogFields stay the same.
const ALLOWED: Record<keyof LogFields, true> = {
  order_id: true,
  journey: true,
  outcome: true,
  synthetic: true,
  route: true,
  http_status: true,
  duration_ms: true,
  error_code: true,
  error_type: true,
  error_stack: true,
};

export type Logger = Record<'info' | 'error', (event: string, fields?: LogFields) => void>;

export function createLogger(service: string, destination?: DestinationStream): Logger {
  const logger = pino(
    {
      base: { service },
      messageKey: 'event',
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      mixin() {
        const span = trace.getActiveSpan()?.spanContext();
        return span ? { trace_id: span.traceId, span_id: span.spanId } : {};
      },
    },
    destination ?? pino.destination({ dest: 1, sync: true }),
  );
  const pick = (fields: LogFields) => Object.fromEntries(Object.entries(fields).filter(([key]) => key in ALLOWED));

  return {
    info: (event, fields = {}) => logger.info(pick(fields), event),
    error: (event, fields = {}) => logger.error(pick(fields), event),
  };
}

/** Says where an error happened. The message is left out because it often quotes user input. */
export function describeError(error: unknown): Pick<LogFields, 'error_type' | 'error_stack'> {
  if (!(error instanceof Error)) return { error_type: typeof error };
  const frames = (error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  const stack = frames
    .slice(0, 8)
    .map((line) => line.trim())
    .join('\n')
    // Absolute paths would publish the name of whoever runs the service. Frames mix file URLs and both slashes.
    .replaceAll(`${pathToFileURL(process.cwd()).href}/`, '')
    .replaceAll('\\', '/')
    .replaceAll(`${process.cwd().replaceAll('\\', '/')}/`, '');
  return { error_type: error.name, error_stack: stack };
}
