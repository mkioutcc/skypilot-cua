import type { Input } from './contract.js';

export type Channel = 'background' | 'keyboard' | 'pointer';
/** own: SkyPilot's bar, which may take the keyboard without a change of window. */
export type Access = {
  channel: Channel; window?: number; pid?: number; own?: (window: number) => boolean;
  language?: 'english' | 'check';
};

export function channel(step: Input): Channel {
  return step.kind === 'key' || (step.kind === 'type' && !step.at) ? 'keyboard' : 'pointer';
}

type Args = Record<string, unknown>;
const object = (value: unknown): value is Args => !!value && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const pointer = new Set(['click', 'double_click', 'right_click', 'drag', 'move_cursor', 'scroll']);
const keyboard = new Set(['press_key', 'hotkey', 'type_text', 'set_value']);
const page = new Set(['browser_click', 'browser_type', 'browser_pointer', 'browser_select', 'browser_navigate']);
const unknown: Access = { channel: 'pointer' };

export function nativeInput(name: string) {
  return pointer.has(name) || keyboard.has(name) || page.has(name) || name === 'invoke_menu';
}

export function batchName(step: unknown) {
  if (!object(step)) return;
  const names = Object.keys(step).filter(k => !['wait_for', 'expect', 'timeout_ms'].includes(k));
  if (!names.length) return null;
  return typeof step.tool === 'string' ? step.tool : names.length === 1 ? names[0] : undefined;
}

/** A raw coordinate is only grounded in the image that supplied it. Named
 * controls can still be batched. Read-only observations may follow a gesture. */
export function pixelSequence(tool: string, args: Args) {
  const pixel = (name: string, options: Args) => name === 'drag' ||
    (['click','double_click','right_click'].includes(name) && !options.element_token &&
      typeof options.x === 'number' && typeof options.y === 'number');
  if (tool !== 'run_steps' || !Array.isArray(args.steps)) return pixel(tool,args) ? 'single' : 'none';
  let inputs = 0, hasPixel = false;
  for (const step of args.steps) {
    const name = batchName(step);
    if (!name || !nativeInput(name) || !object(step)) continue;
    const options = step.tool ? step.args ?? step : step[name];
    inputs++;
    if (object(options) && pixel(name,options)) hasPixel = true;
  }
  return !hasPixel ? 'none' : inputs === 1 ? 'single' : 'mixed';
}

/** Change delivery only for a batch already bound to one exact window by access().
 * Per-step overrides take precedence over the run_steps default. */
export function foregroundArgs(tool: string, args: Args): Args {
  const result = { ...args, delivery_mode: 'foreground' };
  if (tool !== 'run_steps' || !Array.isArray(args.steps)) return result;
  const steps = args.steps.map(step => {
    const name = batchName(step);
    if (!name || !object(step)) return step;
    const key = step.tool ? 'args' : name;
    const nested = step[key];
    if (object(nested) && 'delivery_mode' in nested) return { ...step, [key]: { ...nested, delivery_mode: 'foreground' } };
    return 'delivery_mode' in step ? { ...step, delivery_mode: 'foreground' } : step;
  });
  return { ...result, steps };
}

/** A batch is only as isolated as its least isolated step. CUA accepts three step spellings. */
export function access(tool: string, args: Args): Access | undefined {
  if (tool === 'start_session' || tool === 'end_session' || tool === 'get_session') return;
  if (tool === 'run_steps') {
    const { steps, ...defaults } = args;
    if (!Array.isArray(steps) || !steps.length || args.foreground_fallback) return unknown;
    let batch: Access | undefined;
    for (const step of steps) {
      if (!object(step)) return unknown;
      const name = batchName(step);
      if (name === null) continue;
      if (!name || name === 'run_steps') return unknown;
      const options = step.tool ? step.args ?? step : step[name];
      if (!object(options)) return unknown;
      const merged = { ...defaults, ...options };
      if (options.app || options.window || options.target || (options.pid && options.pid !== defaults.pid)) {
        merged.window_id = options.window_id;
      }
      const next = access(name, merged);
      if (!next) continue;
      if (!batch) batch = { ...next };
      else {
        if (batch.window !== next.window || batch.pid !== next.pid) batch = { channel: batch.channel };
        if (next.channel === 'pointer' || batch.channel === 'background') batch.channel = next.channel;
        if (next.language && batch.language !== 'english') batch.language = next.language;
      }
    }
    return batch;
  }
  const target = object(args.target) ? args.target : args;
  const window = id(target.window_id);
  const pid = id(target.pid);
  if (target.kind === 'desktop' || args.scope === 'desktop' || args.foreground_fallback) return unknown;
  if (tool === 'bring_to_front') return { channel: 'pointer', window, pid };
  if (!pointer.has(tool) && !keyboard.has(tool) && !page.has(tool)) return unknown;
  if (args.delivery_mode === undefined || args.delivery_mode === 'background') return { channel: 'background', window, pid };
  const keys = keyboard.has(tool) && args.x === undefined && args.y === undefined;
  const use: Access = { channel: keys ? 'keyboard' : 'pointer', window, pid };
  if (tool === 'type_text' && !args.element_token && typeof args.text === 'string' && /^[\t\n\r -~]+$/.test(args.text)) {
    use.language = 'english';
  }
  if (tool === 'press_key' && typeof args.key === 'string' &&
      (!args.modifiers || Array.isArray(args.modifiers) && args.modifiers.every(key => key === 'shift'))) {
    if (/^[!-~]$/.test(args.key)) use.language = 'english';
    if (/^(enter|return|tab)$/i.test(args.key)) use.language = 'check';
  }
  return use;
}
