import { setTimeout as delay } from 'node:timers/promises';
import type { Input, Point } from './contract.js';
import { contains } from './controls.js';
import type { Hand } from './hand.js';
import type { Frame } from './view.js';
import { NeedsDesktop } from './world.js';

type Entry = { url: string; submit: boolean; at?: Point };
type Draft = { url: string; state: 'typing' | 'verified' | 'submitted' };
export class AddressBlocked extends NeedsDesktop {}

const enter = (step: Input) => step.kind === 'key' && !step.following?.length &&
  !step.chord.hold.length && step.chord.key === 'enter';

/** One local Chromium window. Never treat a URL in an ordinary page field as navigation. */
export class AddressBar {
  private selected = false;
  private draft?: Draft;

  constructor(private readonly window: number) {}

  sent(step: Input, seen: Frame) {
    if (step.kind === 'key') {
      const chord = step.following?.at(-1) ?? step.chord;
      this.selected = chord.hold.length === 1 && chord.hold[0] === 'ctrl' && ['t','l'].includes(chord.key);
    } else if (step.kind !== 'hover') {
      this.selected = step.kind === 'click' && !!seen.controls?.items.some(c => c.addressBar && contains(c.rect, step.at));
    }
  }

  entry(step: Input, seen: Frame): Entry | undefined {
    if (seen.window !== this.window) return;
    if (this.draft?.state === 'verified' && this.selected && enter(step)) return { url: this.draft.url, submit: true };
    if (step.kind !== 'type' || !/^https?:\/\/[^\s]+\n?$/i.test(step.text)) return;
    const { at } = step;
    const target = at && seen.controls?.items.find(c => c.role === 'Edit' && contains(c.rect, at));
    if (target ? !target.addressBar : !this.selected) return;
    const url = step.text.trimEnd();
    if (!URL.canParse(url)) return;
    return { url, submit: step.text.endsWith('\n'), at };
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
      if (current === undefined || (previous && current !== url)) {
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
      throw new AddressBlocked('Address entry interrupted. Inspect the current window before continuing.');
    }
  }
}
