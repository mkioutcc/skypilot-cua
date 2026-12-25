import { BrowserWindow, desktopCapturer, screen, type Display } from 'electron';
import { fileURLToPath } from 'node:url';
import { AgentError, type Rect } from '../contract.js';
import { screenFor, type Eye, type Screen } from '../desktop.js';
import type { Frame, Grid } from '../view.js';
import { foreground, windowRect } from '../win32.js';
import type { CaptureApi } from './capture.js';

export const page = (name: string) => fileURLToPath(new URL(`../../app/${name}.html`, import.meta.url));

type Source = Screen & { display: Display };
type Shot = Awaited<ReturnType<CaptureApi['shoot']>>;

/** Physical pixels of a display. Electron itself works in scaled units. */
export const physicalArea = (display: Display): Rect => screen.dipToScreenRect(null, display.bounds);

export class LiveEye implements Eye {
  private window?: Promise<BrowserWindow>;
  private wanted = '';

  constructor(private readonly preferred: () => number) {}

  private sources(): Source[] {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((display, i) => ({ name: `screen${i + 1}`, area: physicalArea(display),
      workArea: screen.dipToScreenRect(null, display.workArea), display, displayId: display.id, primary: display.id === primary }));
  }

  location(window: number) {
    const all = this.sources();
    return all.length > 1 ? screenFor(all, windowRect(window))?.name : undefined;
  }

  screens(): [Screen, ...Screen[]] {
    const all = this.sources();
    const area = windowRect(this.preferred() || foreground());
    const cursor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
    const first = screenFor(all, area) ?? all.find(s => s.display.id === cursor) ?? all[0];
    if (!first) throw new AgentError('No screen is connected.');
    return [first, ...all.filter(s => s !== first)];
  }

  private async renderer() {
    this.window ??= (async () => {
      const window = new BrowserWindow({ show: false, width: 200, height: 120, skipTaskbar: true, webPreferences: { backgroundThrottling: false } });
      window.on('closed', () => { this.window = undefined; });
      window.webContents.on('render-process-gone', () => window.destroy());
      window.webContents.session.setDisplayMediaRequestHandler((_request, callback) => {
        void desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).then(sources => {
          const video = sources.find(s => s.display_id === this.wanted);
          callback(video ? { video } : {});
        });
      });
      await window.loadFile(page('capture'));
      return window;
    })();
    return await this.window;
  }

  private async call<K extends keyof CaptureApi>(method: K, ...args: Parameters<CaptureApi[K]>): Promise<Awaited<ReturnType<CaptureApi[K]>>> {
    const window = await this.renderer();
    return await window.webContents.executeJavaScript(`capture.${method}(...${JSON.stringify(args)})`, true);
  }

  private validate({ name, area, displayId }: Screen) {
    const source = this.sources().find(s => s.name === name);
    if (!source || source.displayId !== displayId || source.area.x !== area.x || source.area.y !== area.y ||
      source.area.width !== area.width || source.area.height !== area.height) throw new AgentError('The screen setup changed. Ask again.');
    return source;
  }

  private async live(target: Screen) {
    const { name, area } = target;
    const source = this.validate(target);
    this.wanted = String(source.display.id);
    // Text stays readable at this size, and larger images only slow the model down.
    await this.call('start', name, area.width, area.height, 1920);
  }

  async shoot(target: Screen, settle: boolean, signal: AbortSignal): Promise<Frame> {
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      try {
        await this.live(target);
        const shot: Shot = await this.call('shoot', target.name, settle);
        const { jpeg, light, columns, rows, width, height } = shot;
        return { width, height, data: Buffer.from(jpeg).toString('base64'), mimeType: 'image/jpeg', grid: { columns, rows, light }, screen: target.area };
      } catch (error) {
        if (error instanceof AgentError) throw error;
        if (attempt === 3) throw new AgentError('Windows does not provide a screen image right now. Check that a screen is on.');
        (await this.window?.catch(() => undefined))?.destroy();
      }
    }
  }

  async grid(target: Screen): Promise<Grid> {
    this.validate(target);
    return await this.call('grid', target.name);
  }

  async lossless(target: Screen) {
    this.validate(target);
    const bytes = await this.call('lossless', target.name);
    return bytes && Buffer.from(bytes).toString('base64');
  }

  /** End all display streams before the next task can start. */
  async release() {
    const window = await this.window?.catch(() => undefined);
    if (window && !window.isDestroyed()) window.destroy();
  }
}
