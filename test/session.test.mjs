import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Session } from '../dist/session.js';
import { Changed, NeedsDesktop } from '../dist/world.js';
import { stream, told, withRouter } from './router.mjs';

/** A view whose content is a number. Every step increases it unless told otherwise. */
class Fake {
  constructor(kind = 'desktop', perform) {
    this.kind = kind;
    this.sent = [];
    this.opened = [];
    this.light = 0;
    this.closed = false;
    const grid = () => ({ columns: 10, rows: 10, light: new Uint8Array(100).fill(this.light) });
    const surface = {
      observe: async () => ({ width: 800, height: 600, data: 'AA==', mimeType: 'image/png', grid: grid() }),
      peek: async () => grid(),
      perform: async (step, signal) => {
        await perform?.(step, signal, this);
        this.sent.push(step);
        if (this.effect !== false) this.light += 20;
      },
    };
    this.views = new Map([[kind === 'desktop' ? 'screen1' : 'notepad', surface]]);
  }
  async open(app) { this.opened.push(app); this.light += 20; return this.views.keys().next().value; }
  async close() { this.closed = true; }
}

async function play(replies, world, { goal = 'task', during, options = {}, stage, talk, speaking } = {}) {
  let session, result;
  const requests = [];
  await withRouter((res, n, data) => {
    requests.push(data);
    const reply = replies[Math.min(n, replies.length) - 1];
    if (typeof reply === 'function') return reply(res, session);
    return stream(res, reply);
  }, async env => {
    session = new Session({ model: async () => ({ url: env.SKYPILOT_BASE_URL + '/responses', model: 'fixture', apiKey: env.SKYPILOT_API_KEY }),
      execute: true, instructions: '', maxTurns: 12, timeoutMs: 15000, ...options }, goal, { stage, talk, speaking });
    const pending = session.run(new AbortController().signal, async () => world);
    await during?.(session, requests);
    result = await pending;
  });
  return { result, requests, session };
}
const sent = world => world.sent.map(s => s.kind);

test('a missing display gets one more read, not another input or an endless monitor loop', async () => {
  const world = new Fake('window');
  const screen = world.views.get('notepad');
  world.views.clear();
  for (const [i,name] of ['screen1','screen2'].entries()) world.views.set(name,{
    ...screen,primaryDisplay:i===0,observe:async()=>({...await screen.observe(),screen:{x:i*800,y:0,width:800,height:600}}),
  });
  const {result,requests} = await play([[{ask:'我看不到視窗資料。'}]],world,{goal:'查看兩台螢幕的視窗'});
  assert.equal(result.kind,'blocked');
  assert.equal(result.metrics.recoveredViews,1);
  assert.equal(requests.length,2);
  assert.match(told(requests[0]), /View: screen1/);
  assert.match(told(requests[1]), /View: screen2/);
  assert.deepEqual(world.sent,[]);
  const question = await play([[{ask:'使用哪個帳號？'}]],world,{goal:'查看兩台螢幕的視窗'});
  assert.equal(question.requests.length,1);
});

test('steps run while the model is still writing, and done needs a later look', async () => {
  const world = new Fake();
  let early;
  const { result, requests } = await play([
    res => stream(res, [{ click: [5, 5] }, { type: 'hi' }, { done: 'typed', proof: 'guess' }], async i => {
      if (i === 1) {
        await delay(150);
        early = world.sent.length;
      }
    }),
    [{ done: 'typed', proof: 'hi is visible' }],
  ], world);
  assert.equal(early, 1, 'The first click must not wait for the rest of the reply.');
  assert.deepEqual(sent(world), ['click', 'type']);
  assert.equal(result.kind, 'done');
  assert.equal(result.evidence, 'hi is visible');
  assert.equal(result.metrics.dispatched, 2);
  assert.match(told(requests[1]), /Check the new image/);
  assert.equal(world.closed, true);
});

test('a correction while the model writes replaces the rest of the plan', async () => {
  const world = new Fake();
  const { result, requests } = await play([
    res => stream(res, [{ click: [5, 5] }, { type: 'wrong' }], async () => await delay(800)),
    [{ type: 'right' }],
    [{ done: 'ok', proof: 'p' }],
  ], world, { during: async session => {
    while (!world.sent.length) await delay(10);
    session.steer('write right instead');
  } });
  assert.equal(result.kind, 'done');
  assert.deepEqual(world.sent.map(s => s.text ?? s.kind), ['click', 'right']);
  assert.match(told(requests[1]), /write right instead/);
});

test('long investigations keep the goal, later corrections and early findings after the history rolls over', async () => {
  const goal = '查遠端服務為什麼失敗，回報原因和證據。';
  const correction = '改查測試機，不要重啟。';
  const finding = '測試機 09:12 回傳 503。';
  const { result, requests } = await play([
    (_res, session) => { session.steer(correction); },
    [{ say: finding }, { key: 'pagedown' }],
    ...Array.from({ length: 125 }, () => [{ key: 'pagedown' }]),
    [{ done: '上游服務未啟動。', proof: finding }],
  ], new Fake(), { goal, options: { maxTurns: undefined, timeoutMs: undefined } });
  assert.equal(result.kind, 'done');
  assert.equal(result.metrics.dispatched, 126);
  for (const request of requests.slice(2)) {
    const context = request.input.map(m => m.content[0].text).join('\n');
    assert.ok(context.includes(goal), 'original goal missing');
    assert.ok(context.lastIndexOf(correction) > context.lastIndexOf(goal), 'latest correction missing or overridden by the original goal');
    assert.ok(context.includes(finding), 'early evidence missing');
  }
  assert.equal(result.evidence, finding);
});

test('task budgets are opt-in and do not replace manual cancellation', async () => {
  const steps = [[{ key:'pagedown' }], [{ key:'pagedown' }], [{ done:'ok' }]];
  const limited = await play(steps, new Fake(), {options:{maxTurns:2,timeoutMs:undefined}});
  assert.equal(limited.result.kind,'blocked');
  assert.match(limited.result.reason,/Turn budget/);
  assert.equal(limited.requests.length,2);
  const timed = await play([[{wait:2000}]],new Fake(),{options:{maxTurns:undefined,timeoutMs:100}});
  assert.equal(timed.result.kind,'stopped');
  assert.match(timed.result.reason,/Time budget/);
});

test('stop ends a running step at once and nothing follows', async () => {
  const world = new Fake('desktop', async (_step, signal) => { await delay(10000, undefined, { signal }); });
  const started = performance.now();
  const { result } = await play([[{ click: [5, 5] }, { click: [6, 6] }]], world, { options:{maxTurns:undefined,timeoutMs:undefined}, during: async session => {
    await delay(300);
    session.stop();
  } });
  assert.equal(result.kind, 'stopped');
  assert.deepEqual(sent(world), []);
  assert.ok(performance.now() - started < 3000);
});

test('a changed screen cancels the remaining steps and asks again with a new image', async () => {
  let first = true;
  const world = new Fake('desktop', async () => {
    if (first) {
      first = false;
      throw new Changed('The screen changed at the target.');
    }
  });
  const { result, requests } = await play([[{ click: [5, 5] }, { type: 'x' }], [{ click: [9, 9] }], [{ done: 'ok' }]], world);
  assert.equal(result.kind, 'done');
  assert.deepEqual(world.sent.map(s => s.at), [[9, 9]]);
  assert.match(told(requests[1]), /changed at the target.*not sent/);
});

test('invalid steps get feedback and another try, but not forever', async () => {
  const world = new Fake();
  const { result, requests } = await play([[{ click: [5000, 5] }], [{ fly: true }], [{ done: 'ok' }]], world);
  assert.equal(result.kind, 'done');
  assert.match(told(requests[1]), /outside the 800×600/);
  const broken = await play([[{ fly: true }]], new Fake());
  assert.equal(broken.result.kind, 'failed');
  assert.equal(broken.requests.length, 4);
});

test('a refused background step never gets replayed on the visible desktop', async () => {
  const world = new Fake('window', () => { throw new NeedsDesktop('The app refuses background input.'); });
  const { result, requests } = await play([[{ click: [50, 20] }, { key: 'enter' }], [{ done: 'not actually done' }]], world);
  assert.equal(result.kind, 'blocked');
  assert.match(result.reason, /foreground/i);
  assert.equal(result.metrics.dispatched, 0);
  assert.equal(requests.length, 1);
  assert.equal(world.closed, true);
});

test('an unresponsive background window stops without touching the real desktop', async () => {
  const world = new Fake('window');
  world.effect = false;
  const { result } = await play([[{ click: [5, 5] }]], world);
  assert.equal(result.kind, 'blocked');
  assert.match(result.reason, /foreground/i);
  assert.equal(result.metrics.dispatched, 2);
});

test('input without any visible effect ends as blocked instead of looping', async () => {
  const world = new Fake();
  world.effect = false;
  const { result, requests } = await play([[{ click: [5, 5] }]], world);
  assert.equal(result.kind, 'blocked');
  assert.match(told(requests[1]), /looks the same as before/);
  assert.equal(world.sent.length, 4);
});

test('questions are answered on the screen without input', async () => {
  const shown = [];
  const world = new Fake();
  const { result } = await play([[{ circle: [10, 10, 60, 40], label: 'here' }, { say: 'Turn it on here.' }, { done: 'Shown.' }]], world,
    { stage: { phase() {}, show: step => shown.push(step.kind), async review() {} } });
  assert.equal(result.kind, 'done');
  assert.deepEqual(shown, ['circle', 'say']);
  assert.deepEqual(sent(world), []);
});

test('a review pause comes before the step it announces, and stopping there prevents it', async () => {
  const world = new Fake();
  const { result } = await play([[{ review: 'Sending to Amy' }, { click: [5, 5] }]], world,
    { stage: { phase() {}, show() {}, review: async (_text, signal) => { await delay(10000, undefined, { signal }); } },
      during: async session => { while (session.status().phase !== 'reviewing') await delay(10); session.stop(); } });
  assert.equal(result.kind, 'stopped');
  assert.deepEqual(sent(world), []);
});

test('speech: the named app opens early, everything else waits for the whole sentence', async () => {
  const world = new Fake();
  const { result, requests } = await play([
    [{ open: 'Paint' }, { click: [1, 1] }],
    [{ click: [7, 7] }],
    [{ done: 'ok' }],
  ], world, { goal: '打開小畫家', speaking: true, during: async session => {
    while (!world.opened.length) await delay(10);
    await delay(200);
    assert.deepEqual(sent(world), []);
    session.hear('打開小畫家畫一隻貓', true);
  } });
  assert.equal(result.kind, 'done');
  assert.deepEqual(world.opened, ['Paint']);
  assert.deepEqual(world.sent.map(s => s.at), [[7, 7]]);
  assert.match(told(requests[1]), /complete request:\]\n打開小畫家畫一隻貓/);
});

test('a follow-up still knows what was said before', async () => {
  const talk = [];
  await play([[{ say: 'The switch is here.' }, { done: 'Shown.' }]], new Fake(), { goal: 'Where is dark mode?', talk });
  const { requests } = await play([[{ done: 'ok' }]], new Fake(), { goal: 'Turn it on for me', talk });
  const text = JSON.stringify(requests[0].input);
  assert.match(text, /Where is dark mode\?/);
  assert.match(text, /The switch is here/);
  assert.match(told(requests[0]), /Turn it on for me/);
});

test('planning only returns the steps and sends nothing', async () => {
  const world = new Fake();
  const { result } = await play([[{ click: [5, 5] }, { type: 'x' }]], world, { options: { execute: false } });
  assert.equal(result.kind, 'planned');
  assert.deepEqual(result.actions.map(a => a.kind), ['click', 'type']);
  assert.deepEqual(sent(world), []);
});

test('a page that finishes loading while the model thinks is looked at again before anything is sent', async () => {
  const world = new Fake();
  const { result, requests } = await play([
    async res => { await delay(900); if (!res.destroyed) await stream(res, [{ click: [1, 1] }]).catch(() => {}); },
    [{ done: 'loaded', proof: 'p' }],
  ], world, { during: async () => { await delay(150); world.light = 90; } });
  assert.equal(result.kind, 'done');
  assert.equal(result.answer, 'loaded');
  assert.deepEqual(sent(world), [], 'A step planned on the old picture must not run.');
  assert.equal(requests.length, 2);
  assert.equal(result.metrics.turns, 1);
  assert.ok(result.metrics.elapsedMs < 850, 'The old answer is not awaited.');
});

test('a view that never rests does not keep the model from answering', async () => {
  const world = new Fake();
  const film = setInterval(() => { world.light = (world.light + 40) % 240; }, 60);
  const { result, requests } = await play([res => delay(500).then(() => stream(res, [{ done: 'ok', proof: 'p' }]))], world);
  clearInterval(film);
  assert.equal(result.kind, 'done');
  assert.ok(requests.length <= 5, String(requests.length));
});

test('after acting, the model is told that its steps were sent', async () => {
  const world = new Fake();
  const { requests } = await play([[{ click: [5, 5] }, { type: 'hi' }], [{ done: 'ok', proof: 'p' }]], world);
  assert.match(told(requests[1]), /Sent: 2 steps, and the view changed.*do not send them again/);
});

test('a question written together with steps waits until the model has seen their effect', async () => {
  const world = new Fake();
  const { result, requests } = await play([[{ click: [5, 5] }, { ask: 'Did it work?' }], [{ done: 'It worked', proof: 'p' }]], world);
  assert.equal(result.kind, 'done');
  assert.equal(requests.length, 2);
  const { result: stuck } = await play([[{ ask: 'Which one?' }]], new Fake());
  assert.equal(stuck.kind, 'blocked');
  assert.equal(stuck.reason, 'Which one?');
});

test('a missing background image blocks even when a previous step has already run', async () => {
  for (const lostAt of [1, 2]) {
    const world = new Fake('window');
    const surface = world.views.get('notepad');
    const { observe } = surface;
    let looks = 0;
    surface.observe = async () => { if (++looks >= lostAt) throw new NeedsDesktop('The window cannot be seen in the background.'); return observe(); };
    const { result } = await play([[{ click: [5, 5] }], [{ done: 'x' }]], world);
    assert.equal(result.kind, 'blocked');
    assert.match(result.reason, /cannot be seen.*foreground/i);
    assert.equal(result.metrics.dispatched, lostAt - 1);
    assert.equal(world.closed, true);
  }
});
