// Starts the observability tools, the shop, or both. Usage: node scripts/run.ts [obs] [app]
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { PROMETHEUS_ARGS } from './prometheus-args.ts';

type Service = {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Without one, the service starts after all the others are ready. */
  readyUrl?: string;
  /** The Collector ships this log, so lines written while it was down must survive a restart. */
  keepLog?: boolean;
};

const root = path.resolve(import.meta.dirname, '..');
const envFile = path.join(root, '.env');
if (!existsSync(envFile)) throw new Error('.env is missing, run `npm run setup`');
// Only the shop gets these. Tempo and Grafana have no use for its secrets, and given the OTLP endpoint
// Tempo would trace itself, including the traces about receiving traces.
const appEnv = parseEnv(readFileSync(envFile, 'utf8')) as Record<string, string>;
const logsDir = path.join(root, '.data', 'logs');
const versions = new Map<string, string>(
  JSON.parse(readFileSync(path.join(root, 'scripts', 'tools.json'), 'utf8')).map((tool: { name: string; version: string }) => [
    tool.name,
    tool.version,
  ]),
);
const tool = (name: string, ...rest: string[]) => path.join(root, '.tools', `${name}-${versions.get(name)}`, ...rest);
const grafanaHome = tool('grafana', `grafana-${versions.get('grafana')}`);
const instrumented = (name: string, entry = 'server.ts') => ({
  name,
  command: process.execPath,
  args: ['--import', '@shop/telemetry/register', `apps/${name}/src/${entry}`],
  env: { ...appEnv, OTEL_SERVICE_NAME: name },
  keepLog: true,
});

const groups: Record<string, Service[]> = {
  obs: [
    {
      name: 'tempo',
      command: tool('tempo', 'tempo.exe'),
      args: ['-config.file=observability/tempo/tempo.yaml'],
      readyUrl: 'http://127.0.0.1:3200/ready',
    },
    {
      name: 'loki',
      command: tool('loki', 'loki-windows-amd64.exe'),
      args: ['-config.file=observability/loki/loki.yaml'],
      readyUrl: 'http://127.0.0.1:3100/ready',
    },
    {
      name: 'prometheus',
      command: tool('prometheus', 'prometheus.exe'),
      args: [
        '--config.file=observability/prometheus/prometheus.yaml',
        '--storage.tsdb.path=.data/prometheus',
        '--storage.tsdb.retention.time=35d', // The SLO window is 30 days.
        '--web.listen-address=127.0.0.1:9090',
        ...PROMETHEUS_ARGS,
      ],
      readyUrl: 'http://127.0.0.1:9090/-/ready',
    },
    {
      name: 'alertmanager',
      command: tool('alertmanager', 'alertmanager.exe'),
      args: [
        '--config.file=observability/alertmanager/alertmanager.yaml',
        '--storage.path=.data/alertmanager',
        '--web.listen-address=127.0.0.1:9093',
        '--cluster.listen-address=', // One instance needs no cluster port, which would be open to the network.
        '--log.level=warn',
      ],
      readyUrl: 'http://127.0.0.1:9093/-/ready',
    },
    {
      name: 'collector',
      command: tool('otelcol-contrib', 'otelcol-contrib.exe'),
      args: ['--config', 'observability/collector/config.yaml'],
      readyUrl: 'http://127.0.0.1:13133',
    },
    {
      name: 'grafana',
      command: path.join(grafanaHome, 'bin', 'grafana.exe'),
      args: ['server', '--homepath', grafanaHome, '--config', path.join(root, 'observability', 'grafana', 'grafana.ini')],
      env: {
        GF_PATHS_DATA: path.join(root, '.data', 'grafana'),
        GF_PATHS_PROVISIONING: path.join(root, 'observability', 'grafana', 'provisioning'),
        DASHBOARDS_PATH: path.join(root, 'observability', 'grafana', 'dashboards'),
      },
      readyUrl: 'http://127.0.0.1:3300/api/health',
    },
  ],
  app: [
    { ...instrumented('payments'), readyUrl: `http://127.0.0.1:${appEnv.PAYMENTS_PORT}` },
    { ...instrumented('api'), readyUrl: `http://127.0.0.1:${appEnv.API_PORT}` },
    {
      name: 'web',
      command: process.execPath,
      args: ['node_modules/vite/bin/vite.js', 'apps/web', '--config', 'apps/web/vite.config.ts'],
      env: { API_PORT: appEnv.API_PORT ?? '4000' },
      readyUrl: 'http://127.0.0.1:5173',
    },
    instrumented('probe', 'probe.ts'),
  ],
};

const children: ChildProcess[] = [];

function start(service: Service): ChildProcess {
  if (path.isAbsolute(service.command) && !existsSync(service.command)) {
    throw new Error(`${service.name} is not installed, run \`npm run tools\``);
  }
  const log = openSync(path.join(logsDir, `${service.name}.log`), service.keepLog ? 'a' : 'w');
  const child = spawn(service.command, service.args, {
    cwd: root,
    env: { ...process.env, ...service.env },
    stdio: ['ignore', log, log],
  });
  closeSync(log);
  child.once('exit', (code) => console.log(`${service.name} stopped (exit code ${code})`));
  children.push(child);
  return child;
}

// After Ctrl+C the prompt returns a few seconds before the previous run is gone, and until then
// its answers would pass for those of the services we are about to start.
async function waitUntilFree(url: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await fetch(url).then(() => false, () => true)) return;
    await sleep(500);
  }
  throw new Error(`Another program already answers on ${url}. Stop it first.`);
}

// Any HTTP answer means the port is open. Tools with a readiness endpoint return 503 until they are ready.
async function waitUntilReady(service: Service, readyUrl: string, child: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (child.exitCode !== null) break;
    const status = await fetch(readyUrl).then((response) => response.status, () => 503);
    if (status !== 503) {
      console.log(`${service.name} ready (pid ${child.pid})`);
      return;
    }
    await sleep(500);
  }
  throw new Error(`${service.name} did not become ready, see .data/logs/${service.name}.log`);
}

// Grafana starts a process for each data source, and Windows leaves those running unless the whole tree is stopped.
const stopAll = () => {
  for (const { pid, exitCode, signalCode } of children) {
    if (exitCode === null && signalCode === null) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F']);
  }
};
// Ctrl+C reaches every process in the terminal, so they get time to send their last data and stop by themselves.
process.once('SIGINT', () => setTimeout(stopAll, 5000).unref());
process.once('SIGTERM', stopAll);
process.once('exit', stopAll);

const selected = process.argv.slice(2);
const services = selected.flatMap((name) => groups[name] ?? []);
if (services.length === 0) throw new Error('Choose at least one group: obs, app');

mkdirSync(logsDir, { recursive: true });
for (const name of ['tempo', 'loki', 'grafana']) mkdirSync(path.join(root, '.data', name), { recursive: true });
try {
  await Promise.all(services.map(({ readyUrl }) => readyUrl && waitUntilFree(readyUrl)));
  await Promise.all(services.map((service) => service.readyUrl && waitUntilReady(service, service.readyUrl, start(service))));
  for (const service of services) if (!service.readyUrl) start(service);
  if (selected.includes('app')) console.log('\nShop:    http://127.0.0.1:5173');
  if (selected.includes('obs')) console.log('Grafana: http://127.0.0.1:3300/d/shop\nAlerts:  http://127.0.0.1:9093');
  console.log('Press Ctrl+C to stop.');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  stopAll();
  process.exitCode = 1;
}
