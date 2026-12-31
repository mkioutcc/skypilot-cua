import { BrowserWindow, screen, type Display } from 'electron';
import { fileURLToPath } from 'node:url';
import type { Mark, Point, Rect } from '../contract.js';
import type { Frame } from '../view.js';
import type { Preferences } from '../preferences.js';
import { page, physicalArea } from './eye.js';
import type { Drawn, Look, ReplyTone, ToBar, ToOverlay } from './messages.js';

const webPreferences = { preload: fileURLToPath(new URL('preload.cjs', import.meta.url)), backgroundThrottling: false, sandbox: true };
const quiet = { frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false, fullscreenable: false, skipTaskbar: true, hasShadow: false, show: false, thickFrame: false } as const;

/** Nothing SkyPilot shows may end up in the images it sends or block what it clicks. */
function private_(window: BrowserWindow) {
  window.setContentProtection(true);
  lift(window);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  return window;
}

/** Windows can drop a topmost window behind ordinary ones. Setting it again brings it back in front of
 * all of them without the focus. moveTop would leave it among them, and shows a hidden window. */
function lift(window: BrowserWindow) {
  window.setAlwaysOnTop(true, 'screen-saver');
}

export class Bar {
  readonly window: BrowserWindow;
  static readonly size = { width: 420, height: 340 };
  static readonly avoidHeight = 140;
  private shielded = 0;
  private through = true;
  generation = 0;
  private ready = false;
  private readonly queue: ToBar[] = [];
  corner: Preferences['corner'];
  private shown = false;
  private suspended = false;
  private restoreAfterSettings = false;

  get isSuspended() { return this.suspended; }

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
      if (this.shown) {
        this.restoreAfterSettings = true;
        this.hideWindow();
      }
    } else if (this.restoreAfterSettings) this.show(false);
  }

  show(focus: boolean, force = false) {
    if (this.suspended && !force) return;
    this.suspended = false;
    this.restoreAfterSettings = false;
    this.shown = true;
    // Called by the user, it comes to the screen they are on.
    if (focus || !this.window.isVisible()) {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      this.window.setBounds({ ...this.home(this.corner, display), ...Bar.size });
    }
    if (focus) {
      this.window.show();
      this.window.focus();
    } else this.window.showInactive();
    lift(this.window);
    this.apply();
    this.tell(focus);
  }

  private tell(focus: boolean) {
    this.send({ type: 'shown', focus, corner: this.corner, generation: ++this.generation });
  }

  hide() {
    this.restoreAfterSettings = false;
    this.hideWindow();
  }

  private hideWindow() {
    this.shown = false;
    this.generation++;
    this.through = true;
    this.window.setIgnoreMouseEvents(true);
    this.window.hide();
    this.send({ type: 'hidden', suspended: this.suspended });
  }

  get visible() {
    return !this.window.isDestroyed() && this.window.isVisible();
  }

  get display() {
    return this.visible ? screen.getDisplayMatching(this.window.getBounds()) : undefined;
  }

  avoidArea(display: Display): Rect {
    const { x, y } = this.home(this.corner, display);
    return { x: x - display.bounds.x, y: y - display.bounds.y, width: Bar.size.width, height: Bar.avoidHeight };
  }

  raiseAboveReplies() {
    if (this.visible) lift(this.window);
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
    if (this.shown) this.tell(false);
  }
}

type Sheet = { window: BrowserWindow; ready: Promise<void>; display: Display; watched: boolean };
type MarkRecord = { displayId: number; isNote: boolean; standalone?: { text: string; tone: ReplyTone } };
type OverlayHome = () => { display: Display; avoid: (display: Display) => Rect | undefined };

export class Overlay {
  private readonly sheets = new Map<number, Sheet>();
  private readonly marks = new Map<number, MarkRecord>();
  private shielded = 0;
  private next = 1;
  private pointing?: number;

  constructor(private look: Look, private readonly locale: string, private readonly home: OverlayHome,
    private readonly changed: (count: number) => void, private readonly raised: () => void) {
    screen.on('display-removed', () => this.reset());
    screen.on('display-metrics-changed', (_event, _display, metrics) => { if (metrics.includes('bounds') || metrics.includes('scaleFactor')) this.reset(); });
  }

  get hasNotes() {
    for (const mark of this.marks.values()) if (mark.isNote) return true;
    return false;
  }

  private sheet(display: Display) {
    const known = this.sheets.get(display.id);
    if (known) return known;
    const window = private_(new BrowserWindow({ ...quiet, ...display.bounds, focusable: false, enableLargerThanScreen: true, title: 'SkyPilot marks', webPreferences }));
    window.setIgnoreMouseEvents(true);
    const ready = window.loadFile(page('overlay')).then(() => {
      window.setBounds(display.bounds);
      window.showInactive();
      window.webContents.send('sky', { type: 'look', look: this.look, locale: this.locale } satisfies ToOverlay);
    });
    const sheet = { window, ready, display, watched: false };
    this.sheets.set(display.id, sheet);
    return sheet;
  }

  private send({ window, ready }: Sheet, message: ToOverlay) {
    void ready.then(() => { if (!window.isDestroyed()) window.webContents.send('sky', message); }).catch(() => {});
  }

  /** Marks and replies are only worth drawing where the user can see them. The bar stays above them. */
  private raise({ window, ready }: Sheet) {
    void ready.then(() => {
      if (window.isDestroyed()) return;
      lift(window);
      this.raised();
    }).catch(() => {});
  }

  draw(mark: Mark, frame: Frame, area?: Rect) {
    if (!area) {
      if (mark.label) this.reply(mark.label, mark.kind === 'note' ? 'note' : 'reply', undefined, mark.kind === 'note');
      return;
    }
    const display = displayOf(area);
    const { x: left, y: top } = display.bounds;
    const place = ([x, y]: Point): Point => {
      const dip = screen.screenToDipPoint({ x: area.x + x * area.width / frame.width, y: area.y + y * area.height / frame.height });
      return [Math.round(dip.x - left), Math.round(dip.y - top)];
    };
    const drawn: Drawn = mark.kind === 'sketch' ? { ...mark, path: mark.path.map(place) }
      : mark.kind === 'point' ? { ...mark, at: place(mark.at) }
      : mark.kind === 'note' ? { ...mark, at: mark.at && place(mark.at), tone: 'note' }
      : { ...mark, from: place(mark.from), to: place(mark.to) };
    const standalone = mark.kind === 'note' ? { text: mark.label, tone: 'note' as const } : undefined;
    this.put(display, drawn, mark.kind === 'note', standalone);
  }

  reply(text: string, tone: ReplyTone, area?: Rect, isNote = false) {
    const display = area ? displayOf(area) : this.home().display;
    this.put(display, { kind: 'note', label: text, tone }, isNote, { text, tone });
  }

  private put(display: Display, mark: Drawn, isNote: boolean, standalone?: { text: string; tone: ReplyTone }) {
    const id = this.next++;
    this.marks.set(id, { displayId: display.id, isNote, standalone });
    const top = display.workArea.y - display.bounds.y + 20;
    const sheet = this.sheet(display);
    this.raise(sheet);
    this.send(sheet, { type: 'draw', id, mark, anchor: { top, avoid: this.home().avoid(display) } });
    this.watch();
  }

  /** Shows that SkyPilot is moving the pointer, not a hidden hand. */
  agent(at?: Point) {
    const dip = at && screen.screenToDipPoint({ x: at[0], y: at[1] });
    const display = dip && screen.getDisplayNearestPoint(dip);
    if (display && display.id !== this.pointing) this.raise(this.sheet(display));
    this.pointing = display?.id;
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
    for (const sheet of this.sheets.values()) this.send(sheet, { type: 'look', look, locale: this.locale });
  }

  async shield<T>(work: () => Promise<T>) {
    this.shielded++;
    for (const sheet of this.sheets.values()) {
      if (!sheet.window.isDestroyed()) sheet.window.setIgnoreMouseEvents(true, { forward: false });
      this.send(sheet, { type: 'release' });
    }
    try {
      return await work();
    } finally {
      this.shielded--;
      if (!this.shielded) {
        for (const { window, watched } of this.sheets.values()) {
          if (!window.isDestroyed()) window.setIgnoreMouseEvents(true, { forward: watched });
        }
      }
    }
  }

  private watch() {
    const used = new Set(Array.from(this.marks.values(), mark => mark.displayId));
    for (const [id, sheet] of this.sheets) {
      const { bounds, workArea } = sheet.display;
      const bottom = Math.max(20, bounds.y + bounds.height - (workArea.y + workArea.height) + 18);
      const shouldWatch = used.has(id);
      this.send(sheet, { type: 'count', count: shouldWatch ? this.marks.size : 0, bottom });
      if (sheet.watched === shouldWatch || sheet.window.isDestroyed()) continue;
      sheet.watched = shouldWatch;
      if (!this.shielded) sheet.window.setIgnoreMouseEvents(true, { forward: sheet.watched });
    }
    this.changed(this.marks.size);
  }

  touch(sender: number, on: boolean) {
    if (this.shielded) return;
    for (const { window, watched } of this.sheets.values()) {
      if (window.webContents.id === sender) window.setIgnoreMouseEvents(!on, { forward: watched });
    }
  }

  reset() {
    const preserved = Array.from(this.marks.values()).flatMap(mark => mark.standalone ? [{ ...mark.standalone, isNote: mark.isNote }] : []);
    for (const { window } of this.sheets.values()) window.destroy();
    this.sheets.clear();
    this.marks.clear();
    this.changed(0);
    for (const item of preserved) this.reply(item.text, item.tone, undefined, item.isNote);
  }
}

function displayOf(area: Rect) {
  const displays = screen.getAllDisplays();
  const found = displays.find(d => {
    const p = physicalArea(d);
    return p.x === area.x && p.y === area.y;
  });
  return found ?? screen.getDisplayMatching(screen.screenToDipRect(null, area));
}
