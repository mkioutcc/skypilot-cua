import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopWorld } from '../dist/desktop.js';

/** A desktop whose windows are numbers. */
function desk({ front = 1, admin = [] } = {}) {
  const d = { front, light: 0, sent: [], raised: [], touched: false };
  const grid = () => ({ columns: 100, rows: 75, light: new Uint8Array(7500).fill(d.light) });
  d.hand = { get touched() { return d.touched; }, own() {}, yield: async () => { d.touched = d.busy ?? d.touched; return Boolean(d.busy); } };
  for (const name of ['click', 'type', 'key', 'drag', 'scroll', 'hover']) d.hand[name] = async (...args) => { d.sent.push([name, args[0]]); d.effect?.(); };
  const area = { x: 0, y: 0, width: 800, height: 600 };
  d.world = new DesktopWorld({
    hand: d.hand, apps: {},
    eye: { screens: () => [{ name: 'screen1', area }], shoot: async () => ({ width: 800, height: 600, data: '', mimeType: 'image/jpeg', grid: grid(), screen: area }), grid: async () => grid() },
    shell: { reachable: () => true, foreground: () => d.front, windowAt: ([x]) => x < 400 ? 1 : 2, refusesInput: w => admin.includes(w), area: () => area, raise: w => { d.raised.push(w); d.front = w; return true; }, shield: work => work(), external: async () => {} },
  }, '');
  d.view = d.world.views.get('screen1');
  return d;
}
const signal = new AbortController().signal;
const type = { kind: 'type', text: 'dir' };
const enter = { kind: 'key', chord: { hold: [], key: 'enter' } };

test('a user who moved the mouse or confirmed a prompt does not cancel the command', async () => {
  const d = desk();
  await d.view.observe(signal);
  d.touched = true;
  await d.view.perform(type, signal);
  d.busy = true;
  await d.view.perform(enter, signal);
  assert.deepEqual(d.sent.map(s => s[0]), ['type', 'key']);
});

test('keys never go to a window the user switched to, but follow a window the steps opened', async () => {
  const d = desk();
  await d.view.observe(signal);
  d.effect = () => { d.front = 3; };
  await d.view.perform({ kind: 'key', chord: { hold: ['ctrl'], key: 'n' } }, signal);
  await d.view.perform(type, signal);
  assert.equal(d.sent.length, 2);
  d.touched = true;
  d.front = 7;
  await assert.rejects(d.view.perform(enter, signal), /switched to another window/);
  assert.equal(d.sent.length, 2);
});

test('an administrator window in front gives way to a normal one that is clicked, and is itself explained', async () => {
  const d = desk({ front: 1, admin: [1] });
  await d.view.observe(signal);
  await d.view.perform({ kind: 'click', at: [600, 300], hold: [] }, signal);
  assert.deepEqual(d.raised, [2]);
  assert.equal(d.sent.length, 1);
  await assert.rejects(d.view.perform({ kind: 'click', at: [100, 300], hold: [] }, signal), /runs as administrator/);
});
