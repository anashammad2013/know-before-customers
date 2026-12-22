import { expect, it } from 'vitest';
import { createLogger, describeError, type LogFields } from '../packages/telemetry/src/logger.ts';

function capture() {
  const lines: string[] = [];
  return { lines, logger: createLogger('api', { write: (line) => void lines.push(line) }) };
}

it('drops fields that are not on the allowlist, even when types are bypassed', () => {
  const { lines, logger } = capture();
  const careless = { order_id: 'ord_1', email: 'someone@example.com', body: { password: 'hunter2' } };
  logger.info('journey_completed', careless as LogFields);

  expect(JSON.parse(lines[0] ?? '')).toEqual({
    level: 'info',
    time: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
    service: 'api',
    event: 'journey_completed',
    order_id: 'ord_1',
  });
});

it('describes an error without its message or absolute paths', () => {
  const described = describeError(new TypeError('no user called someone@example.com'));

  expect(described.error_type).toBe('TypeError');
  expect(described.error_stack).toContain('tests/logger.test.ts');
  expect(JSON.stringify(described)).not.toContain('someone@example.com');
  expect(described.error_stack).not.toContain(process.cwd());
  expect(described.error_stack).not.toMatch(/[A-Za-z]:[\\/]/);
});
