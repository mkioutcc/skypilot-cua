import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { imageSize } from 'image-size';
import { z } from 'zod';
import { AgentError, pidSchema, type Input, type Point } from './contract.js';
import { setTimeout as delay } from 'node:timers/promises';
import { center, clickHandle, contains, controls, editOf, pixelArea, sameControl, toggleAt, unique, type Control } from './controls.js';
import { Methods } from './methods.js';
import { lineReader } from './ocr.js';
import type { WindowPixels } from './som.js';
import { navigationMap } from './navigation.js';
import { version } from './version.js';
import { changedCells, identical, mostlySame, pngGrid, sameView, targetMoved, type Frame } from './view.js';
import { AddressBar } from './address.js';
import type { Assistance } from './assist.js';
import { channel, type Channel } from './input.js';
import { Changed, NeedsDesktop, Unsent, type ButtonCheck, type Surface } from './world.js';

export const installHelp = 'Install Cua Driver from https://cua.ai/docs or set SKYPILOT_DRIVER.';

function driverPath() {
  const override = process.env.SKYPILOT_DRIVER;
  if (override) {
    if (!isAbsolute(override) || !existsSync(override)) throw new AgentError('SKYPILOT_DRIVER must be an absolute executable path.');
    return override;
  }
  const exe = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).map(s => s.replace(/^"|"$/g, ''));
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    dirs.unshift(join(process.env.LOCALAPPDATA, 'Programs/Cua/cua-driver/bin'));
  }
  const found = dirs.filter(d => isAbsolute(d) && resolve(d) !== process.cwd()).map(d => join(d, exe)).find(p => existsSync(p));
  if (!found) throw new AgentError(`Cua Driver is missing. ${installHelp}`);
  return found;
}

function driverTransport(args: string[]) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value && key.startsWith('CUA_DRIVER_')) env[key] = value;
  }
  return new StdioClientTransport({
    command: driverPath(), args: ['mcp', '--direct', ...args], env, cwd: homedir(), stderr: 'ignore', maxBufferSize: 32 * 1024 * 1024,
  });
}

const listing = z.object({ windows: z.array(z.object({
  pid: pidSchema, window_id: z.int(), app_name: z.string(), title: z.string(),
  is_on_screen: z.boolean(), minimized: z.boolean(), z_index: z.number().nullish(),
})) });
export type WindowInfo = z.infer<typeof listing>['windows'][number];

/** The driver's cursor layer and SkyPilot's own windows are nothing a user could mean. */
const ownWindow = ({ pid, app_name, title }: WindowInfo) => pid === process.pid || /^cua-driver(\.exe)?$/i.test(app_name) ||
  (/^electron(\.exe)?$/i.test(app_name) && /^SkyPilot\b/.test(title));

/** Owned tooltips and unactivated tool bubbles sit above their owner in z-order
 * on Windows. Never offer them as standalone targets while the owner is active. */
export function filterPassiveOwnedWindows(
  rows: WindowInfo[],
  win32: {
    foreground: () => number;
    nonActivating: (window: number) => boolean;
    ownedBy: (window: number, parent: number, pid: number) => boolean;
    standaloneWindow: (window: number, pid: number) => boolean;
    toolWindow: (window: number) => boolean;
  },
) {
  if (rows.length < 2) return rows;
  const front = win32.foreground();
  const standalone = new Map<number, boolean>();
  const isStandalone = (w: WindowInfo) => {
    let ok = standalone.get(w.window_id);
    if (ok === undefined) standalone.set(w.window_id, ok = win32.standaloneWindow(w.window_id, w.pid));
    return ok;
  };
  return rows.filter(w => {
    const owners = rows.filter(other => other.window_id !== w.window_id && other.pid === w.pid &&
      win32.ownedBy(w.window_id, other.window_id, w.pid));
    if (!owners.length) return true;
    if (win32.nonActivating(w.window_id)) return false;
    return !(win32.toolWindow(w.window_id) && front !== w.window_id && owners.some(isStandalone));
  });
}

/** Window list and app launching. Reconnects when the driver process has gone away. */
export class Driver {
  private client?: Promise<Client>;

  private connected() {
    this.client ??= (async () => {
      const client = new Client({ name: 'skypilot-cua', version });
      client.onclose = () => { this.client = undefined; };
      try {
        await client.connect(driverTransport(['--legacy-mcp']), { timeout: 10000 });
        return client;
      } catch (error) {
        this.client = undefined;
        await client.close().catch(() => {});
        if (error instanceof AgentError) throw error;
        throw new AgentError('Cua Driver did not start. Run cua-driver doctor.');
      }
    })();
    return this.client;
  }

  async tools(signal: AbortSignal) {
    signal.throwIfAborted();
    const client = await this.connected();
    const tools = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor }, { signal, timeout: 10000 });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  async call(name: string, args: Record<string, unknown>, signal: AbortSignal, timeout = 8000) {
    signal.throwIfAborted();
    const client = await this.connected();
    try {
      return await client.callTool({ name, arguments: args }, undefined, { signal, timeout });
    } catch (error) {
      signal.throwIfAborted();
      throw new AgentError(`Cua Driver did not answer (${name}).`, { cause: error });
    }
  }

  async clickElement(pid: number, window_id: number, handle: {token:string;revision:number}, signal: AbortSignal) {
    // Session reads the actual postcondition. A second, unused UIA diff on
    // every click adds a full tree walk and invalidates the current tokens.
    const result = await this.call('run_steps', {
      pid, window_id, delivery_mode:'background', foreground_fallback:false,
      steps:[{tool:'click',args:{element_token:handle.token,ui_tree_revision:handle.revision}}],
    }, signal).catch(() => {
      signal.throwIfAborted();
      throw new NeedsDesktop('The element action lost its receipt. Check the selected window.');
    });
    const ack = z.object({ok:z.literal(true),executed:z.literal(1)});
    if (result.isError || !ack.safeParse(result.structuredContent).success) {
      throw new NeedsDesktop('The element action was not confirmed. Do not repeat the click.');
    }
  }

  async windows(signal: AbortSignal, filter: { app?: string; pid?: number } = {}) {
    const result = await this.call('list_windows', { on_screen_only: false, ...filter }, signal);
    if (result.isError) throw new AgentError('Cua Driver could not list windows.');
    const rows = listing.parse(result.structuredContent).windows.filter(w => w.title.trim() && (w.is_on_screen || w.minimized) && !ownWindow(w));
    if (process.platform !== 'win32' || rows.length < 2) return rows;
    return filterPassiveOwnedWindows(rows, await import('./win32.js'));
  }

  async version(signal: AbortSignal) {
    signal.throwIfAborted();
    return (await this.connected()).getServerVersion()?.version;
  }

  async close() {
    const client = this.client;
    this.client = undefined;
    await (await client?.catch(() => undefined))?.close();
  }
}

const preview = { uri: 'cua://live/preview' };
const live = z.object({
  view: z.int().positive(), window: z.int(),
  requested: z.int(), attempted: z.int(), completed: z.int(), unattempted: z.int().default(0), missing_receipt: z.boolean().default(false),
});
const imageBlock = z.object({ type: z.literal('image'), data: z.string().min(1), mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']) });
// Match the packed Windows preview's long edge. A size change still invalidates input.
const previewLimit = 1024;
const treeLimit = 250;
const normalWalk = { treeMs: 180, requestMs: 320 };
const recoveryWalk = { treeMs: 700, requestMs: 1000 };
const uipiBlocked = (tree: unknown) => typeof tree === 'object' && tree !== null &&
  'degraded_reason' in tree && typeof tree.degraded_reason === 'string' && tree.degraded_reason.startsWith('uia_uipi_blocked:');
// A timed-out walk can return a few elements. An oversized tree at the cap
// will stay truncated, so don't repeat it. Never use a partial list to select a tab.
const interruptedWalk = (tree: unknown) => tree == null || (typeof tree === 'object' &&
  !uipiBlocked(tree) &&
  'elements_complete' in tree && tree.elements_complete === false &&
  'elements' in tree && Array.isArray(tree.elements) && tree.elements.length < treeLimit);
const windowSnapshot = z.object({
  pid: pidSchema, window_id: z.int(), coordinate_frame: z.literal('window'), screenshot_frame_valid: z.literal(true),
  capture_id: z.string().min(1), screenshot_width: z.int().positive(), screenshot_height: z.int().positive(),
  elements_complete: z.literal(true), truncated: z.literal(false),
});
const posted = z.object({ delivery: z.object({ mode: z.literal('background') }), effect: z.enum(['confirmed', 'unverifiable']) });

type Action = Record<string, unknown>;
const shortcuts: Record<string, string> = { 'ctrl+f': 'find', 'ctrl+a': 'select_all', 'ctrl+s': 'save', 'ctrl+z': 'undo' };
const plainKeys = new Set(['enter', 'tab', 'escape', 'space', 'backspace', 'delete', 'home', 'end', 'pageup', 'pagedown', 'up', 'down', 'left', 'right']);

function typing(text: string, at?: Point): Action[] {
  const actions: Action[] = [];
  const parts = text.split(/([\n\t])/).filter(Boolean);
  for (const [i, part] of parts.entries()) {
    if (part === '\n') actions.push({ key: 'enter' });
    else if (part === '\t') actions.push({ key: 'tab' });
    else for (let from = 0; from < part.length; from += 1400) {
      const value = part.slice(from, from + 1400);
      actions.push(at && i === 0 && from === 0 ? { type: { point: at, value } } : { insert: value });
    }
  }
  return at && actions[0] && !('type' in actions[0]) ? [{ click: { point: at } }, ...actions] : actions;
}

function translate(step: Input): Action[] {
  if ('hold' in step && step.hold.length) throw new Unsent('Holding a key while clicking needs the visible desktop.');
  switch (step.kind) {
    case 'click': case 'double_click': case 'right_click': return [{ [step.kind]: { point: step.at } }];
    case 'hover': return [{ hover: step.at }];
    case 'scroll': return [{ scroll: { x: step.at[0], y: step.at[1], direction: step.direction, amount: step.amount } }];
    case 'type': return typing(step.text, step.at);
    case 'key': {
      return [step.chord, ...step.following ?? []].map(({ hold, key }) => {
        const shortcut = shortcuts[[...hold, key].join('+')];
        if (shortcut) return { shortcut };
        if (hold.length || !plainKeys.has(key)) throw new Unsent(`The key ${[...hold, key].join('+')} needs the visible desktop.`);
        return { key };
      });
    }
    case 'drag': {
      // Packed Cua accepts exactly two endpoints. Splitting a path here
      // would release and press again at every vertex.
      if (step.path.length !== 2) throw new Unsent('A continuous multi-point drag needs the visible desktop. No drag was sent.');
      return [{ drag: [...step.path[0], ...step.path[1]] }];
    }
  }
}

// Driver view numbers restart on every connection. Never resolve a ref from a
// different app (or a previous request) against a coincidentally equal view number.
let snapshotSerial = 0;
type WindowFrame = Frame & { window: number; view?: number };
type LiveFrame = WindowFrame & { view: number };
function capability(step: Input, target?: Control) {
  if (step.kind === 'key') return JSON.stringify([step.chord, ...step.following ?? []]);
  if (step.kind === 'type') return step.at ? 'point-entry' : 'insert';
  return target ? `${step.kind}:${target.role}` : step.kind;
}

function toggleKey(item: Control) {
  return JSON.stringify([item.role, item.label, center(item.rect), item.selected]);
}

class CaptureLost extends NeedsDesktop {}

/** One app window, controlled in the background through Cua's live view. */
const menuRoles = new Set(['Menu', 'MenuItem', 'MenuBar', 'ListItem', 'TreeItem', 'ComboBox']);

export function isPassivePopupTree(tooltip: boolean, content: unknown, pid: number, window: number) {
  const tree = z.object({
    pid: z.literal(pid), window_id: z.literal(window), elements_complete: z.literal(true), truncated: z.literal(false),
    elements: z.array(z.object({ role: z.string(), actions: z.array(z.string()).optional() })),
  }).safeParse(content).data;
  if (!tree) return false;
  if (tooltip) return tree.elements.length > 0 && tree.elements.every(e => e.role === 'Text' && (!e.actions || e.actions.every(a => a === 'text')));
  return !tree.elements.some(e => menuRoles.has(e.role));
}

export class LiveWindow implements Surface {
  readonly reference?: Surface['reference'];
  readonly resolveReference?: Surface['resolveReference'];
  private client = this.createClient();
  private reconnected = false;
  private dirty = false;
  private readonly watchers = new Set<() => void>();
  private readonly totals = { captures: 0, reusedFrames: 0, accessibilityMs: 0, decodeMs: 0 };
  private readonly methods = new Methods();

  feedback(item: Control, verified: boolean) {
    this.methods.feedback(item, verified);
  }
  private responseMs = 80;
  private lastInput?: { at: number; submit: boolean };
  private observationDelay = 0;
  private updates = 0;
  private receiptVersion = -1;
  private readonly refused = new Set<string>();
  private readonly unreliable = new Set<string>();
  private readonly controls?: () => Promise<Assistance>;
  private fallback?: Assistance;
  private readonly silent = new Map<Channel, number>();
  /** How long this window keeps repainting after it first seems ready. Zero for most windows. */
  private lagMs = 0;

  late(ms: number) {
    // The watcher starts after the first capture, but the next wait starts at input.
    if (ms <= 1500) this.lagMs = Math.min(1200, Math.max(this.lagMs, this.observationDelay + Math.round(ms * 1.25)));
  }

  /** A menu or document can change behavior without changing its window handle. */
  reacted(steps: Input[], visibly: boolean) {
    for (const step of steps) {
      const use = channel(step);
      if (visibly) this.silent.delete(use);
      else this.silent.set(use, (this.silent.get(use) ?? 0) + (step.kind === 'type' ? 2 : 1));
    }
  }

  counters() { return { ...this.totals, ...this.methods.counts }; }
  private current?: LiveFrame;
  private seen?: WindowFrame;
  private liveStarted = false;

  get previewOnly() { return !this.liveStarted && !!this.seen; }

  readonly assist?: Surface['assist'];
  private readonly input?: 'native' | 'physical';
  private pixelFocus = false;
  private address?: AddressBar;
  private useElement(item: Control) {
    return !!clickHandle(item) && !this.unreliable.has('element:' + toggleKey(item));
  }
  unchangedToggle(target: Control) {
    if (!target.toggle || this.options.foreground) return;
    const actual = this.methods.current(target);
    const route = (actual ? actual === 'element' : this.useElement(target)) ? 'element:' : 'pixel:';
    this.unreliable.add(route + toggleKey(target));
  }
  private get lease() {
    return typeof this.options.auto === 'object' ? this.options.auto.lease : this.fallback?.lease;
  }
  get holding() {
    return !!this.options.window && !!this.lease?.owns(this.options.window);
  }
  private pixels(step: Input) {
    const at = 'at' in step ? step.at : undefined;
    // A list row can accept its UIA token yet ignore a background pointer
    // message. Keep literal coordinates on their original pixel route.
    return !!this.seen && !!at && !this.seen.controls?.items.some(item => item.role !== 'ListItem' && contains(item.rect, at));
  }
  private physical(step?: Input, control?: Control) {
    if (this.input) return this.input === 'physical';
    if (step?.kind !== 'type' || control || !this.seen || this.address?.entry(step, this.seen)) return false;
    if (step.at) return this.pixels(step);
    return this.pixelFocus || !this.seen.controls?.items.some(c => c.role === 'Edit' && !c.addressBar);
  }
  preferFocus(step: Input, target?: Control) {
    const { window, pid } = this.options;
    if (window && this.lease?.prefers(window, pid)) return true;
    if (this.seen && this.address?.entry(step, this.seen)) return true;
    if (target?.toggle && step.kind === 'click' && !step.hold.length) {
      return !this.useElement(target) && this.unreliable.has('pixel:' + toggleKey(target));
    }
    if (target) return false;
    if (step.kind === 'key' || step.kind === 'type' || this.pixels(step)) return true;
    if (step.kind === 'click' && step.localEdit) return true;
    return !!this.input || (this.silent.get(channel(step)) ?? 0) >= 2 || this.unreliable.has(capability(step));
  }
  get freshTab() { return !!this.seen && !!this.address?.freshTab(this.seen); }
  get changedView() { return !!this.current && !!this.seen && !sameView(this.current, this.seen); }
  readonly terminal?: Surface['terminal'];
  readonly promptVisible?: Surface['promptVisible'];
  private reader?: ReturnType<typeof lineReader>;
  warmTerminal(signal: AbortSignal) {
    if (!this.reader?.active) this.reader = lineReader(signal);
  }

  get target() {
    const window_id = this.seen?.window ?? this.options.window;
    if (window_id) return { pid: this.options.pid, window_id, app_name: this.seen?.controls?.app ?? this.options.app };
  }

  constructor(private readonly options: { pid: number; window?: number; app?: string; title?: string; launched?: boolean; foreground?: boolean; driver?: Driver; auto?: boolean | Assistance; input?: 'native' | 'physical'; resolveReference?: Surface['resolveReference'] }) {
    const { pid, window, auto } = options;
    this.resolveReference = options.resolveReference;
    if ((window || this.resolveReference) && !options.foreground) this.reference = async (signal, expected) => {
      // Use this window's own image-only connection. Do not request a UIA
      // tree on the shared driver, invalidate primary refs, or acquire focus.
      const id = expected.window_id;
      if (expected.pid !== pid || !id || (window && window !== id)) return;
      const win = process.platform === 'win32' ? await import('./win32.js') : undefined;
      const bound = () => (!this.target || this.target.window_id === id) && (!win || win.standaloneWindow(id,pid));
      if (!bound()) return;
      const frame = await this.capture({window:id},signal);
      if (frame.window === id && bound()) return frame;
    };
    const { driver, title } = options;
    if (options.input === 'native' && driver && window && title && process.platform === 'win32') {
      this.promptVisible = async signal => {
        const { visiblePrompt } = await import('./console.js');
        const bound = async () => (await driver.windows(signal, {pid})).some(w =>
          w.pid === pid && w.window_id === window && w.title === title && w.is_on_screen && !w.minimized);
        return await bound() && await visiblePrompt(window,signal) && await bound();
      };
    }
    if (auto && window && process.platform === 'win32') {
      this.input = options.input;
      const assistance = async () => auto === true ? this.fallback ??= (await import('./assist.js')).standalone() : auto;
      this.controls = assistance;
      this.terminal = async (query, signal, submitted, focus) => {
        const { queryTerminal } = await import('./console.js');
        const seen = this.seen;
        if (!seen || seen.window !== window || !this.options.driver) throw new NeedsDesktop('Select one connected terminal window.');
        const driver = this.options.driver;
        // Pin identity only for this transaction. A subsequent view can be a new tab.
        let title = seen.controls?.title;
        const bound = async () => {
          const selected = (await driver.windows(signal, { pid })).find(w => w.pid === pid && w.window_id === window);
          title ??= selected?.title;
          if (!selected || selected.minimized || selected.title !== title) {
            throw new NeedsDesktop('The terminal window changed. Check the active connection.');
          }
          return selected.app_name;
        };
        const app = await bound().catch(() => {
          signal.throwIfAborted();
          throw new Unsent('The active terminal could not be verified. Inspect the selected window.');
        });
        const capture = async () => {
          const frame = await this.capture({}, signal);
          if (frame.window !== window) throw new NeedsDesktop('Another window opened over the terminal.');
          return frame;
        };
        const sharp = Math.max(seen.width, seen.height) >= previewLimit ? () => this.sharp(signal) : undefined;
        return queryTerminal({ pid, window, seen, app, bound, sharp, reader: this.reader, controls: await assistance(),
          change: ms => this.waitForChange(ms, signal), capture, focus }, query, signal, submitted);
      };
      this.assist = async (signal, step, acquired, control) => {
        const { borrow } = await import('./assist.js');
        const target = step && this.seen ? this.seen.window : window;
        const observed = await borrow(pid, target, signal, async () => {
          // Let the driver report an intervening dialog instead of forcing the
          // old window back into selection while a menu covers its controls.
          const frame = await this.capture(step && this.current ? {} : { window: target }, signal);
          if (frame.window !== target) throw new Changed('Another window opened.', 'window changed');
          if (step?.kind === 'type' && control && editOf(control)?.matches('')) {
            const map = this.project(frame, await this.tree(signal));
            const field = unique(map, control.label, 'Edit');
            if (!field || !editOf(field)?.matches('') || map?.title !== this.seen?.controls?.title || !sameControl(control, field)) {
              throw new Changed('The empty field changed before typing. No text was sent.', 'control changed');
            }
          }
          if (step?.kind === 'click' && (control?.toggle || step.localEdit)) {
            const map = this.project(frame, await this.tree(signal));
            if (!map || !this.seen || map.title !== this.seen.controls?.title) throw new Changed('The target window could not be verified.', 'window changed');
            if (control) {
              const match = toggleAt(map, step.at);
              if (!match || toggleKey(match) !== toggleKey(control)) throw new Changed('The toggle changed before input.', 'control changed');
            } else if (!pixelArea(map, step.at) || changedCells(this.seen.grid, frame.grid, {at:step.at, reach:2}, 3)) {
              throw new Changed('The edit area changed before input.', 'target pixels changed');
            }
          }
          if (!step) this.seen = frame;
          return frame;
        }, await assistance(), step, this.seen, this.physical(step, control), window, this.address, acquired);
        if (step && 'at' in step && step.at && step.kind !== 'hover' && step.kind !== 'scroll') {
          this.pixelFocus = !control && this.pixels(step);
        }
        // Every next step has a fresh preflight. Only the observation at the
        // end of the batch should spend the window's repaint budget.
        if (step) {
          const submit = step.kind === 'key' ? (step.following?.at(-1) ?? step.chord).key === 'enter' :
            step.kind === 'type' && step.text.endsWith('\n');
          this.lastInput = { at: performance.now(), submit };
        }
        return observed;
      };
    }
  }

  private createClient() {
    const client = new Client({ name: 'skypilot-cua', version });
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => {
      if (event.params.uri === preview.uri) {
        this.dirty = true;
        this.updates++;
        for (const notify of this.watchers) notify();
      }
    });
    return client;
  }

  async connect(signal: AbortSignal) {
    signal.throwIfAborted();
    const options = { signal, timeout: 10000 };
    const transport = driverTransport(['--pid', String(this.options.pid), ...(this.options.foreground ? ['--foreground'] : [])]);
    try {
      await this.client.connect(transport, options);
      const { tools } = await this.client.listTools({}, options);
      if (tools.length !== 1 || tools[0]?.name !== 'computer' || !tools[0].inputSchema.properties?.image_only) {
        throw new AgentError('This Cua Driver is too old. Run cua-driver update --apply.');
      }
      await this.client.subscribeResource(preview, options);
      return this.client.getServerVersion()?.version;
    } catch (error) {
      await transport.close();
      signal.throwIfAborted();
      if (error instanceof AgentError) throw error;
      throw new AgentError('Could not connect to the app window. Check that it is still open.');
    }
  }

  /** An unavailable accessibility tree must leave the live image path usable. */
  private async windowState(signal: AbortSignal, pixels: boolean, budget = normalWalk) {
    const { pid, window, foreground, driver } = this.options;
    if (foreground || !driver || !window || process.platform !== 'win32') return;
    const start = performance.now();
    if (pixels) this.totals.captures++;
    try {
      const result = await driver.call('get_window_state', {
        pid, window_id: window, include_screenshot: pixels, ...(pixels && { max_image_dimension: previewLimit }),
        tree_format: 'elements', max_elements: treeLimit, timeout_ms: budget.treeMs,
      }, signal, budget.requestMs);
      if (!result.isError) return result;
    } catch { signal.throwIfAborted(); }
    finally { this.totals.accessibilityMs += Math.round(performance.now() - start); }
  }

  private async tree(signal: AbortSignal, matchSnapshot = false, budget = normalWalk) {
    // Windows reports the DWM border on a tree-only read, but the cropped
    // rectangle with pixels. Repeat the same projection for a snapshot ref.
    const result = await this.windowState(signal, matchSnapshot, budget);
    if (matchSnapshot && !windowSnapshot.safeParse(result?.structuredContent).success) return;
    return result?.structuredContent;
  }

  private project(frame: WindowFrame, tree: unknown) {
    if (frame.window === this.options.window) return controls(tree, this.options.pid, frame.window, ++snapshotSerial, frame);
  }

  private matchLiveControl(seen: WindowFrame, now: WindowFrame, tree: unknown, bound: Control) {
    const map = this.project(now, tree);
    if (!map || !seen.controls || map.title !== seen.controls.title || map.app !== seen.controls.app) return;
    const candidates = map.items.filter(c => sameControl(c, bound));
    const match = candidates[0];
    if (!match || candidates.length !== 1 || (bound.selectable && !match.selectable) ||
        center(match.rect).some((v, axis) => v !== center(bound.rect)[axis])) return;
    return { map, match };
  }

  /** A bounded HWND read can return pixels and UIA before a live stream starts.
   * Never pass its capture id as a packed view, or reuse it for a later input. */
  private async snapshot(signal: AbortSignal, pixels?: WindowPixels) {
    const { driver, pid, window, foreground, launched, title } = this.options;
    if (this.liveStarted || !driver || !window || foreground || launched || this.options.input || process.platform !== 'win32') return;
    const { standaloneWindow } = await import('./win32.js');
    if (!standaloneWindow(window, pid)) return;
    const result = await this.windowState(signal, true);
    if (!result || this.liveStarted) return;
    const meta = windowSnapshot.safeParse(result.structuredContent).data;
    if (!meta || meta.pid !== pid || meta.window_id !== window || !standaloneWindow(window, pid)) return;
    try {
      const image = z.array(z.unknown()).parse(result.content).map(b => imageBlock.safeParse(b).data).find(Boolean);
      if (image?.mimeType !== 'image/png') return;
      const decode = performance.now();
      const grid = pixels?.read(image.data).grid ?? pngGrid(Buffer.from(image.data, 'base64'));
      this.totals.decodeMs += Math.round(performance.now() - decode);
      if (grid.size.width !== meta.screenshot_width || grid.size.height !== meta.screenshot_height) return;
      const frame: WindowFrame = { ...grid.size, window, data: image.data, mimeType: image.mimeType, grid };
      frame.controls = this.project(frame, result.structuredContent);
      if (!frame.controls || (title && frame.controls.title !== title) || frame.controls.items.some(c => c.addressBar)) return;
      return { frame, id: meta.capture_id };
    } catch { /* Unsupported pixels: use the normal live observation. */ }
  }

  /** Hovering or page loads can cause Cua to select a passive tooltip or an
   * unactivated tool bubble as the active view. Stay on the owner unless the
   * popup actually took activation, disabled its owner, or is a menu/list. */
  private async passive(window: number, signal: AbortSignal) {
    const { driver, pid, window: owner } = this.options;
    if (!driver) return false;
    const { foreground, nonActivating, standaloneWindow, toolWindow } = await import('./win32.js');
    const tooltip = nonActivating(window);
    const bubble = !tooltip && !!owner && toolWindow(window) && foreground() !== window && standaloneWindow(owner, pid);
    if (!tooltip && !bubble) return false;
    try {
      const result = await driver.call('get_window_state', {
        pid, window_id: window, include_screenshot: false, tree_format: 'elements', max_elements: 32, timeout_ms: 160,
      }, signal, 350);
      return !result.isError && isPassivePopupTree(tooltip, result.structuredContent, pid, window);
    } catch { signal.throwIfAborted(); return false; }
  }

  async readState(signal: AbortSignal) {
    const {driver, pid, window, foreground, launched, title, input} = this.options;
    if (!driver || !window || foreground || input || process.platform !== 'win32') return;
    // A newly launched window needs its first visual observation. Once the
    // model has that view, it can watch the same controls as an existing app.
    const seen = this.seen;
    if (launched && (seen?.window !== window || !seen.controls)) return;
    const { standaloneWindow } = await import('./win32.js');
    if (!standaloneWindow(window, pid)) return;
    // A mid-turn read must use the same crop and scale as the model's refs.
    const cropped = !!seen && seen.view === undefined;
    let tree = await this.tree(signal, cropped);
    if (interruptedWalk(tree)) tree = await this.tree(signal, cropped, recoveryWalk);
    const map = controls(tree, pid, window, ++snapshotSerial, seen);
    const expected = launched ? seen?.controls?.title : title;
    if (!map || (expected && map.title !== expected) || !standaloneWindow(window,pid)) return;
    // Keep fill's membership guard bound to this read, not the invalidated tokens.
    // Do not mutate the original frame used for post-action comparisons.
    if (seen?.window === window && seen.controls?.title === map.title && seen.controls.app === map.app &&
        seen.controls.width === map.width && seen.controls.height === map.height) this.seen = { ...seen, controls: map };
    return { window, controls:map, width:seen?.width ?? map.width, height:seen?.height ?? map.height };
  }

  async observe(signal: AbortSignal, settle = false, preferSnapshot = false, pixels?: WindowPixels) {
    try { return await this.readFrame(signal, settle, preferSnapshot, pixels); }
    catch (error) {
      const { driver, pid, window } = this.options;
      if (!(error instanceof NeedsDesktop) || !driver || !window || this.options.foreground) throw error;
      signal.throwIfAborted();
      const row = (await driver.windows(signal, { pid })).find(w => w.pid === pid && w.window_id === window);
      if (!row) throw new AgentError('The selected window closed or is no longer available. No other window was substituted. Check any input already sent.');
      if (row.minimized) throw new AgentError('The selected window was minimized. Restore it and check any input already sent.');
      if (!(error instanceof CaptureLost)) {
        // A lost selection or blank preview is not evidence that input needs focus.
        this.current = undefined;
        this.receiptVersion = -1;
        return this.readFrame(signal, false);
      }
      if (this.reconnected) throw error;
      // A new live connection has a new view namespace. Recover only an observation,
      // never an input receipt, and start by explicitly selecting the original HWND.
      this.reconnected = true;
      this.refused.clear();
      this.unreliable.clear();
      this.silent.clear();
      await this.client.close().catch(() => {});
      this.client = this.createClient();
      this.current = undefined;
      this.receiptVersion = -1;
      await this.connect(signal);
      return this.readFrame(signal, false);
    }
  }

  private async readFrame(signal: AbortSignal, settle: boolean, preferSnapshot = false, marks?: WindowPixels): Promise<WindowFrame> {
    let pending: Promise<unknown> | undefined;
    if (!this.liveStarted) {
      const attempt = this.snapshot(signal, marks);
      // Do not serialize a slow accessibility walk ahead of live capture.
      // Only the initial read can race. A post-action observation must finish.
      const preview = this.seen || preferSnapshot ? await attempt : await Promise.race([attempt, delay(160, 'slow' as const, { ref: false })]);
      if (preview === 'slow') pending = attempt;
      else if (preview) {
        signal.throwIfAborted();
        this.dirty = false;
        this.seen = preview.frame;
        return this.seen;
      }
    }
    const current = this.current;
    const afterInput = this.lastInput;
    this.lastInput = undefined;
    const answered = !!(settle && this.receiptVersion >= 0 && current && this.seen && current !== this.seen && current.grid.columns &&
      current.window === this.seen.window && !identical(this.seen.grid, current.grid));
    // Reuse only an action receipt that already shows a change and has not been superseded.
    const read = async () => {
      if (!current && this.options.window !== undefined) return this.capture({ window: this.options.window }, signal, marks);
      // A notification can describe the very receipt we just got. Only coalesce it
      // for a known selection; its independent fresh UIA check must also pass below.
      if (answered && (!this.dirty || (this.receiptVersion === this.updates && this.seen?.controls?.items.some(c => c.selectable)))) {
        const version = this.updates;
        await delay(48, undefined, { signal });
        if (this.updates === version) return current;
      }
      const start = afterInput?.at ?? performance.now();
      // A pending notification at Enter can still be for the preceding text
      // echo. Coalesce the first response, not every keystroke in the batch.
      if (settle && afterInput?.submit) {
        const left = start + 120 - performance.now();
        if (left > 0) await delay(left, undefined, { signal });
      }
      const wait = afterInput ? (this.dirty || afterInput.submit ? 0 : this.responseMs) : answered ? 40 : 700;
      let frame = await this.capture(settle && wait ? { wait_for: 'change', wait_ms: wait } : {}, signal, marks);
      for (let i = 0; settle && this.dirty && i < 4; i++) {
        const next = await this.capture({ wait_for: 'change', wait_ms: 60 + i * 40 }, signal, marks);
        const stable = identical(next.grid, frame.grid);
        frame = next;
        if (stable) break;
      }
      return settle && this.lagMs ? this.calm(frame, signal, start) : frame;
    };
    // Don't pair a pre-update tree with a frame we are still waiting for.
    const parallel = !settle || answered;
    // A snapshot and a tree share the driver's token namespace. Finish the
    // outstanding read before asking for fresh tokens.
    const walk = pending ? pending.then(() => this.tree(signal)) : parallel ? this.tree(signal) : undefined;
    const [pixels, state] = await Promise.allSettled([read(), walk]);
    if (pixels.status === 'rejected') throw pixels.reason;
    if (state.status === 'rejected') throw state.reason;
    let frame = pixels.value, tree = state.value;
    // A slow initial snapshot and its parallel fallback can both time out before
    // the first live pixels arrive. Give an interrupted walk one fresh read.
    if (!parallel || (answered && !identical(current.grid, frame.grid)) ||
        (!current && this.totals.accessibilityMs >= 300 && interruptedWalk(tree))) {
      tree = await this.tree(signal);
    }
    frame.controls = this.project(frame, tree);
    // Chrome can report a complete tree for the window frame before its tab
    // document exists. Refresh pixels and UIA together before planning Ctrl+T.
    if (!this.seen && this.options.launched && this.assist && !this.input && frame.controls?.items.some(c => c.role === 'TabItem')) {
      for (const ms of [80, 160, 320, 480]) {
        if (frame.controls?.blankTab !== undefined || frame.window !== this.options.window) break;
        await delay(ms, undefined, { signal });
        [frame, tree] = await Promise.all([this.capture({}, signal), this.tree(signal)]);
        frame.controls = this.project(frame, tree);
      }
    }
    if (frame === current) {
      const changedSelection = frame.controls?.items.some(c => c.selectable && c.selected &&
        this.seen?.controls?.items.some(old => old.selectable && !old.selected && old.role === c.role && old.label === c.label));
      if (this.dirty && (!changedSelection || this.receiptVersion !== this.updates)) {
        frame = await this.capture({}, signal);
        tree = await this.tree(signal);
        frame.controls = this.project(frame, tree);
      } else this.totals.reusedFrames++;
    }
    signal.throwIfAborted();
    if (!this.address && this.assist && !this.input && frame.window === this.options.window &&
        (frame.controls?.blankTab !== undefined || frame.controls?.items.some(c => c.addressBar))) {
      this.address = new AddressBar(frame.window, this.options.launched);
    }
    if (this.seen && (!sameView(this.seen, frame) || this.seen.controls?.title !== frame.controls?.title)) {
      this.pixelFocus = false;
      this.refused.clear();
      this.unreliable.clear();
      this.silent.clear();
    }
    this.observationDelay = afterInput ? Math.round(performance.now() - afterInput.at) : 0;
    this.seen = frame;
    return frame;
  }

  /** Waits as long as this window has been late before. Asking the model about a view that is
   * about to change costs far more than the wait. */
  private async calm(frame: LiveFrame, signal: AbortSignal, start: number) {
    let until = start + this.lagMs;
    let changed = false;
    for (let left = until - performance.now(); left > 0; left = Math.min(until, start + 2 * this.lagMs) - performance.now()) {
      const next = await this.capture({ wait_for: 'change', wait_ms: Math.ceil(left) }, signal);
      if (!mostlySame(frame.grid, next.grid)) {
        changed = true;
        until = Math.max(until, performance.now() + 120);
      }
      frame = next;
    }
    if (!changed) this.lagMs = this.lagMs < 80 ? 0 : Math.round(this.lagMs * 0.8);
    return frame;
  }

  async native(frame: Frame, signal: AbortSignal) {
    if (this.seen !== frame || this.seen.window !== this.options.window || !frame.controls) return;
    return (await this.sharp(signal, frame.controls.title))?.data;
  }

  /** The window's own pixels, not reduced for the model. */
  private async sharp(signal: AbortSignal, title?: string) {
    const { driver, window, pid } = this.options;
    if (!driver || !window) return;
    try {
      const result = await driver.call('get_window_state', {
        pid, window_id: window, include_accessibility_tree: false, max_image_dimension: 0,
      }, signal, 600);
      const meta = z.record(z.string(), z.unknown()).safeParse(result.structuredContent).data;
      if (!result.isError && meta?.pid === pid && meta.window_id === window && meta.screenshot_frame_valid === true &&
          (title === undefined || meta.window_title === title) && meta.coordinate_frame === 'window') {
        const image = z.array(z.unknown()).parse(result.content).map(b => imageBlock.safeParse(b).data).find(Boolean);
        if (image?.mimeType === 'image/png') return { data: image.data, ...imageSize(Buffer.from(image.data, 'base64')) };
      }
    } catch { signal.throwIfAborted(); }
  }

  async navigation(frame: Frame) {
    return this.seen === frame ? navigationMap(frame.controls) : undefined;
  }

  waitForChange(ms: number, signal: AbortSignal, onlyNew = false) {
    signal.throwIfAborted();
    if (this.dirty && !onlyNew) return Promise.resolve(true);
    return new Promise<boolean>((resolve, reject) => {
      const finish = (changed: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.watchers.delete(notify);
        if (signal.aborted) reject(signal.reason);
        else resolve(changed);
      };
      const notify = () => finish(true);
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(false), ms);
      this.watchers.add(notify);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  async peek(signal: AbortSignal) {
    return (this.current && !this.dirty ? this.current : await this.capture({}, signal)).grid;
  }

  private async admit(window: number, signal: AbortSignal, step?: Input) {
    if (!this.controls) return;
    const { hand } = await this.controls();
    const use = this.options.foreground && step ? channel(step) : 'background';
    if (await hand.yield(signal, { channel: use, window, pid: this.options.pid })) this.dirty = true;
  }

  async fill(target: Control, value: string, signal: AbortSignal, receipt: AbortSignal) {
    const { driver, window } = this.options;
    const seen = this.seen;
    if (!driver || !window || !seen || seen.window !== window || !seen.controls?.items.includes(target) ||
        !editOf(target)?.matches('')) throw new Changed('The field is not an empty, writable text control.');
    await this.admit(window, signal);
    const fresh = this.previewOnly ? await this.snapshot(signal) : undefined;
    if (this.previewOnly && !fresh) throw new Changed('The field preview is no longer available. No text was sent.');
    let [frame, tree] = fresh ? [fresh.frame, undefined] : await Promise.all([this.capture({}, signal), this.tree(signal, seen.view === undefined)]);
    if (!fresh && interruptedWalk(tree)) {
      // A stalled read says nothing about the field. Nothing has been written, so read once more.
      await this.admit(window, signal);
      [frame, tree] = await Promise.all([this.capture({}, signal), this.tree(signal, seen.view === undefined, recoveryWalk)]);
    }
    const map = fresh ? frame.controls : this.project(frame, tree);
    const current = unique(map, target.label, 'Edit');
    const edit = editOf(current);
    const at = center(target.rect);
    if (!current || !edit?.matches('') || !sameView(seen, frame) || map?.title !== seen.controls.title ||
        !sameControl(current, target) || center(current.rect).some((v, axis) => v !== at[axis]) ||
        targetMoved(seen.grid, frame.grid, at)) throw new Changed('The empty field changed. No text was sent.');
    signal.throwIfAborted();
    this.dirty = true;
    // From here the write may have reached the app. A rejection, timeout or absent
    // readback is not permission to retry with mouse/keyboard or a different token.
    const result = await driver.call('set_value', {
      element_token: edit.token, ui_tree_revision: edit.revision, value, delivery_mode: 'background',
    }, receipt, 2500).catch(() => {
      receipt.throwIfAborted();
      throw new NeedsDesktop('The driver did not return a field receipt. Check the current value before continuing.');
    });
    const ack = z.object({ effect: z.literal('confirmed'), delivery: z.object({ mode: z.literal('background') }) });
    if (result.isError || !ack.safeParse(result.structuredContent).success) {
      throw new NeedsDesktop('The field write could not be confirmed. Check the current value before continuing.');
    }
  }

  get checksButtons() {
    const { driver, window, foreground, input } = this.options;
    return process.platform === 'win32' && !!driver && !!window && !foreground && !input && this.seen?.window === window;
  }

  async perform(step: Input, signal: AbortSignal, checkRoute?: () => void, target?: Control, receipt = signal, checkButton?: ButtonCheck) {
    const actions = translate(step);
    // Only a zero-attempt refusal teaches a capability, scoped to this window's lifetime.
    const route = target?.toggle && step.kind === 'click' ? 'click:' + toggleKey(target) : capability(step, target);
    if (!checkRoute && this.assist && this.refused.has(route)) throw new Unsent('This window already refused this input kind.');
    const seen = this.seen;
    if (!seen) throw new Changed('No view yet.');
    if (checkButton && (!this.checksButtons || !target || target.role !== 'Button' || target.toggle ||
        step.kind !== 'click' || step.hold.length)) throw new Changed('No eligible button on this view.', 'control changed');
    for (let i = 0; i < actions.length; i += 12) {
      await this.admit(seen.window, signal, step);
      const bound = i === 0 && target;
      const plain = bound && step.kind === 'click' && !step.hold.length && this.options.driver && !this.options.foreground && !this.options.input && seen.controls;
      const method = plain && bound && bound.toggle ? this.methods.choose(plain, bound, !this.useElement(bound) ? ['point'] :
        this.unreliable.has('pixel:' + toggleKey(bound)) ? ['element'] : ['element','point']) :
        plain && bound && bound.role === 'TabItem' && bound.selectable && bound.selected === false ?
          this.methods.choose(plain, bound, this.previewOnly ? ['capture','live'] : ['live']) : undefined;
      if (bound && (method === 'capture' || (method === 'element' && this.previewOnly)) &&
          step.kind === 'click' && this.options.driver) {
        const fresh = await this.snapshot(signal);
        const match = unique(fresh?.frame.controls, bound.label);
        if (!fresh || !match || !sameView(seen, fresh.frame) || !sameControl(match, bound) ||
            fresh.frame.controls?.title !== seen.controls?.title || center(match.rect).some((v, axis) => v !== step.at[axis]) ||
            targetMoved(seen.grid, fresh.frame.grid, step.at) || (checkRoute && !identical(seen.grid, fresh.frame.grid))) {
          throw new Changed('The control changed before input. Inspect the new view.');
        }
        if (method === 'element') {
          const handle = clickHandle(match);
          if (!handle || toggleAt(fresh.frame.controls, step.at) !== match) throw new Changed('The toggle action changed.');
          signal.throwIfAborted();
          await this.options.driver.clickElement(this.options.pid, seen.window, handle, receipt);
          this.methods.sent(bound);
          return;
        }
        if (!match.selectable) throw new Changed('The tab cannot be selected.');
        checkRoute?.();
        // SelectionPattern alone may miss an app event. Use the exact capture once;
        // Session requires a changed image AND the named tab selected before continuing.
        signal.throwIfAborted();
        const result = await this.options.driver.call('click', {
          pid: this.options.pid, window_id: seen.window, capture_id: fresh.id,
          x: step.at[0], y: step.at[1], delivery_mode: 'background',
        }, receipt).catch(() => { throw new NeedsDesktop('The tab click lost its receipt. Check the selected tab.'); });
        if (result.isError || !posted.safeParse(result.structuredContent).success) {
          throw new NeedsDesktop('The driver could not confirm tab delivery. Check the selected tab.');
        }
        this.methods.sent(bound);
        return;
      }
      let [now, tree] = await Promise.all([
        !checkRoute && !bound && this.current && !this.dirty ? this.current : this.capture({}, signal),
        bound ? this.tree(signal, seen.view === undefined) : undefined,
      ]);
      let handle;
      if (bound) {
        let binding = this.matchLiveControl(seen, now, tree, bound);
        // During a repaint pixels and UIA may arrive separately. If one still
        // matches, renew both reads once. Never retry input or accept a moved control.
        if (sameView(seen, now)) {
          const lostTree = !binding && interruptedWalk(tree);
          const repaint = bound.selectable && binding && checkRoute && !identical(seen.grid, now.grid);
          if (lostTree || repaint) {
            await this.admit(seen.window, signal, step);
            // Only a stalled accessibility read gets extra time on the second pass.
            const budget = lostTree ? recoveryWalk : normalWalk;
            [now, tree] = await Promise.all([this.capture({}, signal), this.tree(signal, seen.view === undefined, budget)]);
            binding = this.matchLiveControl(seen, now, tree, bound);
          }
        }
        if (!binding) throw new Changed('The control moved or changed. No input went to it.', 'control changed');
        const { map, match } = binding;
        if (step.kind === 'click' && !step.hold.length) {
          if (bound.toggle && (toggleAt(map, step.at) !== match || this.useElement(match) !== this.useElement(bound))) {
            throw new Changed('The toggle target or its available action changed.');
          }
          if (!bound.toggle || (method !== 'point' && this.useElement(match))) handle = clickHandle(match);
        }
        if (checkButton) {
          const { standaloneWindow } = await import('./win32.js');
          if (!handle || !standaloneWindow(now.window, this.options.pid) || !checkButton({ ...now, controls:map })) {
            throw new Changed('The button or its form changed. No click was sent.', 'control changed');
          }
        }
      }
      checkRoute?.();
      if (checkRoute && (!now.grid.columns || !identical(now.grid, seen.grid))) throw new Changed('The learned view changed before input.');
      if (!sameView(seen, now)) throw new Changed('A different window or layout appeared.', 'window changed');
      const at = step.kind === 'drag' ? step.path[0] : 'at' in step ? step.at : undefined;
      if (at && i === 0 && now.view !== seen.view && targetMoved(seen.grid, now.grid, at, step)) throw new Changed('The screen changed at the target.', 'target pixels changed');
      try {
        // Steering discards the tail, but must drain an already submitted receipt before
        // re-observing. A hard stop or deadline still cancels the in-flight call.
        signal.throwIfAborted();
        if (handle && this.options.driver && !this.options.foreground) {
          this.dirty = true;
          this.receiptVersion = -1;
          await this.options.driver.clickElement(this.options.pid, now.window, handle, receipt);
          this.lastInput = { at: performance.now(), submit: false };
          if (method && bound) this.methods.sent(bound);
          this.address?.sent(step, seen);
          return;
        }
        this.current = await this.capture({ view: now.view, actions: actions.slice(i, i + 12), wait_for: 'change', wait_ms: this.responseMs }, receipt);
        if (method && bound) this.methods.sent(bound);
        this.receiptVersion = this.updates;
        this.responseMs = identical(now.grid, this.current.grid) ? Math.min(180, this.responseMs + 40) : Math.max(48, this.responseMs - 16);
      } catch (error) {
        if (i && (error instanceof Unsent || error instanceof Changed)) throw new NeedsDesktop('Part of the input was sent. Check the result before continuing.');
        if (error instanceof Unsent && this.assist && !checkRoute) this.refused.add(route);
        // Never retry this action. If the model chooses a new action after
        // seeing the result, avoid the unreliable channel on this window.
        else if (error instanceof NeedsDesktop && this.assist && !checkRoute) {
          this.unreliable.add(route);
          this.lease?.uncertain(seen.window, this.options.pid);
        }
        throw error;
      }
    }
    this.address?.sent(step, seen);
  }

  private async capture(args: { window?: number; view?: number; actions?: Action[]; wait_for?: string; wait_ms?: number }, signal: AbortSignal, pixels?: WindowPixels): Promise<LiveFrame> {
    signal.throwIfAborted();
    if (!this.liveStarted && this.options.window !== undefined) args = { window: this.options.window, ...args };
    this.liveStarted = true;
    this.dirty = false;
    // A focus preflight or a peek is never the result of a later input.
    this.receiptVersion = -1;
    const sent = args.actions?.length ?? 0;
    this.totals.captures++;
    let result;
    try {
      result = await this.client.callTool({ name: 'computer', arguments: { image_only: true, ...args } }, undefined, { signal, timeout: 20000 });
    } catch {
      this.dirty = true;
      signal.throwIfAborted();
      if (!sent && !this.options.foreground) throw new CaptureLost('The driver lost the connection while reading the window.');
      if (sent) throw new NeedsDesktop('The driver stopped during a step. The input may have arrived.');
      throw new AgentError('The app window is gone or cannot be captured.');
    }
    const meta = live.safeParse(result._meta?.['ai.cua/live']).data;
    if (result.isError || !meta || meta.requested !== sent || meta.attempted !== sent || meta.completed !== sent || meta.missing_receipt) {
      this.current = undefined;
      if (!sent) {
        if (!this.options.foreground) throw new NeedsDesktop('The window cannot be seen in the background.');
        throw new AgentError('No usable window image. Check that the window is open, not minimized and not protected.');
      }
      if (!meta || meta.requested !== sent || meta.attempted !== 0 || meta.completed !== 0 || meta.missing_receipt) {
        throw new NeedsDesktop('The last input may have been delivered. Inspect the result before continuing.');
      }
      if (JSON.stringify(result.content).includes('background_unavailable')) throw new Unsent('The app refuses background input.');
      throw new Changed('The screen changed before the step.');
    }
    if (this.options.window !== undefined && meta.window !== this.options.window &&
        (!this.seen || process.platform === 'win32')) {
      // A PID may host many independent documents. Only allow a dialog
      // owned by the selected window, never an auto-selected sibling.
      const owned = this.seen && (await import('./win32.js')).ownedBy(meta.window, this.options.window, this.options.pid);
      if (!owned) {
        this.current = undefined;
        if (sent) throw new NeedsDesktop('The driver changed to another window after input. Check the original target.');
        if (args.window === undefined) return this.capture({window:this.options.window},signal);
        throw new NeedsDesktop('The requested window is no longer selected.');
      }
      if (!sent && args.window === undefined && await this.passive(meta.window, signal)) {
        return this.capture({ window: this.options.window }, signal);
      }
    }
    const image = z.array(z.unknown()).parse(result.content).map(b => imageBlock.safeParse(b).data).find(Boolean);
    if (!image) {
      this.current = undefined;
      if (sent) throw new NeedsDesktop('The driver returned no image after input. Check what reached the app.');
      if (!this.options.foreground && this.options.window && this.options.driver) throw new NeedsDesktop('The driver returned no image.');
      throw new AgentError('The driver returned no image.');
    }
    const started = performance.now();
    const previous = this.current;
    const cached = previous?.mimeType === image.mimeType && previous.data === image.data ? previous : undefined;
    const measured = !cached && image.mimeType === 'image/png' ? pixels?.read(image.data) : undefined;
    const file = cached ? undefined : measured?.file ?? Buffer.from(image.data, 'base64');
    const { width, height } = cached ?? imageSize(file!);
    const grid = cached?.grid ?? measured?.grid ?? (image.mimeType === 'image/png' ? pngGrid(file!) : { columns: 0, rows: 0, light: new Uint8Array() });
    this.totals.decodeMs += Math.round(performance.now() - started);
    this.current = { window: meta.window, view: meta.view, width, height, data: image.data, mimeType: image.mimeType, grid };
    return this.current;
  }

  async close() {
    this.reader?.close();
    this.methods.close();
    this.fallback?.lease.end();
    if (this.current) await this.client.callTool({ name: 'computer', arguments: { stop: true } }, undefined, { timeout: 800 }).catch(() => {});
    await this.client.close();
  }
}
