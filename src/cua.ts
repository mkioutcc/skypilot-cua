import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { imageSize } from 'image-size';
import { z } from 'zod';
import { AgentError, pidSchema, type Input, type Point } from './contract.js';
import { navigationMap } from './navigation.js';
import { version } from './version.js';
import { identical, pngGrid, targetMoved, type Frame } from './view.js';
import type { Assistance } from './assist.js';
import { Changed, NeedsDesktop, Unsent, type Surface } from './world.js';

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

  async windows(signal: AbortSignal, filter: { app?: string; pid?: number } = {}) {
    const result = await this.call('list_windows', { on_screen_only: false, ...filter }, signal);
    if (result.isError) throw new AgentError('Cua Driver could not list windows.');
    return listing.parse(result.structuredContent).windows.filter(w => w.title.trim() && (w.is_on_screen || w.minimized) && !ownWindow(w));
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
      const { hold, key } = step.chord;
      const shortcut = shortcuts[[...hold, key].join('+')];
      if (shortcut) return [{ shortcut }];
      if (hold.length || !plainKeys.has(key)) throw new Unsent(`The key ${[...hold, key].join('+')} needs the visible desktop.`);
      return [{ key }];
    }
    case 'drag': {
      return step.path.slice(1).map((to, i) => ({ drag: [...step.path[i] ?? to, ...to] }));
    }
  }
}

type LiveFrame = Frame & { view: number; window: number };

/** One app window, controlled in the background through Cua's live view. */
export class LiveWindow implements Surface {
  private readonly client = new Client({ name: 'skypilot-cua', version });
  private dirty = false;
  private current?: LiveFrame;
  private seen?: LiveFrame;

  readonly assist?: Surface['assist'];

  constructor(private readonly options: { pid: number; window?: number; foreground?: boolean; driver?: Driver; auto?: boolean | Assistance }) {
    const { pid, window, auto } = options;
    if (auto && window && process.platform === 'win32') {
      this.assist = async (signal, step) => {
        const { borrow } = await import('./assist.js');
        if (step && this.seen?.window !== window) throw new Changed('The requested window changed.');
        return borrow(pid, window, signal, async () => {
          const frame = await this.capture({ window }, signal);
          if (frame.window !== window) throw new Changed('Another window opened.');
          if (!step) this.seen = frame;
          return frame;
        }, auto === true ? undefined : auto, step, this.seen);
      };
    }
    this.client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => {
      if (event.params.uri === preview.uri) this.dirty = true;
    });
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

  async observe(signal: AbortSignal, settle = false) {
    if (!this.current && this.options.window !== undefined) this.seen = await this.capture({ window: this.options.window }, signal);
    else {
      // Many apps answer only after a moment. Once something moved, a short calm is enough.
      const answered = this.current && this.seen && !identical(this.seen.grid, this.current.grid);
      this.seen = await this.capture(settle ? { wait_for: 'change', wait_ms: answered ? 160 : 700 } : {}, signal);
      for (let i = 0; settle && this.dirty && i < 4; i++) this.seen = await this.capture({ wait_for: 'change', wait_ms: 200 }, signal);
    }
    return this.seen;
  }

  async navigation(frame: Frame, signal: AbortSignal) {
    const { pid, window, foreground, driver } = this.options;
    if (foreground || !driver || !window || this.seen !== frame || this.seen.window !== window) return;
    try {
      const result = await driver.call('get_window_state', {
        pid, window_id: window, include_screenshot: false, tree_format: 'elements', max_elements: 250, timeout_ms: 250,
      }, signal, 800);
      if (!result.isError) return navigationMap(result.structuredContent, pid, window, frame);
    } catch { signal.throwIfAborted(); } // No UIA, incomplete tree or older driver: use vision.
  }

  async peek(signal: AbortSignal) {
    return (this.current && !this.dirty ? this.current : await this.capture({}, signal)).grid;
  }

  async perform(step: Input, signal: AbortSignal, learned = false) {
    const actions = translate(step);
    const seen = this.seen;
    if (!seen) throw new Changed('No view yet.');
    for (let i = 0; i < actions.length; i += 12) {
      const now = !learned && this.current && !this.dirty ? this.current : await this.capture({}, signal);
      if (learned && (!now.grid.columns || !identical(now.grid, seen.grid))) throw new Changed('The learned view changed before input.');
      if (now.window !== seen.window) throw new Changed('A different window appeared.');
      const at = 'at' in step ? step.at : undefined;
      if (at && i === 0 && now.view !== seen.view && targetMoved(seen.grid, now.grid, at)) throw new Changed('The screen changed at the target.');
      try {
        this.current = await this.capture({ view: now.view, actions: actions.slice(i, i + 12), wait_for: 'change', wait_ms: 120 }, signal);
      } catch (error) {
        if (i && error instanceof Unsent) throw new Changed('Some input was already sent. Inspect the result.');
        throw error;
      }
    }
  }

  private async capture(args: { window?: number; view?: number; actions?: Action[]; wait_for?: string; wait_ms?: number }, signal: AbortSignal): Promise<LiveFrame> {
    signal.throwIfAborted();
    this.dirty = false;
    const sent = args.actions?.length ?? 0;
    let result;
    try {
      result = await this.client.callTool({ name: 'computer', arguments: { image_only: true, ...args } }, undefined, { signal, timeout: 20000 });
    } catch {
      signal.throwIfAborted();
      if (!sent && !this.options.foreground) throw new NeedsDesktop('The window is gone or cannot be seen in the background.');
      throw new AgentError(sent ? 'The driver stopped during a step. Check the app before retrying.' : 'The app window is gone or cannot be captured.');
    }
    const meta = live.safeParse(result._meta?.['ai.cua/live']).data;
    if (result.isError || !meta || meta.completed !== sent || meta.missing_receipt) {
      this.current = undefined;
      if (!sent) {
        if (!this.options.foreground) throw new NeedsDesktop('The window cannot be seen in the background.');
        throw new AgentError('No usable window image. Check that the window is open, not minimized and not protected.');
      }
      if (JSON.stringify(result.content).includes('background_unavailable')) {
        if (meta?.attempted === 0 && meta.completed === 0 && !meta.missing_receipt) throw new Unsent('The app refuses background input.');
        throw new Changed('The driver could not confirm background delivery. Check before acting again.');
      }
      throw new Changed(meta?.attempted === 0 ? 'The screen changed before the step.' : 'It is unclear whether the last step worked.');
    }
    if (this.options.window !== undefined && this.seen === undefined && meta.window !== this.options.window) {
      throw new AgentError('The requested window is no longer available.');
    }
    const image = z.array(z.unknown()).parse(result.content).map(b => imageBlock.safeParse(b).data).find(Boolean);
    if (!image) throw new AgentError('The driver returned no image.');
    const file = Buffer.from(image.data, 'base64');
    const { width, height } = imageSize(file);
    const grid = image.mimeType === 'image/png' ? pngGrid(file) : { columns: 0, rows: 0, light: new Uint8Array() };
    this.current = { window: meta.window, view: meta.view, width, height, data: image.data, mimeType: image.mimeType, grid };
    return this.current;
  }

  async close() {
    if (this.current) await this.client.callTool({ name: 'computer', arguments: { stop: true } }, undefined, { timeout: 800 }).catch(() => {});
    await this.client.close();
  }
}
