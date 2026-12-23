import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, expect, it, vi } from 'vitest';
import { PROMETHEUS_ARGS } from '../scripts/prometheus-args.ts';
import { freePort, PROBE_KEY, root, start, startService, stopEverything, toolPath } from './helpers.ts';

const directory = mkdtempSync(path.join(tmpdir(), 'shop-slo-'));
const config = (file: string) => path.join(root, 'observability', 'prometheus', file);

afterAll(async () => {
  await stopEverything();
  rmSync(directory, { recursive: true, force: true });
});

it.concurrent.each([
  ['calculates the SLI and the budget correctly for 30 days of known traffic', 'slo.rules.test.yaml'],
  ['pages for real trouble and stays quiet for blips', 'alerts.rules.test.yaml'],
  ['opens a ticket for a small problem only if it lasts', 'alerts.slow.rules.test.yaml'],
])('%s', async (_name, file) => {
  await promisify(execFile)(toolPath('prometheus', 'promtool.exe'), ['test', 'rules', config(file)]);
});

it('defines a good request the same way in every window', () => {
  const groups = readFileSync(config('slo.rules.yaml'), 'utf8').split('  - name: ').slice(1);
  const windows = groups.flatMap((text) => /^slo_(\w+)/.exec(text)?.[1] ?? []);
  const definitions = windows.map((window, index) => groups[index]?.replaceAll(window, 'WINDOW').trim());

  expect(windows).toEqual(['5m', '30m', '1h', '6h', '3d', '30d']);
  expect(new Set(definitions).size).toBe(1);
});

it('gives every alert a runbook', () => {
  const rules = readFileSync(config('alerts.rules.yaml'), 'utf8');
  const alerts = [...rules.matchAll(/alert: (\w+)/g)].map(([, name]) => `docs/runbooks/${name}.md`);

  expect([...rules.matchAll(/runbook: (\S+)/g)].map(([, file]) => file)).toEqual(alerts);
  expect(alerts.filter((file) => !existsSync(path.join(root, file)))).toEqual([]);
});

// The rules above are tested on series we wrote by hand. This proves that api really produces those names and labels.
it('goes from real requests to the right verdict and the right alert', async () => {
  const alertmanager = `127.0.0.1:${await freePort()}`;
  start(toolPath('alertmanager', 'alertmanager.exe'), [
    '--config.file=observability/alertmanager/alertmanager.yaml',
    `--storage.path=${path.join(directory, 'alertmanager')}`,
    `--web.listen-address=${alertmanager}`,
    '--cluster.listen-address=',
  ]);
  for (const file of ['slo.rules.yaml', 'alerts.rules.yaml']) copyFileSync(config(file), path.join(directory, file));
  // Only the pace and the address change, so the test neither waits a minute for the rules nor alerts a running stack.
  const settings = readFileSync(config('prometheus.yaml'), 'utf8').replace('127.0.0.1:9093', alertmanager);
  expect(settings).toContain(alertmanager);
  writeFileSync(path.join(directory, 'prometheus.yaml'), `global: { evaluation_interval: 1s }\n${settings}`);
  const url = `http://127.0.0.1:${await freePort()}`;
  const { output } = start(toolPath('prometheus', 'prometheus.exe'), [
    ...PROMETHEUS_ARGS,
    `--config.file=${path.join(directory, 'prometheus.yaml')}`,
    `--storage.tsdb.path=${path.join(directory, 'data')}`,
    `--web.listen-address=${new URL(url).host}`,
  ]);
  await vi.waitFor(
    async () => {
      const response = await fetch(`${url}/-/ready`).catch(() => null);
      if (!response?.ok) throw new Error(`Prometheus is not ready: ${output.text}`);
    },
    { timeout: 10_000, interval: 100 },
  );

  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: `${url}/api/v1/otlp`, PAYMENTS_API_KEY: 'test-key', PROBE_KEY };
  const paymentsUrl = await startService('payments', { ...env, PAYMENTS_PORT: '0', FAULT_INJECTION_ENABLED: 'true' });
  const apiUrl = await startService('api', { ...env, API_PORT: '0', DB_PATH: ':memory:', PAYMENTS_URL: paymentsUrl });

  const buy = async (times: number, payment_token: string, headers = {}) => {
    const body = JSON.stringify({ items: [{ product_id: 'p1', quantity: 1 }], payment_token });
    const request = { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body };
    await Promise.all(Array.from({ length: times }, () => fetch(`${apiUrl}/api/checkout`, request).then((response) => response.text())));
  };
  await buy(30, 'tok_ok');
  await buy(10, 'tok_declined');
  await buy(15, 'not a token');
  await fetch(`${paymentsUrl}/__faults`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test-key' },
    body: JSON.stringify({ mode: 'error' }),
  });
  await buy(10, 'tok_ok');
  await buy(20, 'tok_ok', { 'x-probe-key': PROBE_KEY });

  const query = async (promql: string) => {
    const response = await fetch(`${url}/api/v1/query?${new URLSearchParams({ query: promql })}`);
    const { data } = (await response.json()) as { data: { result: Array<{ metric: Record<string, string>; value: [number, string] }> } };
    return data.result.map(({ metric, value }) => [metric.journey, Number(value[1])]);
  };
  // 50 valid requests, of which 30 worked and 10 were declined. The probe's 20 failures do not count.
  // The estimate starts rough, because Prometheus has to extrapolate from the first few points.
  for (const sli of ['journey:sli:ratio_increase5m', 'journey:sli:ratio_increase30d']) {
    await expect.poll(() => query(sli), { timeout: 20_000, interval: 500 }).toEqual([['checkout', expect.closeTo(40 / 50, 2)]]);
  }
  // 20% bad where 0.5% is allowed spends the budget 40 times over.
  await expect.poll(() => query('journey:error_budget_remaining:ratio30d'), { timeout: 5000 }).toEqual([['checkout', expect.closeTo(1 - 40, 0)]]);

  // One incident, one page: the ticket for the same journey is held back.
  const alerts = async () => {
    const response = await fetch(`http://${alertmanager}/api/v2/alerts`);
    const list = (await response.json()) as Array<{ labels: Record<string, string>; annotations: Record<string, string>; status: { state: string } }>;
    return list.map(({ labels, annotations, status }) => [labels.alertname, labels.journey, status.state, annotations.runbook]).sort();
  };
  await expect.poll(alerts, { timeout: 15_000, interval: 500 }).toEqual([
    ['JourneyFastBurn', 'checkout', 'active', 'docs/runbooks/JourneyFastBurn.md'],
    ['JourneySlowBurn', 'checkout', 'suppressed', 'docs/runbooks/JourneySlowBurn.md'],
  ]);
}, 45_000);
