import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('live diagnostics follow a rotated or removed log without losing other writers’ lines', async t => {
  const home = mkdtempSync(join(tmpdir(), 'skypilot-trace-'));
  const previous = process.env.SKYPILOT_HOME;
  process.env.SKYPILOT_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.SKYPILOT_HOME;
    else process.env.SKYPILOT_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const { openTrace } = await import('../dist/trace.js');
  using trace = openTrace();
  trace('start');
  const logs = join(home, 'logs');
  const path = join(logs, readdirSync(logs)[0]);
  const events = file => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).event);
  assert.deepEqual(events(path), ['start']);
  renameSync(path, path + '.old');
  writeFileSync(path, '{"event":"other task"}\n');
  trace('step');
  assert.deepEqual(events(path + '.old'), ['start']);
  assert.deepEqual(events(path), ['other task', 'step']);
  unlinkSync(path);
  trace('end');
  assert.deepEqual(events(path), ['end']);
});
