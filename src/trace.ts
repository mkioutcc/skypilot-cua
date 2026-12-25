import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, statSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { home } from './preferences.js';

export type Trace = (event: string, detail?: Record<string, string | number | boolean | undefined>) => void;

/** Diagnostics of one task, off by default and never sent anywhere. Callers pass app names,
 * kinds, reasons and times only: no typed text, requests, window titles, addresses or images. */
export function openTrace(): Trace & Disposable {
  const folder = join(home, 'logs');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  const file = join(folder, `${day}.jsonl`);
  const task = randomUUID().slice(0, 8);
  const start = performance.now();
  let writer: { fd: number; stat: BigIntStats } | undefined;
  let disposed = false;
  function close() {
    const current = writer;
    writer = undefined;
    if (current) closeSync(current.fd);
  }
  const trace: Trace = (event, detail) => {
    if (disposed) return;
    const elapsedMs = Math.round(performance.now() - start);
    const line = JSON.stringify({ at: new Date().toISOString(), task, elapsedMs, ms: elapsedMs, event, ...detail }) + '\n';
    // Keep each line synchronous and append-only, but follow deletions and log rotation.
    if (writer) {
      const live = statSync(file, { bigint: true, throwIfNoEntry: false });
      if (!live?.ino || live.dev !== writer.stat.dev || live.ino !== writer.stat.ino ||
          live.mode !== writer.stat.mode || live.uid !== writer.stat.uid || live.gid !== writer.stat.gid) close();
    }
    if (!writer) {
      const fd = openSync(file, 'a', 0o600);
      try { writer = { fd, stat: fstatSync(fd, { bigint: true }) }; }
      catch (error) { closeSync(fd); throw error; }
    }
    appendFileSync(writer.fd, line);
  };
  return Object.assign(trace, { [Symbol.dispose]() { disposed = true; close(); } });
}
