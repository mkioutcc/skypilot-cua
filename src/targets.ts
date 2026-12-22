import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AgentError, pidSchema, StepError, type App, type Targets } from './contract.js';
import { diagnostics, nativeConsole, webRemote } from './terminal.js';
import { Driver, LiveWindow, type WindowInfo } from './cua.js';
import type { Surface, World } from './world.js';

type Family = { names: [string, ...string[]]; start?: Record<string, unknown> };
const store = (id: string) => ({ aumid: id });
// The first name is the process name Cua reports. Store ids work in every Windows language.
const families: Family[] = [
  { names: ['mspaint', 'paint', 'microsoft paint', 'ms paint', '小畫家', '画图'], start: store('Microsoft.Paint_8wekyb3d8bbwe!App') },
  { names: ['notepad', 'windows notepad', '記事本', '记事本'], start: store('Microsoft.WindowsNotepad_8wekyb3d8bbwe!App') },
  { names: ['calculatorapp', 'calculator', 'calc', '小算盤', '計算機', '计算器'], start: store('Microsoft.WindowsCalculator_8wekyb3d8bbwe!App') },
  { names: ['windowsterminal', 'terminal', 'windows terminal', '終端機', '終端', '终端'], start: store('Microsoft.WindowsTerminal_8wekyb3d8bbwe!App') },
  { names: ['photos', 'microsoft photos', '相片', '照片'], start: store('Microsoft.Windows.Photos_8wekyb3d8bbwe!App') },
  { names: ['snippingtool', 'snipping tool', '剪取工具', '截图工具'], start: store('Microsoft.ScreenSketch_8wekyb3d8bbwe!App') },
  { names: ['systemsettings', 'settings', 'windows settings', '設定', '设置'], start: { urls: ['ms-settings:'] } },
  { names: ['explorer', 'file explorer', 'windows explorer', '檔案總管', '文件资源管理器'], start: { path: 'C:\\Windows\\explorer.exe' } },
  { names: ['winword', 'word', 'microsoft word'] }, { names: ['excel', 'microsoft excel'] },
  { names: ['powerpnt', 'powerpoint', 'microsoft powerpoint'] }, { names: ['outlook', 'microsoft outlook'] },
  { names: ['msedge', 'edge', 'microsoft edge'] }, { names: ['chrome', 'google chrome'] },
  { names: ['code', 'visual studio code', 'vs code', 'vscode'] },
];

const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase();
const appName = (text: string) => normalize(text).replace(/\.(exe|app)$/u, '').replace(/\s+/gu, ' ');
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
const windowName = (w: WindowInfo) => appName(/^applicationframehost/i.test(w.app_name) ? w.title : w.app_name);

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

/** Finds apps the goal names, in the order it names them. */
export function namedApps(goal: string, windows: WindowInfo[]): App[] {
  const text = withoutQuotes(goal);
  const candidates = new Set([...families, ...windows.map(w => family(windowName(w))).filter(f => f.names[0])]);
  const unique = new Map(Array.from(candidates, f => [f.names[0], f]));
  const matches = Array.from(unique.values(), f => ({ app: f.names[0], index: Math.min(...f.names.map(name => position(text, name)).filter(i => i >= 0)) }))
    .filter(entry => Number.isFinite(entry.index) && !(nativeConsole(entry.app) && webRemote(text)))
    .sort((a, b) => a.index - b.index).map(({ app }) => ({ app }));
  if (!webRemote(text) || !diagnostics(text)) return matches;
  // A terminal mentioned inside a guest is not a request to open a local shell.
  // Only infer a browser from a single existing, explicitly remote-looking title.
  const remotes = windows.filter(w => /^(chrome|msedge|firefox|brave|mstsc|msrdc|opera|vivaldi)$/.test(windowName(w)) &&
    (webRemote(w.title) || /^(mstsc|msrdc)$/.test(windowName(w))) && (!matches.length || matches.some(m => windowName(w) === m.app)));
  return remotes.length === 1 && matches.length <= 1 ? [{ app: windowName(remotes[0]!), title: remotes[0]!.title }] : matches;
}

/** The window the user most likely means: the named document, otherwise the one in front. */
export function pickWindow({ app, title }: App, goal: string, windows: WindowInfo[]) {
  const { names } = family(app);
  const matched = windows.filter(w => names.includes(windowName(w)) && (!title || normalize(w.title).includes(normalize(title))));
  const exact = title && matched.find(w => normalize(w.title) === normalize(title));
  const mentioned = matched.filter(w => normalize(goal).includes(normalize(w.title)) && !names.includes(normalize(w.title)));
  if (matched.length > 1 && diagnostics(goal, names[0])) {
    if (exact && matched.filter(w => normalize(w.title) === normalize(exact.title)).length === 1) return exact;
    if (mentioned.length === 1) return mentioned[0];
    throw new AgentError('Several terminal windows match. Specify the window title of the connected session.');
  }
  const front = matched.toSorted((a, b) => Number(a.minimized) - Number(b.minimized) || (b.z_index ?? 0) - (a.z_index ?? 0));
  return exact || (mentioned.length === 1 ? mentioned[0] : undefined) || front[0];
}

export const wantsNew = (goal: string, app: string) => {
  const text = withoutQuotes(goal);
  return family(app).names.some(name => new RegExp(`(?:新的?|new)\\s*(?:視窗的?|window of)?\\s*(?:microsoft\\s*)?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu').test(text));
};

/** Location questions need a read-only screen for marks, not permission to move the mouse. */
export const needsScreen = (goal: string) => /哪裡|哪里|怎麼|怎么|如何|指給|指出|圈出|標出|教我|\b(?:where|how|show me|point out|circle)\b/iu.test(withoutQuotes(goal));

/** The apps of one task. */
export class Apps {
  /** Windows started for this task before the model saw anything. */
  private readonly ready = new Map<string, number>();

  constructor(readonly driver: Driver) {}

  /** Brings up an app the task names. The model often asks for the same new window again, and then gets this one. */
  async prepare({ app, title }: App, goal: string, launch: boolean, signal: AbortSignal) {
    const before = await this.driver.windows(signal);
    const window = await this.show(app, { title, goal, fresh: wantsNew(goal, app), launch }, signal);
    if (!before.some(w => w.window_id === window.window_id)) this.ready.set(family(app).names[0] ?? app, window.window_id);
    return window;
  }

  private async launch(app: string, signal: AbortSignal) {
    const { names, start } = family(app);
    const attempts = [...(start ? [start] : []), { name: app }, ...names.filter(n => n !== appName(app)).map(name => ({ name }))];
    for (const attempt of process.platform === 'win32' ? attempts : [{ name: app }]) {
      const result = await this.driver.call('launch_app', attempt, signal, 20000);
      if (!result.isError) return z.object({ pid: pidSchema.optional().catch(undefined) }).safeParse(result.structuredContent).data?.pid;
    }
    throw new StepError(`Cannot find an app called ${app}. Try its exact name, or find it on the screen.`);
  }

  async show(app: string, options: { title?: string; goal: string; fresh: boolean; launch: boolean }, signal: AbortSignal): Promise<WindowInfo> {
    const wanted = { app, title: options.title };
    const before = await this.driver.windows(signal);
    const key = family(app).names[0] ?? app;
    if (webRemote(options.goal) && diagnostics(options.goal, key) && nativeConsole(key)) {
      throw new AgentError('Select the browser or remote desktop window, not the local terminal.');
    }
    const ready = options.fresh && before.find(w => w.window_id === this.ready.get(key));
    if (options.fresh) this.ready.delete(key);
    if (ready) return ready;
    const open = pickWindow(wanted, options.goal, before);
    if (open && !options.fresh) return open;
    if (diagnostics(options.goal, key)) {
      throw new AgentError('Select an already connected terminal or browser window by title. A new session was not opened.');
    }
    if (!options.launch || options.title) throw new AgentError(`No open window matches ${app}${options.title ? ` with the title ${options.title}` : ''}.`);
    const pid = await this.launch(app, signal);
    const known = new Set(before.map(w => w.window_id));
    const deadline = Date.now() + 15000;
    // An app that is already running may answer with its existing window.
    const patience = Date.now() + (open ? 3500 : 15000);
    while (Date.now() < deadline) {
      const windows = await this.driver.windows(signal);
      const fresh = windows.filter(w => !known.has(w.window_id));
      const found = pickWindow({ app }, '', fresh) ?? fresh.find(w => w.pid === pid) ??
        (Date.now() > patience ? pickWindow(wanted, options.goal, windows) : undefined);
      if (found) return found;
      await delay(200, undefined, { signal });
    }
    throw new StepError(`${app} was started but shows no window yet.`);
  }
}

type WindowOptions = {
  auto?: boolean | import('./assist.js').Assistance;
  foreground?: boolean;
  launch: boolean;
  /** Shows a minimized window again without giving it the keyboard. */
  wake?: (window: number) => void;
};

/** Up to a handful of app windows, each controlled in the background. */
export class WindowWorld implements World {
  readonly kind = 'window';
  readonly views = new Map<string, Surface>();
  private readonly sources = new Map<string, { window?: number; view: LiveWindow }>();

  private constructor(private readonly apps: Apps | undefined, private readonly goal: string, private readonly options: WindowOptions) {}

  static async forApps(apps: Apps, goal: string, requested: App[], options: WindowOptions, signal: AbortSignal) {
    const world = new WindowWorld(apps, goal, options);
    try {
      for (const wanted of requested) {
        const row = await apps.prepare(wanted, goal, options.launch, signal);
        await world.add(row, signal);
      }
      return world;
    } catch (error) {
      await world.close();
      if (error instanceof StepError) throw new AgentError(error.message);
      throw error;
    }
  }

  static async forTargets(targets: Targets, options: WindowOptions, signal: AbortSignal) {
    const world = new WindowWorld(undefined, '', options);
    try {
      for (const { alias, pid, window } of targets) await world.connect(alias, { pid, window }, signal);
      return world;
    } catch (error) {
      await world.close();
      throw error;
    }
  }

  private async add({ app_name, pid, window_id: window, minimized, title }: WindowInfo, signal: AbortSignal) {
    if (minimized && this.options.wake) {
      this.options.wake(window);
      await delay(350, undefined, { signal });
    }
    const alias = await this.connect(appName(app_name), { pid, window, title }, signal);
    return alias;
  }

  private async connect(name: string, source: { pid: number; window?: number; title?: string }, signal: AbortSignal) {
    for (const [alias, known] of this.sources) if (known.window !== undefined && known.window === source.window) return alias;
    const safe = name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 26);
    const base = /^[a-zA-Z]/.test(safe) ? safe : 'app';
    let alias = base;
    for (let i = 2; this.views.has(alias); i++) alias = `${base}_${i}`;
    const terminal = !!this.apps && diagnostics(this.goal, name);
    const view = new LiveWindow({ ...source, foreground: !terminal && this.options.foreground, driver: this.apps?.driver,
      auto: this.options.auto || (terminal && this.options.foreground && this.options.launch) });
    await view.connect(signal);
    this.views.set(alias, view);
    this.sources.set(alias, { window: source.window, view });
    return alias;
  }

  async open(app: string, fresh: boolean, signal: AbortSignal) {
    if (!this.apps) throw new StepError('This session only controls the windows it was started with.');
    if (/^[a-z][a-z0-9+.-]+:|[\\/]/i.test(app)) throw new StepError('Open an app by its name here.');
    const row = await this.apps.show(app, { goal: this.goal, fresh, launch: this.options.launch }, signal);
    return await this.add(row, signal);
  }

  async close() {
    await Promise.allSettled(Array.from(this.sources.values(), ({ view }) => view.close()));
  }
}
