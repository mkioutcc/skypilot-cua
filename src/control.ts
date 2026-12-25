import { once } from 'node:events';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { AgentError, appSchema, goalSchema } from './contract.js';

/** What other local processes of this user may ask of the one that controls the desktop. */
const request = z.discriminatedUnion('op', [
  z.object({ op: z.literal('status') }),
  z.object({ op: z.literal('stop') }),
  z.object({ op: z.literal('show') }),
  z.object({ op: z.literal('quit') }),
  z.object({ op: z.literal('steer'), text: goalSchema }),
  z.object({ op: z.literal('run'), goal: goalSchema, apps: z.array(appSchema).max(4).optional(), foreground: z.boolean(), backgroundOnly: z.boolean().optional(), plan: z.boolean(), from: z.string().max(80),
    maxTurns: z.int().min(2).max(200).optional(), timeoutMs: z.int().min(5000).max(3600000).optional() }),
]);
export type ControlRequest = z.infer<typeof request>;
export type Delegated = Extract<ControlRequest, { op: 'run' }>;
export type Handler = (request: ControlRequest, gone: AbortSignal) => Promise<unknown>;

function controlPath() {
  const name = process.env.SKYPILOT_CHANNEL ?? 'control';
  if (process.platform === 'win32') return String.raw`\\.\pipe\skypilot-cua-${userInfo().username}-${name}`;
  const dir = join(homedir(), '.skypilot');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== userInfo().uid || (info.mode & 0o077) !== 0) {
    throw new AgentError('Expected a private ~/.skypilot directory owned by the current user.');
  }
  return join(dir, `${name}.sock`);
}

function answer(socket: Socket, handle: Handler) {
  const gone = new AbortController();
  socket.on('error', () => socket.destroy());
  socket.on('close', () => gone.abort());
  const lines = createInterface({ input: socket });
  // It repeats the errors of its input. A client that leaves early must not end the task of another one.
  lines.on('error', () => socket.destroy());
  lines.once('line', line => {
    void (async () => {
      let reply: unknown;
      try {
        reply = await handle(request.parse(JSON.parse(line)), gone.signal);
      } catch (error) {
        reply = { kind: 'failed', reason: error instanceof AgentError ? error.message : 'Invalid control request.' };
      }
      if (!socket.destroyed) socket.end(JSON.stringify(reply ?? {}) + '\n');
    })();
  });
}

/** Listening is the per-user lease: only one process controls the desktop at a time. */
export async function hold(handle: Handler) {
  return listen(controlPath(), socket => answer(socket, handle));
}

// Independent of Electron's long-lived control socket; held only during a task.
export async function reserveInput() {
  return listen(controlPath() + '-input', socket => socket.end());
}

async function listen(path: string, accept: (socket: Socket) => void) {
  const server = createServer(accept);
  for (let attempt = 0; ; attempt++) {
    try {
      server.listen(path);
      await once(server, 'listening');
      return () => { server.close(); };
    } catch (error) {
      const taken = error instanceof Error && 'code' in error && error.code === 'EADDRINUSE';
      if (!taken) throw new AgentError('Cannot reserve the local desktop control channel.');
      // On macOS and Linux a crashed process leaves its socket file behind.
      if (attempt === 0 && process.platform !== 'win32' && !(await reachable(path))) rmSync(path, { force: true });
      else throw new AgentError('SkyPilot is busy with another task. Run skypilot status, or skypilot stop.');
    }
  }
}

async function open(path = controlPath()) {
  const socket = createConnection(path);
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(3000) });
    return socket;
  } catch (error) {
    socket.destroy();
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')) return undefined;
    throw new AgentError('Cannot reach the running SkyPilot.');
  }
}

export async function reachable(path = controlPath()) {
  const socket = await open(path).catch(() => undefined);
  socket?.destroy();
  return Boolean(socket);
}

/** Returns undefined when nothing controls the desktop right now. */
export async function ask(message: ControlRequest, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
  signal?.throwIfAborted();
  const socket = await open();
  const cancel = () => socket?.destroy();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted(); // Cancellation may have raced the connection.
    if (!socket) return undefined;
    socket.write(JSON.stringify(message) + '\n');
    let data = '';
    // One reply per connection. Windows can delay EOF well past the final newline.
    for await (const part of socket.setEncoding('utf8')) {
      const end = part.indexOf('\n');
      if (end !== -1) {
        data += part.slice(0, end);
        break;
      }
      data += part;
    }
    return z.record(z.string(), z.unknown()).parse(JSON.parse(data));
  } catch {
    signal?.throwIfAborted();
    throw new AgentError('The running SkyPilot closed before it answered.');
  } finally {
    signal?.removeEventListener('abort', cancel);
    socket?.destroy();
  }
}
