import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConversationLedger } from '../dist/ledger.js';
import { Listener, joinSpeech } from '../dist/app/listen.js';
import { parseAccelerator } from '../dist/app/shortcut.js';

// The voice path doesn't touch the desktop. Keep native bindings out of Node on all hosts.
const hooks = registerHooks({
  resolve(name, context, next) {
    const stub = name === 'electron' ? 'export let shell, BrowserWindow, desktopCapturer, screen; export const utilityProcess = {};' :
      name.endsWith('/speech-model.js') ? 'export const speechReady = async () => true; export let fetchSpeech, speechFolder;' :
      name.endsWith('/win32.js') ? `
        export const watchForeground = () => ({enabled:0,close(){}}), foreground = () => 1;
        export const identify = window_id => ({window_id, pid: 2}), belongsTo = () => true;
        export let captureRect, desktopReachable, device, nonActivating, ownedBy, raise, refusesInput, standaloneWindow, toolWindow, windowAt, windowRect, wake;
      ` : undefined;
    return stub ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(name, context);
  },
});
const { Conductor } = await import('../dist/app/conductor.js');
const { Voice } = await import('../dist/app/voice.js');
const { utilityProcess } = await import('electron');
hooks.deregister();

test('only a standalone push-to-talk key can be ignored during foreground input', () => {
  for (const [key, vk] of [['F1', 0x70], ['F8', 0x77], ['F12', 0x7b], ['F24', 0x87], ['A', 65], ['9', 57]]) {
    assert.deepEqual(parseAccelerator(key), { key, modifiers: [], vks: [vk], nonModifierVk: vk });
  }
  assert.deepEqual(parseAccelerator('Alt+Shift+Space'), { key: 'Space', modifiers: ['alt', 'shift'], vks: [0x12, 0x10, 0x20] });
  assert.deepEqual(parseAccelerator('Control+Shift+V'), { key: 'V', modifiers: ['ctrl', 'shift'], vks: [0x11, 0x10, 0x56] });
  assert.deepEqual(parseAccelerator('Super+D'), { key: 'D', modifiers: ['meta'], vks: [[0x5b, 0x5c], 68] });
  assert.deepEqual(parseAccelerator('CommandOrControl+0'), parseAccelerator('Ctrl+0'));
  assert.deepEqual(parseAccelerator('Meta+D'), parseAccelerator('Super+D'));
  for (const bad of ['', 'Ctrl', 'Shift+', 'F0', 'F25', 'Ctrl+Control+A', 'V+P', 'Alt++Q', 'Foo+A']) assert.equal(parseAccelerator(bad), undefined);
});

test('speech joins CJK characters without gaps and separates English words', () => {
  assert.equal(joinSpeech('打開 ', ' 畫家'), '打開畫家');
  assert.equal(joinSpeech('open ', ' paint'), 'open paint');
  assert.equal(joinSpeech('打開', 'Paint'), '打開 Paint');
  assert.equal(joinSpeech('hello', ''), 'hello');
});

function recording() {
  const events = [], chunks = [];
  let result;
  const recognizer = {
    createStream: () => ({ acceptWaveform: input => chunks.push(input) }),
    isReady: () => false, getResult: () => result, isEndpoint: () => result.ended,
    reset: () => { result = { text: '' }; },
  };
  const listener = new Listener('', (...words) => events.push(words), recognizer, id => events.push(['flushed', id]));
  const say = (text, ended = false, id = 1) => { result = { text, ended }; listener.hear(new Float32Array(1600), id); };
  const release = (text, id = 1) => { result = { text }; listener.flush(id); };
  return { listener, events, chunks, say, release };
}

test('PTT accumulates across endpoints and sends one complete sentence including the last syllable on release', () => {
  const { listener, events, chunks, say, release } = recording();
  listener.setMode('ptt', 1);
  say('打 開');
  say('打 開', true);
  say('', true);
  say('畫家', true);
  say('畫一隻');
  assert.deepEqual(events, [['打開', false, 'ptt', 1], ['打開畫家', false, 'ptt', 1], ['打開畫家畫一隻', false, 'ptt', 1]]);
  release('畫一隻貓');
  assert.deepEqual(chunks.at(-1), { sampleRate: 16000, samples: new Float32Array(6400) });
  assert.deepEqual(events.slice(3), [['打開畫家畫一隻貓', true, 'ptt', 1], ['flushed', 1]]);
  release('');
  assert.deepEqual(events.slice(5), [['flushed', 1]]);
  listener.setMode('open', 2);
  say('HELLO', true, 2);
  assert.deepEqual(events.at(-1), ['hello', true, 'open', 2]);
});

test('stale audio and flushes cannot change the next PTT utterance', () => {
  const { listener, events, chunks, say, release } = recording();
  listener.setMode('ptt', 1);
  say('first', true);
  release('one');
  listener.setMode('ptt', 2);
  say('second', true, 2);
  say('stale', true, 1);
  release('late', 1);
  release('two', 2);
  assert.equal(chunks.length, 4);
  assert.deepEqual(events, [
    ['first', false, 'ptt', 1], ['first one', true, 'ptt', 1], ['flushed', 1],
    ['second', false, 'ptt', 2], ['flushed', 1], ['second two', true, 'ptt', 2], ['flushed', 2],
  ]);
});

async function microphone(t, coldPress) {
  const states = [], words = [], sent = [], notices = [];
  const child = new EventEmitter();
  child.postMessage = message => sent.push(message);
  child.kill = () => {};
  utilityProcess.fork = () => child;
  const voice = new Voice(false, {
    state: mic => states.push(mic), words: (...args) => words.push(args), coldPress,
    discarded: () => notices.push('discarded'),
  });
  t.after(() => voice.close());
  if (coldPress) voice.startPtt();
  else voice.start();
  await delay(0);
  const receive = message => child.emit('message', message);
  if (!coldPress) {
    receive({ type: 'ready' });
    assert.deepEqual(states.at(-1), { state: 'on', mode: 'open', id: 1 });
  }
  return { voice, states, words, sent, receive, notices };
}

test('a second press starts immediately and both releases finish before open mic resumes', async t => {
  const { voice, states, words, sent, receive } = await microphone(t);
  const samples = new Float32Array(1600);
  voice.startPtt();
  voice.endPtt();
  voice.hear(samples, 2);
  voice.startPtt();
  voice.flushedAudio(2);
  voice.hear(samples, 2); // A late IPC packet cannot become part of the next press.
  voice.hear(samples, 3);
  assert.deepEqual(sent.slice(-5), [
    { type: 'mode', mode: 'ptt', id: 2 }, { type: 'audio', samples, id: 2 }, { type: 'flush', id: 2 },
    { type: 'mode', mode: 'ptt', id: 3 }, { type: 'audio', samples, id: 3 },
  ]);
  receive({ type: 'words', text: 'old', final: false, mode: 'ptt', id: 2 });
  receive({ type: 'words', text: 'first', final: true, mode: 'ptt', id: 2 });
  receive({ type: 'flushed', id: 2 });
  assert.deepEqual(states.at(-1), { state: 'on', mode: 'ptt', id: 3 });
  voice.endPtt();
  voice.flushedAudio(3);
  receive({ type: 'words', text: 'second', final: true, mode: 'ptt', id: 3 });
  receive({ type: 'flushed', id: 3 });
  assert.deepEqual(words, [['', true, 'open'], ['first', true, 'ptt'], ['second', true, 'ptt']]);
  assert.deepEqual(states.at(-1), { state: 'on', mode: 'open', id: 4 });
});

test('a timed-out decode cannot submit words or close a later capture', async t => {
  const { voice, states, words, receive } = await microphone(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  voice.startPtt();
  voice.endPtt();
  voice.flushedAudio(2);
  voice.startPtt();
  t.mock.timers.tick(1501);
  receive({ type: 'words', text: 'late open', final: true, mode: 'open', id: 1 });
  receive({ type: 'words', text: 'late PTT', final: true, mode: 'ptt', id: 2 });
  receive({ type: 'flushed', id: 2 });
  receive({ type: 'words', text: 'current', final: false, mode: 'ptt', id: 3 });
  assert.deepEqual(words, [['', true, 'open'], ['current', false, 'ptt']]);
  assert.deepEqual(states.at(-1), { state: 'on', mode: 'ptt', id: 3 });
});

function task() {
  const events = [];
  const session = {
    steer: words => events.push(['steer', words]), stop: () => events.push(['stop']),
    hear: (words, final) => events.push(['hear', words, final]),
  };
  const bar = { send: message => events.push(message), window: { hookWindowMessage() {} } };
  const conductor = new Conductor({ bar });
  conductor.lease = { heard: () => events.push(['approved']), resume: () => events.push(['resume']) };
  conductor.request = (words, speaking = false) => {
    events.push(['request', words, speaking]);
    conductor.session = session;
    if (speaking) conductor.spoken = session;
  };
  return { conductor, events, session };
}

test('typed corrections resume a taken hold without approving stale input', async () => {
  const { conductor, events, session } = task();
  conductor.session = session;
  await Conductor.prototype.request.call(conductor, 'use the new view');
  assert.deepEqual(events, [['steer', 'use the new view'], ['resume']]);
  conductor.answerReview(true);
  assert.deepEqual(events.at(-1), ['approved']);
});

test('switching to PTT stops speculative speech rather than finishing the open-mic request', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const emptyFinal of [true, false]) {
    const { conductor, events } = task();
    conductor.hear('幫我打開', false);
    t.mock.timers.tick(430);
    if (emptyFinal) conductor.hear('', true, 'open');
    conductor.hear('改成', false, 'ptt');
    conductor.hear('改成記事本', false, 'ptt');
    t.mock.timers.tick(20000);
    assert.deepEqual(events.filter(Array.isArray), [['request', '幫我打開', true], ['stop']]);
  }
});

test('a voice final waits for a closing task and only starts in the same conversation', async () => {
  for (const reset of [false, true]) {
    const { conductor, events } = task();
    conductor.session = { steer() { throw new Error('This task has already ended.'); } };
    const finished = conductor.finished = Promise.withResolvers();
    conductor.hear('打開計算機', true, 'ptt');
    assert.deepEqual(events.filter(Array.isArray), []);
    conductor.session = undefined;
    if (reset) conductor.ledger = new ConversationLedger();
    finished.resolve();
    await finished.promise;
    assert.deepEqual(events.filter(Array.isArray), reset ? [] : [['request', '打開計算機', false]]);
  }
});

test('voice corrections neither guess stop intent nor resume a paused hold', () => {
  const { conductor, events, session } = task();
  conductor.session = session;
  conductor.hear('取消', false);
  conductor.hear('取消這個選項', true);
  conductor.hear('停止', true, 'ptt');
  assert.deepEqual(events.filter(Array.isArray), [['steer', '取消這個選項'], ['steer', '停止']]);
});

test('after speculative speech finishes, later sentences steer the same task', async () => {
  const { conductor, events } = task();
  conductor.hear('幫我打開', false);
  await delay(460);
  conductor.hear('幫我打開畫家', true);
  conductor.hear('改成記事本', true);
  assert.deepEqual(events.filter(Array.isArray), [['request', '幫我打開', true], ['hear', '幫我打開畫家', true], ['steer', '改成記事本']]);
});

test('PTT shows partial words but starts nothing before release; empty finals only clear the live line', async () => {
  const { conductor, events } = task();
  conductor.hear('打開小畫家', false, 'ptt');
  await delay(460);
  conductor.hear('', true, 'ptt');
  assert.deepEqual(events, [{ type: 'words', text: '打開小畫家', final: false }, { type: 'words', text: '', final: true }]);
  conductor.hear('打開小畫家畫一隻貓', true, 'ptt');
  assert.deepEqual(events.at(-1), ['request', '打開小畫家畫一隻貓', false]);
});

test('releasing before the recognizer is ready preserves the first press without reopening the mic', async t => {
  const { voice, states, words, sent, receive } = await microphone(t, () => () => true);
  const first = new Float32Array(1600).fill(.5), tail = new Float32Array(128).fill(.25);
  voice.hear(first, 1);
  voice.endPtt();
  voice.hear(tail, 1);
  voice.flushedAudio(1);
  assert.equal(states.at(-1).state, 'flushing');
  assert.equal(sent.filter(m => m.type === 'audio').length, 0);
  receive({ type: 'ready' });
  assert.deepEqual(sent.slice(-4), [
    { type: 'mode', mode: 'ptt', id: 1 }, { type: 'audio', samples: first, id: 1 },
    { type: 'audio', samples: tail, id: 1 }, { type: 'flush', id: 1 },
  ]);
  receive({ type: 'words', mode: 'ptt', id: 1, text: '不要送出', final: true });
  receive({ type: 'flushed', id: 1 });
  assert.deepEqual(words, [['不要送出', true, 'ptt']]);
  assert.equal(states.filter(s => s.state === 'on').length, 1);
  assert.equal(states.at(-1).state, 'off');
});

test('a canceled or expired first press never becomes a command in the next task', async t => {
  for (const reason of ['changed', 'timeout', 'overflow', 'replaced', 'replacedAfterReady', 'empty']) {
    let current = true;
    const { voice, states, words, receive } = await microphone(t, () => () => current);
    voice.hear(new Float32Array(1600), 1);
    if (reason === 'overflow') {
      for (let i = 0; i < 20; i++) voice.hear(new Float32Array(1600), 1);
    } else {
      if (reason === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
      voice.endPtt();
      voice.flushedAudio(1);
      if (reason === 'timeout') {
        t.mock.timers.tick(1501);
        t.mock.timers.reset();
      }
      if (reason === 'replaced') voice.startPtt();
    }
    receive({ type: 'ready' });
    if (reason === 'changed') current = false;
    if (reason === 'replacedAfterReady') voice.startPtt();
    if (reason === 'empty') receive({ type: 'flushed', id: 1 });
    receive({ type: 'words', mode: 'ptt', id: 1, text: 'old', final: true });
    receive({ type: 'flushed', id: 1 });
    assert.ok(states.some(s => s.reason === 'discarded'), reason);
    assert.deepEqual(words, [], reason);
    assert.equal(states.at(-1).state, reason.startsWith('replaced') ? 'on' : 'off');
  }
});

test('discarding a held first press waits for release before honoring the open mic toggle', async t => {
  for (const toggle of ['before', 'after', 'muted']) {
    let current = true;
    const { voice, states, words, sent, receive } = await microphone(t, () => () => current);
    if (toggle !== 'after') {
      receive({ type: 'ready' });
      voice.start();
    }
    current = false;
    voice.hear(new Float32Array(1600), 1);
    if (toggle === 'after') {
      voice.start();
      receive({ type: 'ready' });
    }
    if (toggle === 'muted') voice.stop();
    assert.equal(states.at(-1).state, 'off');
    assert.ok(!states.some(s => s.mode === 'open'), 'the tail belongs to the discarded press');
    voice.endPtt();
    voice.hear(new Float32Array(1600), 1);
    receive({ type: 'words', mode: 'ptt', id: 1, text: 'discarded', final: true });
    assert.ok(!sent.some(m => m.type === 'audio'));
    assert.deepEqual(words, []);
    if (toggle === 'muted') assert.equal(states.at(-1).state, 'off');
    else assert.deepEqual(states.at(-1), { state: 'on', mode: 'open', id: 2 });
  }
});

test('releasing after warm-up queues the first command ahead of an immediate second press', async t => {
  for (const ack of ['before', 'after']) {
    const { voice, states, words, sent, receive } = await microphone(t, () => () => true);
    voice.hear(new Float32Array(1600), 1);
    receive({ type: 'ready' });
    voice.endPtt();
    if (ack === 'before') voice.flushedAudio(1);
    voice.startPtt();
    if (ack === 'after') voice.flushedAudio(1);
    voice.hear(new Float32Array(1600), 2);
    assert.deepEqual(sent.slice(1).map(m => [m.type, m.id]),
      [['mode', 1], ['audio', 1], ['flush', 1], ['mode', 2], ['audio', 2]]);
    receive({ type: 'words', mode: 'ptt', id: 1, text: 'first', final: true });
    receive({ type: 'flushed', id: 1 });
    assert.deepEqual(states.at(-1), { state: 'on', mode: 'ptt', id: 2 });
    voice.endPtt();
    voice.flushedAudio(2);
    receive({ type: 'words', mode: 'ptt', id: 2, text: 'second', final: true });
    receive({ type: 'flushed', id: 2 });
    assert.deepEqual(words, [['first', true, 'ptt'], ['second', true, 'ptt']]);
    assert.ok(!states.some(s => s.reason === 'discarded'));
  }
});

test('a new chat stays clear of old speech and discard notices, even during the next press', async t => {
  for (const when of ['held', 'loading', 'next']) {
    const bar = { window: { hookWindowMessage() {} }, promote() {}, send() {} };
    const conductor = new Conductor({ bar, overlay: { erase() {} } });
    const { voice, states, words, notices, receive } = await microphone(t, () => conductor.coldPress());
    voice.hear(new Float32Array(1600), 1);
    if (when !== 'loading') receive({ type: 'ready' });
    if (when !== 'held') {
      voice.endPtt();
      voice.flushedAudio(1);
    }
    conductor.reset();
    if (when === 'loading') receive({ type: 'ready' });
    if (when === 'next') voice.startPtt();
    receive({ type: 'words', mode: 'ptt', id: 1, text: 'old preview', final: false });
    if (when === 'held') voice.endPtt();
    receive({ type: 'flushed', id: 1 });
    assert.deepEqual(words, []);
    assert.deepEqual(notices, []);
    assert.ok(!states.some(s => s.state === 'failed'));
    assert.equal(states.at(-1).state, when === 'next' ? 'on' : 'off');
  }
});

test('discarding an invalid first decode reports it without stopping the next recording', async t => {
  for (const reason of ['changed', 'empty', 'expired']) {
    let current = true;
    const { voice, states, words, notices, receive } = await microphone(t, () => () => current);
    if (reason === 'expired') t.mock.timers.enable({ apis: ['setTimeout'] });
    voice.hear(new Float32Array(1600), 1);
    receive({ type: 'ready' });
    voice.endPtt();
    voice.startPtt();
    if (reason === 'changed') current = false;
    if (reason === 'empty') receive({ type: 'flushed', id: 1 });
    if (reason === 'expired') {
      t.mock.timers.tick(1501);
      t.mock.timers.reset();
    }
    receive({ type: 'words', mode: 'ptt', id: 1, text: 'stale', final: true });
    receive({ type: 'flushed', id: 1 });
    assert.deepEqual(notices, ['discarded']);
    assert.deepEqual(states.at(-1), { state: 'on', mode: 'ptt', id: 2 });
    voice.endPtt();
    voice.flushedAudio(2);
    receive({ type: 'words', mode: 'ptt', id: 2, text: 'current', final: true });
    receive({ type: 'flushed', id: 2 });
    assert.deepEqual(words, [['current', true, 'ptt']]);
  }
});
