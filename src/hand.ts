import { setImmediate as yieldInput, setTimeout as delay } from 'node:timers/promises';
import { StepError, type Chord, type Modifier, type Point } from './contract.js';
import type { Access } from './input.js';
import { InputLanguage, InputLanguageError, type Keyboard } from './language.js';
import type { Trace } from './trace.js';
import { Taken } from './world.js';

export type Pace = 'deliberate' | 'balanced' | 'fast';
export type Button = 'left' | 'right';

/** Raw system input. Coordinates are physical pixels across all screens. */
export interface Device {
  cursor(): Point;
  move(to: Point, preserveMove?: boolean): void;
  button(button: Button, down: boolean): void;
  wheel(amount: number, horizontal: boolean): void;
  key(name: string, down: boolean, layout?: number): void;
  text(text: string): void;
  modifiersHeld?(): boolean;
  keyboard?(window: number): Keyboard | undefined;
  printable?(char: string, layout?: number): Chord | undefined;
  /** Milliseconds since the last input of any origin. */
  idle(): number;
  /** Whether any key or button went down since the last call. */
  pressed(): boolean;
  held?(): boolean;
  owns?(window: number, pid: number): boolean;
  /** The window that has the keyboard. */
  focus(): number;
  escapeDown(): boolean;
}

// glide: time to reach a target; rest: pause after a step; stroke: pixels per 8 ms while drawing.
const paces = {
  deliberate: { glide: 520, rest: 320, chunk: 1, gap: 28, stroke: 9 },
  balanced: { glide: 180, rest: 70, chunk: 6, gap: 10, stroke: 22 },
  fast: { glide: 0, rest: 12, chunk: 48, gap: 4, stroke: 60 },
} satisfies Record<Pace, object>;

const ease = (t: number) => t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const tolerance = 5;
const motionQuiet = 500;
const inputQuiet = 3000;
const waitLimit = 8000;
const discarded = 'Windows discarded the input. This happens while an administrator window is in front. Use open to bring the app you need to the front, or ask the user to minimize the administrator window.';

/**
 * Moves the real pointer and keyboard, and always gives way to the user:
 * a pointer that is not where it was left belongs to the user now.
 */
export class Hand {
  private readonly language: InputLanguage;
  private readonly heldKeys = new Set<string>();
  private readonly heldButtons = new Set<Button>();
  private left?: Point;
  /** Where our own moves led lately. A pointer found here is late, not taken. */
  private trail: Point[] = [];
  private sentAt = 0;
  private interference = false;
  private waived = false;
  private escapeAt = 0;
  pace: Pace = 'balanced';
  /** A temporary foreground loan must not type or press in a different app. */
  private target?: number;
  private issued = 0;
  /** Count potentially effective inputs. A glide alone cannot have applied a click. */
  get inputs() { return this.issued; }

  async scoped<T>(window: number, work: () => Promise<T>) {
    this.target = window;
    try { return await work(); }
    finally { this.target = undefined; this.release(); }
  }

  /** Restore a borrowed pointer only if nobody moved it after our last injected move. */
  returnPointer(origin: Point) {
    if (this.left && !this.touched && distance(this.device.cursor(), this.left) === 0 && distance(this.left, origin)) this.place(origin);
  }

  focus() { return this.device.focus(); }
  get cursor() { return this.device.cursor(); }

  private checkFocus() {
    if (this.target && this.device.focus() !== this.target) throw new Taken('The target lost focus. Check any input already sent.', 'focus lost');
  }

  constructor(private readonly device: Device, private readonly paused: (paused: boolean, taken: boolean) => void = () => {}, trace?: Trace) {
    this.language = new InputLanguage(trace);
  }

  /** True while an Escape press comes from the agent, not the user. */
  get escaping() {
    return performance.now() - this.escapeAt < 120;
  }

  private sent() {
    this.sentAt = performance.now();
  }

  /** Whether anything but our own steps produced input since the last one. The margin covers queueing. */
  get touched() {
    return this.device.idle() < performance.now() - this.sentAt - 60;
  }

  /** Input that other parts of SkyPilot caused, such as bringing a window to the front. */
  own() {
    this.interference = false;
    this.device.pressed();
    this.left = this.device.cursor();
    this.sent();
  }

  /** A moving mouse alone cannot invalidate a keyboard lease. */
  get interrupted() {
    return this.interference ||= this.touched && this.device.pressed();
  }

  /** The user agreed to start before they had been quiet for long enough. */
  waive() { this.waived = true; }

  /** Resolves once no key or button went down for a while. */
  async quiet(signal: AbortSignal) {
    let last = performance.now() - Math.min(this.device.idle(), inputQuiet);
    while (performance.now() - last < inputQuiet) {
      await delay(50, undefined, { signal });
      if (this.device.pressed()) last = performance.now();
    }
  }

  async yield(signal: AbortSignal, access: Access = { channel: 'pointer' }, borrowing = false) {
    signal.throwIfAborted();
    this.interference = this.waived = false;
    const { channel, window, pid, own } = access;
    let front = this.focus();
    const background = channel === 'background';
    if (background && window && window !== front) return false;
    const watchMotion = channel === 'pointer' || (channel === 'keyboard' && window && window !== front);
    const start = performance.now();
    const idle = this.device.idle();
    let pressed = !!this.device.held?.() || (this.touched && idle < inputQuiet && this.device.pressed());
    if (!pressed && (!watchMotion || !this.touched || idle >= motionQuiet)) return false;
    let last = this.device.cursor();
    let until = pressed ? start + inputQuiet - Math.min(idle, inputQuiet) : 0;
    let waiting = false;
    let taken = false;
    try {
      for (;;) {
        if (this.waived) {
          taken = false;
          break;
        }
        const now = performance.now();
        const current = this.focus();
        if (current !== front && !own?.(current)) {
          // Before a loan, a change between unrelated windows only changes
          // where focus must be returned. Never follow a desktop pixel target.
          if (!borrowing || window === front || current === window) throw new Taken('The foreground window changed before input.', 'focus lost', 'not sent');
          front = current;
          until = now + inputQuiet;
        }
        const at = this.device.cursor();
        if (watchMotion && distance(at, last) > tolerance) {
          until = Math.max(until, now + motionQuiet);
          last = at;
        }
        if (pressed && (background || (window === front && current === front))) taken = true;
        if (until && !waiting) {
          waiting = true;
          this.paused(true, taken);
        }
        // Asking the model again changes nothing while the user is still at work.
        if (!borrowing && now - start >= waitLimit) throw new Taken('The user is still busy. No input was sent.', 'user input', 'not sent');
        if (now >= until && now - start >= 150) break;
        await delay(waiting ? 50 : 25, undefined, { signal });
        pressed = this.device.pressed();
        if (pressed) until = performance.now() + inputQuiet;
      }
      if (taken) throw new Taken('The user interacted with the target. Inspect it again before input.', 'user input', 'not sent');
      if (window && pid && this.device.owns && !this.device.owns(window, pid)) throw new Taken('The target window changed.', 'window changed', 'not sent');
      return waiting;
    } finally {
      if (waiting) this.paused(false, taken);
    }
  }

  private place(to: Point, preserveMove = false) {
    this.device.move(to, preserveMove);
    this.trail = [...this.trail.slice(-23), to];
    this.left = to;
    this.sent();
  }

  private async guard(signal: AbortSignal) {
    signal.throwIfAborted();
    for (let i = 0; this.left && distance(this.device.cursor(), this.left) > tolerance; i++) {
      const at = this.device.cursor();
      if (!this.trail.some(point => distance(point, at) <= tolerance)) throw new Taken('The user took the pointer.');
      if (i === 20) throw new StepError(discarded);
      await delay(10, undefined, { signal });
    }
  }

  /** Accepted keys count as input of this computer. Discarded ones leave no trace. */
  private async arrived() {
    for (let i = 0; this.device.idle() > performance.now() - this.sentAt + 100; i++) {
      if (i === 15) throw new StepError(discarded);
      await delay(10);
    }
  }

  private async glide(to: Point, signal: AbortSignal, maxMs = Infinity) {
    const from = this.device.cursor();
    this.left = from;
    this.trail = [from];
    const time = Math.min(maxMs, paces[this.pace].glide * Math.min(1, 0.35 + distance(from, to) / 900));
    const start = performance.now();
    while (true) {
      const t = time ? Math.min(1, (performance.now() - start) / time) : 1;
      const k = ease(t);
      await this.guard(signal);
      this.place([Math.round(from[0] + (to[0] - from[0]) * k), Math.round(from[1] + (to[1] - from[1]) * k)]);
      if (t === 1) break;
      await delay(8, undefined, { signal });
    }
    // The guard immediately before pressing checks that the pointer really
    // arrived. For native ink a scheduling turn is enough for the hover.
    if (maxMs === 0) await yieldInput(undefined, { signal });
    else await delay(16, undefined, { signal });
  }

  private press(button: Button) {
    this.checkFocus();
    this.heldButtons.add(button);
    this.issued++;
    this.device.button(button, true);
    this.sent();
  }

  private lift(button: Button) {
    this.device.button(button, false);
    this.heldButtons.delete(button);
    this.sent();
  }

  private down(key: string, layout?: number) {
    this.checkFocus();
    if (key === 'escape') this.escapeAt = performance.now();
    this.heldKeys.add(key);
    this.issued++;
    this.device.key(key, true, layout);
    this.sent();
  }

  private up(key: string, layout?: number) {
    this.device.key(key, false, layout);
    this.heldKeys.delete(key);
    this.sent();
  }

  /** Nothing stays pressed, whatever interrupted the step. */
  release() {
    let failure: unknown;
    for (const button of this.heldButtons) {
      try { this.lift(button); } catch (error) { failure = error; }
    }
    for (const key of Array.from(this.heldKeys).reverse()) {
      try { this.up(key); } catch (error) { failure = error; }
    }
    if (failure) throw failure;
  }

  private async holding(keys: Modifier[], work: () => Promise<void>) {
    try {
      for (const key of keys) this.down(key);
      await work();
    } finally {
      this.release();
    }
  }

  private async rest(signal: AbortSignal, ms = paces[this.pace].rest) {
    await delay(ms, undefined, { signal });
    // Our own keys must not look like the user's later.
    this.device.pressed();
  }

  async click(at: Point, signal: AbortSignal, { button = 'left', count = 1, hold = [], check }: {
    button?: Button; count?: 1 | 2; hold?: Modifier[]; check?: (point: Point) => void;
  } = {}) {
    await this.glide(at, signal);
    await this.holding(hold, async () => {
      for (let i = 0; i < count; i++) {
        if (i) await delay(60, undefined, { signal });
        await this.guard(signal);
        check?.(at);
        this.press(button);
        await delay(24);
        this.lift(button);
      }
    });
    await this.rest(signal);
  }

  async hover(at: Point, signal: AbortSignal, hold: Modifier[] = []) {
    await this.holding(hold, async () => {
      await this.glide(at, signal);
      await delay(260, undefined, { signal });
    });
  }

  /** One continuous stroke through every point. */
  async drag(path: [Point, ...Point[]], signal: AbortSignal, hold: Modifier[] = [], check?: (point: Point) => void,
    { continuing = false, stroke = false } = {}) {
    const [start, ...rest] = path;
    // Only a drawing tool on a guarded native surface may use uncoalesced
    // moves. Drag and drop, remote windows and web canvases need dwell time.
    const ink = stroke && !!check && !hold.length && this.pace !== 'deliberate';
    const quick = continuing && this.pace !== 'deliberate';
    await this.glide(start, signal, ink ? 0 : quick ? 40 : Infinity);
    await this.holding(hold, async () => {
      await this.guard(signal);
      check?.(start);
      this.press('left');
      await delay(ink ? 6 : quick ? 16 : 40, undefined, { signal });
      const front = this.focus();
      let from = start;
      let lastYield = performance.now();
      for (const to of rest) {
        const length = distance(from, to);
        const pieces = Math.max(1, Math.ceil(length / (ink ? 16 : paces[this.pace].stroke)));
        // Timers can wake at 15–16 ms on Windows. Pace intermediate moves by
        // elapsed time, still landing on every requested vertex and limiting
        // the gap after a slow scheduling tick to two interpolation steps.
        const startTime = performance.now();
        for (let i = 0; i < pieces;) {
          await this.guard(signal);
          this.checkFocus();
          if (this.focus() !== front) throw new Taken('Focus changed during the drag. Check the partial result.', 'focus lost', 'possibly partial');
          const due = 1 + Math.round((performance.now() - startTime) / 8);
          i = ink ? i + 1 : Math.min(pieces, i + 2, Math.max(i + 1, due));
          const next: Point = [Math.round(from[0] + (to[0] - from[0]) * i / pieces), Math.round(from[1] + (to[1] - from[1]) * i / pieces)];
          check?.(next);
          this.place(next, ink);
          if (!ink) await delay(8, undefined, { signal });
          else if (performance.now() - lastYield >= 8) {
            await yieldInput(undefined, { signal });
            lastYield = performance.now();
          }
        }
        from = to;
      }
      if (!ink) await delay(quick ? 16 : 40, undefined, { signal });
      await this.guard(signal);
      this.checkFocus();
    });
    // Give the receiving UI thread a chance to process button-up and any
    // popup it opened before the next stroke can take the pointer.
    await this.rest(signal, ink ? 6 : quick ? 12 : undefined);
  }

  async scroll(at: Point, direction: 'up' | 'down' | 'left' | 'right', amount: number, signal: AbortSignal) {
    await this.glide(at, signal);
    const sign = direction === 'up' || direction === 'right' ? 1 : -1;
    for (let i = 0; i < amount; i++) {
      await this.guard(signal);
      this.checkFocus();
      this.issued++;
      this.device.wheel(sign * 120, direction === 'left' || direction === 'right');
      this.sent();
      await delay(14, undefined, { signal });
    }
    await this.rest(signal);
  }

  /** A web RDP guest typically listens to KeyboardEvent.code, not VK_PACKET. */
  private async physicalKeys(keys: Chord[], signal: AbortSignal, layout?: number) {
    for (const item of keys) {
      signal.throwIfAborted();
      this.checkKeyboard();
      this.language.check();
      await this.holding(item.hold, async () => {
        this.down(item.key, layout);
        this.up(item.key, layout);
      });
      await delay(this.pace === 'fast' ? 5 : this.pace === 'balanced' ? 12 : 28, undefined, { signal });
    }
    await this.arrived();
  }

  checkKeyboard() {
    if (this.interrupted || this.device.modifiersHeld?.()) throw new Taken('Keyboard activity interrupted the command.');
    this.checkFocus();
  }

  prepareEnglish(window = this.target ?? this.focus()) {
    if (!this.device.keyboard) return;
    this.checkKeyboard();
    if (window !== this.focus()) throw new Taken('The target lost keyboard focus before input.', 'focus lost', 'not sent');
    const keyboard = this.device.keyboard(window);
    if (!keyboard) throw new InputLanguageError('無法確認本機鍵盤焦點，已停止輸入。請先選取目標視窗。');
    const layout = this.language.english(keyboard);
    this.checkKeyboard();
    this.language.check();
    return layout;
  }

  restoreLanguage() { this.language.restore(); }
  checkLanguage() { this.language.check(); }

  async type(text: string, signal: AbortSignal, physical = false) {
    const { chunk, gap } = paces[this.pace];
    for (const part of text.split(/([\n\t])/)) {
      signal.throwIfAborted();
      if (part === '\n' || part === '\t') await this.tap({ hold: [], key: part === '\n' ? 'enter' : 'tab' }, signal);
      else {
        const ascii = physical && /^[ -~]+$/.test(part);
        const layout = ascii ? this.prepareEnglish() : undefined;
        const codes = ascii ? Array.from(part, c => this.device.printable?.(c, layout)) : undefined;
        if (codes && codes.every(c => c !== undefined)) {
          await this.physicalKeys(codes, signal, layout);
          continue;
        }
        if (layout) throw new InputLanguageError('目前鍵盤無法正確輸入這段文字，請檢查 Caps Lock 和英文鍵盤。');
        // Whole code points only, so emoji and rare characters stay intact.
        const letters = Array.from(part);
        const focus = this.device.focus();
        for (let i = 0; i < letters.length; i += chunk) {
          signal.throwIfAborted();
          // A moving mouse does no harm to typing. Another window in front does.
          if (this.device.focus() !== focus) throw new Taken('Another window took the keyboard while text was typed. Part of the text may have arrived.', 'focus lost');
          if (this.interrupted) throw new Taken('Keyboard activity interrupted typing. Check the partial text.');
          this.checkFocus();
          this.issued++;
          this.device.text(letters.slice(i, i + chunk).join(''));
          this.sent();
          await delay(gap, undefined, { signal });
          if (!i) await this.arrived();
        }
      }
    }
    await this.rest(signal);
  }

  private async tap({ hold, key }: Chord, signal: AbortSignal) {
    signal.throwIfAborted();
    if (key === 'enter' || key === 'tab') this.language.check();
    const layout = /^[!-~]$/.test(key) && hold.every(k => k === 'shift') ? this.prepareEnglish() : undefined;
    await this.holding(hold, async () => {
      this.down(key, layout);
      await delay(18);
      this.up(key, layout);
      await this.arrived();
    });
    await delay(10, undefined, { signal });
  }

  async key(chord: Chord, signal: AbortSignal) {
    await this.tap(chord, signal);
    await this.rest(signal);
  }
}

/** Notices two separate presses of Esc within a second. Presses SkyPilot makes itself do not count. */
export function doubleEscape(stop: () => void) {
  let down = false;
  let last = -Infinity;
  return (now: boolean, own: boolean, at = performance.now()) => {
    if (now && !down && !own) {
      const second = at - last < 1000;
      last = second ? -Infinity : at;
      if (second) stop();
    }
    down = now;
  };
}
