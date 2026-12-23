import { setTimeout as delay } from 'node:timers/promises';
import type { Input, Point } from './contract.js';
import { center, contains } from './controls.js';
import type { Hand } from './hand.js';
import type { Frame } from './view.js';
import { Changed, NeedsDesktop } from './world.js';

type Entry = { url: string; submit: boolean; at?: Point; requireEmpty?: boolean };
type Draft = { url: string; state: 'typing' | 'verified' | 'submitted' };
export class AddressBlocked extends NeedsDesktop {}

const enter = (step: Input) => step.kind === 'key' && !step.following?.length &&
  !step.chord.hold.length && step.chord.key === 'enter';

export function opensTab(step: Input, seen: Frame) {
  if (step.kind === 'key') return step.chord.key === 't' && step.chord.hold.length === 1 && step.chord.hold[0] === 'ctrl';
  if (step.kind !== 'click' || step.hold.length) return false;
  const title = seen.controls?.items.find(c => c.role === 'TabItem' && c.selected)?.label;
  return !!title && seen.controls?.items.some(c => c.role === 'Button' && c.label === title && contains(c.rect, step.at));
}

/** One local Chromium window. Never treat a URL in an ordinary page field as navigation. */
export class AddressBar {
  private selected = false;
  private draft?: Draft;

  constructor(private readonly window: number, private launched = false) {}

  freshTab(frame: Frame) {
    return this.launched && !this.draft && frame.window === this.window && !!frame.controls?.blankTab;
  }

  sent(step: Input, seen: Frame) {
    if (step.kind !== 'hover') this.launched = false;
    if (step.kind === 'key') {
      const chord = step.following?.at(-1) ?? step.chord;
      this.selected = chord.hold.length === 1 && chord.hold[0] === 'ctrl' && ['t','l'].includes(chord.key);
    } else if (step.kind !== 'hover') {
      this.selected = step.kind === 'click' && !!seen.controls?.items.some(c => c.addressBar && contains(c.rect, step.at));
    }
  }

  entry(step: Input, seen: Frame): Entry | undefined {
    if (seen.window !== this.window) return;
    const bar = seen.controls?.items.find(c => c.addressBar);
    const location = bar && center(bar.rect);
    if (this.draft?.state === 'verified' && this.selected && enter(step)) return { url: this.draft.url, submit: true, at: location };
    if (step.kind !== 'type' || !/^https?:\/\/[^\s]+\n?$/i.test(step.text)) return;
    const { at } = step;
    const target = at && seen.controls?.items.find(c => c.role === 'Edit' && contains(c.rect, at));
    const requireEmpty = this.freshTab(seen);
    if (target ? !target.addressBar : !this.selected && !requireEmpty) return;
    const url = step.text.trimEnd();
    if (!URL.canParse(url)) return;
    return { url, submit: step.text.endsWith('\n'), at: at ?? location, requireEmpty };
  }

  async write(entry: Entry, hand: Hand, check: () => void, signal: AbortSignal, value: () => Promise<string | undefined>) {
    const { url, submit } = entry;
    const previous = this.draft?.url === url ? this.draft.state : undefined;
    if (previous && (previous !== 'verified' || !submit)) {
      throw new AddressBlocked('The same address was already entered. No duplicate was sent. Check the page or draft.');
    }
    const read = async () => {
      const current = await value();
      check();
      hand.checkKeyboard();
      return current;
    };
    try {
      check();
      hand.checkKeyboard();
      if (!previous) await hand.key({ key: 'l', hold: ['ctrl'] }, signal);
      const current = await read();
      if (current === undefined || (entry.requireEmpty && current !== '') || (previous && current !== url)) {
        throw new AddressBlocked('Cannot verify the focused address bar or its draft. Enter was not pressed.');
      }
      if (!previous) {
        this.draft = { url, state: 'typing' };
        await hand.type(url, signal);
        // SendInput returns before Chromium consumes the last characters. Keep focus
        // until the complete value is visible. Only observations may be retried.
        for (const pause of [0, 50, 100, 200, 400, 600]) {
          if (pause) await delay(pause, undefined, { signal });
          if (await read() === url) { this.draft.state = 'verified'; break; }
        }
        if (this.draft.state !== 'verified') throw new AddressBlocked('Address incomplete or changed. Enter was not pressed. Inspect the draft.');
      }
      this.selected = true;
      if (submit) {
        this.draft = { url, state: 'submitted' };
        await hand.key({ key: 'enter', hold: [] }, signal);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AddressBlocked) throw error;
      const reason = error instanceof Changed || error instanceof NeedsDesktop ? error.message : 'Address entry interrupted.';
      throw new AddressBlocked(reason + ' Inspect the current window before continuing.');
    }
  }
}
