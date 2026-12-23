import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Logger } from '@shop/telemetry/logger';
import { vi } from 'vitest';

type Attribute = { key: string; value: { stringValue?: string } };
export type ExportedSpan = { service: string; name: string; traceId: string; spanId: string; parentSpanId?: string };

export const root = path.resolve(import.meta.dirname, '..');
export const silentLogger: Logger = { info: () => {}, error: () => {} };

export const PROBE_KEY = 'test-probe-key';

const children: ChildProcess[] = [];
const servers: Server[] = [];

export async function stopEverything(): Promise<void> {
  const exits = children.splice(0).map(
    (child) => new Promise((resolve) => (child.exitCode === null ? child.once('exit', resolve) && child.kill() : resolve(0))),
  );
  const closes = servers.splice(0).map(
    (server) =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  await Promise.all([...exits, ...closes]);
}

/** Stands in for the storage backends and keeps everything it is sent as JSON over OTLP/HTTP. */
export async function startReceiver() {
  const spans: ExportedSpan[] = [];
  const resourceKeys = new Set<string>();
  const received: Array<{ path: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push({ path: request.url ?? '', body });
    for (const { resource, scopeSpans } of JSON.parse(body).resourceSpans ?? []) {
      const attributes: Attribute[] = resource.attributes;
      for (const { key } of attributes) resourceKeys.add(key);
      const service = attributes.find(({ key }) => key === 'service.name')?.value.stringValue ?? '';
      for (const scope of scopeSpans) for (const span of scope.spans) spans.push({ ...span, service });
    }
    response.setHeader('content-type', 'application/json').end('{}');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { spans, resourceKeys, received, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** Finds a port nobody is using, so tests can run next to `npm run dev`. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function start(command: string, args: string[], env: Record<string, string> = {}, onOutput?: (text: string) => void) {
  const child = spawn(command, args, { cwd: root, env: { ...process.env, ...env } });
  children.push(child);
  const output = { text: '' };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk: Buffer) => {
      output.text += chunk;
      onOutput?.(String(chunk));
    });
  }
  return { child, output };
}

export function startService(
  name: 'api' | 'payments',
  env: Record<string, string>,
  onOutput?: (text: string) => void,
): Promise<string> {
  const args = ['--import', '@shop/telemetry/register', `apps/${name}/src/server.ts`];
  return new Promise((resolve, reject) => {
    const { child, output } = start(
      process.execPath,
      args,
      { OTEL_SERVICE_NAME: name, OTEL_BSP_SCHEDULE_DELAY: '100', OTEL_METRIC_EXPORT_INTERVAL: '500', ...env },
      (text) => {
        onOutput?.(text);
        const url = /listening on (http:\S+)/.exec(output.text)?.[1];
        if (url) resolve(url);
      },
    );
    child.once('exit', (code) => reject(new Error(`${name} exited with ${code}: ${output.text}`)));
  });
}

export async function startShop(otlpUrl: string, onOutput: { api?: (text: string) => void; payments?: (text: string) => void } = {}) {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: otlpUrl, PAYMENTS_API_KEY: 'test-key', PROBE_KEY };
  const paymentsUrl = await startService('payments', { ...env, PAYMENTS_PORT: '0' }, onOutput.payments);
  return startService('api', { ...env, API_PORT: '0', DB_PATH: ':memory:', PAYMENTS_URL: paymentsUrl }, onOutput.api);
}

/**
 * Runs the real Collector with its real config. Only addresses change, plus the sampling options the test passes.
 * Everything it would send to Tempo, Loki and Prometheus goes to `backendUrl` instead.
 */
export async function startCollector(directory: string, backendUrl: string, tailSampling: object) {
  const [servicesPort, browserPort, healthPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const toBackend = { endpoint: backendUrl, encoding: 'json', compression: 'none' };
  const overrides = path.join(directory, 'overrides.json');
  writeFileSync(
    overrides,
    JSON.stringify({
      extensions: {
        health_check: { endpoint: `127.0.0.1:${healthPort}` },
        'file_storage/offsets': { directory: path.join(directory, 'offsets') },
      },
      receivers: {
        'otlp/services': { protocols: { http: { endpoint: `127.0.0.1:${servicesPort}` } } },
        'otlp/browser': { protocols: { http: { endpoint: `127.0.0.1:${browserPort}` } } },
        'file_log/services': { include: ['api', 'payments'].map((name) => path.join(directory, `${name}.log`)) },
      },
      processors: { tail_sampling: tailSampling },
      exporters: { 'otlp_http/tempo': toBackend, 'otlp_http/prometheus': toBackend, 'otlp_http/loki': toBackend },
    }),
  );
  const { output } = start(toolPath('otelcol-contrib', 'otelcol-contrib.exe'), [
    '--config',
    'observability/collector/config.yaml',
    '--config',
    overrides,
  ]);
  await vi.waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${healthPort}`).catch(() => null);
      if (response?.status !== 200) throw new Error(`The Collector is not ready: ${output.text}`);
    },
    { timeout: 20_000, interval: 200 },
  );
  return { servicesUrl: `http://127.0.0.1:${servicesPort}`, browserUrl: `http://127.0.0.1:${browserPort}` };
}

export function toolPath(name: string, ...rest: string[]): string {
  const tools: Array<{ name: string; version: string }> = JSON.parse(readFileSync(path.join(root, 'scripts', 'tools.json'), 'utf8'));
  const version = tools.find((tool) => tool.name === name)?.version;
  const file = path.join(root, '.tools', `${name}-${version}`, ...rest);
  if (!existsSync(file)) throw new Error(`${file} is missing, run \`npm run tools\` first`);
  return file;
}
