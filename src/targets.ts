import { AgentError, type App, type Target, type Targets } from './contract.js';
import { launchPaint, listWindows, type WindowInfo } from './cua.js';

const aliases = new Map([
  ['記事本', 'notepad'], ['记事本', 'notepad'], ['小畫家', 'mspaint'], ['paint', 'mspaint'],
  ['microsoft paint', 'mspaint'], ['ms paint', 'mspaint'],
  ['小算盤', 'calculatorapp'], ['計算機', 'calculatorapp'], ['calculator', 'calculatorapp'],
  ['word', 'winword'], ['powerpoint', 'powerpnt'], ['edge', 'msedge'], ['google chrome', 'chrome'],
  ['visual studio code', 'code'], ['vs code', 'code'], ['vscode', 'code'], ['檔案總管', 'explorer'],
]);

function normalize(text: string) {
  return text.normalize('NFKC').trim().toLowerCase();
}

function appName(text: string) {
  return normalize(text).replace(/\.(exe|app)$/u, '').replace(/\s+/gu, ' ');
}

function canonicalApp(app: string) {
  const raw = appName(app);
  const known = aliases.get(raw);
  if (known) return known;
  const parts = raw.split(/[\s()（）/·-]+/u).filter(Boolean);
  const [first, ...rest] = parts.map(part => aliases.get(part) ?? part);
  return first && rest.every(part => part === first) ? first : raw;
}

function names(app: string) {
  const canonical = canonicalApp(app);
  return [canonical, ...Array.from(aliases).filter(([, name]) => name === canonical).map(([alias]) => alias)];
}

const commonWords = new Set(['word', 'code', 'edge', 'paint', 'explorer']);

function position(goal: string, name: string) {
  const term = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![a-z0-9_])${term}(?![a-z0-9_])`, 'giu');
  for (const match of goal.matchAll(pattern)) {
    const before = goal.slice(0, match.index);
    if (/(?:輸入|鍵入|貼上|\b(?:type|insert|paste|enter))\s*:?\s*$/iu.test(before) && !/」\s*(?:輸入|貼上)\s*$/u.test(before)) continue;
    if (commonWords.has(name) && match[0] === name && !/(?:在|用|開啟|\b(?:in|into|using|open))\s*$/iu.test(before)) continue;
    return match.index;
  }
  return -1;
}

function withoutQuotes(goal: string) {
  return goal.normalize('NFKC').replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|(?<![a-z])'[^']*'/giu, '「」');
}

function infer(goal: string, windows: WindowInfo[]): App[] {
  const text = withoutQuotes(goal);
  const candidates = Array.from(new Set(windows.map(w => appName(w.app_name)).filter(Boolean)));
  return candidates.map(app => ({ app, index: Math.min(...names(app).map(name => position(text, name)).filter(i => i >= 0)) }))
    .filter(entry => Number.isFinite(entry.index)).sort((a, b) => a.index - b.index).map(({ app }) => ({ app }));
}

export function matchWindows(goal: string, requested: App[] | undefined, windows: WindowInfo[]): Targets {
  const apps = requested ?? infer(goal, windows);
  if (!apps.length) throw new AgentError('No matching open application. Include the app name in the task.');
  if (apps.length > 4) throw new AgentError('One task can use up to four windows.');
  const targets: Target[] = [];
  for (const { app, title } of apps) {
    const options = names(app);
    const matched = windows.filter(w => options.includes(appName(w.app_name)) && (!title || normalize(w.title).includes(normalize(title))));
    if (!matched.length) throw new AgentError(`No visible window matches ${app}. Check that it is open and not minimized.`);
    const exact = matched.filter(w => normalize(w.title) === normalize(title ?? ''));
    const named = matched.filter(w => normalize(goal).includes(normalize(w.title)));
    const row = exact.length === 1 ? exact[0] : matched.length === 1 ? matched[0] : named.length === 1 ? named[0] : undefined;
    if (!row) throw new AgentError(`Multiple ${app} windows match. Include the document title in apps[].title.`);
    if (targets.some(t => t.window === row.window_id && t.pid === row.pid)) throw new AgentError('Duplicate window in task.');
    const alias = appName(row.app_name).replace(/[^a-z0-9_-]+/g, '_').slice(0, 26);
    const base = /^[a-z]/.test(alias) ? alias : 'app';
    let unique = base;
    for (let i = 2; targets.some(t => t.alias === unique); i++) unique = `${base}_${i}`;
    targets.push({ alias: unique, pid: row.pid, window: row.window_id });
  }
  const [first, ...others] = targets;
  if (!first) throw new AgentError('No app in task.');
  return [first, ...others];
}

export function needsPaint(goal: string, apps: App[] | undefined, windows: WindowInfo[]) {
  if (apps && !apps.some(a => canonicalApp(a.app) === 'mspaint')) return false;
  const request = withoutQuotes(goal);
  const open = /(?:^|[。;,\s]|請|幫我)(?:打開|開啟|啟動|open|launch|start)\s*(?:一個|a\s+)?(新的?|new\s+)?\s*(?:Windows\s*)?(?:小畫家|(?:ms|microsoft)?\s*paint\b)/iu.exec(request);
  if (!open || /(?:不要|不用|勿|別|do not|don't)\s*$/iu.test(request.slice(0, open.index).trimEnd())) return false;
  return Boolean(open[1]) || !windows.some(w => canonicalApp(w.app_name) === 'mspaint');
}

export async function resolveTargets(goal: string, apps: App[] | undefined, signal: AbortSignal, execute: boolean) {
  const only = apps?.length === 1 ? apps[0] : undefined;
  const filter = only && canonicalApp(only.app) === appName(only.app) ? appName(only.app) : undefined;
  let windows = await listWindows(signal, filter);
  if (execute && process.platform === 'win32' && needsPaint(goal, apps, windows)) {
    const fresh = await launchPaint(signal, windows);
    windows = [...windows.filter(w => canonicalApp(w.app_name) !== 'mspaint'), ...fresh];
  }
  return matchWindows(goal, apps, windows);
}
