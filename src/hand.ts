import { setTimeout as delay } from 'node:timers/promises';
import type { Chord, Modifier, Point } from './contract.js';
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
  /** Milliseconds since the last input of any origin. */
  idle(): number;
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

/**
 * Moves the real pointer and keyboard, and always gives way to the user:
 * a pointer that is not where it was left belongs to the user now.
 */
export class Hand {
  private readonly heldKeys = new Set<string>();
  private readonly heldButtons = new Set<Button>();
  private left?: Point;
  private sentAt = 0;
  private escapeAt = 0;
  pace: Pace = 'balanced';

  constructor(private readonly device: Device, private readonly paused: (paused: boolean) => void = () => {}) {}

  /** True while an Escape press comes from the agent, not the user. */
  get escaping() {
    return performance.now() - this.escapeAt < 120;
  }

  private sent() {
    this.sentAt = performance.now();
  }

  private userActive() {
    if (this.left && distance(this.device.cursor(), this.left) > tolerance) return true;
    // Input that is newer than ours can only be the user's. The margin covers queueing.
    const sinceOurs = performance.now() - this.sentAt;
    const idle = this.device.idle();
    return idle < quiet && idle < sinceOurs - 60;
  }

  /** Waits until the user leaves mouse and keyboard alone. Returns whether it had to wait. */
  async yield(signal: AbortSignal) {
    if (!this.userActive()) return false;
    this.paused(true);
    try {
      let last = this.device.cursor();
      let calm = performance.now();
      while (performance.now() - calm < quiet) {
        await delay(50, undefined, { signal });
        const now = this.device.cursor();
        if (distance(now, last) > 1 || this.device.idle() < 60) calm = performance.now();
        last = now;
      }
      this.left = last;
      return true;
    } finally {
      this.paused(false);
    }
  }

  private place(to: Point) {
    this.device.move(to);
    this.left = to;
    this.sent();
  }

  private guard(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.left && distance(this.device.cursor(), this.left) > tolerance) throw new Changed('The user took the pointer.');
  }

  private async glide(to: Point, signal: AbortSignal) {
    const from = this.device.cursor();
    this.left = from;
    const time = paces[this.pace].glide * Math.min(1, 0.35 + distance(from, to) / 900);
    const start = performance.now();
    while (true) {
      const t = time ? Math.min(1, (performance.now() - start) / time) : 1;
      const k = ease(t);
      this.guard(signal);
      this.place([Math.round(from[0] + (to[0] - from[0]) * k), Math.round(from[1] + (to[1] - from[1]) * k)]);
      if (t === 1) break;
      await delay(8, undefined, { signal });
    }
    await delay(16, undefined, { signal });
  }

  private press(button: Button) {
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
    for (const button of this.heldButtons) this.lift(button);
    for (const key of Array.from(this.heldKeys).reverse()) this.up(key);
  }

  private async holding(keys: Modifier[], work: () => Promise<void>) {
    try {
      for (const key of keys) this.down(key);
      await work();
    } finally {
      this.release();
    }
  }

  private rest(signal: AbortSignal) {
    return delay(paces[this.pace].rest, undefined, { signal });
  }

  async click(at: Point, signal: AbortSignal, { button = 'left', count = 1, hold = [] }: { button?: Button; count?: 1 | 2; hold?: Modifier[] } = {}) {
    await this.glide(at, signal);
    await this.holding(hold, async () => {
      for (let i = 0; i < count; i++) {
        if (i) await delay(60, undefined, { signal });
        this.guard(signal);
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
  async drag(path: [Point, ...Point[]], signal: AbortSignal, hold: Modifier[] = []) {
    const [start, ...rest] = path;
    await this.glide(start, signal);
    await this.holding(hold, async () => {
      this.press('left');
      await delay(40, undefined, { signal });
      let from = start;
      for (const to of rest) {
        const length = distance(from, to);
        const pieces = Math.max(1, Math.ceil(length / paces[this.pace].stroke));
        for (let i = 1; i <= pieces; i++) {
          this.guard(signal);
          this.place([Math.round(from[0] + (to[0] - from[0]) * i / pieces), Math.round(from[1] + (to[1] - from[1]) * i / pieces)]);
          await delay(8, undefined, { signal });
        }
        from = to;
      }
      await delay(40, undefined, { signal });
    });
    await this.rest(signal);
  }

  async scroll(at: Point, direction: 'up' | 'down' | 'left' | 'right', amount: number, signal: AbortSignal) {
    await this.glide(at, signal);
    const sign = direction === 'up' || direction === 'right' ? 1 : -1;
    for (let i = 0; i < amount; i++) {
      this.guard(signal);
      this.device.wheel(sign * 120, direction === 'left' || direction === 'right');
      this.sent();
      await delay(14, undefined, { signal });
    }
    await this.rest(signal);
  }

  async type(text: string, signal: AbortSignal) {
    const { chunk, gap } = paces[this.pace];
    for (const part of text.split(/([\n\t])/)) {
      if (part === '\n' || part === '\t') await this.tap({ hold: [], key: part === '\n' ? 'enter' : 'tab' }, signal);
      else {
        // Whole code points only, so emoji and rare characters stay intact.
        const letters = Array.from(part);
        for (let i = 0; i < letters.length; i += chunk) {
          this.guard(signal);
          this.device.text(letters.slice(i, i + chunk).join(''));
          this.sent();
          await delay(gap, undefined, { signal });
        }
      }
    }
    await this.rest(signal);
  }

  private async tap({ hold, key }: Chord, signal: AbortSignal) {
    this.guard(signal);
    await this.holding(hold, async () => {
      this.down(key);
      await delay(18);
      this.up(key);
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
