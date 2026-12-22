import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDecision } from '../dist/contract.js';
import { invoke } from './client.mjs';

const frame = { width: 640, height: 365 };
const plan = actions => parseDecision(JSON.stringify({ kind: 'act', actions }), frame);
const click = { click: { point: [639, 364] } };

test('only accepts integer pixels inside the current frame and bounded batches', () => {
  const batch = [click, { key: 'tab' }, { insert: '範例' }];
  assert.deepEqual(plan(batch).actions, batch);
  for (const invalid of [
    { click: { point: [640, 5] } }, { double_click: { point: [-1, 2] } },
    { drag: [1, 2, 4, 365] }, { hover: [12.1, 50] },
    { scroll: { x: 700, y: 34, amount: 2, direction: 'down' } },
    { type: { point: [300, 555], value: 'bad' } },
    { click: { name: 'Submit' } }, { click: { row: 0 } }, { ...click, pid: 1 },
    { key: 'win+r' }, { insert: 'abc\r\n' }, { insert: 'hi', ...click }, { run_script: 'no' },
  ]) assert.throws(() => plan([click, invalid]));
  assert.throws(() => plan([]));
  assert.throws(() => plan(Array(13).fill(click)), /13.*12/);
});

test('accepts a seven-step Paint batch and checks every action up to the live driver limit', () => {
  const batch = [
    { click: { point: [308, 61] } }, { drag: [388, 275, 310, 163] }, { drag: [310, 163, 437, 241] },
    { drag: [594, 241, 720, 163] }, { drag: [720, 163, 640, 275] }, { click: { point: [339, 61] } }, { drag: [365, 227, 664, 452] },
  ];
  const parse = actions => parseDecision(JSON.stringify({ kind: 'act', actions }), { width: 1024, height: 576 });
  assert.deepEqual(parse(batch).actions, batch);
  assert.equal(parse(Array(12).fill(click)).actions.length, 12);
  assert.throws(() => parse([...batch, { drag: [1, 2, 1024, 576] }]), /outside/);
  assert.throws(() => parse([...batch, { drag: [1, 2] }]), /actions\[7\]/);
});

test('requires a single completed decision, and evidence for a success claim', () => {
  for (const invalid of ['{"kind":"done","answer":"ok"}', '{"kind":"wait"}{}', '{"kind":"act"', '{"kind":"wait","view":4}']) {
    assert.throws(() => parseDecision(invalid, frame));
  }
});

test('CLI rejects broad or ambiguous desktop grants before opening a driver', async () => {
  for (const args of [['--pid', '0'], ['--target', 'a=1', '--target', 'a=2'], ['--pid', '1', '--target', 'b=2']]) {
    const result = await invoke(['run', ...args, 'look']);
    assert.notEqual(result.code, 0);
    assert.match(result.error, /PID/);
    assert.equal(result.output, '');
  }
});
