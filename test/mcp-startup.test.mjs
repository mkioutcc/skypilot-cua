import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

test('a pinned MCP task accepts corrections and cancellation sent together with the goal', async t => {
  const home = await mkdtemp(join(tmpdir(), 'sky-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['dist/cli.js', 'mcp', '--pid', String(process.pid), '--plan'], {
    windowsHide: true, timeout: 10000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HOME: home, USERPROFILE: home, SKYPILOT_HOME: home, SKYPILOT_CHANNEL: 'early-' + process.pid,
      SKYPILOT_HEADLESS: '0', SKYPILOT_CONFIG: join(home, 'missing.json') },
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const message = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  const tool = (id, name, args = {}) => message(id, 'tools/call', { name, arguments: args });
  try {
    child.stdin.write(message(1, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    }));
    assert.ok((await read()).result.serverInfo);
    // One write: the server cannot rely on a delay between starting and steering.
    child.stdin.write(message(undefined, 'notifications/initialized', {}) +
      tool(2, 'desktop_run', { goal: 'Read a value' }) + tool(3, 'desktop_steer', { correction: 'Read the next value' }) +
      tool(4, 'desktop_status') + tool(5, 'desktop_stop'));
    const replies = {};
    for (let i = 0; i < 4; i++) {
      const { id, result } = await read();
      replies[id] = result.structuredContent;
    }
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.equal(replies[3].accepted, true);
    assert.equal(replies[4].turns, 0);
    assert.equal(replies[5].phase, 'stopping');
    assert.equal(replies[2].kind, 'stopped');
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill();
  }
});
