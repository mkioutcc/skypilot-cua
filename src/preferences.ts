import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { efforts } from './effort.js';
import { historyBudgetNames } from './history.js';

/** Settings, speech model and logs of the desktop app. */
export const home = process.env.SKYPILOT_HOME ?? join(homedir(), '.skypilot');
const file = join(home, 'settings.json');

export const contextBudgets = ['single', ...historyBudgetNames] as const;
export type ContextBudget = (typeof contextBudgets)[number];
export const cacheRetentions = ['default', '24h'] as const;
export type CacheRetention = (typeof cacheRetentions)[number];
export type LocalSpeechEngine = 'light' | 'accurate';
export type SpeechEngine = LocalSpeechEngine | 'cloud';

const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const schema = z.object({
  instructions: z.string().max(8000).catch(''),
  pace: z.enum(['deliberate', 'balanced', 'fast']).catch('balanced'),
  speed: z.enum(['default', 'fastest']).catch('default'),
  effort: z.enum(efforts).catch(''),
  contextBudget: z.enum(contextBudgets).catch('standard'),
  cacheRetention: z.enum(cacheRetentions).catch('default'),
  transport: z.enum(['auto', 'http', 'websocket']).catch('auto'),
  shortcut: z.string().min(1).max(60).catch('Alt+Shift+Space'),
  pushToTalk: z.string().max(60).catch('F8'),
  corner: z.enum(['left', 'center', 'right']).catch('center'),
  note: z.object({ background: color, text: color }).catch({ background: '#17181c', text: '#ffffff' }),
  speech: z.object({
    engine: z.enum(['light', 'accurate', 'cloud']).catch('light'),
    cloudModel: z.string().max(180).catch(''),
    cloudBaseUrl: z.string().max(500).catch(''),
    cloudKey: z.string().max(8000).catch(''),
  }).catch({ engine: 'light', cloudModel: '', cloudBaseUrl: '', cloudKey: '' }),
  microphone: z.string().max(400).catch(''),
  startWithWindows: z.boolean().catch(false),
  welcomed: z.boolean().catch(false),
  autoHide: z.boolean().catch(true),
  visualMarks: z.boolean().catch(true),
  /** Explicitly dismissed via the tray. */
  hidden: z.boolean().catch(false),
  /** Default for manual requests. Delegated requests carry their own mode. */
  background: z.boolean().catch(true),
  /** Writes diagnostics of each task to the logs folder. */
  log: z.boolean().catch(false),
  /** Overrides the environment. The key is encrypted for this Windows account. */
  model: z.object({ name: z.string().max(180).catch(''), baseUrl: z.string().max(500).catch(''), key: z.string().max(8000).catch('') })
    .catch({ name: '', baseUrl: '', key: '' }),
});
export type Preferences = z.infer<typeof schema>;

export function loadPreferences(): Preferences {
  let raw: unknown = {};
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // First start, or a damaged file: every field falls back to its default.
  }
  return schema.parse(typeof raw === 'object' && raw !== null ? raw : {});
}

export function savePreferences(preferences: Preferences) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(schema.parse(preferences), null, 2), { mode: 0o600 });
  renameSync(temporary, file);
}
