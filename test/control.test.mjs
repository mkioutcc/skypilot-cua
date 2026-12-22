import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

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
