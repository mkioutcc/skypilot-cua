import { setTimeout as delay } from 'node:timers/promises';
import type { Point } from './contract.js';
import type { Hand } from './hand.js';
import type { Access } from './input.js';
import { NeedsDesktop, Taken } from './world.js';

/** What the user is told while a task needs the real mouse and keyboard.
 * ready: about to start. holding: SkyPilot is working. taken: the user stepped in.
 * resting: a long wait. waited: the wait is over, but the user is in another window. */
export type Hold = 'ready' | 'holding' | 'taken' | 'resting' | 'waited';

export interface Desk {
  foreground(): number;
  raise(window: number): boolean;
  pid(window: number): number | undefined;
  visible(window: number): boolean;
}

type Host = {
  show?: (state?: Hold) => void;
  /** SkyPilot's own bar. Input there is addressed to SkyPilot and never a takeover. */
  own?: (window: number) => boolean;
  /** The app the user came from before the bar took the keyboard. */
  user?: () => number;
  /** The user's last words were typed in the bar, so the next ones may be too. */
  writing?: () => boolean;
  /** Someone can press Continue. Without a bar, quiet hands have to do. */
  attended?: boolean;
};

const restAfter = 3000;

/** The foreground of one task. It changes hands once, when background input is not enough,
 * and goes back to the user's window when the task ends. */
export class Lease {
  private origin?: { window: number; cursor: Point; bar: number };
  private readonly mine = new Set<number>();
  private readonly unreliable = new Map<number, number>();
  private window = 0;
  private pid = 0;
  private waited = 0;
  private paused = false;
  private stale = false;
  private proceed?: () => void;
  private running = false;
  /** The first switch waits for the user to pause. */
  asking = false;

  constructor(readonly hand: Hand, private readonly desk: Desk, private readonly host: Host = {}) {}

  get held() { return !!this.origin; }
  /** The window to give the keyboard to while the task holds the foreground. */
  get target() { return this.held && !this.paused ? this.window : 0; }
  owns(window: number) { return this.held && this.mine.has(window); }

  /** A bad receipt affects the next decision, never authorizes a replay. */
  uncertain(window: number, pid: number) { this.unreliable.set(window, pid); }
  prefers(window: number, pid: number) {
    return this.owns(window) || this.unreliable.get(window) === pid;
  }

  private isBar(window: number) { return !!this.host.own?.(window); }

  /** The user, not the app itself, brought up something else. */
  private get elsewhere() {
    const front = this.desk.foreground();
    return !!front && !this.isBar(front) && !this.mine.has(front) && this.desk.pid(front) !== this.pid && this.hand.touched;
  }

  private get lost() {
    return !this.isBar(this.desk.foreground()) && (this.hand.interrupted || this.elsewhere);
  }

  /** Puts the window in front. Resolves to true when the foreground changed hands just now. */
  async take(window: number, pid: number, channel: Access['channel'], signal: AbortSignal, continuing = false) {
    const { hand, desk } = this;
    this.running = false;
    const access = { channel, window, pid, own: this.host.own };
    const first = !this.held;
    if (!first) {
      const rested = this.waited >= restAfter;
      this.waited = 0;
      const back = () => new Taken('The user used the computer and has handed it back. No input was sent.', 'user input', 'not sent');
      if (this.paused || (rested ? this.elsewhere : this.lost)) {
        await this.pause(this.paused || !rested ? 'taken' : 'waited', signal);
        throw back();
      }
      if (this.stale) {
        this.stale = false;
        throw back();
      }
      if (hand.interrupted) {
        // Only words for the bar, or work in the target during a wait, get here without a pause.
        const bar = this.isBar(desk.foreground());
        await hand.quiet(signal);
        if (!bar) {
          hand.own();
          throw back();
        }
      }
    }
    this.asking = first;
    let front: number;
    try {
      await hand.yield(signal, access, true);
      signal.throwIfAborted();
      if (desk.pid(window) !== pid) throw new Taken('The target window changed before activation. No input was sent.', 'window changed', 'not sent');
      if (window !== this.window) hand.restoreLanguage();
      front = desk.foreground();
      // Never raise a canvas over a newly opened dialog to continue drawing.
      if (continuing && (first || this.window !== window || front !== window)) {
        throw new Taken('The target lost focus between strokes. No further input was sent.', 'focus lost', 'not sent');
      }
      const cursor = hand.cursor;
      if (front !== window && !desk.raise(window)) {
        // raise() may send an unassigned 0xfc key; never mistake it for user input.
        hand.own();
        throw new NeedsDesktop('Windows refused to activate the requested window.');
      }
      const bar = this.isBar(front) ? front : 0;
      this.origin ??= { window: bar ? this.host.user?.() ?? 0 : front, cursor, bar };
    } finally {
      this.asking = false;
      // Ready goes directly to holding unless acquisition actually failed.
      if (!this.held) this.host.show?.();
    }
    this.window = window;
    this.pid = pid;
    this.mine.add(window);
    hand.own();
    this.host.show?.('holding');
    if (front !== window) await delay(90, undefined, { signal });
    return first;
  }

  /** One step inside the hold. If the user broke it off, it waits until they hand control back. */
  async use<T>(signal: AbortSignal, work: () => Promise<T>) {
    this.running = true;
    try {
      return await work();
    } catch (error) {
      if (error instanceof Taken && (this.paused || this.lost)) await this.pause('taken', signal);
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** Input that the driver sends itself. In the foreground it works inside the same hold. */
  async admit(signal: AbortSignal, access: Access = { channel: 'pointer' }) {
    const { channel, window, pid } = access;
    if (channel === 'background' || !window || !pid) return this.hand.yield(signal, access);
    await this.take(window, pid, channel, signal);
    if (access.language === 'english') this.hand.prepareEnglish(window);
    if (access.language === 'check') this.hand.checkLanguage();
    this.running = true;
    return false;
  }

  /** The driver has finished. Its keys and clicks were not the user's. */
  sent() {
    if (!this.running) return;
    this.running = false;
    this.hand.own();
  }

  private async pause(state: 'taken' | 'waited', signal: AbortSignal) {
    signal.throwIfAborted();
    this.paused = true;
    this.hand.restoreLanguage();
    this.host.show?.(state);
    if (!this.host.attended) {
      await this.hand.quiet(signal);
      return this.resume();
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.proceed = undefined;
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.proceed = () => {
        signal.removeEventListener('abort', abort);
        this.proceed = undefined;
        resolve();
      };
    });
  }

  /** The user pressed Continue. */
  resume() {
    if (this.asking) return this.hand.waive();
    if (!this.paused) return;
    this.paused = false;
    // Without a step waiting here, the next one has to look at the screen first.
    this.stale = !this.proceed && !!this.host.attended;
    if (this.desk.foreground() !== this.window) this.desk.raise(this.window);
    this.hand.own();
    this.host.show?.('holding');
    this.proceed?.();
  }

  /** Clicking SkyPilot's own UI must never be mistaken for the user taking over the target app. */
  acknowledgeOwnInteraction() {
    if (!this.held || this.paused) return;
    this.hand.own();
  }

  /** A correction typed during the hold moves the keyboard's home to the bar. */
  wrote() {
    const front = this.desk.foreground();
    if (this.origin && this.isBar(front)) this.origin.bar = front;
  }

  /** Explicit review approval allows the pending step. Corrections use resume() instead. */
  heard() {
    this.resume();
    this.stale = false;
    if (this.held && this.isBar(this.desk.foreground())) this.hand.own();
  }

  /** Time in which the user may as well use the computer. */
  rest(ms: number) {
    if (!this.held || this.paused) return;
    this.waited += ms;
    if (this.waited >= restAfter) {
      this.hand.restoreLanguage();
      this.host.show?.('resting');
    }
  }

  /** Tells the user at once that their input was noticed, not only before the next step. */
  watch() {
    if (!this.held || this.running || this.paused || this.waited >= restAfter || !this.lost) return;
    this.paused = true;
    this.hand.restoreLanguage();
    this.host.show?.('taken');
  }

  /** Gives the user's window and pointer back, unless they already went on themselves. */
  end() {
    const { origin, hand, desk } = this;
    hand.restoreLanguage();
    if (!origin) return 0;
    const front = desk.foreground();
    if (!this.paused && !this.isBar(front) && !this.lost) {
      hand.returnPointer(origin.cursor);
      if (origin.window && origin.window !== front && desk.pid(origin.window) && desk.visible(origin.window)) desk.raise(origin.window);
      if (origin.bar && this.host.writing?.()) desk.raise(origin.bar);
    }
    this.origin = undefined;
    this.paused = this.stale = this.running = false;
    this.window = this.pid = this.waited = 0;
    this.mine.clear();
    this.unreliable.clear();
    this.host.show?.();
    return origin.window;
  }
}
