import { setTimeout as delay } from 'node:timers/promises';
import { withFocus, type Assistance } from './assist.js';
import { lineReader } from './ocr.js';
import { nativeConsole, type Query, type TerminalResult } from './terminal.js';
import { changedCells, type Frame } from './view.js';
import { Changed, NeedsDesktop } from './world.js';

type Watch = {
  pid: number; window: number; app: string; seen: Frame; controls?: Assistance;
  capture: () => Promise<Frame>;
  focus: (active: boolean) => void; bound: () => Promise<string>;
  prompt?: string; bindPrompt: (prompt: string) => void;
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
      throw new NeedsDesktop('The terminal pane is outside the current view. No keys were sent.');
    }
  }
  const reader = lineReader(signal);
  if (!reader) throw new NeedsDesktop('Windows terminal verification is not available.');
  let source: TerminalResult['source'] = nativeConsole(watch.app) ? 'uia' : 'ocr';
  let prompt = watch.prompt ?? query.prompt;
  const read = async (frame: Frame, command: string) => {
    const lines = await reader.read(source === 'uia' ? { window } : { image: frame.data, area: query.area });
    if (!prompt && !command) prompt = lines.find(idlePrompt);
    const expected = prompt;
    if (!expected || !idlePrompt(expected)) return false;
    if (lines.some(line => matches(line, expected, command))) return true;
    if (entered && !command) {
      const identity = shellIdentity(expected);
      const moved = identity && lines.find(s => idlePrompt(s) && shellIdentity(s) === identity);
      if (moved) { prompt = moved; watch.bindPrompt(moved); return true; }
    }
    return false;
  };
  let typed = false, entered = false;
  try {
    // Warm the reader and reject a wrong session without taking the keyboard.
    const first = await capture();
    if (difference(watch.seen, first) > first.grid.light.length * 0.05) throw new NeedsDesktop('The terminal view changed. Check the connected session.');
    if (!await read(first, '')) {
      if (source === 'ocr') throw new NeedsDesktop('Could not verify an empty prompt. Focus the intended terminal and leave its last line clear.');
      source = 'ocr';
      if (!await read(first, '')) throw new NeedsDesktop('No matching empty terminal prompt. No keys were sent.');
    }
    if (!prompt || (query.prompt && !matches(prompt,query.prompt,''))) throw new NeedsDesktop('No matching prompt. No keys were sent.');
    const effect = (await reader.read({ syntax: query.terminal }))[0];
    if (effect === 'delete') throw new NeedsDesktop('The command contains a deletion. No keys were sent.');
    if (effect !== 'ok') throw new NeedsDesktop('Could not check the terminal input. No keys were sent.');
    watch.bindPrompt(prompt);
    const echo = await withFocus(pid, window, signal, watch.controls, async (hand, check) => {
      watch.focus(true);
      const before = await capture();
      if (difference(first, before) > before.grid.light.length * 0.05 || !await read(before, '')) {
        throw new NeedsDesktop('The terminal changed while acquiring focus. No command was typed.');
      }
      await watch.bound();
      check();
      typed = true;
      // Native consoles accept Unicode directly even under an active CJK IME.
      // Browser RDP and desktop clients need keydown/scan codes instead.
      await hand.terminalLine(query.terminal, signal, nativeConsole(watch.app));
      let draft: Frame | undefined;
      for (const ms of [80, 180, 320, 550, 850]) {
        await change(ms);
        check();
        const candidate = await capture();
        if (difference(before, candidate) < 2 || (draft && difference(draft, candidate) < 2)) continue;
        draft = candidate;
        if (!await read(candidate, query.terminal)) continue;
        await watch.bound();
        const latest = await capture();
        const delta = difference(candidate, latest);
        if (delta > 6 || (delta && !await read(latest, query.terminal))) continue;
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
    if (error instanceof NeedsDesktop && !typed) throw error;
    if (error instanceof Changed) throw new NeedsDesktop(error.message + (typed ? ' Check the draft. Enter was not pressed.' : ' No command was typed.'));
    if (typed) throw new NeedsDesktop('Could not verify the command echo. Enter was not pressed. Check the draft before continuing.');
    throw new NeedsDesktop('The terminal could not be verified or lost focus. No command was submitted.');
  } finally { reader.close(); }
}
