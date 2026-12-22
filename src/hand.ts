import { setTimeout as delay } from 'node:timers/promises';
import { StepError, type Chord, type Modifier, type Point } from './contract.js';
import { Changed } from './world.js';

export type Pace = 'deliberate' | 'balanced' | 'fast';
export type Button = 'left' | 'right';

/** Raw system input. Coordinates are physical pixels across all screens. */
export interface Device {
  cursor(): Point;
  move(to: Point): void;
  button(button: Button, down: boolean): void;
  wheel(amount: number, horizontal: boolean): void;
  key(name: string, down: boolean): void;
  text(text: string): void;
  modifiersHeld?(): boolean;
  printable?(char: string): Chord | undefined;
  /** Milliseconds since the last input of any origin. */
  idle(): number;
  /** Whether any key or button went down since the last call. */
  pressed(): boolean;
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
const quiet = 900;
const discarded = 'Windows discarded the input. This happens while an administrator window is in front. Use open to bring the app you need to the front, or ask the user to minimize the administrator window.';

/**
 * Moves the real pointer and keyboard, and always gives way to the user:
 * a pointer that is not where it was left belongs to the user now.
 */
export class Hand {
  private readonly heldKeys = new Set<string>();
  private readonly heldButtons = new Set<Button>();
  private left?: Point;
  /** Where our own moves led lately. A pointer found here is late, not taken. */
  private trail: Point[] = [];
  private sentAt = 0;
  private escapeAt = 0;
  pace: Pace = 'balanced';
  /** A temporary foreground loan must not type or press in a different app. */
  private target?: number;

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

  private checkFocus() {
    if (this.target && this.device.focus() !== this.target) throw new Changed('The target lost focus. Check any input already sent.');
  }

  constructor(private readonly device: Device, private readonly paused: (paused: boolean) => void = () => {}) {}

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
    this.device.pressed();
    this.left = this.device.cursor();
    this.sent();
  }

  /** Sensors and other programs produce input all the time. Only a pointer that travels or a pressed key is the user. */
  private async userActive(signal: AbortSignal) {
    if (!this.touched || this.device.idle() >= quiet) return false;
    if (this.device.pressed()) return true;
    const from = this.device.cursor();
    for (let i = 0; i < 6; i++) {
      await delay(25, undefined, { signal });
      if (distance(this.device.cursor(), from) > tolerance || this.device.pressed()) return true;
    }
    return false;
  }

  /** Waits while the user is busy with mouse or keyboard. Returns whether it had to wait. */
  async yield(signal: AbortSignal) {
    if (!await this.userActive(signal)) return false;
    this.paused(true);
    try {
      let last = this.device.cursor();
      let calm = performance.now();
      while (performance.now() - calm < quiet) {
        await delay(50, undefined, { signal });
        const now = this.device.cursor();
        if (distance(now, last) > tolerance || this.device.pressed()) {
          calm = performance.now();
          last = now;
        }
      }
      return true;
    } finally {
      this.paused(false);
    }
  }

  private place(to: Point) {
    this.device.move(to);
    this.trail = [...this.trail.slice(-23), to];
    this.left = to;
    this.sent();
  }

  private async guard(signal: AbortSignal) {
    signal.throwIfAborted();
    for (let i = 0; this.left && distance(this.device.cursor(), this.left) > tolerance; i++) {
      const at = this.device.cursor();
      if (!this.trail.some(point => distance(point, at) <= tolerance)) throw new Changed('The user took the pointer.');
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

  private async glide(to: Point, signal: AbortSignal) {
    const from = this.device.cursor();
    this.left = from;
    this.trail = [from];
    const time = paces[this.pace].glide * Math.min(1, 0.35 + distance(from, to) / 900);
    const start = performance.now();
    while (true) {
      const t = time ? Math.min(1, (performance.now() - start) / time) : 1;
      const k = ease(t);
      await this.guard(signal);
      this.place([Math.round(from[0] + (to[0] - from[0]) * k), Math.round(from[1] + (to[1] - from[1]) * k)]);
      if (t === 1) break;
      await delay(8, undefined, { signal });
    }
    await delay(16, undefined, { signal });
  }

  private press(button: Button) {
    this.checkFocus();
    this.heldButtons.add(button);
    this.device.button(button, true);
    this.sent();
  }

  private lift(button: Button) {
    this.device.button(button, false);
    this.heldButtons.delete(button);
    this.sent();
  }

  private down(key: string) {
    this.checkFocus();
    if (key === 'escape') this.escapeAt = performance.now();
    this.heldKeys.add(key);
    this.device.key(key, true);
    this.sent();
  }

  private up(key: string) {
    this.device.key(key, false);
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

  private async rest(signal: AbortSignal) {
    await delay(paces[this.pace].rest, undefined, { signal });
    // Our own keys must not look like the user's later.
    this.device.pressed();
  }

  async click(at: Point, signal: AbortSignal, { button = 'left', count = 1, hold = [] }: { button?: Button; count?: 1 | 2; hold?: Modifier[] } = {}) {
    await this.glide(at, signal);
    await this.holding(hold, async () => {
      for (let i = 0; i < count; i++) {
        if (i) await delay(60, undefined, { signal });
        await this.guard(signal);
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
  async drag(path: [Point, ...Point[]], signal: AbortSignal, hold: Modifier[] = [], check?: (point: Point) => void) {
    const [start, ...rest] = path;
    await this.glide(start, signal);
    await this.holding(hold, async () => {
      await this.guard(signal);
      check?.(start);
      this.press('left');
      await delay(40, undefined, { signal });
      const front = this.focus();
      let from = start;
      for (const to of rest) {
        const length = distance(from, to);
        const pieces = Math.max(1, Math.ceil(length / paces[this.pace].stroke));
        // Timers can wake at 15–16 ms on Windows. Pace intermediate moves by
        // elapsed time, still landing on every requested vertex and limiting
        // the gap after a slow scheduling tick to two interpolation steps.
        const startTime = performance.now();
        for (let i = 0; i < pieces;) {
          await this.guard(signal);
          this.checkFocus();
          if (this.focus() !== front) throw new Changed('Focus changed during the drag. Check the partial result.');
          const due = 1 + Math.round((performance.now() - startTime) / 8);
          i = Math.min(pieces, i + 2, Math.max(i + 1, due));
          const next: Point = [Math.round(from[0] + (to[0] - from[0]) * i / pieces), Math.round(from[1] + (to[1] - from[1]) * i / pieces)];
          check?.(next);
          this.place(next);
          await delay(8, undefined, { signal });
        }
        from = to;
      }
      await delay(40, undefined, { signal });
      await this.guard(signal);
      this.checkFocus();
    });
    await this.rest(signal);
  }

  async scroll(at: Point, direction: 'up' | 'down' | 'left' | 'right', amount: number, signal: AbortSignal) {
    await this.glide(at, signal);
    const sign = direction === 'up' || direction === 'right' ? 1 : -1;
    for (let i = 0; i < amount; i++) {
      await this.guard(signal);
      this.checkFocus();
      this.device.wheel(sign * 120, direction === 'left' || direction === 'right');
      this.sent();
      await delay(14, undefined, { signal });
    }
    await this.rest(signal);
  }

  /** A web RDP guest typically listens to KeyboardEvent.code, not VK_PACKET. */
  private async physicalKeys(keys: Chord[], signal: AbortSignal) {
    for (const item of keys) {
      signal.throwIfAborted();
      this.checkKeyboard();
      await this.holding(item.hold, async () => {
        this.down(item.key);
        this.up(item.key);
      });
      await delay(this.pace === 'fast' ? 5 : this.pace === 'balanced' ? 12 : 28, undefined, { signal });
    }
    await this.arrived();
  }

  checkKeyboard() {
    if (this.touched || this.device.modifiersHeld?.()) throw new Changed('Keyboard activity interrupted the command.');
    this.checkFocus();
  }

  async type(text: string, signal: AbortSignal, physical = false) {
    const { chunk, gap } = paces[this.pace];
    for (const part of text.split(/([\n\t])/)) {
      if (part === '\n' || part === '\t') await this.tap({ hold: [], key: part === '\n' ? 'enter' : 'tab' }, signal);
      else {
        // Use Unicode if the active layout cannot map the entire segment.
        const codes = physical && part ? Array.from(part, c => this.device.printable?.(c)) : undefined;
        if (codes && codes.every(c => c !== undefined)) {
          await this.physicalKeys(codes, signal);
          continue;
        }
        // Whole code points only, so emoji and rare characters stay intact.
        const letters = Array.from(part);
        const focus = this.device.focus();
        for (let i = 0; i < letters.length; i += chunk) {
          signal.throwIfAborted();
          // A moving mouse does no harm to typing. Another window in front does.
          if (this.device.focus() !== focus) throw new Changed('Another window took the keyboard while text was typed. Part of the text may have arrived.');
          this.checkFocus();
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
    await this.holding(hold, async () => {
      this.down(key);
      await delay(18);
      this.up(key);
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
