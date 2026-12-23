import { setTimeout as delay } from 'node:timers/promises';
import { withFocus, type Assistance } from './assist.js';
import { lineReader } from './ocr.js';
import { nativeConsole, type Query, type TerminalResult } from './terminal.js';
import { changedCells, type Frame } from './view.js';
import { Changed, NeedsDesktop, Unsent } from './world.js';

type Watch = {
  pid: number; window: number; app: string; seen: Frame; controls?: Assistance;
  capture: () => Promise<Frame>;
  focus: (active: boolean) => void; bound: () => Promise<string>;
  change: (ms: number) => Promise<boolean>;
};

// Ignore OCR word spacing in the *prompt* only. Never fold case, whitespace,
// punctuation, lookalike digits or missing characters in the actual command.
function matches(line: string, prompt: string, command: string) {
  if (command && !line.endsWith(command)) return false;
  const prefix = line.slice(0, line.length - command.length);
  return prefix.replace(/ /g, '') === prompt.replace(/ /g, '');
}

/** Infer only a complete, idle shell line. Never treat a login prompt, a lone
 * punctuation mark, or text after an existing delimiter as permission to type. */
function idlePrompt(value: string) {
  return value.length <= 180 && /^[^$#>%\p{C}]+[$#>%]$/u.test(value) && /[\p{L}\p{N}]/u.test(value);
}

// A directory change need not end the session. Host and shell identity still
// have to match; the window itself is pinned separately.
function shellIdentity(prompt: string) {
  return /^(PS )?[a-z]:[\\/].*>$/i.test(prompt) ? (prompt.startsWith('PS ') ? 'PS' : 'cmd') :
    /^([^\s:@]+@[^\s:]+):.*[$#]$/.exec(prompt)?.[1];
}

/** Read only the last visible line of one native terminal. No command is
 * generated to test readiness. A custom prompt or multiple panes need review. */
export async function visiblePrompt(window: number, signal: AbortSignal) {
  const reader = lineReader(signal);
  if (!reader) return false;
  try {
    const [first] = await reader.read({window});
    if (!first || !idlePrompt(first) || !shellIdentity(first)) return false;
    const [second] = await reader.read({window});
    return second === first;
  } finally { reader.close(); }
}

function difference(before: Frame, after: Frame) {
  if (!before.grid.columns || before.width !== after.width || before.height !== after.height) {
    throw new NeedsDesktop('The terminal changed size. Inspect it before continuing.');
  }
  return changedCells(before.grid, after.grid, undefined, 4);
}

/** Input and Return are separate irreversible boundaries. The only retries below
 * are observations. No fallback from a missing echo to a second input method. */
export async function queryTerminal(watch: Watch, query: Query, signal: AbortSignal, submitted: () => void): Promise<TerminalResult> {
  const { window, pid, capture, change } = watch;
  if (query.area) {
    const [left, top, right, bottom] = query.area;
    if (right - left < 160 || bottom - top < 64 || right > watch.seen.width || bottom > watch.seen.height) {
      throw new Unsent('The terminal pane is outside the current view. No keys were sent.');
    }
  }
  const reader = lineReader(signal);
  if (!reader) throw new Unsent('Terminal readback is unavailable.');
  const source: TerminalResult['source'] = nativeConsole(watch.app) ? 'uia' : 'ocr';
  let prompt = query.prompt;
  const read = async (frame: Frame, command: string, focused = false) => {
    const lines = await reader.read(source === 'uia' ? { window, focused } : { image: frame.data, area: query.area });
    if (!prompt && !command) prompt = lines.find(idlePrompt);
    const expected = prompt;
    if (!expected || !idlePrompt(expected)) return false;
    if (lines.some(line => matches(line, expected, command))) return true;
    if (entered && !command) {
      const identity = shellIdentity(expected);
      const moved = identity && lines.find(s => idlePrompt(s) && shellIdentity(s) === identity);
      if (moved) { prompt = moved; return true; }
    }
    return false;
  };
  let typed = false, entered = false;
  try {
    // Warm the reader and reject a wrong session without taking the keyboard.
    const first = await capture();
    if (difference(watch.seen, first) > first.grid.light.length * 0.05) throw new Unsent('The terminal view changed. Check the connected session.');
    // A draft, multiple panes or a host mismatch must never fall through to
    // OCR: it may miss the draft or pick a different pane. Only reread, not type.
    let idle = await read(first, '');
    if (!idle && source === 'uia') {
      for (const ms of [150, 350, 650]) {
        await delay(ms, undefined, { signal });
        if (await read(first, '')) { idle = true; break; }
      }
    }
    if (!idle) throw new Unsent('Could not verify an empty terminal prompt.');
    const echo = await withFocus(pid, window, signal, watch.controls, async (hand, check) => {
      watch.focus(true);
      const before = await capture();
      if (difference(first, before) > before.grid.light.length * 0.05 || !await read(before, '', true)) {
        throw new Unsent('The terminal changed or its input pane did not receive focus. No command was typed.');
      }
      await watch.bound();
      check();
      hand.checkKeyboard();
      typed = true;
      // Native consoles accept Unicode directly even under an active CJK IME.
      // Browser RDP and desktop clients need keydown/scan codes instead.
      await hand.type(query.terminal, signal, source === 'ocr');
      let draft: Frame | undefined;
      for (const ms of [80, 180, 320, 550, 850]) {
        await change(ms);
        check();
        const candidate = await capture();
        if (difference(before, candidate) < 2 || (draft && difference(draft, candidate) < 2)) continue;
        draft = candidate;
        if (!await read(candidate, query.terminal, true)) continue;
        await watch.bound();
        const latest = await capture();
        const delta = difference(candidate, latest);
        if (delta > 6 || ((source === 'uia' || delta) && !await read(latest, query.terminal, true))) continue;
        check();
        hand.checkKeyboard();
        entered = true;
        submitted();
        await hand.key({ key: 'enter', hold: [] }, signal);
        return latest;
      }
      throw new NeedsDesktop('Command echo did not match. Enter was not pressed. Inspect the draft in the terminal.');
    });
    watch.focus(false);
    // The user gets their foreground back before waiting for the remote server.
    const start = performance.now();
    let last = echo;
    let checked: Frame | undefined;
    let ready = false;
    while (performance.now() - start < 5500) {
      await change(checked ? 450 : 200);
      const now = await capture();
      const delta = difference(last, now);
      last = now;
      if (difference(echo, now) < 3 || (checked && difference(checked, now) < 2)) continue;
      if (delta > 6) { await delay(110, undefined, { signal }); continue; }
      checked = now;
      if (await read(now, '')) {
        const final = await capture();
        if (difference(now, final) <= 6) { ready = true; break; }
        last = final;
      }
    }
    return { ready, source, waitMs: Math.round(performance.now() - start) };
  } catch (error) {
    signal.throwIfAborted();
    if (entered) throw new NeedsDesktop('The command may have run. Check the terminal output. No retry was attempted.');
    if (!typed) throw new Unsent(error instanceof NeedsDesktop || error instanceof Changed ? error.message : 'Terminal readback is unavailable.');
    if (error instanceof Changed) throw new NeedsDesktop(error.message + ' Check the draft. Enter was not pressed.');
    throw new NeedsDesktop('Could not verify the command echo. Enter was not pressed. Check the draft before continuing.');
  } finally { reader.close(); }
}
