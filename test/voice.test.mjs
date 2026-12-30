import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { registerHooks } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CloudSpeechBackend, cloudApiRoot, encodeWav16k, isRealtimeSpeechModel, resample16kTo24k, SpeechGate, testCloudSpeech } from '../dist/app/cloud-speech.js';
import { ConversationLedger } from '../dist/ledger.js';
import { Listener, joinSpeech, loadListener, normalizeSpeech } from '../dist/app/listen.js';
import { parseAccelerator } from '../dist/app/shortcut.js';

// The voice path doesn't touch the desktop. Keep native bindings out of Node on all hosts.
const hooks = registerHooks({
  resolve(name, context, next) {
    const stub = name === 'electron' ? 'export let shell, BrowserWindow, desktopCapturer, screen; export const utilityProcess = {};' :
      name.endsWith('/speech-model.js') ? 'export const speechReady = async () => true; export let fetchSpeech; export const speechPaths = () => ({});' :
      name.endsWith('/win32.js') ? 'export const productNames = () => [], watchForeground = () => ({enabled:0,close(){}}); export let belongsTo, captureRect, desktopReachable, device, foreground, identify, nonActivating, ownedBy, raise, refusesInput, standaloneWindow, toolWindow, windowAt, windowRect, windowVisible, wake;' : undefined;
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

function recording(engine = 'light', now) {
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
  const listener = new Listener(engine, recognizer, vad, (...words) => events.push(words), id => events.push(['flushed', id]), now);
  const say = (result, id = 1, length = 14400, deferPreview = false) => {
    text = result;
    listener.hear(new Float32Array(length).fill(.1), id, deferPreview);
  };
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

for (const mode of ['ptt', 'open']) {
  test(`light ${mode} stops previews after 10 seconds but submits the whole utterance`, () => {
    const { listener, events, chunks, segments, say, release } = recording();
    listener.setMode(mode, 1);
    say('ten seconds', 1, 160000);
    say('eleven seconds', 1, 16000);
    say('twelve seconds', 1, 16000);
    if (mode === 'ptt') release('complete');
    else {
      segments.push({ samples: new Float32Array(192000).fill(.1) });
      say('complete', 1, 1600);
    }
    assert.deepEqual(chunks.map(c => c.samples.length), [160000, 192000]);
    assert.deepEqual(events.slice(0, 2), [['ten seconds', false, mode, 1], ['complete', true, mode, 1]]);
  });

  test(`light ${mode} waits for 1.6 seconds of audio after a 400 ms preview`, () => {
    let clock = 0;
    const { listener, chunks, say } = recording('light', () => clock += 400);
    listener.setMode(mode, 1);
    say('first', 1, 16000);
    say('too soon');
    say('still early', 1, 11199);
    assert.equal(chunks.length, 1);
    say('second', 1, 1);
    assert.deepEqual(chunks.map(c => c.samples.length), [16000, 41600]);
    listener.setMode(mode, 2);
    say('new utterance', 2, 16000);
    assert.equal(chunks.length, 3);
  });
}

test('deferred frames share one preview of the latest audio, and release cancels the next preview', () => {
  const { listener, events, chunks, say, release } = recording();
  listener.setMode('ptt', 1);
  say('first', 1, 14400, true);
  say('latest', 1, 14400, true);
  assert.equal(chunks.length, 0);
  listener.runPreview();
  listener.runPreview();
  assert.deepEqual(chunks.map(c => c.samples.length), [28800]);
  say('pending', 1, 14400, true);
  release('complete');
  listener.runPreview();
  assert.deepEqual(chunks.map(c => c.samples.length), [28800, 43200]);
  assert.deepEqual(events, [['latest', false, 'ptt', 1], ['complete', true, 'ptt', 1], ['flushed', 1]]);
});

test('queued previews expire at the window limit, mode switch and VAD boundary', () => {
  const { listener, chunks, segments, say } = recording();
  listener.setMode('ptt', 1);
  say('pending', 1, 160000, true);
  say('over limit', 1, 1, true);
  listener.runPreview();
  listener.setMode('ptt', 2);
  say('old press', 2, 14400, true);
  listener.setMode('open', 3);
  listener.runPreview();
  say('pending segment', 3, 16000, true);
  segments.push({ samples: new Float32Array(17000) });
  say('complete', 3, 1600, true);
  listener.runPreview();
  assert.deepEqual(chunks.map(c => c.samples.length), [17000]);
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
  t.mock.timers.tick(5001);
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

test('speech endpoints accept only HTTPS or local HTTP and normalize API suffixes', () => {
  for (const suffix of ['', '/', '/responses', '/chat/completions/', '/audio/transcriptions', '/realtime']) {
    assert.equal(cloudApiRoot('https://example.org/v1' + suffix), 'https://example.org/v1');
  }
  assert.equal(cloudApiRoot('http://[::1]:1234/'), 'http://[::1]:1234');
  for (const bad of ['http://example.org', 'https://u:p@example.org', 'https://example.org/?key=x', 'https://example.org/#x', 'file:///x']) {
    assert.throws(() => cloudApiRoot(bad));
  }
  assert.equal(isRealtimeSpeechModel('gpt-REALTIME-whisper'), true);
  assert.equal(isRealtimeSpeechModel('whisper-1'), false);
});

test('cloud audio is mono PCM16 WAV or linearly interpolated 24 kHz PCM', () => {
  const wav = encodeWav16k(Float32Array.of(-2, 0, .5, 2));
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.deepEqual([20, 22, 34].map(i => wav.readUInt16LE(i)), [1, 1, 16]);
  assert.deepEqual([24, 28, 40].map(i => wav.readUInt32LE(i)), [16000, 32000, 8]);
  assert.deepEqual([44, 46, 48, 50].map(i => wav.readInt16LE(i)), [-32768, 0, 16384, 32767]);
  assert.deepEqual([...resample16kTo24k(Float32Array.of(0, 1, 0, -1))], [0, 21845, 21845, 0, -21845, -32768]);
});

const frame = (value = .1) => new Float32Array(1600).fill(value);
test('the cloud gate rejects silence and clicks and retains the lead-in and trailing pause', () => {
  const gate = new SpeechGate();
  for (const volume of [...Array(40).fill(0), .9, ...Array(10).fill(0), .001, .002, .003, .1, .01, .1, ...Array(8).fill(0)]) {
    assert.equal(gate.accept(frame(volume)), undefined);
  }
  const segment = gate.accept(frame(0));
  assert.equal(segment.length, 15 * 1600);
  assert.deepEqual(segment.slice(0, 1600), frame(.001));
  assert.deepEqual(segment.slice(-1600), frame(0));
  for (let i = 1; i < 250; i++) assert.equal(gate.accept(frame()), undefined);
  assert.equal(gate.accept(frame()).length, 400000);
});

async function service(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, provider: { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'test-secret', model: 'whisper-1' } };
}

async function cloud(t, provider) {
  const events = [];
  const backend = new CloudSpeechBackend(async () => provider, true, {
    ready() {}, words: (...args) => events.push(args), flushed: id => events.push(['flushed', id]), failed: reason => events.push(['failed', reason]),
  });
  t.after(() => backend.close());
  await backend.start();
  return { backend, events };
}

async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('No speech response');
}

test('HTTP speech posts only gated audio or a released press with WAV, hotwords and a Traditional hint', async t => {
  const uploads = [];
  const { provider } = await service(t, async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/audio/transcriptions');
    assert.equal(req.headers.authorization, 'Bearer test-secret');
    const form = await new Response(req, { headers: req.headers }).formData();
    const file = form.get('file');
    assert.equal(file.name, 'speech.wav');
    assert.equal(file.type, 'audio/wav');
    assert.equal(form.get('model'), 'whisper-1');
    const bytes = Buffer.from(await file.arrayBuffer());
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    uploads.push([form.get('prompt'), bytes.length]);
    if (uploads.length === 3) return res.end('打 开 Chrome');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ text: '<|zh|>头 发 GitHub' }));
  });
  assert.ok(await testCloudSpeech(provider) >= 0);
  const { backend, events } = await cloud(t, provider);
  backend.setMode('open', 1, ['GitHub']);
  for (let i = 0; i < 25; i++) backend.hear(frame(0), 1);
  for (let i = 0; i < 4; i++) backend.hear(frame(), 1);
  assert.equal(uploads.length, 1);
  for (let i = 0; i < 9; i++) backend.hear(frame(0), 1);
  await until(() => events.length === 1);
  backend.setMode('ptt', 2, ['Chrome']);
  backend.hear(frame(), 1);
  backend.hear(frame(), 2);
  assert.equal(uploads.length, 2);
  backend.flush(2);
  await until(() => events.length === 3);
  assert.deepEqual(events, [['頭髮 GitHub', true, 'open', 1], ['打開 Chrome', true, 'ptt', 2], ['flushed', 2]]);
  assert.deepEqual(uploads, [[null, 16044], ['GitHub,繁體中文', 51244], ['Chrome,繁體中文', 3244]]);
});

for (const type of ['transcription', 'realtime']) test('Realtime ' + type + ' streams held audio, retries unsupported prompts and reuses a warm socket', async t => {
  const { server, provider } = await service(t);
  provider.model = 'gpt-realtime-whisper';
  const ws = new WebSocketServer({ server });
  t.after(() => ws.close());
  let connections = 0, prompts = 0, commits = 0, bytes = 0;
  ws.on('connection', (socket, req) => {
    connections++;
    assert.equal(req.url, '/v1/realtime?intent=transcription');
    assert.equal(req.headers.authorization, 'Bearer test-secret');
    const send = message => socket.send(JSON.stringify(message));
    send({ type: type === 'realtime' ? 'session.created' : 'transcription_session.created', session: { type } });
    socket.on('message', raw => {
      const m = JSON.parse(raw);
      if (m.type === 'session.update') {
        assert.equal(m.session.type, type);
        const input = m.session.audio.input;
        assert.deepEqual(input.format, { type: 'audio/pcm', rate: 24000 });
        assert.equal(input.turn_detection, null);
        assert.equal(input.transcription.model, provider.model);
        if (input.transcription.prompt) {
          prompts++;
          return send({ type: 'error', error: { param: 'transcription.prompt', message: 'Unsupported' } });
        }
        return send({ type: 'session.updated' });
      }
      if (m.type === 'input_audio_buffer.append') {
        const size = Buffer.from(m.audio, 'base64').length;
        assert.ok(size > 0 && size <= 48000);
        if (!bytes) send({ type: 'conversation.item.input_audio_transcription.delta', delta: '打' });
        bytes += size;
        return;
      }
      assert.equal(m.type, 'input_audio_buffer.commit');
      commits++;
      const prefix = 'conversation.item.input_audio_transcription.';
      if (commits === 3) {
        if (type === 'realtime') return socket.close();
        return send({ type: prefix + 'failed' });
      }
      if (commits > 1) send({ type: prefix + 'delta', delta: '打' });
      send({ type: prefix + 'delta', delta: ' 开' });
      send({ type: prefix + 'completed', transcript: '打 开 GitHub ' + commits });
    });
  });
  assert.ok(await testCloudSpeech(provider) >= 0);
  const { backend, events } = await cloud(t, provider);
  backend.setMode('ptt', 1, ['GitHub']);
  backend.hear(new Float32Array(17600).fill(.2), 1);
  await until(() => bytes === 52800 && events.length === 1);
  assert.deepEqual(events[0], ['打', false, 'ptt', 1]);
  assert.equal(commits, 0);
  for (const id of [1, 2]) {
    if (id === 2) backend.setMode('ptt', id, ['Chrome']);
    backend.hear(frame(), id);
    backend.flush(id);
  }
  await until(() => events.length >= 8);
  assert.equal(bytes, 62400);
  assert.equal(prompts, 1);
  assert.equal(connections, 2, 'one probe and one warm transcription socket');
  assert.deepEqual(events, [1, 2].flatMap(id => [
    ['打', false, 'ptt', id], ['打開', false, 'ptt', id], ['打開 GitHub ' + id, true, 'ptt', id], ['flushed', id],
  ]));
  backend.setMode('ptt', 3);
  backend.hear(frame(), 3);
  backend.flush(3);
  await until(() => events.length === 10);
  assert.deepEqual(events.slice(-2), [['failed', 'cloud'], ['flushed', 3]]);
});

test('switching engines retires the old capture and reports cloud failures without exposing credentials', async t => {
  const { provider } = await service(t, (_req, res) => { res.writeHead(401); res.end('test-secret'); });
  await assert.rejects(testCloudSpeech(provider), error => /401/.test(error.message) && !error.message.includes(provider.apiKey));
  const { voice, states, words, receive } = await microphone(t);
  voice.configure({ engine: 'cloud', connect: async () => provider });
  assert.deepEqual(states.at(-1), { state: 'off' });
  voice.startPtt();
  await until(() => states.at(-1).state === 'on');
  receive({ type: 'words', text: 'stale', final: true, mode: 'open', id: 1 });
  voice.hear(frame(), 2);
  voice.endPtt();
  voice.flushedAudio(2);
  await until(() => states.at(-1).state === 'failed');
  assert.deepEqual(states.at(-1), { state: 'failed', reason: 'cloud' });
  assert.equal(words.some(([text]) => text), false);
  voice.configure({ engine: 'accurate' });
  voice.startPtt();
  await delay(0);
  receive({ type: 'ready' });
  assert.deepEqual(states.at(-1), { state: 'on', mode: 'ptt', id: 3 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  voice.endPtt();
  voice.flushedAudio(3);
  t.mock.timers.tick(24999);
  assert.equal(voice.listening, true);
  t.mock.timers.tick(1);
  assert.equal(voice.listening, false);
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

test('speech hints include only short distinct app names, not window titles or system hosts', () => {
  const { conductor } = task();
  conductor.userWindow = { app_name: 'Chrome.exe' };
  conductor.focus.snapshot = () => ['chrome', 'VS Code', 'ShellHost', 'ApplicationFrameHost.exe', 'x,y', '', 'GitHub'].map(app_name => ({ app_name, title: 'private' }));
  assert.deepEqual(conductor.recentApps(), ['Chrome', 'VS Code', 'GitHub']);
});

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
