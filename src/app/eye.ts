import { BrowserWindow, desktopCapturer, screen, type Display } from 'electron';
import { fileURLToPath } from 'node:url';
import { AgentError, type Rect } from '../contract.js';
import type { Eye, Screen } from '../desktop.js';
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
  private rest?: NodeJS.Timeout;

  constructor(private readonly preferred: () => number) {}

  private sources(): Source[] {
    return screen.getAllDisplays().map((display, i) => ({ name: `screen${i + 1}`, area: physicalArea(display), display }));
  }

  screens(): [Screen, ...Screen[]] {
    const all = this.sources();
    const area = windowRect(this.preferred() || foreground());
    const [x, y] = area ? [area.x + area.width / 2, area.y + area.height / 2] : [0, 0];
    const cursor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
    const holds = ({ area: s }: Screen) => x >= s.x && x < s.x + s.width && y >= s.y && y < s.y + s.height;
    const first = (area && all.find(holds)) ?? all.find(s => s.display.id === cursor) ?? all[0];
    if (!first) throw new AgentError('No screen is connected.');
    return [first, ...all.filter(s => s !== first)];
  }

  private async renderer() {
    clearTimeout(this.rest);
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

  private async live({ name, area }: Screen) {
    const source = this.sources().find(s => s.name === name);
    if (!source || source.area.width !== area.width || source.area.height !== area.height) throw new AgentError('The screen setup changed. Ask again.');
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
    return await this.call('grid', target.name);
  }

  /** Stops capturing. A short delay keeps follow-up requests fast. */
  release(delay: number) {
    clearTimeout(this.rest);
    this.rest = setTimeout(() => void (async () => {
      (await this.window?.catch(() => undefined))?.destroy();
    })(), delay);
  }
}
