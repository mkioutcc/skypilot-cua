import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './preferences.js';

export type Trace = (event: string, detail?: Record<string, string | number | boolean | undefined>) => void;

/** Diagnostics of one task, off by default and never sent anywhere. Callers pass app names,
 * kinds, reasons and times only: no typed text, requests, window titles, addresses or images. */
export function openTrace(): Trace {
  const folder = join(home, 'logs');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  const file = join(folder, `${day}.jsonl`);
  const task = randomUUID().slice(0, 8);
  const start = performance.now();
  return (event, detail) => {
    const elapsedMs = Math.round(performance.now() - start);
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), task, elapsedMs, ms: elapsedMs, event, ...detail }) + '\n', { mode: 0o600 });
  };
}
