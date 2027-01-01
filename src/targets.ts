import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AgentError, pidSchema, StepError, type App, type Targets, type WindowMatch } from './contract.js';
import { diagnostics, isShell, nativeConsole, projectLookup, remoteTask, routingText, webRemote } from './terminal.js';
import { Driver, LiveWindow, type WindowInfo } from './cua.js';
import { requestedScreen, screenFor, type Screen, type Shell } from './desktop.js';
import { findPage } from './page.js';
import type { Surface, WindowTarget, World } from './world.js';

type Family = { names: [string, ...string[]]; start?: Record<string, unknown> };
const store = (id: string) => ({ aumid: id });
// The first name is the process name Cua reports. Store ids work in every Windows language.
const families: Family[] = [
  { names: ['mspaint', 'paint', 'microsoft paint', 'ms paint', '小畫家', '画图'], start: store('Microsoft.Paint_8wekyb3d8bbwe!App') },
  { names: ['notepad', 'windows notepad', '記事本', '记事本'], start: store('Microsoft.WindowsNotepad_8wekyb3d8bbwe!App') },
  { names: ['calculatorapp', 'calculator', 'calc', '小算盤', '計算機', '计算器'], start: store('Microsoft.WindowsCalculator_8wekyb3d8bbwe!App') },
  { names: ['windowsterminal', 'terminal', 'windows terminal', '終端機', '終端', '终端'], start: store('Microsoft.WindowsTerminal_8wekyb3d8bbwe!App') },
  { names: ['powershell', 'windows powershell'] }, { names: ['pwsh'] },
  { names: ['cmd', 'command prompt', '命令提示字元', '命令提示符'] },
  { names: ['photos', 'microsoft photos', '相片', '照片'], start: store('Microsoft.Windows.Photos_8wekyb3d8bbwe!App') },
  { names: ['snippingtool', 'snipping tool', '剪取工具', '截图工具'], start: store('Microsoft.ScreenSketch_8wekyb3d8bbwe!App') },
  { names: ['systemsettings', 'settings', 'windows settings', '設定', '设置'], start: { urls: ['ms-settings:'] } },
  { names: ['explorer', 'file explorer', 'windows explorer', '檔案總管', '文件资源管理器'], start: { path: 'C:\\Windows\\explorer.exe' } },
  { names: ['winword', 'word', 'microsoft word'] }, { names: ['excel', 'microsoft excel'] },
  { names: ['powerpnt', 'powerpoint', 'microsoft powerpoint'] }, { names: ['outlook', 'microsoft outlook'] },
  { names: ['msedge', 'edge', 'microsoft edge'] }, { names: ['chrome', 'google chrome'] },
  { names: ['ego', 'ego-lite', 'ego lite', 'ego-browser', 'ego browser', 'egolite'] },
  { names: ['code', 'visual studio code', 'vs code', 'vscode'] },
];

const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase();
const appName = (text: string) => normalize(text).replace(/\.(exe|app)$/u, '').replace(/\s+/gu, ' ');
const productKey = (text: string) => appName(text).replace(/[\s()_.-]+/gu, '');
const familyOf = (name: string) => families.find(f => f.names.includes(name));

/** Accepts "Paint", "小畫家", "mspaint.exe" and mixtures such as "Paint 小畫家". */
function family(app: string): Family {
  const raw = appName(app);
  const known = familyOf(raw);
  if (known) return known;
  const parts = raw.split(/[\s()（）/·-]+/u).filter(Boolean).map(familyOf);
  const [first] = parts;
  return first && parts.every(f => f === first) ? first : { names: [raw] };
}

/** Store apps can run inside a shared frame process. Their window title is the app name. */
const windowName = (w: Pick<WindowInfo,'app_name'|'title'>) => appName(/^applicationframehost/i.test(w.app_name) ? w.title : w.app_name);
export const isEgo = (name: string) => familyOf(appName(name))?.names[0] === 'ego';

const commonWords = new Set(['word', 'code', 'edge', 'paint', 'explorer', 'settings', 'photos', 'terminal', '設定', '相片', '照片', '设置']);

function position(goal: string, name: string) {
  const term = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![a-z0-9_])${term}(?![a-z0-9_])`, 'giu');
  for (const match of goal.matchAll(pattern)) {
    const before = goal.slice(0, match.index);
    if (/(?:輸入|鍵入|貼上|\b(?:type|insert|paste|enter))\s*:?\s*$/iu.test(before) && !/」\s*(?:輸入|貼上)\s*$/u.test(before)) continue;
    if (commonWords.has(name) && match[0] === name && !/(?:在|用|開啟|打開|\b(?:in|into|using|open))\s*$/iu.test(before)) continue;
    return match.index;
  }
  return -1;
}

const withoutQuotes = (goal: string) => goal.normalize('NFKC').replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|(?<![a-z])'[^']*'/giu, '「」');

function mentionedApps(text: string, windows: WindowInfo[]) {
  const candidates = new Set([...families, ...windows.map(w => family(windowName(w))).filter(f => f.names[0])]);
  const unique = new Map(Array.from(candidates, f => [f.names[0], f]));
  return Array.from(unique.values(), f => ({ app: f.names[0], index: Math.min(...f.names.map(name => position(text, name)).filter(i => i >= 0)) }))
    .filter(entry => Number.isFinite(entry.index) && !(nativeConsole(entry.app) && webRemote(text)))
    .sort((a, b) => a.index - b.index).map(({ app }) => ({ app }));
}

/** Finds apps the goal names, in the order it names them. */
export function namedApps(goal: string, windows: WindowInfo[]): App[] {
  const text = routingText(withoutQuotes(goal));
  const matches = mentionedApps(text, windows);
  if (remoteTask(text) && diagnostics(text)) {
    // Don't mistake the shell visible inside RDP for a local terminal. A single
    // connected session or an unambiguous host in the task needs no title argument.
    const candidates = windows.filter(w => remoteWindow(w, webRemote(text)));
    const specific = mentionedWindow(candidates, goal);
    const best = specific ?? (candidates.length === 1 ? candidates[0] : undefined);
    const explicit = matches.filter(m => m.app !== 'windowsterminal' && !nativeConsole(m.app));
    if (best && (!explicit.length || explicit.some(m => m.app === windowName(best)))) {
      return [{ app: windowName(best), title: best.title }];
    }
    return explicit;
  }
  if (matches.some(m => isShell(m.app) && m.app !== 'windowsterminal')) return matches.filter(m => m.app !== 'windowsterminal');
  if (!matches.length && process.platform === 'win32' && projectLookup(text)) return [{ app:'powershell' }];
  return matches;
}

export const refersToCurrent = (goal: string) =>
  /目前|當前|当前|現在(?:的|開著)|现在(?:的|开着)|(?:這|这)(?:個|个|一個|一|份|張|张)?(?:視窗|窗口|程式|应用|畫面|画面|頁面|页面|頁|页|分頁|文件|連線|连接|裡|里)|\b(?:current|active|this) (?:app|window|page|tab|document|session|connection|desktop|terminal|remote|rdp)\b/iu.test(withoutQuotes(goal));

/** Where the user is, or where the last request worked. A starting view, not evidence of which host
 * or document is inside it, and never a substitute for another app that the request names. */
export function startTarget(goal: string, windows: WindowInfo[], origin: WindowTarget) {
  const row = windows.find(w => w.pid === origin.pid && w.window_id === origin.window_id && w.is_on_screen && !w.minimized);
  // The desktop itself is an Explorer window with this title in every language.
  if (!row || (row.title === 'Program Manager' && windowName(row) === 'explorer')) return;
  const text = routingText(withoutQuotes(goal));
  const remote = remoteTask(text);
  const names = mentionedApps(text, windows).filter(m => !remote || !nativeConsole(m.app));
  if (names.length > 1 || names.some(m => !matchesApp(m.app, row) || wantsNew(goal, m.app))) return;
  if (remote && nativeConsole(windowName(row)) && !remoteWindow(row, webRemote(text))) return;
  // A short title like "RDP" can describe the task, not another window.
  const specific = mentionedWindow(windows, text) ?? windows.find(w => w.title &&
    (goal.includes(`「${w.title}」`) || goal.includes(`"${w.title}"`)));
  if (specific && specific !== row) return;
  return row;
}

/** Their window titles are translated, the program names are not. */
const remoteClient = (app: string) => /^(mstsc|msrdc)$/i.test(app);

function remoteWindow(w: WindowInfo, web: boolean) {
  const app = windowName(w);
  if (remoteClient(app)) return true;
  if (/^(chrome|msedge|firefox|brave|opera|vivaldi|ego)$/.test(family(app).names[0])) return webRemote(w.title);
  return !web && isShell(app) && (!nativeConsole(app) || /\bssh\b|\w+@[\w.-]+|\bprod(?:uction)?\b|正式站/iu.test(w.title));
}

const ignoredWindowWords = new Set(['cmd', 'rdp', 'ssh', 'terminal', 'windows', 'powershell', 'chrome', 'edge', 'ego', 'ego-lite', 'uploads']);

function mentionedWindow(rows: WindowInfo[], goal: string) {
  const words = new Set(normalize(goal).match(/[a-z0-9][a-z0-9_.-]{2,}/g)?.filter(word => !ignoredWindowWords.has(word)));
  if (!words.size) return;
  let hit: WindowInfo | undefined;
  for (const row of rows) {
    if (!normalize(row.title).split(/[^a-z0-9_.-]/).some(word => words.has(word))) continue;
    if (hit) return;
    hit = row;
  }
  return hit;
}

// A window may be owned by a host rather than by the requested executable.
const managed = (w: WindowInfo) => /^SkyPilot-[0-9a-f-]{36}$/i.test(w.title) && nativeConsole(windowName(w));
function matchesApp(app: string, w: WindowInfo) {
  const key = family(app).names[0];
  const actual = windowName(w);
  if (family(actual).names[0] === key) return true;
  if (key === 'windowsterminal' && managed(w)) return true;
  return actual === 'windowsterminal' && (key === 'powershell' && /\bpowershell\b/i.test(w.title) ||
    key === 'pwsh' && /\bpwsh\b/i.test(w.title) || key === 'cmd' && /\bcmd(?:\.exe)?\b|命令提示/i.test(w.title));
}

/** Only drop an app prefix after binding the exact window. Never strip unrelated clauses. */
export function windowRequest(goal: string, app: string, title: string) {
  const owner = windowName({ app_name: app, title });
  const command = goal.replace(/^在\s+/u, '在');
  for (const name of family(owner).names) {
    const prefix = '在' + name;
    if (!command.toLowerCase().startsWith(prefix)) continue;
    const rest = command.slice(prefix.length).replace(/^\s*(?:中|裡)?[，,\s]*/u, '');
    if (rest && !/^[a-z0-9_-]/iu.test(rest)) return rest;
  }
  return goal;
}

/** The window the user most likely means: the named document, otherwise the one in front. */
export function pickWindow({ app, title }: App, goal: string, windows: WindowInfo[]) {
  const { names } = family(app);
  const matched = windows.filter(w => matchesApp(app, w) && (!title || normalize(w.title).includes(normalize(title))));
  if (!matched.length) return;
  const exact = title && matched.find(w => normalize(w.title) === normalize(title));
  if (title && matched.length > 1 && (!exact || matched.some(w => w !== exact && normalize(w.title) === normalize(title)))) {
    throw new AgentError('Several windows match that title. Use a more specific title.');
  }
  const text = normalize(goal);
  const mentioned = matched.filter(w => {
    const label = normalize(w.title);
    return text.includes(label) && !names.includes(label);
  });
  if (matched.length > 1 && diagnostics(goal, names[0])) {
    if (!title && remoteTask(goal)) {
      const remote = matched.filter(w => remoteWindow(w, webRemote(goal)));
      if (remote.length === 1) return remote[0];
    }
    if (exact) return exact;
    if (mentioned.length === 1) return mentioned[0];
    const byHost = mentionedWindow(matched, goal);
    if (byHost) return byHost;
    throw new AgentError('Several terminal windows match. Which host or project should I use?');
  }
  const front = matched.toSorted((a, b) => Number(a.minimized) - Number(b.minimized) || (b.z_index ?? 0) - (a.z_index ?? 0));
  return exact || (mentioned.length === 1 ? mentioned[0] : undefined) || front[0];
}

/** Unlike an explicit open, an inferred first view must never use z-order to break a tie. */
export function soleTarget(goal: string, windows: WindowInfo[], hints = namedApps(goal, windows), canRestore = false) {
  const [hint] = hints;
  if (!hint || hints.length !== 1 || wantsNew(goal, hint.app)) return;
  const rows = windows.filter(w => matchesApp(hint.app, w) &&
    (!hint.title || normalize(w.title).includes(normalize(hint.title))));
  const [row] = rows;
  if (row && rows.length === 1 && (row.minimized ? canRestore : row.is_on_screen)) return row;
}

export const wantsNew = (goal: string, app: string) => {
  const text = withoutQuotes(goal);
  return family(app).names.some(name => new RegExp(`(?:新的?|new)\\s*(?:視窗的?|window of)?\\s*(?:microsoft\\s*)?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu').test(text));
};

type OpenOptions = WindowMatch & { goal: string; fresh: boolean; launch: boolean; initial?: boolean };
type PageScope = Partial<App> & { hints?: App[] };
type Binding = { pid: number; window: number; owner: string; prepared: boolean };
const identity = (w: WindowInfo) => w.pid + ':' + w.window_id;
const boundTo = (b: Binding, w: WindowInfo) => w.pid === b.pid && w.window_id === b.window && windowName(w) === b.owner;

/** A display is a destination only for an explicit, single-app launch. Merely
 * asking about a display must never move a window. */
export function displayLaunch(goal: string, windows: WindowInfo[], screens: Screen[], shell: Pick<Shell, 'area' | 'identify'>) {
  const text = routingText(withoutQuotes(goal));
  const display = requestedScreen(text, screens);
  if (!display || screens.length < 2 || !/(?:打開|開啟|啟動|打开|开启|启动|\b(?:open|launch|start)\b)/iu.test(text) ||
      /(?:不要|別|勿|不用|禁止|不要再|don't|do not|never)\s*(?:打開|開啟|啟動|打开|开启|启动|open|launch|start)/iu.test(text)) return;
  const names = namedApps(text, windows);
  const app = names[0]?.app;
  if (!app || names.length !== 1 || remoteTask(text)) return;
  const matches = (name: string) => family(name).names[0] === app;
  const onScreen = (w: WindowInfo) => screenFor(screens, shell.area(w.window_id)) === display;
  return {
    app, screen: display.name, matches, onScreen,
    nativeLaunch(args: Record<string, unknown>) {
      const name = args.path ?? args.aumid ?? args.bundle_id ?? args.name;
      if (typeof name !== 'string') return false;
      const id = family(app).start?.aumid;
      if (!(typeof id === 'string' && normalize(id) === normalize(name)) && !matches(name.split(/[\\/]/).at(-1)!)) return false;
      if (args.additional_arguments || args.urls) throw new StepError('Use open for the requested display, then open the document in that window.');
      return true;
    },
    async place(driver: Driver, row: WindowInfo, signal: AbortSignal) {
      const { pid, window_id } = row;
      const owns = () => shell.identify?.(window_id)?.pid === pid;
      if (row.minimized && process.platform === 'win32') {
        const { wake } = await import('./win32.js');
        signal.throwIfAborted();
        if (!owns()) throw new StepError('The minimized window changed owners.');
        wake(window_id);
        await delay(350, undefined, { signal });
        if (!(await driver.windows(signal, {pid})).some(w => w.window_id === window_id && w.pid === pid && !w.minimized)) {
          throw new StepError('The requested window is still minimized.');
        }
      }
      const rect = shell.area(window_id);
      if (!owns() || !rect) throw new StepError('The requested window is unavailable.');
      if (onScreen(row)) return;
      const area = display.workArea ?? display.area;
      const width = Math.min(area.width, rect.width), height = Math.min(area.height, rect.height);
      const x = area.x + Math.floor((area.width - width) / 2), y = area.y + Math.floor((area.height - height) / 2);
      await driver.call('set_window_frame', { pid, window_id, x, y, width, height }, signal);
      if (!owns() || !onScreen(row)) throw new StepError(`Could not confirm the window on ${display.name}. Do not launch another instance.`);
    },
  };
}

// Serialize the observation AND launch. Two callers can otherwise both read an
// empty list before either has registered its launch. Share only launch state
// across tasks on the same driver, never document selections or control refs.
class Launches {
  ready = Promise.resolve();
  readonly pending = new Set<string>();
  readonly hosts = new Map<string, Binding>();
}
const launches = new WeakMap<Driver, Launches>();

/** The apps of one task. */
export class Apps {
  readonly launched = new WeakSet<WindowInfo>();
  private readonly bindings = new Map<string, Binding>();
  private currentRemote = false;
  private readonly launches: Launches;

  constructor(readonly driver: Driver, readonly destination?: ReturnType<typeof displayLaunch>) {
    this.launches = launches.get(driver) ?? new Launches();
    launches.set(driver, this.launches);
  }

  prepare({ app, title }: App, goal: string, launch: boolean, signal: AbortSignal) {
    return this.show(app, { title, goal, fresh: !title && wantsNew(goal, app), launch, initial: true }, signal);
  }

  /** A prepared window can satisfy the first explicit new request. The binding
   * itself is not consumed; every later open revalidates both PID and HWND. */
  private bind(key: string, w: WindowInfo, prepared = false) {
    const owner = windowName(w);
    const binding = { pid: w.pid, window: w.window_id, owner, prepared };
    this.bindings.set(key, binding);
    this.bindings.set(family(owner).names[0], binding);
    if (managed(w)) this.bindings.set('windowsterminal', binding);
    this.launches.pending.delete(key);
    return w;
  }

  bindInitial(row: WindowInfo, goal: string) {
    const key = family(windowName(row)).names[0];
    this.bind(key, row);
    this.currentRemote = webRemote(goal) && refersToCurrent(goal) && !nativeConsole(key);
    return row;
  }

  /** An explicit view switch also changes the default for the next open. */
  async selectView(pid: number, window: number, signal: AbortSignal) {
    const row = (await this.driver.windows(signal, { pid })).find(w => w.pid === pid && w.window_id === window);
    if (!row) throw new StepError('That window is no longer available. Inspect the current view.');
    const key = family(windowName(row)).names[0];
    if (!this.bindings.has(key) || !boundTo(this.bindings.get(key)!, row)) this.bind(key, row);
    return row;
  }

  private async launch(app: string, signal: AbortSignal) {
    const { names, start } = family(app);
    const attempts = [...(start ? [start] : []), { name: app }, ...names.filter(n => n !== appName(app)).map(name => ({ name }))];
    for (const attempt of process.platform === 'win32' ? attempts : [{ name: app }]) {
      const result = await this.driver.call('launch_app', attempt, signal, 20000);
      if (!result.isError) return z.object({ pid: pidSchema.optional().catch(undefined) }).safeParse(result.structuredContent).data?.pid;
      // Only try another spelling after a definite lookup failure. An error
      // after activation can still be followed by a late window.
      if (!/app_not_found|0x80070002|was not found in shell:AppsFolder/i.test(JSON.stringify(result.content))) {
        throw new StepError('The launch could not be confirmed. Inspect existing windows before continuing.');
      }
    }
    this.launches.pending.delete(names[0]);
    throw new StepError(`Cannot find an app called ${app}. Try its exact name, or find it on the screen.`);
  }

  /** Launch a clean local console only. No user or model text enters the launcher.
   * A unique title identifies the new child even when Windows delegates its host. */
  private async localConsole(cmd: boolean, signal: AbortSignal) {
    const title = 'SkyPilot-' + randomUUID();
    const system = join(process.env.SystemRoot!, 'System32');
    // A fresh PS session without PSReadLine accepts Unicode key events (including
    // CJK paths) and never writes submitted commands to PSReadLine history.
    const args = cmd ? [join(system,'cmd.exe'), '/d','/k','title',title] : [
      join(system,'WindowsPowerShell/v1.0/powershell.exe'), '-NoLogo','-NoProfile','-NoExit','-Command',
      `$Host.UI.RawUI.WindowTitle='${title}'; Remove-Module PSReadLine -ErrorAction SilentlyContinue`,
    ];
    const r = await this.driver.call('launch_app', { path: join(system,'conhost.exe'), additional_arguments:args }, signal, 15000);
    if (r.isError) throw new AgentError('Windows could not start a local terminal.');
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const window = (await this.driver.windows(signal)).find(w => w.title === title && windowName(w) === (cmd ? 'cmd' : 'powershell'));
      if (window) return window;
      await delay(120, undefined, { signal });
    }
    throw new AgentError('The new terminal did not become available. No command was sent.');
  }

  show(app: string, options: OpenOptions, signal: AbortSignal): Promise<WindowInfo> {
    const next = this.launches.ready.then(async () => {
      const dest = this.destination;
      if (!dest?.matches(app)) return this.select(app, options, signal);
      const bound = this.bindings.get(dest.app);
      const fresh = !bound && wantsNew(options.goal, dest.app);
      if (fresh && options.existing) throw new StepError('A separate window was requested.');
      const row = await this.select(app, { ...options, fresh }, signal);
      await dest.place(this.driver, row, signal);
      return row.minimized ? { ...row, minimized: false } : row;
    });
    this.launches.ready = next.then(() => {}, () => {});
    return next;
  }

  private async resolveName(app: string, windows: WindowInfo[]) {
    const key = family(app).names[0];
    if (process.platform !== 'win32' || familyOf(key) || windows.some(w => windowName(w) === key)) return app;
    const known = this.bindings.get(key);
    if (known && windows.some(w => boundTo(known,w))) return known.owner;
    const { productNames } = await import('./win32.js');
    const byPid = new Map(windows.filter(w => !/^applicationframehost/i.test(w.app_name)).map(w => [w.pid, w]));
    const matches = new Set<string>();
    for (const [pid,w] of byPid) {
      if (productNames(pid).some(name => productKey(name) === productKey(key))) matches.add(windowName(w));
    }
    if (matches.size > 1) throw new StepError('More than one program matches this product. Use its executable name.');
    return matches.values().next().value ?? app;
  }

  /** Resolve product names as reported by installed executables, not a browser list. */
  async named(goal: string, signal: AbortSignal) {
    const windows = await this.driver.windows(signal);
    const known = namedApps(goal, windows);
    if (known.length || process.platform !== 'win32' || remoteTask(goal)) return known;
    const { productNames } = await import('./win32.js');
    const text = routingText(withoutQuotes(goal)).replace(/https?:\/\/\S+/giu,' ');
    const names = new Set<string>();
    // Hosted windows can share a process but have different app names.
    const matchesByPid = new Map<number, boolean>();
    for (const w of windows) {
      let matches = matchesByPid.get(w.pid);
      if (matches === undefined) {
        matches = productNames(w.pid).some(product => {
          const key = productKey(product);
          return key.length >= 4 && (position(text, product) >= 0 || position(text, key) >= 0 ||
            position(text, appName(product).replace(/[()]/gu, '')) >= 0);
        });
        matchesByPid.set(w.pid, matches);
      }
      if (matches) names.add(windowName(w));
    }
    return [...names].map(app => ({app}));
  }

  async page(url: string, wanted: PageScope | undefined, signal: AbortSignal, beforeSelect?: (window: number) => Promise<void>) {
    const { app, title, hints = [] } = wanted ?? {};
    const first = app ?? hints[0]?.app;
    const key = first && family(first).names[0];
    const related = hints.filter(h => family(h.app).names[0] === key);
    const requested = app ?? (related.length === hints.length ? first : undefined);
    let rows = await this.driver.windows(signal);
    if (requested) {
      const name = await this.resolveName(requested, rows);
      rows = rows.filter(w => matchesApp(name, w));
    }
    // Several hints for one app describe alternatives, never a preferred first window.
    const titles = title ? [title] : requested ? related.map(h => h.title) : [];
    if (titles.length) rows = rows.filter(w => titles.some(t => !t || normalize(w.title).includes(normalize(t))));
    // A title-only search or a group of hints must not enable tab switching by itself.
    const maySelect = !!app || hints.length === 1;
    const row = await findPage(this.driver, rows, url, signal, maySelect ? beforeSelect : undefined);
    return this.bind(windowName(row), row);
  }

  private async select(app: string, options: OpenOptions, signal: AbortSignal): Promise<WindowInfo> {
    signal.throwIfAborted();
    const key = family(app).names[0];
    const lookup = options.existing || options.title || options.elevated !== undefined;
    if (lookup && options.fresh) throw new StepError('Choose either a new window or an existing window lookup.');
    const before = await this.driver.windows(signal);
    const resolved = await this.resolveName(app, before);
    const host = this.launches.hosts.get(key);
    const binding = this.bindings.get(key) ?? host;
    const guestOnly = webRemote(options.goal) && nativeConsole(key);
    if (guestOnly && this.currentRemote && !options.title) {
      throw new StepError('Use the remote session in the observed window. Verify the host there before input. No local terminal was opened.');
    }
    let candidates = before.filter(w => guestOnly ? remoteWindow(w, true) : matchesApp(resolved, w) || (host && boundTo(host, w)));
    if (options.elevated !== undefined) {
      if (process.platform !== 'win32') throw new StepError('Windows elevation information is unavailable.');
      const { processElevation } = await import('./win32.js');
      candidates = candidates.filter(w => processElevation(w.pid) === options.elevated);
    }
    if (guestOnly) {
      const guests = candidates.filter(w => !options.title || normalize(w.title).includes(normalize(options.title)));
      const guest = guests.length === 1 ? guests[0] : mentionedWindow(guests, options.goal);
      if (guest && !options.fresh) return this.bind(key, guest);
      throw new AgentError('Which remote desktop should I use? No local command was sent.');
    }
    const remote = diagnostics(options.goal, key) && remoteTask(options.goal);
    const local = nativeConsole(key) && !options.title && !remote;
    if (!options.title && nativeConsole(key)) candidates = candidates.filter(w => remoteWindow(w, false) === remote);
    const dest = this.destination;
    if (dest?.matches(app) && !options.fresh) {
      if (binding && !candidates.some(w => boundTo(binding, w))) throw new StepError('The target is no longer available. No replacement was launched.');
      if (!binding && !options.title) {
        const here = candidates.filter(dest.onScreen);
        if (here.length) candidates = here;
        if (candidates.length > 1) throw new StepError('Several windows match. Specify the window title before continuing.');
      }
    }
    if (binding && !options.title && (!options.fresh || binding.prepared)) {
      const bound = candidates.find(w => boundTo(binding, w));
      if (bound) {
        binding.prepared = false;
        return this.bindings.has(key) ? bound : this.bind(key, bound);
      }
      if (!lookup && before.some(w => boundTo(binding, w))) {
        throw new StepError('The bound window changed its active session. Inspect the current view or specify a title.');
      }
      if (!lookup && process.platform === 'win32' && (await import('./win32.js')).belongsTo(binding.window, binding.pid)) {
        throw new StepError('The selected window is still running but is not available yet. No new window was opened.');
      }
    }
    const wanted = { app: resolved, title: options.title };
    if (!options.fresh) {
      // Ambiguity means select an existing window or clarify, never create one.
      const own = local && candidates.filter(managed);
      const open = (own && own.length === 1 ? own[0] : undefined) ?? pickWindow(wanted, options.goal, candidates) ??
        candidates.find(w => host && boundTo(host, w) && (!options.title || normalize(w.title).includes(normalize(options.title))));
      if (open) return this.bind(key, open);
    }
    if (remote) throw new AgentError('I could not identify the remote session. Which connected host should I use? No local command was sent.');
    if (options.elevated !== undefined) throw new StepError('No matching window with verified privileges. Nothing was launched. Opening an app does not grant administrator rights.');
    if (!options.launch || lookup) throw new StepError('No open window matches ' + app + '. Nothing was launched.');
    if (this.launches.pending.has(key)) throw new StepError('A prior launch is still unconfirmed. Check for its window. Nothing was relaunched.');
    signal.throwIfAborted();
    this.launches.pending.add(key);
    const row = await this.start(app, key, local, options.goal, before, signal);
    this.launched.add(row);
    this.bind(key, row, !!options.initial);
    if (!matchesApp(app, row)) this.launches.hosts.set(key, { ...this.bindings.get(key)!, prepared: false });
    return row;
  }

  private async start(app: string, key: string, local: boolean, goal: string, before: WindowInfo[], signal: AbortSignal) {
    if (local && process.platform === 'win32' && process.env.SystemRoot && (key === 'powershell' || key === 'cmd' ||
        (key === 'windowsterminal' && !/windows terminal/i.test(app + ' ' + goal)))) {
      return this.localConsole(key === 'cmd', signal);
    }
    const pid = await this.launch(app, signal);
    const known = new Set(before.map(identity));
    const separate = before.some(w => matchesApp(app, w));
    const deadline = Date.now() + (separate ? 3500 : 15000);
    while (Date.now() < deadline) {
      const windows = await this.driver.windows(signal);
      const fresh = windows.filter(w => !known.has(identity(w)));
      const started = fresh.filter(w => w.pid === pid);
      const found = pickWindow({ app }, '', started) ?? (started.length === 1 ? started[0] : undefined) ?? pickWindow({ app }, '', fresh);
      if (found) return found;
      await delay(200, undefined, { signal });
    }
    throw new StepError('Launch requested but no separate window appeared. Inspect the current view for a new tab.');
  }
}

type WindowOptions = {
  initial?: WindowInfo;
  /** Tells the model why it starts here and where the last request worked. */
  note?: string;
  auto?: boolean | import('./assist.js').Assistance;
  foreground?: boolean;
  launch: boolean;
  /** Shows a minimized window again without giving it the keyboard. */
  wake?: (window: number) => void;
};

/** Up to a handful of app windows, each controlled in the background. */
export class WindowWorld implements World {
  readonly kind = 'window';
  get destination() { return this.apps?.destination; }
  get note() { return this.options.note; }
  readonly views = new Map<string, Surface>();
  private readonly sources = new Map<string, { pid: number; window?: number; view: LiveWindow }>();

  private constructor(private readonly apps: Apps | undefined, private readonly goal: string, private readonly options: WindowOptions) {}

  /** Optional hints can supply a first image, not permission to launch a
   * missing application or a reason to fail before the agent can decide. */
  static async start(apps: Apps, goal: string, hints: App[], options: WindowOptions, signal: AbortSignal) {
    const world = new WindowWorld(apps, goal, options);
    try {
      if (!hints.length && options.initial) await world.add(apps.bindInitial(options.initial, goal), signal);
      for (const hint of hints) {
        const row = await apps.show(hint.app, {title:hint.title, goal, fresh:false, launch:false, existing:true}, signal);
        await world.add(row, signal);
      }
      if (world.views.size > 1) await world.select(world.views.keys().next().value!, signal);
      return world;
    } catch (error) {
      await world.close();
      signal.throwIfAborted();
      if (!(error instanceof AgentError || error instanceof StepError)) throw error;
      if (hints.some(h => h.title)) throw new AgentError(error.message);
      return new WindowWorld(apps, goal, { ...options, note: undefined });
    }
  }

  static async forApps(apps: Apps, goal: string, requested: App[], options: WindowOptions, signal: AbortSignal) {
    const world = new WindowWorld(apps, goal, options);
    try {
      for (const wanted of requested) {
        const row = await apps.prepare(wanted, goal, options.launch, signal);
        await world.add(row, signal);
      }
      if (world.views.size > 1) await world.select(world.views.keys().next().value!, signal);
      return world;
    } catch (error) {
      await world.close();
      if (error instanceof StepError) throw new AgentError(error.message);
      throw error;
    }
  }

  static async forTargets(targets: Targets, options: WindowOptions, signal: AbortSignal, driver?: Pick<Driver,'windows'>) {
    const world = new WindowWorld(undefined, '', options);
    try {
      for (const { alias, pid, window } of targets) {
        // No discovery at startup. A PID-only pin may name multiple documents.
        // Only an explicit comparison can ask for this PID's unique visible HWND.
        const resolveReference = !window && !options.foreground && targets.length > 1 && driver ?
          async (signal: AbortSignal) => {
            const rows = (await driver.windows(signal,{pid})).filter(row => row.pid === pid);
            const [only] = rows;
            if (rows.length === 1 && only?.is_on_screen && !only.minimized) return {pid,window_id:only.window_id};
          } : undefined;
        await world.connect(alias, { pid, window, resolveReference }, signal);
      }
      return world;
    } catch (error) {
      await world.close();
      throw error;
    }
  }

  private async add(row: WindowInfo, signal: AbortSignal) {
    const { app_name, pid, window_id: window, minimized, title } = row;
    if (minimized && this.options.wake) {
      this.options.wake(window);
      await delay(350, undefined, { signal });
    }
    return this.connect(appName(app_name), { pid, window, title, launched: this.apps?.launched.has(row) }, signal);
  }

  async select(alias: string, signal: AbortSignal) {
    const source = this.sources.get(alias);
    if (!source?.window || !this.apps) return;
    const row = await this.apps.selectView(source.pid, source.window, signal);
    await this.add(row, signal);
  }

  private async connect(name: string, source: { pid: number; window?: number; title?: string; launched?: boolean;
    resolveReference?: Surface['resolveReference'] }, signal: AbortSignal) {
    for (const [alias, known] of this.sources) if (known.pid === source.pid && known.window !== undefined && known.window === source.window) return alias;
    const safe = name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 26);
    const base = /^[a-zA-Z]/.test(safe) ? safe : 'app';
    let alias = base;
    for (let i = 2; this.views.has(alias); i++) alias = `${base}_${i}`;
    const input = nativeConsole(name) ? 'native' : isShell(name) || remoteClient(name) || webRemote(source.title ?? '') ? 'physical' : undefined;
    const view = new LiveWindow({ ...source, app: name, foreground: this.options.foreground, driver: this.apps?.driver,
      auto: this.options.auto, input });
    await view.connect(signal);
    this.views.set(alias, view);
    this.sources.set(alias, { pid: source.pid, window: source.window, view });
    return alias;
  }

  async open(app: string, fresh: boolean, signal: AbortSignal, match: WindowMatch = {}) {
    if (!this.apps) throw new StepError('This session only controls the windows it was started with.');
    if (/^[a-z][a-z0-9+.-]+:|[\\/]/i.test(app)) throw new StepError('Open an app by its name here.');
    try {
      const row = await this.apps.show(app, { ...match, goal: this.goal, fresh, launch: this.options.launch }, signal);
      return await this.add(row, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AgentError) throw new StepError(error.message + ' Check the current view before trying another way.');
      throw error;
    }
  }

  async close() {
    await Promise.allSettled(Array.from(this.sources.values(), ({ view }) => view.close()));
  }
}
