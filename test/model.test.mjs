import test from 'node:test';
import assert from 'node:assert/strict';
import { brief, parseStep } from '../dist/contract.js';
import { ObjectScanner, think } from '../dist/model.js';
import { stream, withRouter } from './router.mjs';

const view = { width: 800, height: 600 };
const step = raw => parseStep(raw, view);

async function ask(env, signal = AbortSignal.timeout(15000)) {
  const steps = [];
  const config = { url: env.SKYPILOT_BASE_URL + '/responses', model: 'fixture', apiKey: env.SKYPILOT_API_KEY };
  const request = { instructions: 'rules', talk: [{ role: 'user', text: 'look' }], image: { data: 'AA==', mimeType: 'image/png' } };
  for await (const raw of think(config, request, signal)) steps.push(raw);
  return steps;
}

test('steps become usable as soon as each object closes, whatever surrounds them', () => {
  const scanner = new ObjectScanner();
  assert.deepEqual(scanner.push('```json\n{"type":"a } \\" {","at":[1'), []);
  assert.deepEqual(scanner.push(',2]}\n{"key":"enter"}'), [{ type: 'a } " {', at: [1, 2] }, { key: 'enter' }]);
  assert.deepEqual(scanner.push('\n```'), []);
  assert.equal(scanner.unfinished, false);
});

test('the model sees pixels and text only, and its steps arrive in order', async () => {
  await withRouter(res => stream(res, [{ click: [1, 2] }, { key: 'enter' }]), async (env, requests) => {
    assert.deepEqual(await ask(env), [{ click: [1, 2] }, { key: 'enter' }]);
    const [payload] = requests;
    assert.equal(payload.store, false);
    assert.deepEqual(payload.input, [{ role: 'user', content: [
      { type: 'input_text', text: 'look' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
    ] }]);
  });
});

test('rate limits, server errors and dropped connections are retried before anything was sent', async () => {
  await withRouter((res, n) => {
    if (n === 1) res.writeHead(429, { 'Retry-After': '0' }).end('{}');
    else if (n === 2) res.destroy();
    else stream(res, [{ done: 'ok' }]);
  }, async (env, requests) => {
    assert.deepEqual(await ask(env), [{ done: 'ok' }]);
    assert.equal(requests.length, 3);
  });
});

test('a connection lost after the first step does not replay that step', async () => {
  await withRouter(res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: '{"click":[1,2]}\n{"type":"unfin' }) + '\n\n');
    setTimeout(() => res.destroy(), 50);
  }, async (env, requests) => {
    await assert.rejects(ask(env), /interrupted|cut off|cannot reach/i);
    assert.equal(requests.length, 1);
  });
});

test('a rejected key fails at once without repeating what the service said', async () => {
  await withRouter(res => res.writeHead(401).end('{"error":{"message":"fixture-only secret"}}'), async (env, requests) => {
    await assert.rejects(ask(env), err => err.message.includes('401') && !err.message.includes('secret'));
    assert.equal(requests.length, 1);
  });
  await withRouter(res => res.writeHead(400).end('{"error":{"message":"This model does not accept images."}}'), async env => {
    await assert.rejects(ask(env), /does not accept images/);
  });
});

test('steps are normalized, and unusable ones explain what to fix', () => {
  assert.deepEqual(step({ click: [10.4, 20.6], hold: ['Control'] }), { kind: 'click', at: [10, 21], hold: ['ctrl'] });
  assert.deepEqual(step({ key: 'Ctrl+Shift+Esc' }), { kind: 'key', chord: { hold: ['ctrl', 'shift'], key: 'escape' } });
  assert.deepEqual(step({ key: 'ctrl++' }), { kind: 'key', chord: { hold: ['ctrl'], key: '+' } });
  assert.deepEqual(step({ key: 'win' }), { kind: 'key', chord: { hold: [], key: 'meta' } });
  assert.deepEqual(step({ type: 'a\r\nb', at: [1, 1] }), { kind: 'type', text: 'a\nb', at: [1, 1] });
  assert.equal(step({ drag: Array.from({ length: 40 }, (_, i) => [i, i]) }).path.length, 40);
  assert.throws(() => step({ click: [800, 10] }), /outside the 800×600 image/);
  assert.throws(() => step({ click: [1, 1], key: 'enter' }), /two lines/);
  assert.throws(() => step({ drag: [[1, 1]] }), /Invalid "drag"/);
  assert.throws(() => step({ key: 'hyper+q' }), /Unknown modifier/);
  assert.throws(() => step({ shell: 'dir' }), /Unknown step/);
  assert.equal(brief({ drag: Array.from({ length: 40 }, (_, i) => [i, i]) }), '{"drag":"40 points from [0,0] to [39,39]"}');
});
