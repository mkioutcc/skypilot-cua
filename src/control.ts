import { once } from 'node:events';
import { lstatSync, mkdirSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { AgentError } from './contract.js';
import type { Run } from './run.js';

function controlPath() {
  if (process.platform === 'win32') return String.raw`\\.\pipe\skypilot-cua-${userInfo().username}`;
  const dir = join(homedir(), '.skypilot');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== userInfo().uid || (info.mode & 0o077) !== 0) {
    throw new AgentError('Expected a private ~/.skypilot directory owned by the current user.');
  }
  return join(dir, 'control.sock');
}

// Listening is the per-user lease. This pipe never accepts goals or input actions.
export async function withLease<T>(run: Run, work: () => Promise<T>) {
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(1500, () => socket.destroy());
    socket.once('data', bytes => {
      const op = bytes.toString('utf8');
      if (op === 'stop') run.stop();
      if (op !== 'status' && op !== 'stop') return socket.destroy();
      socket.end(JSON.stringify(op === 'stop' ? { phase: 'stopping' } : run.status()));
    });
  });
  try {
    server.listen(controlPath());
    await once(server, 'listening');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EADDRINUSE') {
      throw new AgentError('Desktop busy. Inspect skypilot status before starting another task.');
    }
    throw new AgentError('Cannot reserve the local desktop control channel.');
  }
  try {
    return await work();
  } finally {
    server.close();
  }
}

export async function control(op: 'status' | 'stop') {
  const client = createConnection(controlPath());
  client.setTimeout(2000, () => client.destroy(new AgentError('Desktop controller timed out.')));
  try {
    await once(client, 'connect');
    client.write(op);
    let data = '';
    for await (const part of client) {
      data += part.toString();
      if (data.length > 1024) throw new AgentError('Invalid control message.');
    }
    const message: unknown = JSON.parse(data);
    return message;
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')) return { phase: 'idle' };
    throw new AgentError('Cannot reach the local desktop controller.');
  } finally {
    client.destroy();
  }
}
