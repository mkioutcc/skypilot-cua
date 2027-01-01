import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { brief, parseStep } from '../dist/contract.js';
import { ObjectScanner, resetEndpointCapabilities, think } from '../dist/model.js';
import { staticInstructions } from '../dist/prompt.js';
import { complete, stream, withRouter } from './router.mjs';

const view = { width: 800, height: 600 };
const step = raw => parseStep(raw, view);

async function ask(env, { model = 'fixture', cacheKey, cacheRetention, onUsage, transport, path = '/responses', signal = AbortSignal.timeout(15000) } = {}) {
  const steps = [];
  const config = { url: env.SKYPILOT_BASE_URL + path, model, apiKey: env.SKYPILOT_API_KEY, transport, cacheRetention };
  const request = { cacheKey, onUsage, instructions: 'rules', talk: [{ role: 'user', text: 'look' }], image: { data: 'AA==', mimeType: 'image/png' } };
  for await (const raw of think(config, request, signal)) steps.push(raw);
  return steps;
}

test('steps become usable as soon as each object closes, whatever surrounds them', () => {
  const scanner = new ObjectScanner();
  assert.deepEqual(scanner.push('```json\n{"type":"a } \\" {","at":[1'), []);
  assert.deepEqual(scanner.push(',2]}\n{"key":"enter"}'), [{ type: 'a } " {', at: [1, 2] }, { key: 'enter' }]);
  assert.deepEqual(scanner.push('\n```'), []);
  assert.equal(scanner.unfinished, false);
  const native = {cua:'run_steps',args:{steps:[{tool:'type_text',args:{text:'}, {"click":[1,2]}'}},{tool:'press_key',args:{key:'end'}}]}};
  const plan = JSON.stringify({steps:[native,{done:'ok'}]});
  assert.deepEqual(Array.from(plan).flatMap(ch => scanner.push(ch)),[native,{done:'ok'}]);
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

test('a steered stream discards unfinished JSON and reads a successor with only final text', async () => {
  await withRouter(res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { type: 'response.output_text.delta', delta: '{"click":[10,' },
      { type: 'response.incomplete', incomplete_details: { reason: 'steered' } },
      { type: 'response.created', response: { id: 'second' } },
      { type: 'response.completed', response: complete([{ done: 'revised' }]) },
    ]) res.write('data: ' + JSON.stringify(event) + '\n\n');
    res.end();
  }, async (env, requests) => {
    assert.deepEqual(await ask(env, { transport: 'http' }), [{ done: 'revised' }]);
    assert.equal(requests.length, 1);
  });
});

test('open-ended choices require comparing candidates, retaining details and explaining the decision on every surface', () => {
  for (const world of [{ kind: 'desktop' }, { kind: 'window' }, { kind: 'window', pageOnly: true }]) {
    const instructions = staticInstructions(world, '');
    assert.match(instructions, /open-ended.*compare.*before deciding/i);
    assert.match(instructions, /details.*say.*before leaving/i);
    assert.match(instructions, /explain.*choice.*done/i);
    if (world.pageOnly) {
      assert.doesNotMatch(instructions, /\{"(?:circle|point|box|arrow|sketch)"/);
      assert.match(instructions, /directly with done/);
    } else assert.match(instructions, /actively highlight them with \{"circle"/i);
    assert.match(instructions, /add "show":true only when/i);
  }
});

test('chat keeps reference images separate and adaptive is resolved before reaching the provider', async () => {
  await withRouter(res=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
    choices:[{message:{content:'{"done":"ok"}'}}],
  })), async (env, requests) => {
    const model={url:env.SKYPILOT_BASE_URL+'/chat/completions',model:'fixture',apiKey:'fixture-only',effort:'adaptive'};
    const image={data:'AA==',mimeType:'image/png'};
    const reference={...image,data:'AQ==',width:1,height:1,name:'other'};
    const request={instructions:'',talk:[{role:'user',text:'check'}],image,reference};
    const steps=await Array.fromAsync(think(model,request,AbortSignal.timeout(4000)));
    assert.deepEqual(steps,[{done:'ok'}]);
    const parts=requests[0].messages.at(-1).content;
    assert.equal(requests[0].reasoning_effort,'high');
    assert.match(parts[1].image_url.url,/AA==$/);
    assert.match(parts[2].text,/read-only reference/);
    assert.match(parts[3].image_url.url,/AQ==$/);
  });
});

test('the Responses relay gets the conversation cache key only when set', async () => {
  await withRouter(res => stream(res, [{ done: 'ok' }]), async (env, requests) => {
    await ask(env, { cacheKey: 'conversation' });
    await ask(env);
    assert.equal(requests[0].prompt_cache_key, 'conversation');
    assert.ok(!('prompt_cache_key' in requests[1]));
  });
});

for (const [status, message] of [[400, "Unknown parameter: 'prompt_cache_key'"], [422, 'Extra fields not permitted']]) {
  test('HTTP ' + status + ' retries without the rejected key and remembers the endpoint', async () => {
    await withRouter((res, n) => {
      if (n === 1) return res.writeHead(status).end(JSON.stringify({ error: { message } }));
      return stream(res, [{ done: 'ok' }]);
    }, async (env, requests) => {
      assert.deepEqual(await ask(env, { cacheKey: 'a' }), [{ done: 'ok' }]);
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[0], { ...requests[1], prompt_cache_key: 'a' });
      await ask(env, { cacheKey: 'b' });
      assert.deepEqual(requests.map(r => r.prompt_cache_key), ['a', undefined, undefined]);
      resetEndpointCapabilities();
      await ask(env, { cacheKey: 'c' });
      assert.equal(requests[3].prompt_cache_key, 'c');
    });
  });
}

const chat = '/chat/completions';
const chatReply = { choices: [{ index: 0, message: { content: '{"done":"ok"}' } }] };

test('extended cache retention is sent to Responses only, and only when chosen', async () => {
  await withRouter((res, _n, _data, url) => url.endsWith(chat) ? res.end(JSON.stringify(chatReply)) : stream(res, [{ done: 'ok' }]), async (env, requests) => {
    await ask(env, { cacheRetention: '24h' });
    await ask(env);
    await ask(env, { cacheRetention: 'default' });
    await ask(env, { cacheRetention: '24h', path: chat });
    assert.deepEqual(requests.map(r => r.prompt_cache_retention), ['24h', undefined, undefined, undefined]);
  });
});

for (const [status, message, sent] of [
  [400, "Unknown parameter: 'prompt_cache_retention'", [['a', '24h'], ['a', undefined]]],
  [422, 'prompt_cache_retention is not available for this model', [['a', '24h'], ['a', undefined]]],
  [400, "Unknown parameter: 'prompt_cache_key'", [['a', '24h'], [undefined, '24h']]],
  [422, 'Extra fields not permitted', [['a', '24h'], ['a', undefined], [undefined, undefined]]],
]) {
  test('HTTP ' + status + ' "' + message + '" drops only what was rejected and remembers it', async () => {
    const accepted = sent.at(-1);
    await withRouter((res, _n, data) => {
      const ok = (data.prompt_cache_key === undefined || accepted[0]) && (data.prompt_cache_retention === undefined || accepted[1]);
      return ok ? stream(res, [{ done: 'ok' }]) : res.writeHead(status).end(JSON.stringify({ error: { message } }));
    }, async (env, requests) => {
      const options = { cacheKey: 'a', cacheRetention: '24h' };
      assert.deepEqual(await ask(env, options), [{ done: 'ok' }]);
      await ask(env, options);
      assert.deepEqual(requests.map(r => [r.prompt_cache_key, r.prompt_cache_retention]), [...sent, accepted]);
    });
  });
}

test('an endpoint that keeps rejecting unknown parameters gets one try per option', async () => {
  await withRouter(res => res.writeHead(400).end('Unsupported parameter'), async (env, requests) => {
    await assert.rejects(ask(env, { cacheKey: 'a', cacheRetention: '24h' }), /400/);
    assert.equal(requests.length, 3);
  });
});

test('extended cache retention rejection is remembered per model, not per endpoint', async () => {
  await withRouter((res, _n, data) => {
    if (data.model === 'old' && data.prompt_cache_retention) {
      return res.writeHead(400).end(JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_retention'" } }));
    }
    return stream(res, [{ done: 'ok' }]);
  }, async (env, requests) => {
    assert.deepEqual(await ask(env, { model: 'old', cacheRetention: '24h' }), [{ done: 'ok' }]);
    assert.deepEqual(await ask(env, { model: 'old', cacheRetention: '24h' }), [{ done: 'ok' }]);
    assert.deepEqual(await ask(env, { model: 'new', cacheRetention: '24h' }), [{ done: 'ok' }]);
    assert.deepEqual(requests.map(r => [r.model, r.prompt_cache_retention]), [
      ['old', '24h'], ['old', undefined], ['old', undefined], ['new', '24h'],
    ]);
  });
});

test('token and cache counts are read from both APIs, streamed or not, and nonsense is ignored', async () => {
  const responses = { input_tokens: 1200, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 30 };
  const completions = { prompt_tokens: 1200, prompt_tokens_details: { cached_tokens: 1024 }, completion_tokens: 30 };
  const all = { inputTokens: 1200, cachedTokens: 1024, outputTokens: 30 };
  const events = (res, ...items) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(items.map(item => 'data: ' + JSON.stringify(item) + '\n\n').join('') + 'data: [DONE]\n\n');
  };
  const delta = { choices: [{ index: 0, delta: { content: '{"done":"ok"}' } }] };
  const final = usage => ({ type: 'response.completed', response: { ...complete([{ done: 'ok' }]), usage } });
  for (const [path, reply, expected] of [
    ['/responses', res => events(res, final(responses)), all],
    ['/responses', res => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...complete([{ done: 'ok' }]), usage: responses })), all],
    [chat, res => events(res, delta, { choices: [], usage: completions }), all],
    [chat, res => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...chatReply, usage: completions })), all],
    ['/responses', res => events(res, final({ input_tokens: 7, input_tokens_details: null, output_tokens: -1 })), { inputTokens: 7, cachedTokens: undefined, outputTokens: undefined }],
    ['/responses', res => events(res, final({ input_tokens: 'many' })), undefined],
    ['/responses', res => events(res, final(null)), undefined],
    [chat, res => events(res, { ...delta, usage: null }), undefined],
  ]) {
    await withRouter(reply, async env => {
      const seen = [];
      assert.deepEqual(await ask(env, { path, onUsage: usage => seen.push(usage) }), [{ done: 'ok' }]);
      assert.deepEqual(seen, expected ? [expected] : []);
    });
  }
});

test('unrelated validation errors never drop the key or replay; rejected retries stop at one', async () => {
  await withRouter((res, n) => res.writeHead(400).end(n === 1 ? 'Invalid model' : 'Unsupported parameter'), async (env, requests) => {
    await assert.rejects(ask(env, { cacheKey: 'a' }), /400/);
    assert.equal(requests.length, 1);
    await assert.rejects(ask(env, { cacheKey: 'b' }), /400/);
    assert.deepEqual(requests.map(r => r.prompt_cache_key), ['a', 'b', undefined]);
  });
});

function automaticTransport(t) {
  const original = process.env.SKYPILOT_TRANSPORT;
  delete process.env.SKYPILOT_TRANSPORT;
  t.after(() => {
    if (original === undefined) delete process.env.SKYPILOT_TRANSPORT;
    else process.env.SKYPILOT_TRANSPORT = original;
  });
}

test('HTTP-only relays fall back to SSE and auto skips future upgrades, respecting overrides', async t => {
  automaticTransport(t);
  const upgrades = [];
  const server = createServer((req, res) => {
    req.resume();
    stream(res, [{ done: 'HTTP' }]);
  });
  server.on('upgrade', (req, socket) => {
    upgrades.push(req.url);
    socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const call = async (transport, path = 'v1') => {
    const env = { SKYPILOT_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/' + path, SKYPILOT_API_KEY: 'test' };
    assert.deepEqual(await ask(env, { transport }), [{ done: 'HTTP' }]);
  };
  await call('http');
  assert.equal(upgrades.length, 0);
  await call();
  await call('auto');
  await call('auto', 'other');
  assert.deepEqual(upgrades, ['/v1/responses', '/other/responses']);
  await call('websocket');
  assert.equal(upgrades.length, 3);
  process.env.SKYPILOT_TRANSPORT = 'http';
  await call('websocket');
  assert.equal(upgrades.length, 3);
  process.env.SKYPILOT_TRANSPORT = 'websocket';
  await call('http');
  assert.equal(upgrades.length, 4);
});

test('a stalled upgrade falls back within the probe budget and is not repeated', async t => {
  automaticTransport(t);
  let probes = 0;
  const server = createServer((req, res) => {
    req.resume();
    stream(res, [{ done: 'ok' }]);
  });
  server.on('upgrade', (_req, socket) => {
    probes++;
    socket.on('end', () => socket.destroy());
    socket.resume();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { SKYPILOT_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1', SKYPILOT_API_KEY: 'test' };
  const signal = AbortSignal.timeout(2400);
  for (let i = 0; i < 2; i++) assert.deepEqual(await ask(env, { signal }), [{ done: 'ok' }]);
  assert.equal(probes, 1);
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

test('HTTP 401 and 403 stop an unfinished error body without retrying or exposing it', async () => {
  for (const status of [401, 403]) {
    let response;
    await withRouter(res => {
      response = res;
      res.writeHead(status).write('{"error":{"message":"fixture-only secret"}}');
    }, async (env, requests) => {
      const signal = AbortSignal.timeout(5000);
      await assert.rejects(ask(env, { transport: 'http', signal }), {
        message: `Model service returned HTTP ${status}. Check the API key and model access.`,
      });
      if (!response.destroyed) await once(response, 'close', { signal });
      assert.equal(requests.length, 1);
    });
  }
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
  assert.deepEqual(step({ say: 'internal' }), { kind: 'say', text: 'internal' });
  assert.deepEqual(step({ say: 'visible', show: true }), { kind: 'say', text: 'visible', show: true });
  assert.deepEqual(step({ say: 'hidden', show: false }), { kind: 'say', text: 'hidden' });
  assert.equal(brief({ drag: Array.from({ length: 40 }, (_, i) => [i, i]) }), '{"drag":"40 points from [0,0] to [39,39]"}');
});
