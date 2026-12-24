import { AgentError } from './contract.js';
import type { Trace } from './trace.js';

export class InputLanguageError extends AgentError {}

/** A layout belongs to the thread receiving keystrokes, not the automation process. */
export interface Keyboard {
  window: number;
  thread: number;
  focused(): boolean;
  current(): number;
  english(): number | undefined;
  select(layout: number): boolean;
  usesIme(layout: number): boolean;
  open(): boolean | undefined;
  setOpen(open: boolean): boolean;
  conversion(): number | undefined;
  setConversion(mode: number): boolean;
}

type Layout = { layout: number; open?: boolean; conversion?: number };
type Held = { keyboard: Keyboard; active: Layout; original?: Layout };

function matches(keyboard: Keyboard, state: Layout) {
  return keyboard.current() === state.layout && (state.open === undefined || keyboard.open() === state.open) &&
    (state.conversion === undefined || keyboard.conversion() === state.conversion);
}

function restore(keyboard: Keyboard, original: Layout, active: Layout) {
  if (active.layout !== original.layout && (!keyboard.select(original.layout) || keyboard.current() !== original.layout)) return false;
  if (original.open !== undefined && keyboard.open() !== original.open && !keyboard.setOpen(original.open)) return false;
  // Switching back to an open IME can still leave it in alphanumeric mode.
  const mode = original.conversion;
  if (mode !== undefined && keyboard.conversion() !== mode && !keyboard.setConversion(mode)) return false;
  return matches(keyboard, original);
}

export class InputLanguage {
  private held?: Held;

  constructor(private readonly trace?: Trace) {}

  english(keyboard: Keyboard) {
    const held = this.held;
    if (held && held.keyboard.window === keyboard.window && held.keyboard.thread === keyboard.thread) {
      held.keyboard = keyboard;
      return held.active.layout;
    }
    this.restore();
    const layout = keyboard.current();
    if (!layout) throw new InputLanguageError('無法確認本機輸入法，已停止輸入。請先切到 ENG。');
    if (!keyboard.usesIme(layout)) {
      this.held = { keyboard, active: { layout } };
      return layout;
    }
    const original = { layout, open: keyboard.open(), conversion: keyboard.conversion() };
    const english = keyboard.english();
    // Without a separate English layout, require an observable open-to-closed
    // transition. An unsupported IME control can also return zero.
    const active = english ? { layout: english } : { layout, open: false };
    if (!keyboard.focused() || !matches(keyboard, original)) {
      throw new InputLanguageError('本機鍵盤焦點或輸入法已變更，已停止輸入。');
    }
    const sent = english ? keyboard.select(english) : original.open && keyboard.setOpen(false);
    if (!sent || !matches(keyboard, active)) {
      this.trace?.('language', { state: 'blocked' });
      throw new InputLanguageError('無法將本機輸入法切到 ENG，已停止輸入。請在本機切換為英文鍵盤後再試。');
    }
    this.held = { keyboard, original, active };
    this.trace?.('language', { state: english ? 'switched' : 'ime closed' });
    return active.layout;
  }

  check() {
    const held = this.held;
    if (held && (!held.keyboard.focused() || !matches(held.keyboard, held.active))) {
      throw new InputLanguageError('本機鍵盤焦點或輸入法已變更，已停止。請檢查尚未送出的文字。');
    }
  }

  restore() {
    const held = this.held;
    this.held = undefined;
    if (!held?.original) return;
    const { keyboard, original, active } = held;
    if (!matches(keyboard, active)) {
      this.trace?.('language', { state: 'changed' });
      return;
    }
    const restored = restore(keyboard, original, active);
    this.trace?.('language', { state: restored ? 'restored' : 'restore failed' });
    if (!restored) process.emitWarning('SkyPilot could not restore the previous keyboard input method.');
  }
}
