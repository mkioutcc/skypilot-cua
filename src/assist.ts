import { setTimeout as delay } from 'node:timers/promises';
import type { Input, Point } from './contract.js';
import { dispatch, type Shell } from './desktop.js';
import { Hand } from './hand.js';
import { belongsTo, captureRect, desktopReachable, device, foreground, raise, refusesInput, windowAt, windowExists } from './win32.js';
import { targetMoved, type Frame } from './view.js';
import { Changed, NeedsDesktop } from './world.js';

export type Assistance = { hand: Hand; shield: Shell['shield'] };

/** Borrow focus for one step only. Never reinterpret window pixels as desktop pixels. */
export async function borrow(pid: number, window: number, signal: AbortSignal, read: () => Promise<Frame>,
  controls?: Assistance, step?: Input, seen?: Frame) {
  return withFocus(pid, window, signal, controls, async (hand, check) => {
    const frame = await read();
    if (!step) return frame;
    const target = step.kind === 'drag' ? step.path[0] : 'at' in step ? step.at : undefined;
    if (!seen || seen.width !== frame.width || seen.height !== frame.height ||
      (target && (!frame.grid.columns || targetMoved(seen.grid, frame.grid, target)))) {
      throw new Changed('The target changed while coming to the front.');
    }
    check();
    const area = captureRect(window);
    const place = ([x, y]: Point): Point => {
      if (!area || Math.abs(area.width / frame.width - area.height / frame.height) > 0.02) {
        throw new Changed('The visible window no longer matches the image.');
      }
      const point: Point = [area.x + Math.floor((x + 0.5) * area.width / frame.width),
        area.y + Math.floor((y + 0.5) * area.height / frame.height)];
      if (windowAt(point) !== window) throw new Changed('Another window covers the target.');
      return point;
    };
    await dispatch(hand, step, place, signal);
  }, !!step && step.kind !== 'key' && step.kind !== 'hover');
}

/** A keyboard transaction must keep one focus lease through its read-only checks. */
export async function withFocus<T>(pid: number, window: number, signal: AbortSignal, controls: Assistance | undefined,
  work: (hand: Hand, check: () => void) => Promise<T>, pointer = false): Promise<T> {
  const hand = controls?.hand ?? new Hand(device);
  const valid = () => desktopReachable() && belongsTo(window, pid) && !refusesInput(window);
  if (!valid()) throw new NeedsDesktop('Windows cannot give input to this window.');
  const previous = foreground();
  await hand.yield(signal);
  signal.throwIfAborted();
  if (foreground() !== previous || !valid()) throw new Changed('Focus changed before switching to the target.');
  if (previous !== window && !raise(window)) throw new NeedsDesktop('Windows refused to activate the requested window.');
  const cursor = device.cursor();
  hand.own();
  try {
    await delay(90, undefined, { signal });
    if (hand.touched) await hand.yield(signal);
    signal.throwIfAborted();
    if (foreground() !== window || !valid()) throw new Changed('The user switched windows before input.');
    const check = () => {
      signal.throwIfAborted();
      if (!valid() || foreground() !== window || hand.touched) throw new Changed('The user took over before input.');
    };
    const run = () => hand.scoped(window, () => work(hand, check));
    return await (controls ? controls.shield(run) : run());
  } finally {
    if (foreground() === window && !hand.touched && desktopReachable()) {
      if (pointer) hand.returnPointer(cursor);
      if (previous && previous !== window && windowExists(previous) && !refusesInput(previous)) raise(previous);
    }
  }
}
