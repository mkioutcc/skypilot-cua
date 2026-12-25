import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Listener, joinSpeech } from '../dist/app/listen.js';
import { parseAccelerator } from '../dist/app/shortcut.js';

// The voice path doesn't touch the desktop. Keep native bindings out of Node on all hosts.
const hooks = registerHooks({
  resolve(name, context, next) {
    const stub = name === 'electron' ? 'export let shell, BrowserWindow, desktopCapturer, screen;' :
      name.endsWith('/win32.js') ? 'export let belongsTo, captureRect, desktopReachable, device, foreground, identify, nonActivating, ownedBy, raise, refusesInput, windowAt, windowRect, wake;' : undefined;
    return stub ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(name, context);
  },
});
const { Conductor } = await import('../dist/app/conductor.js');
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
  const listener = new Listener('', (...words) => events.push(words), recognizer, () => events.push('flushed'));
  const say = (text, ended = false) => { result = { text, ended }; listener.hear(new Float32Array(1600)); };
  const release = text => { result = { text }; listener.flush(); };
  return { listener, events, chunks, say, release };
}

test('PTT accumulates across endpoints and sends one complete sentence including the last syllable on release', () => {
  const { listener, events, chunks, say, release } = recording();
  listener.setMode('ptt');
  say('打 開');
  say('打 開', true);
  say('', true);
  say('畫家', true);
  say('畫一隻');
  assert.deepEqual(events, [['打開', false, 'ptt'], ['打開畫家', false, 'ptt'], ['打開畫家畫一隻', false, 'ptt']]);
  release('畫一隻貓');
  assert.deepEqual(chunks.at(-1), { sampleRate: 16000, samples: new Float32Array(6400) });
  assert.deepEqual(events.slice(3), [['打開畫家畫一隻貓', true, 'ptt'], 'flushed']);
  release('');
  assert.deepEqual(events.slice(5), ['flushed']);
  listener.setMode('open');
  say('HELLO', true);
  assert.deepEqual(events.at(-1), ['hello', true, 'open']);
});

function task() {
  const events = [];
  const session = {
    steer: words => events.push(['steer', words]), stop: () => events.push(['stop']),
    hear: (words, final) => events.push(['hear', words, final]),
  };
  const bar = { send: message => events.push(message), window: { hookWindowMessage() {} } };
  const conductor = new Conductor({ bar });
  conductor.lease = { heard: () => events.push(['resumed']) };
  conductor.request = (words, speaking = false) => {
    events.push(['request', words, speaking]);
    conductor.session = session;
    if (speaking) conductor.spoken = session;
  };
  return { conductor, events, session };
}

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
