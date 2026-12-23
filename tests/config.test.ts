import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { it } from 'vitest';
import { root, toolPath } from './helpers.ts';

// Each tool judges its own file. Otherwise a misspelled setting shows up only when somebody starts the stack.
it.concurrent.each([
  ['Collector', toolPath('otelcol-contrib', 'otelcol-contrib.exe'), ['validate', '--config=observability/collector/config.yaml']],
  ['Tempo', toolPath('tempo', 'tempo.exe'), ['-config.verify', '-config.file=observability/tempo/tempo.yaml']],
  ['Loki', toolPath('loki', 'loki-windows-amd64.exe'), ['-verify-config', '-config.file=observability/loki/loki.yaml']],
  ['Prometheus', toolPath('prometheus', 'promtool.exe'), ['check', 'config', 'observability/prometheus/prometheus.yaml']],
  ['Alertmanager', toolPath('alertmanager', 'amtool.exe'), ['check-config', 'observability/alertmanager/alertmanager.yaml']],
])('%s accepts its config', async (_name, program, args) => {
  await promisify(execFile)(program, args, { cwd: root });
});
