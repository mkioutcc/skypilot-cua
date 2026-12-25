import { BrowserWindow, screen, type Display } from 'electron';
import { fileURLToPath } from 'node:url';
import type { Mark, Point, Rect } from '../contract.js';
import type { Frame } from '../view.js';
import type { Preferences } from '../preferences.js';
import { page, physicalArea } from './eye.js';
import type { BarMode, Drawn, Look, ToBar, ToOverlay } from './messages.js';

const webPreferences = { preload: fileURLToPath(new URL('preload.cjs', import.meta.url)), backgroundThrottling: false, sandbox: true };
const quiet = { frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false, fullscreenable: false, skipTaskbar: true, hasShadow: false, show: false, thickFrame: false } as const;

/** Nothing SkyPilot shows may end up in the images it sends or block what it clicks. */
function private_(window: BrowserWindow) {
  window.setContentProtection(true);
  window.setAlwaysOnTop(true, 'screen-saver');
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  return window;
}

type VisibleMode = Exclude<BarMode, 'hidden'>;

export class Bar {
  readonly window: BrowserWindow;
  static readonly size = { width: 480, height: 460 };
  private shielded = 0;
  private through = true;
  generation = 0;
  private ready = false;
  private readonly queue: ToBar[] = [];
  corner: Preferences['corner'];
  private mode: BarMode = 'hidden';
  private suspended = false;
  private prior?: VisibleMode;

  get isSuspended() { return this.suspended; }

  get compact() { return this.mode === 'compact' || this.mode === 'pill'; }

  constructor(corner: Preferences['corner'], private readonly moved: (corner: Preferences['corner']) => void) {
    this.corner = corner;
    this.window = private_(new BrowserWindow({ ...quiet, ...Bar.size, type: 'toolbar', title: 'SkyPilot', webPreferences }));
    this.window.setIgnoreMouseEvents(true);
    void this.window.loadFile(page('bar'));
  }

  send(message: ToBar) {
    if (this.window.isDestroyed()) return;
    if (this.ready) this.window.webContents.send('sky', message);
    else this.queue.push(message);
  }

  loaded() {
    this.ready = true;
    for (const message of this.queue.splice(0)) this.send(message);
  }

  private home(corner: Preferences['corner'], display: Display) {
    const { x, y, width } = display.workArea;
    const free = width - Bar.size.width;
    return { x: Math.round(x + (corner === 'left' ? 0 : corner === 'right' ? free : free / 2)), y };
  }

  suspendForSettings(open: boolean) {
    if (open === this.suspended) return;
    this.suspended = open;
    if (open) {
      if (this.mode !== 'hidden') {
        this.prior = this.mode;
        this.hideWindow();
      }
    } else if (this.prior) this.show(false, this.prior);
  }

  /** A prompt or a completed task needs more room than the status pill. */
  promote() {
    if (this.mode === 'pill' || this.prior === 'pill') this.show(false, 'compact');
  }

  show(focus: boolean, mode: VisibleMode = this.prior ?? 'compact', force = false) {
    if (this.suspended && !force) {
      if (this.prior) this.prior = mode;
      return;
    }
    this.suspended = false;
    this.prior = undefined;
    this.mode = mode;
    // Called by the user, it comes to the screen they are on.
    if (focus || !this.window.isVisible()) {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      this.window.setBounds({ ...this.home(this.corner, display), ...Bar.size });
    }
    if (focus) {
      this.window.show();
      this.window.focus();
    } else this.window.showInactive();
    this.window.moveTop();
    this.apply();
    this.tell(focus);
  }

  private tell(focus: boolean) {
    this.send({ type: 'shown', focus, mode: this.mode, corner: this.corner, generation: ++this.generation });
  }

  hide() {
    this.prior = undefined;
    this.hideWindow();
  }

  private hideWindow() {
    this.mode = 'hidden';
    this.generation++;
    this.through = true;
    this.window.setIgnoreMouseEvents(true);
    this.window.hide();
    this.send({ type: 'hidden', suspended: this.suspended });
  }

  get visible() {
    return this.window.isVisible();
  }

  private apply() {
    if (!this.visible) return;
    if (this.shielded || this.through) this.window.setIgnoreMouseEvents(true, { forward: !this.shielded });
    else this.window.setIgnoreMouseEvents(false);
  }

  letThrough(through: boolean) {
    this.through = through;
    this.apply();
  }

  async shield<T>(work: () => Promise<T>) {
    this.shielded++;
    this.apply();
    try {
      return await work();
    } finally {
      this.shielded--;
      this.apply();
    }
  }

  drag(x: number, y: number) {
    this.window.setBounds({ x, y, ...Bar.size });
  }

  dock(corner?: Preferences['corner']) {
    const bounds = this.window.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const share = (bounds.x + bounds.width / 2 - display.workArea.x) / display.workArea.width;
    this.corner = corner ?? (share < 0.34 ? 'left' : share > 0.66 ? 'right' : 'center');
    this.moved(this.corner);
    this.window.setBounds({ ...this.home(this.corner, display), ...Bar.size });
    if (this.mode !== 'hidden') this.tell(false);
  }
}

type Sheet = { window: BrowserWindow; ready: Promise<void>; display: Display };

/** One transparent sheet per screen for pointers, drawings and notes. */
export class Overlay {
  private readonly sheets = new Map<number, Sheet>();
  private readonly marks = new Map<number, number>();
  private next = 1;

  constructor(private look: Look, private readonly changed: (count: number) => void) {
    screen.on('display-removed', () => this.reset());
    screen.on('display-metrics-changed', (_event, _display, metrics) => { if (metrics.includes('bounds') || metrics.includes('scaleFactor')) this.reset(); });
  }

  private sheet(display: Display) {
    const known = this.sheets.get(display.id);
    if (known) return known;
    const window = private_(new BrowserWindow({ ...quiet, ...display.bounds, focusable: false, enableLargerThanScreen: true, title: 'SkyPilot marks', webPreferences }));
    window.setIgnoreMouseEvents(true);
    const ready = window.loadFile(page('overlay')).then(() => {
      window.setBounds(display.bounds);
      window.showInactive();
      window.webContents.send('sky', { type: 'look', look: this.look } satisfies ToOverlay);
    });
    const sheet = { window, ready, display };
    this.sheets.set(display.id, sheet);
    return sheet;
  }

  private send({ window, ready }: Sheet, message: ToOverlay) {
    void ready.then(() => { if (!window.isDestroyed()) window.webContents.send('sky', message); }).catch(() => {});
  }

  draw(mark: Mark, frame: Frame) {
    const area = frame.screen;
    if (!area) return;
    const display = displayOf(area);
    const { x: left, y: top } = display.bounds;
    const place = ([x, y]: Point): Point => {
      const dip = screen.screenToDipPoint({ x: area.x + x * area.width / frame.width, y: area.y + y * area.height / frame.height });
      return [Math.round(dip.x - left), Math.round(dip.y - top)];
    };
    const drawn: Drawn = mark.kind === 'sketch' ? { ...mark, path: mark.path.map(place) }
      : mark.kind === 'point' ? { ...mark, at: place(mark.at) }
      : mark.kind === 'note' ? { ...mark, at: mark.at && place(mark.at) }
      : { ...mark, from: place(mark.from), to: place(mark.to) };
    const id = this.next++;
    this.marks.set(id, display.id);
    this.send(this.sheet(display), { type: 'draw', id, mark: drawn });
    this.watch();
  }

  /** Shows that SkyPilot is moving the pointer, not a hidden hand. */
  agent(at?: Point) {
    const dip = at && screen.screenToDipPoint({ x: at[0], y: at[1] });
    const display = dip && screen.getDisplayNearestPoint(dip);
    if (display) this.sheet(display);
    for (const sheet of this.sheets.values()) {
      const here = dip && display?.id === sheet.display.id;
      this.send(sheet, { type: 'agent', at: here ? [dip.x - sheet.display.bounds.x, dip.y - sheet.display.bounds.y] : undefined });
    }
  }

  erase(id?: number) {
    if (id === undefined) this.marks.clear();
    else this.marks.delete(id);
    for (const sheet of this.sheets.values()) this.send(sheet, { type: 'erase', id });
    this.watch();
  }

  style(look: Look) {
    this.look = look;
    for (const sheet of this.sheets.values()) this.send(sheet, { type: 'look', look });
  }

  /** Follows the mouse only while there is a drawing the user could close. */
  private watch() {
    const used = new Set(this.marks.values());
    for (const [id, { window }] of this.sheets) if (!window.isDestroyed()) window.setIgnoreMouseEvents(true, { forward: used.has(id) });
    this.changed(this.marks.size);
  }

  touch(sender: number, on: boolean) {
    for (const { window } of this.sheets.values()) {
      if (window.webContents.id === sender) window.setIgnoreMouseEvents(!on, { forward: true });
    }
  }

  reset() {
    for (const { window } of this.sheets.values()) window.destroy();
    this.sheets.clear();
    this.marks.clear();
    this.changed(0);
  }
}

function displayOf(area: Rect) {
  const displays = screen.getAllDisplays();
  const found = displays.find(d => {
    const p = physicalArea(d);
    return p.x === area.x && p.y === area.y;
  });
  return found ?? screen.getPrimaryDisplay();
}
