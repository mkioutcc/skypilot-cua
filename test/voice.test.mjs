import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConversationLedger } from '../dist/ledger.js';
import { Listener, joinSpeech, loadListener, normalizeSpeech } from '../dist/app/listen.js';
import { parseAccelerator } from '../dist/app/shortcut.js';

// The voice path doesn't touch the desktop. Keep native bindings out of Node on all hosts.
const hooks = registerHooks({
  resolve(name, context, next) {
    const stub = name === 'electron' ? 'export let shell, BrowserWindow, desktopCapturer, screen; export const utilityProcess = {};' :
      name.endsWith('/speech-model.js') ? 'export const speechReady = async () => true; export let fetchSpeech; export const speechPaths = () => ({});' :
      name.endsWith('/win32.js') ? 'export const watchForeground = () => ({enabled:0,close(){}}); export let belongsTo, captureRect, desktopReachable, device, foreground, identify, nonActivating, ownedBy, raise, refusesInput, standaloneWindow, toolWindow, windowAt, windowRect, windowVisible, wake;' : undefined;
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

test('speech keeps English casing, drops control tags and closes Chinese gaps', () => {
  assert.equal(normalizeSpeech('<|zh|><|NEUTRAL|><|Speech|>打 開   Chrome <|en|>GitHub PR VS Code  CSV '), '打開 Chrome GitHub PR VS Code CSV');
});

function recording(engine = 'light') {
  const events = [], chunks = [], options = [], segments = [];
  let text;
  const recognizer = {
    createStream: () => ({ acceptWaveform: input => chunks.push(input), setOption: (...args) => options.push(args) }),
    decode() {}, getResult: () => ({ text }),
  };
  const vad = {
    reset() {}, acceptWaveform() {}, isDetected: () => true, isEmpty: () => !segments.length,
    front: () => segments[0], pop: () => segments.shift(),
  };
  const listener = new Listener(engine, recognizer, vad, (...words) => events.push(words), id => events.push(['flushed', id]));
  const say = (result, id = 1, length = 14400) => { text = result; listener.hear(new Float32Array(length).fill(.1), id); };
  const release = (result, id = 1) => { text = result; listener.flush(id); };
  return { listener, events, chunks, options, segments, say, release };
}

test('PTT previews changed phrases and submits the whole recording once, including the last syllable', () => {
  const { listener, events, chunks, say, release } = recording();
  listener.setMode('ptt', 1);
  say('打 開');
  say('打 開');
  say('打開畫家');
  say('打開畫家畫一隻');
  say('', 1, 380);
  assert.deepEqual(events, [['打開', false, 'ptt', 1], ['打開畫家', false, 'ptt', 1], ['打開畫家畫一隻', false, 'ptt', 1]]);
  release('打開畫家畫一隻貓');
  assert.deepEqual(chunks.at(-1), { sampleRate: 16000, samples: new Float32Array(14400 * 4 + 380).fill(.1) });
  assert.deepEqual(events.slice(3), [['打開畫家畫一隻貓', true, 'ptt', 1], ['flushed', 1]]);
  release('');
  assert.deepEqual(events.slice(5), [['flushed', 1]]);
});

test('open mic previews light speech but only submits complete VAD segments', () => {
  const { listener, events, chunks, segments, say } = recording();
  listener.setMode('open', 2);
  say('HELLO', 2, 16000);
  assert.deepEqual(events, [['HELLO', false, 'open', 2]]);
  segments.push({ samples: new Float32Array(12345) }, { samples: new Float32Array(5678) });
  say('Chrome', 2, 1600);
  assert.deepEqual(chunks.map(c => c.samples.length), [16000, 12345, 5678]);
  assert.deepEqual(events.slice(1), [['Chrome', true, 'open', 2], ['Chrome', true, 'open', 2]]);
});

// Reuse the optional "打開小畫家畫一隻貓" WAV from the desktop speech test.
// Release on the last syllable instead of waiting for the live transcript.
if (process.env.SKYPILOT_TEST_WAV) test('releasing PTT immediately after the last syllable still submits it once', async t => {
  const wav = resolve(process.env.SKYPILOT_TEST_WAV);
  const folder = process.env.SKYPILOT_TEST_SPEECH ?? join(homedir(), '.skypilot', 'speech', 'sense-voice-zh-en');
  const vadPath = join(folder, '..', 'vad', 'silero_vad.onnx');
  if (!existsSync(wav) || !existsSync(vadPath) || !['model.int8.onnx', 'tokens.txt'].every(file => existsSync(join(folder, file))))
    return t.skip('Needs the speech model and a recording.');
  const { readWave } = (await import('sherpa-onnx-node')).default;
  const { sampleRate, samples } = readWave(wav);
  if (sampleRate !== 16000) return t.skip('Needs a 16 kHz mono recording.');
  const end = samples.findLastIndex(value => Math.abs(value) > .004) + 1;
  assert.ok(end > 0);
  const finals = [];
  const listener = loadListener('light', folder, vadPath, (text, final) => { if (final) finals.push(text); }, () => {});
  await listener.useTraditional();
  listener.setMode('ptt', 1);
  for (let i = 0; i < end; i += 1600) listener.hear(samples.subarray(i, Math.min(i + 1600, end)), 1);
  assert.equal(finals.length, 0);
  listener.flush(1);
  assert.deepEqual(finals.map(t => t.replace(/\p{P}/gu, '')), ['打開小畫家畫一隻貓']);
});

test('stale audio and flushes cannot change the next PTT utterance', () => {
  const { listener, events, chunks, say, release } = recording();
  listener.setMode('ptt', 1);
  say('first');
  release('one');
  listener.setMode('ptt', 2);
  say('second', 2);
  say('stale', 1);
  release('late', 1);
  release('two', 2);
  assert.equal(chunks.length, 4);
  assert.deepEqual(events, [
    ['first', false, 'ptt', 1], ['one', true, 'ptt', 1], ['flushed', 1],
    ['second', false, 'ptt', 2], ['flushed', 1], ['two', true, 'ptt', 2], ['flushed', 2],
  ]);
});

async function microphone(t) {
  const states = [], words = [], sent = [];
  const child = new EventEmitter();
  child.postMessage = message => sent.push(message);
  child.kill = () => {};
  utilityProcess.fork = () => child;
  const voice = new Voice(false, { state: mic => states.push(mic), words: (...args) => words.push(args) });
  t.after(() => voice.close());
  voice.start();
  await delay(0);
  const receive = message => child.emit('message', message);
  receive({ type: 'ready' });
  assert.deepEqual(states.at(-1), { state: 'on', mode: 'open', id: 1 });
  return { voice, states, words, sent, receive };
}

test('Traditional Chinese PTT uses context across pauses, never across presses', async () => {
  const { listener, events, chunks, options, say, release } = recording('accurate');
  await listener.useTraditional();
  listener.setMode('ptt', 1, ['GitHub', 'VS Code']);
  say('看看头');
  say('发');
  assert.equal(chunks.length, 0);
  release('看看头 发的颜色');
  listener.setMode('ptt', 2, ['Chrome']);
  say('开', 2);
  say('stale', 1);
  release('开发工具', 2);
  assert.deepEqual(chunks.map(c => c.samples.length), [28800, 14400]);
  assert.deepEqual(options, [['hotwords', 'GitHub,VS Code'], ['hotwords', 'Chrome']]);
  assert.deepEqual(events, [
    ['看看頭髮的顏色', true, 'ptt', 1], ['flushed', 1], ['開發工具', true, 'ptt', 2], ['flushed', 2],
  ]);
});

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

test('stop discards a held correction and its late result without clearing the next press', async t => {
  for (const hasWords of [true, false]) {
    const { voice, states, words, receive } = await microphone(t);
    const { conductor, events } = task(() => voice.cancelPtt());
    voice.startPtt();
    conductor.stop();
    assert.deepEqual(events.at(-1), { type: 'words', text: '', final: true });
    receive({ type: 'words', text: 'old', final: false, mode: 'ptt', id: 2 });
    voice.endPtt();
    voice.flushedAudio(2);
    voice.startPtt();
    receive({ type: 'words', text: 'new', final: false, mode: 'ptt', id: 3 });
    voice.endPtt();
    voice.flushedAudio(3);
    if (hasWords) receive({ type: 'words', text: 'old', final: true, mode: 'ptt', id: 2 });
    receive({ type: 'flushed', id: 2 });
    receive({ type: 'words', text: 'new request', final: true, mode: 'ptt', id: 3 });
    receive({ type: 'flushed', id: 3 });
    assert.deepEqual(words, [['', true, 'open'], ['new', false, 'ptt'], ['new request', true, 'ptt']]);
    assert.deepEqual(states.at(-1), { state: 'on', mode: 'open', id: 4 });
  }
});

function task(cancelPtt) {
  const events = [];
  const session = {
    steer: words => events.push(['steer', words]), stop: () => events.push(['stop']),
    hear: (words, final) => events.push(['hear', words, final]),
  };
  const bar = { send: message => events.push(message), window: { hookWindowMessage() {} } };
  const conductor = new Conductor({ bar, cancelPtt, preferences: () => ({ contextBudget: 'standard' }) });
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
    conductor.hear('幫我打開小畫家', false);
    t.mock.timers.tick(430);
    if (emptyFinal) conductor.hear('', true, 'open');
    conductor.hear('改成', false, 'ptt');
    conductor.hear('改成記事本', false, 'ptt');
    t.mock.timers.tick(20000);
    assert.deepEqual(events.filter(Array.isArray), [['request', '幫我打開小畫家', true], ['stop']]);
  }
});

test('a PTT final waits for natural closure but cannot start after stop or reset', async () => {
  for (const ending of ['natural', 'stop', 'reset']) {
    const { conductor, events } = task();
    conductor.session = { steer() { throw new Error('This task has already ended.'); } };
    const finished = conductor.finished = Promise.withResolvers();
    conductor.hear('打開計算機', true, 'ptt');
    assert.deepEqual(events.filter(Array.isArray), []);
    conductor.session = undefined;
    if (ending === 'stop') conductor.stop();
    if (ending === 'reset') conductor.ledger = new ConversationLedger();
    finished.resolve();
    await finished.promise;
    assert.deepEqual(events.filter(Array.isArray), ending === 'natural' ? [['request', '打開計算機', false]] : []);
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

test('an incomplete lead-in waits for a destination, then later sentences steer the same task', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { conductor, events } = task();
  for (const phrase of ['Can you open', '請幫我打開', '幫我打開小']) {
    conductor.hear(phrase, false);
    t.mock.timers.tick(1000);
    assert.deepEqual(events.filter(Array.isArray), []);
  }
  conductor.hear('幫我打開小畫家', false);
  t.mock.timers.tick(220);
  conductor.hear('幫我打開小畫家畫一隻貓', true);
  conductor.hear('改成記事本', true);
  assert.deepEqual(events.filter(Array.isArray), [['request', '幫我打開小畫家', true], ['hear', '幫我打開小畫家畫一隻貓', true], ['steer', '改成記事本']]);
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
