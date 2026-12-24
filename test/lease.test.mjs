import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Hand } from '../dist/hand.js';
import { Lease } from '../dist/lease.js';
import { Computer } from '../dist/computer.js';
import { Taken } from '../dist/world.js';

const [mail, remote, dialog, bar] = [1, 2, 3, 9];
const signal = () => AbortSignal.timeout(9000);

/** A desktop with the user's mail in front, the task's window behind it, and SkyPilot's bar. */
function desktop({ attended = true } = {}) {
  const d = { front: mail, touchedAt: -1e9, keyDown: false, raised: [], shown: [], at: [100, 100] };
  const input = () => { d.touchedAt = performance.now(); };
  d.user = { press(window = d.front) { d.front = window; d.keyDown = true; input(); }, nudge() { d.at = [d.at[0] + 30, 100]; input(); } };
  const hand = new Hand({
    cursor: () => d.at, move: to => { d.at = to; input(); }, button: input, wheel: input, key: input, text: input,
    idle: () => performance.now() - d.touchedAt, escapeDown: () => false, focus: () => d.front,
    pressed: () => { const any = d.keyDown; d.keyDown = false; return any; },
  });
  d.lease = new Lease(hand, {
    foreground: () => d.front, pid: window => window === dialog ? remote * 10 : window * 10,
    raise: window => { d.raised.push(window); d.front = window; return true; },
  }, { attended, own: window => window === bar, user: () => mail, show: state => d.shown.push(state) });
  d.step = (work = async () => 'typed', abort = signal()) => d.lease.take(remote, remote * 10, 'keyboard', abort).then(() => d.lease.use(abort, work));
  return d;
}

test('a task takes the foreground once and gives it back at the end', async () => {
  const d = desktop();
  assert.equal(await d.lease.take(remote, 20, 'keyboard', signal()), true);
  for (let i = 0; i < 5; i++) {
    assert.equal(await d.lease.take(remote, 20, 'keyboard', signal()), false);
    await d.lease.use(signal(), async () => {});
  }
  assert.deepEqual(d.raised, [remote]);
  assert.equal(d.lease.end(), mail);
  assert.deepEqual(d.raised, [remote, mail]);
  assert.equal(d.shown.at(-1), undefined);
});

test('native input and nested batches honor the visual hold without activating another target', async () => {
  const d = desktop();
  const tools = ['type_text', 'scroll', 'run_steps'].map(name => ({ name, inputSchema: { properties: { delivery_mode: {} } } }));
  const calls = [];
  const computer = new Computer({ lease: d.lease }, { tools: async () => tools,
    call: async (name, args) => {
      calls.push({name, args});
      return {content: [], structuredContent: {ok:true, effect:'confirmed'}};
    } });
  await computer.start(signal());
  const target = {pid:20, window_id:remote};
  const run = (cua, args) => computer.execute({cua, args}, signal(), signal());
  computer.track(target);
  await run('type_text', {...target, text:'demo'});
  await run('scroll', {...target, direction:'down', delivery_mode:'background'});
  await run('run_steps', {...target, steps:[
    {type_text:{text:'demo',delivery_mode:'background'}},
    {tool:'scroll',args:{direction:'up',delivery_mode:'background'}},
  ]});
  assert.deepEqual(calls.map(c => c.args.delivery_mode), ['foreground','foreground','foreground']);
  assert.equal(calls[2].args.steps[0].type_text.delivery_mode, 'foreground');
  assert.equal(calls[2].args.steps[1].args.delivery_mode, 'foreground');
  await assert.rejects(run('type_text', {...target, pid:99, text:'wrong window'}), Taken);
  assert.equal(calls.length,3);
  assert.deepEqual(d.raised, [remote]);
  d.lease.end();
  assert.equal(d.front,mail);
});

test('the first switch waits for a busy user, however long, and "start now" skips the wait', async () => {
  const d = desktop();
  d.user.press();
  const typing = setInterval(() => d.user.press(), 100);
  const pending = d.step();
  await delay(600);
  assert.equal(d.front, mail);
  assert.equal(d.lease.asking, true);
  clearInterval(typing);
  d.user.press(bar);
  await delay(60);
  d.lease.resume();
  assert.equal(await pending, 'typed');
  assert.equal(d.front, remote);
  d.lease.end();
  assert.equal(d.front, mail, 'The bar is not where the user came from.');
});

test('a key press pauses the task until Continue; the step is then dropped for a fresh look', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  d.user.press(mail);
  d.lease.watch();
  assert.equal(d.shown.at(-1), 'taken', 'It says so before the next step.');
  let ended = false;
  const pending = d.step(async () => assert.fail('Nothing may be typed over the user.')).catch(error => { ended = true; return error; });
  await delay(400);
  assert.equal(ended, false);
  assert.deepEqual(d.raised, [remote], 'Never take the window back unasked.');
  d.user.press(bar);
  d.lease.resume();
  assert.ok(await pending instanceof Taken);
  assert.equal(d.front, remote);
  assert.equal(await d.step(), 'typed');
});

test('Continue while the model is thinking still requires a fresh look', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  d.user.press();
  d.lease.watch();
  d.lease.resume();
  await assert.rejects(d.step(), Taken);
  assert.equal(await d.step(), 'typed');
});

test('a step the user interrupts waits for them, one that the app interrupts does not', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  const app = d.step(async () => { d.front = dialog; throw new Taken('A dialog opened.'); });
  await assert.rejects(app, /dialog/);
  assert.ok(!d.shown.includes('taken'));
  d.front = remote;
  const own = d.step(async () => { await delay(80); d.user.press(); throw new Taken('The user typed.'); }).catch(error => error);
  await delay(300);
  assert.equal(d.shown.at(-1), 'taken');
  d.lease.resume();
  assert.match((await own).message, /user typed/);
});

test('moving the mouse alone never needs Continue', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  d.user.nudge();
  d.lease.watch();
  assert.equal(await d.step(), 'typed');
  assert.ok(!d.shown.includes('taken'));
});

test('a long wait lends the computer out and does not take it back unasked', async () => {
  const d = desktop();
  await d.step();
  d.lease.rest(1000);
  assert.notEqual(d.shown.at(-1), 'resting');
  d.lease.rest(4000);
  assert.equal(d.shown.at(-1), 'resting');
  await delay(80);
  assert.equal(await d.step(), 'typed', 'Nobody used the computer, so nothing has to be asked.');
  d.lease.rest(5000);
  await delay(80);
  d.user.press(mail);
  d.lease.watch();
  assert.equal(d.shown.at(-1), 'resting', 'Using it now is what the bar suggested.');
  const pending = d.step().catch(error => error);
  await delay(100);
  assert.equal(d.shown.at(-1), 'waited');
  assert.equal(d.front, mail);
  d.lease.resume();
  assert.ok(await pending instanceof Taken);
  assert.equal(d.front, remote);
});

test('words typed into the bar are for SkyPilot: no pause, and a paused task goes on', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  d.user.press(bar);
  d.lease.watch();
  assert.ok(!d.shown.includes('taken'));
  d.lease.heard();
  assert.equal(await d.step(), 'typed');
  await delay(80);
  d.user.press(mail);
  d.lease.watch();
  assert.equal(d.shown.at(-1), 'taken');
  d.user.press(bar);
  d.lease.heard();
  assert.equal(await d.step(), 'typed');
});

test('stopping ends a pause and leaves the user where they are', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  d.user.press(dialog);
  const stop = new AbortController();
  const pending = d.step(undefined, stop.signal);
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(pending, { name: 'AbortError' });
  d.lease.end();
  assert.deepEqual(d.raised, [remote]);
  assert.equal(d.front, dialog);
});

test('without a bar, quiet hands take the place of Continue', async () => {
  const d = desktop({ attended: false });
  await d.step();
  await delay(80);
  d.user.press(mail);
  const start = performance.now();
  await assert.rejects(d.step(), Taken);
  assert.ok(performance.now() - start > 2500);
  assert.equal(await d.step(), 'typed');
});
