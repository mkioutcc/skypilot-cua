import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Hand } from '../dist/hand.js';
import { InputLanguageError } from '../dist/language.js';
import { Lease } from '../dist/lease.js';
import { Computer } from '../dist/computer.js';
import { NeedsDesktop, Taken } from '../dist/world.js';

const [mail, remote, dialog, bar] = [1, 2, 3, 9];
const signal = () => AbortSignal.timeout(9000);

/** A desktop with the user's mail in front, the task's window behind it, and SkyPilot's bar. */
function desktop({ attended = true, keyboard } = {}) {
  const d = { front: mail, touchedAt: -1e9, keyDown: false, raised: [], shown: [], minimized: new Set(), at: [100, 100] };
  const input = () => { d.touchedAt = performance.now(); };
  d.user = { press(window = d.front) { d.front = window; d.keyDown = true; input(); }, nudge() { d.at = [d.at[0] + 30, 100]; input(); } };
  const hand = new Hand({
    cursor: () => d.at, move: to => { d.at = to; input(); }, button: input, wheel: input,
    keyboard: keyboard && (() => keyboard),
    printable: key => ({ key, hold: [] }),
    key(name, down, layout) {
      input();
      if (down) keyboard?.received.push([name, keyboard.layout, layout]);
    },
    text(text) { input(); keyboard?.received.push(['unicode', text]); },
    idle: () => performance.now() - d.touchedAt, escapeDown: () => false, focus: () => d.front,
    pressed: () => { const any = d.keyDown; d.keyDown = false; return any; },
  });
  d.lease = new Lease(hand, {
    foreground: () => d.front, pid: window => window === dialog ? remote * 10 : window * 10,
    raise: window => { d.raised.push(window); d.front = window; return true; },
    visible: window => !d.minimized.has(window),
  }, { attended, own: window => window === bar, user: () => mail, writing: () => d.writing, show: state => d.shown.push(state) });
  d.step = (work = async () => 'typed', abort = signal()) => d.lease.take(remote, remote * 10, 'keyboard', abort).then(() => d.lease.use(abort, work));
  return d;
}

const chinese = 0x04040404, english = 0x04090409;
function ime() {
  return {
    window: remote, thread: 12, layout: chinese, enabled: true, mode: 1, received: [], switches: [],
    focused: () => true, current() { return this.layout; }, english: () => english, usesIme: id => id === chinese,
    open() { return this.enabled; }, setOpen(open) { this.enabled = open; return true; },
    conversion() { return this.mode; }, setConversion(mode) { this.mode = mode; return true; },
    select(layout) { this.switches.push(layout); this.layout = layout; this.enabled = false; this.mode = 0; return true; },
  };
}

test('physical text and printable keys share one English switch, then return the original IME mode', async () => {
  const keyboard = ime();
  const d = desktop({ keyboard });
  const hand = d.lease.hand;
  await d.step(() => hand.type('中英abc', signal(), true));
  await d.step(() => hand.type('abc', signal()));
  assert.deepEqual(keyboard.received, [['unicode', '中英abc'], ['unicode', 'abc']]);
  assert.deepEqual(keyboard.switches, []);
  await d.step(() => hand.type('ab', signal(), true));
  await d.step(() => hand.key({ key: 'c', hold: [] }, signal()));
  assert.deepEqual(keyboard.received.slice(2), [...'abc'].map(key => [key, english, english]));
  assert.deepEqual(keyboard.switches, [english]);
  d.lease.end();
  assert.deepEqual(keyboard.switches, [english, chinese]);
  assert.equal(keyboard.enabled, true);
  assert.equal(keyboard.mode, 1);
});

test('no speculative keystrokes or Unicode retry when the layout cannot be confirmed', async () => {
  for (const refusal of [
    { select: () => false },
    { select: () => true },
    { current: () => 0 },
    { english: () => undefined, setOpen: () => true },
    { focused: () => false },
  ]) {
    const keyboard = Object.assign(ime(), refusal);
    const d = desktop({ keyboard });
    await assert.rejects(d.step(() => d.lease.hand.type('abc\n', signal(), true)), InputLanguageError);
    assert.deepEqual(keyboard.received, []);
    d.lease.end();
  }
});

test('a layout change mid-command stops the rest including Enter and is never undone', async () => {
  const keyboard = ime();
  const d = desktop({ keyboard });
  keyboard.current = () => keyboard.received.length ? 0x04110411 : keyboard.layout;
  await assert.rejects(d.step(() => d.lease.hand.type('ab\n', signal(), true)), InputLanguageError);
  d.lease.end();
  assert.deepEqual(keyboard.received, [['a', english, english]]);
  assert.deepEqual(keyboard.switches, [english]);
});

test('an IME-only keyboard is reopened on takeover, and cancelling partial input also gives it back', async () => {
  const keyboard = ime();
  keyboard.english = () => undefined;
  const d = desktop({ keyboard });
  await d.step(() => d.lease.hand.type('a', signal(), true));
  assert.equal(keyboard.enabled, false);
  await delay(80);
  d.user.press();
  d.lease.watch();
  assert.equal(keyboard.enabled, true);
  assert.deepEqual(keyboard.switches, []);
  d.lease.end();

  const stop = new AbortController();
  const next = desktop({ keyboard });
  keyboard.setOpen = open => { keyboard.enabled = open; if (!open) stop.abort(); return true; };
  await assert.rejects(next.step(() => next.lease.hand.type('b\n', stop.signal, true)), { name: 'AbortError' });
  next.lease.end();
  assert.equal(keyboard.enabled, true);
  assert.deepEqual(keyboard.received, [['a', chinese, chinese]]);
});

test('an English keyboard needs no switch and a later manual change cancels submission', async () => {
  const keyboard = ime();
  keyboard.layout = english;
  const d = desktop({ keyboard });
  await d.step(() => d.lease.hand.type('a', signal(), true));
  keyboard.layout = chinese;
  await assert.rejects(d.step(() => d.lease.hand.key({key:'enter',hold:[]}, signal())), InputLanguageError);
  d.lease.end();
  assert.deepEqual(keyboard.switches, []);
  assert.deepEqual(keyboard.received, [['a', english, english]]);
});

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

test('a window the user minimized during the task stays minimized when it ends', async () => {
  for (const minimized of [true, false]) {
    const d = desktop();
    await d.step();
    if (minimized) d.minimized.add(mail);
    d.lease.end();
    assert.deepEqual(d.raised, minimized ? [remote] : [remote, mail]);
    assert.equal(d.lease.held, false);
  }
});

test('native input and nested batches honor the visual hold without activating another target', async () => {
  const keyboard = ime();
  const d = desktop({ keyboard });
  const tools = ['type_text', 'press_key', 'scroll', 'run_steps'].map(name => ({ name, inputSchema: { properties: { delivery_mode: {} } } }));
  const calls = [];
  const computer = new Computer({ lease: d.lease }, { tools: async () => tools,
    call: async (name, args) => {
      assert.equal(keyboard.layout, english);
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
  keyboard.layout = chinese;
  keyboard.mode = 0;
  await assert.rejects(run('press_key', {...target, key:'enter', modifiers:[]}), InputLanguageError);
  assert.equal(calls.length,3);
  assert.deepEqual(d.raised, [remote]);
  d.lease.end();
  assert.equal(d.front,mail);
  assert.deepEqual(keyboard.switches, [english]);
  assert.equal(keyboard.mode, 0);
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

test('words typed in the bar bring the keyboard back there, unless the user moved on', async () => {
  for (const during of [false, true]) for (const moved of [false, true]) {
    const d = desktop();
    d.writing = true;
    if (!during) d.front = bar;
    await d.step();
    if (during) {
      d.front = bar;
      d.lease.wrote();
      d.lease.acknowledgeOwnInteraction();
      d.front = remote;
    }
    await delay(80);
    if (moved) {
      d.user.press(dialog + 1);
      d.lease.watch();
    }
    d.lease.end();
    assert.equal(d.front, moved ? dialog + 1 : bar, JSON.stringify({ during, moved }));
    if (!moved) assert.deepEqual(d.raised, [remote, mail, bar], 'Their window goes back in front too.');
  }
});

test('a bar click followed by a focus return is not a takeover, even at the next step', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  d.user.press(bar);
  d.lease.watch();
  d.lease.acknowledgeOwnInteraction();
  d.front = remote;
  d.lease.watch();
  assert.equal(d.shown.at(-1), 'holding');
  assert.equal(await d.step(), 'typed');
  assert.ok(!d.shown.includes('taken'));
  d.lease.end();
});

test('a real press in another window after a bar click still needs Continue', async () => {
  const d = desktop();
  await d.step();
  d.user.press(bar);
  d.lease.acknowledgeOwnInteraction();
  d.front = remote;
  await delay(80);
  d.user.press(mail);
  d.lease.watch();
  assert.equal(d.shown.at(-1), 'taken');
  d.user.press(bar);
  d.lease.acknowledgeOwnInteraction();
  assert.equal(d.lease.target, 0, 'A bar click does not resume a paused task.');
  d.lease.end();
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

test('explicit review approval allows the pending foreground step after takeover', async () => {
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

test('typing a correction in the bar after takeover requires a fresh look before foreground input', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  d.user.press(mail);
  d.lease.watch();
  assert.equal(d.shown.at(-1), 'taken');
  d.user.press(bar);
  d.lease.acknowledgeOwnInteraction();
  d.lease.resume();
  await assert.rejects(d.step(async () => assert.fail('Stale reply reached the foreground.')), Taken);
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

test('a failed raise after synthetic focus input does not falsely trigger a user takeover pause', async () => {
  const d = desktop();
  await d.step();
  await delay(80);
  // Another window of the same app (or an unfocusable popup) took foreground without user input.
  d.front = dialog;
  let allowRaise = false;
  const realRaise = d.lease['desk'].raise;
  d.lease['desk'].raise = window => {
    if (!allowRaise) {
      // Simulates win32.raise() sending VK 0xfc via SendInput before failing.
      d.user.press(dialog);
      return false;
    }
    return realRaise(window);
  };
  await assert.rejects(d.step(), NeedsDesktop);
  d.lease.watch();
  assert.ok(!d.shown.includes('taken'), 'Failed raise must not poison watch() into taken.');
  allowRaise = true;
  assert.equal(await d.step(), 'typed');
  d.lease.end();
});
