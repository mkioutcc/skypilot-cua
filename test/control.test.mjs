import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { ask, hold } from '../dist/control.js';

test('clients that vanish in the middle of a request do not disturb the running process', { timeout: 60000 }, () => {
  // A process of its own: an unhandled error would end it.
  const script = `
    process.env.SKYPILOT_CHANNEL = 'vanish-' + process.pid;
    const { ask, hold } = await import('./dist/control.js');
    const { createConnection } = await import('node:net');
    const { userInfo, homedir } = await import('node:os');
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const release = await hold(async () => { await wait(3); return { phase: 'idle', pad: 'x'.repeat(20000) }; });
    const path = process.platform === 'win32' ? '\\\\\\\\.\\\\pipe\\\\skypilot-cua-' + userInfo().username + '-' + process.env.SKYPILOT_CHANNEL : homedir() + '/.skypilot/' + process.env.SKYPILOT_CHANNEL + '.sock';
    let connected = 0;
    for (let i = 0; i < 200; i++) {
      const s = createConnection(path);
      s.on('error', () => {});
      s.on('connect', () => { connected++; s.write('{"op":"status"}\\n'); setTimeout(() => s.destroy(), i % 6); });
      if (i % 10 === 9) await wait(25);
    }
    await wait(400);
    const reply = await ask({ op: 'status' });
    console.log(JSON.stringify({ connected, phase: reply.phase }));
    release();
    process.exit(0);`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 40000 });
  assert.equal(status, 0, stderr);
  const { connected, phase } = JSON.parse(stdout);
  assert.ok(connected > 100, `Only ${connected} clients connected.`);
  assert.equal(phase, 'idle');
});

function channel(t, name) {
  const previous = process.env.SKYPILOT_CHANNEL;
  process.env.SKYPILOT_CHANNEL = name + '-' + process.pid;
  t.after(() => {
    if (previous === undefined) delete process.env.SKYPILOT_CHANNEL;
    else process.env.SKYPILOT_CHANNEL = previous;
  });
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\skypilot-cua-' + userInfo().username + '-' + process.env.SKYPILOT_CHANNEL
    : homedir() + '/.skypilot/' + process.env.SKYPILOT_CHANNEL + '.sock';
}

test('the first complete control reply is available before disconnect, even across UTF-8 chunks', { timeout: 10000 }, async t => {
  const path = channel(t, 'replies');
  const status = { op: 'status' };
  assert.equal(await ask(status), undefined);
  const reply = { phase: 'running', text: '繁體中文🌏\n'.repeat(12000) };
  const frame = Buffer.from(JSON.stringify(reply) + '\n{"phase":"idle"}\n');
  const broken = ['{"phase":', '', '[]\n{"phase":"idle"}\n'];
  const replies = [
    socket => {
      const split = frame.indexOf('繁') + 1;
      socket.write(frame.subarray(0, split));
      setImmediate(() => socket.write(frame.subarray(split))); // Keep the pipe open until the client leaves.
    },
    socket => socket.end('{"phase":"idle"}'),
    ...broken.map(data => socket => socket.end(data)),
  ];
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.once('data', () => replies.shift()(socket));
  });
  t.after(() => server.close());
  server.listen(path);
  await once(server, 'listening');
  assert.deepEqual(await ask(status, AbortSignal.timeout(5000)), reply);
  assert.deepEqual(await ask(status), { phase: 'idle' });
  for (const data of broken) await assert.rejects(ask(status), /closed before it answered/, JSON.stringify(data));
});

test('cancelling during connection or while waiting for a reply leaves other clients working', { timeout: 10000 }, async t => {
  channel(t, 'cancel');
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const release = await hold(async (request, gone) => {
    if (request.op === 'status') return { phase: 'idle' };
    started.resolve();
    await once(gone, 'abort');
    stopped.resolve();
  });
  t.after(release);
  await assert.rejects(ask({ op: 'stop' }, AbortSignal.abort()), { name: 'AbortError' });
  const connecting = new AbortController();
  const early = ask({ op: 'stop' }, connecting.signal);
  connecting.abort();
  await assert.rejects(early, { name: 'AbortError' });
  const waiting = new AbortController();
  const late = ask({ op: 'stop' }, waiting.signal);
  await started.promise;
  waiting.abort();
  await assert.rejects(late, { name: 'AbortError' });
  await stopped.promise;
  assert.deepEqual(await ask({ op: 'status' }), { phase: 'idle' });
});
