import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { imageSize } from 'image-size';
import { z } from 'zod';
import { AgentError, pidSchema, type Action, type Frame } from './contract.js';
import { version } from './version.js';

const preview = { uri: 'cua://live/preview' };
const live = z.object({
  view: z.int().positive(), window: z.int(),
  requested: z.int(), attempted: z.int(), completed: z.int(), unattempted: z.literal(0), missing_receipt: z.literal(false),
});
const imageBlock = z.object({ type: z.literal('image'), data: z.string().min(1), mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']) });
const previewImage = z.object({ blob: z.string(), _meta: z.object({ window: z.int(), display_only: z.literal(true) }) });

function driverPath() {
  const override = process.env.SKYPILOT_DRIVER;
  if (override) {
    if (!isAbsolute(override) || !existsSync(override)) throw new AgentError('SKYPILOT_DRIVER must be an absolute executable path.');
    return override;
  }
  const exe = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const dirs = (process.env.PATH ?? '').split(delimiter).map(s => s.replace(/^"|"$/g, ''));
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    dirs.unshift(join(process.env.LOCALAPPDATA, 'Programs/Cua/cua-driver/bin'));
  }
  const found = dirs.filter(d => isAbsolute(d) && resolve(d) !== process.cwd()).map(d => join(d, exe)).find(p => existsSync(p));
  if (!found) throw new AgentError('Install Cua Driver or set SKYPILOT_DRIVER.');
  return found;
}

function driverTransport(pid?: number, foreground = false) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value && key.startsWith('CUA_DRIVER_')) env[key] = value;
  }
  return new StdioClientTransport({
    command: driverPath(), args: ['mcp', '--direct', ...(pid ? ['--pid', String(pid)] : ['--legacy-mcp']), ...(foreground ? ['--foreground'] : [])],
    env, cwd: homedir(), stderr: 'ignore', maxBufferSize: 32 * 1024 * 1024,
  });
}

const listing = z.object({ windows: z.array(z.object({
  pid: pidSchema, window_id: z.int(), app_name: z.string(), title: z.string(),
  is_on_screen: z.boolean(), minimized: z.boolean(),
})) });
export type WindowInfo = z.infer<typeof listing>['windows'][number];

async function withCatalog<T>(signal: AbortSignal, use: (client: Client) => Promise<T>) {
  signal.throwIfAborted();
  const client = new Client({ name: 'skypilot-cua', version });
  try {
    await client.connect(driverTransport(), { signal, timeout: 5000 });
    return await use(client);
  } catch (err) {
    if (err instanceof AgentError) throw err;
    throw new AgentError('Cannot access application windows. Check Cua Driver.');
  } finally {
    await client.close();
  }
}

async function visibleWindows(client: Client, signal: AbortSignal, filter: { app?: string; pid?: number }) {
  const result = await client.callTool({ name: 'list_windows', arguments: { on_screen_only: true, ...filter } }, undefined, { signal, timeout: 5000 });
  if (result.isError) throw new AgentError('Window discovery was refused.');
  return listing.parse(result.structuredContent).windows.filter(w => w.is_on_screen && !w.minimized && w.title.trim());
}

export function listWindows(signal: AbortSignal, app?: string) {
  return withCatalog(signal, client => visibleWindows(client, signal, { app }));
}

export function launchPaint(signal: AbortSignal, previous: WindowInfo[]) {
  return withCatalog(signal, async client => {
    const result = await client.callTool({
      name: 'launch_app', arguments: { aumid: 'Microsoft.Paint_8wekyb3d8bbwe!App' },
    }, undefined, { signal, timeout: 10000 });
    const launched = z.object({ pid: pidSchema }).safeParse(result.structuredContent);
    if (result.isError || !launched.success) throw new AgentError('Cua could not open Windows Paint. Check its installation.');
    const deadline = Date.now() + 5000;
    do {
      const windows = await visibleWindows(client, signal, { pid: launched.data.pid });
      const fresh = windows.filter(w => !previous.some(old => old.pid === w.pid && old.window_id === w.window_id));
      if (fresh.length) return fresh;
      await delay(150, undefined, { signal });
    } while (Date.now() < deadline);
    throw new AgentError('No new Paint window appeared. Existing canvases were not modified.');
  });
}

export class LiveWindow {
  private readonly client = new Client({ name: 'skypilot-cua', version });
  private dirty = false;
  private current?: Frame;
  private active = false;
  updates = 0;
  calls = 0;

  constructor(private readonly signal: AbortSignal, private readonly allowedWindow?: number) {
    this.client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => {
      if (event.params.uri === preview.uri) {
        this.dirty = true;
        this.updates++;
      }
    });
  }

  async connect(pid: number, foreground = false) {
    this.signal.throwIfAborted();
    const options = { signal: this.signal, timeout: 5000 };
    const transport = driverTransport(pid, foreground);
    try {
      await this.client.connect(transport, options);
      const { tools } = await this.client.listTools({}, options);
      if (tools.length !== 1 || tools[0]?.name !== 'computer' || !tools[0].inputSchema.properties?.image_only) {
        throw new AgentError('Cua Driver must support PID-locked, image-only computer.');
      }
      await this.client.subscribeResource(preview, options);
      return this.client.getServerVersion()?.version;
    } catch (error) {
      await transport.close();
      if (error instanceof AgentError) throw error;
      throw new AgentError('Could not connect to Cua live mode. Check the authorized PID, driver and policy.');
    }
  }

  observe(wait = false) {
    if (!this.active && this.allowedWindow !== undefined) return this.capture({ window: this.allowedWindow });
    return this.capture(wait ? { wait_for: 'change', wait_ms: 900 } : {});
  }

  async refreshIfChanged(frame: Frame) {
    if (!this.dirty) return frame;
    this.dirty = false;
    this.signal.throwIfAborted();
    const result = await this.client.readResource(preview, { signal: this.signal, timeout: 3000 });
    const next = previewImage.safeParse(result.contents[0]);
    if (next.success && next.data._meta.window === frame.window && next.data.blob === frame.data) return frame;
    // A preview can invalidate a plan but cannot authorize one.
    return this.observe();
  }

  act(frame: Frame, actions: Action[]) {
    if (frame !== this.current) throw new AgentError('Stale view. Nothing dispatched.');
    return this.capture({ view: frame.view, actions, wait_for: 'change', wait_ms: 350 });
  }

  private async capture(args: { window?: number; view?: number; actions?: Action[]; wait_for?: string; wait_ms?: number }): Promise<Frame> {
    this.signal.throwIfAborted();
    this.active = true;
    this.current = undefined;
    this.dirty = false;
    this.calls++;
    const sent = args.actions?.length ?? 0;
    const failure = sent ? 'Action outcome partial or unknown. Inspect before retrying.' : 'No usable window image. Check the PID, visibility and capture permissions.';
    try {
      const result = await this.client.callTool({ name: 'computer', arguments: { image_only: true, ...args } }, undefined,
        { signal: this.signal, timeout: 14000 });
      const meta = live.safeParse(result._meta?.['ai.cua/live']);
      if (result.isError || !meta.success) throw new AgentError(failure);
      const { requested, attempted, completed, window, view } = meta.data;
      if (this.allowedWindow !== undefined && window !== this.allowedWindow) {
        throw new AgentError('The approved window changed. Inspect any prior input before continuing.');
      }
      if (requested !== sent || attempted !== sent || completed !== sent || view === args.view) throw new AgentError(failure);
      const images = z.array(z.unknown()).parse(result.content).map(b => imageBlock.safeParse(b).data).filter(Boolean);
      const image = images[0];
      if (images.length !== 1 || !image) throw new AgentError(failure);
      const { width, height } = imageSize(Buffer.from(image.data, 'base64'));
      if (!width || !height) throw new AgentError(failure);
      this.current = { window, view, width, height, data: image.data, mimeType: image.mimeType };
      return this.current;
    } catch (err) {
      if (err instanceof AgentError) throw err;
      throw new AgentError(failure);
    }
  }

  async close() {
    if (this.active) {
      await this.client.callTool({ name: 'computer', arguments: { stop: true } }, undefined, { timeout: 800 }).catch(() => {});
    }
    await this.client.close();
    this.current = undefined;
  }
}
