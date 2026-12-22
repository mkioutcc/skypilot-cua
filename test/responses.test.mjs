import test from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../dist/responses.js';
import { complete, withRouter } from './router.mjs';

const answer = { kind: 'act', actions: [{ click: { point: [0, 0] } }] };
function run(env) {
  return decide({ url: env.SKYPILOT_BASE_URL + '/responses', model: 'fixture', apiKey: env.SKYPILOT_API_KEY }, {
    goal: 'look', corrections: [], active: 'app', targets: ['app'], recent: [],
    frame: { width: 1, height: 1, mimeType: 'image/png', data: 'AA==', view: 77, window: 42 },
  }, AbortSignal.timeout(3000));
}

test('Responses sends pixels only and accepts a complete SSE decision', async () => {
  await withRouter(res => {
    const event = JSON.stringify({ type: 'response.completed', response: complete(answer) });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + event.slice(0, 16));
    res.end(event.slice(16) + '\r\n\r\n');
  }, async (env, requests) => {
    assert.deepEqual(await run(env), answer);
    const [payload] = requests;
    assert.equal(payload.store, false);
    assert.equal(payload.stream, true);
    const [text, image] = payload.input[0].content;
    assert.deepEqual(image, { type: 'input_image', image_url: 'data:image/png;base64,AA==' });
    assert.deepEqual(Object.keys(JSON.parse(text.text)).sort(), ['active', 'corrections', 'goal', 'height', 'recent', 'targets', 'width']);
  });
});

test('a truncated stream cannot authorize action, even with valid JSON in the delta', async () => {
  await withRouter(res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: JSON.stringify(answer) }) + '\n\n');
  }, async env => assert.rejects(run(env), /Incomplete/));
});

test('provider error bodies are not exposed or automatically retried', async () => {
  await withRouter(res => res.writeHead(401).end('fixture-only secret'), async (env, requests) => {
    await assert.rejects(run(env), err => err.message.includes('401') && !err.message.includes('secret'));
    assert.equal(requests.length, 1);
  });
});
