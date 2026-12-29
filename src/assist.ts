import { AddressBlocked, type AddressBar } from './address.js';
import { lineReader } from './ocr.js';
import type { Input, Point } from './contract.js';
import { dispatch, type Shell } from './desktop.js';
import { Hand } from './hand.js';
import { channel } from './input.js';
import { Lease, type Desk } from './lease.js';
import type { Trace } from './trace.js';
import { belongsTo, captureRect, desktopReachable, device, foreground, identify, nonActivating, ownedBy, raise, refusesInput, standaloneWindow, windowAt, windowVisible } from './win32.js';
import { sameView, targetMoved, type Frame } from './view.js';
import { Changed, NeedsDesktop, Taken } from './world.js';

export type Assistance = { hand: Hand; lease: Lease; shield: Shell['shield'] };
export const desk: Desk = { foreground, raise: window => !refusesInput(window) && raise(window), pid: window => identify(window)?.pid, visible: windowVisible };

// The CLI, like the desktop host, must recognize its own last input between
// consecutive gestures. Never share this history with another task.
export function standalone(trace?: Trace): Assistance {
  const hand = new Hand(device, undefined, trace);
  return { hand, lease: new Lease(hand, desk), shield: work => work() };
}

/** One step in the task's foreground hold. Never reinterpret window pixels as desktop pixels. */
export async function borrow(pid: number, window: number, signal: AbortSignal, read: () => Promise<Frame>,
  controls: Assistance, step?: Input, seen?: Frame, physical = false, owner = window, address?: AddressBar, acquired?: (first: boolean) => void) {
  // Non-activating menus and unactivated owned bubbles keep keyboard focus on
  // their owner. Their screenshot and hit-test coordinates still belong to the popup.
  const focus = owner !== window && (nonActivating(window) ||
    (ownedBy(window, owner, pid) && standaloneWindow(owner, pid) && foreground() === owner)) ? owner : window;
  return withFocus(pid, focus, signal, controls, async (hand, check, first) => {
    acquired?.(first);
    const frame = await read();
    if (!step) return frame;
    if (owner !== window && !ownedBy(window, owner, pid)) throw new Changed('The popup closed or changed owners.', 'window changed');
    const target = step.kind === 'drag' ? step.path[0] : 'at' in step ? step.at : undefined;
    const entry = seen && address?.entry(step, seen);
    if (!seen || (!entry && target && !frame.grid.columns)) throw new Changed('No comparable target image. No input sent.', 'view unavailable');
    if (!sameView(seen, frame)) throw new Changed('The target window or its dimensions changed.', 'window changed');
    if (!entry && target && targetMoved(seen.grid, frame.grid, target, step)) {
      throw new Changed('Pixels near the target changed since the last observation. No input sent. Inspect the new image.', 'target pixels changed');
    }
    check();
    const area = captureRect(window);
    const place = ([x, y]: Point): Point => {
      if (!area || Math.abs(area.width / frame.width - area.height / frame.height) > 0.02) {
        throw new Changed('The visible window no longer matches the image.', 'window moved');
      }
      const point: Point = [area.x + Math.floor((x + 0.5) * area.width / frame.width),
        area.y + Math.floor((y + 0.5) * area.height / frame.height)];
      if (windowAt(point) !== window) throw new Changed('Another window covers the target.', 'target covered');
      return point;
    };
    const guard = (point: Point) => {
      const current = captureRect(window);
      if (!area || !current || area.x !== current.x || area.y !== current.y ||
          area.width !== current.width || area.height !== current.height) {
        throw new Changed('The window moved or resized. Inspect any partial input.', 'window moved');
      }
      if (windowAt(point) !== window) throw new Changed('Another window covers the input path. Check for partial input.', 'target covered');
    };
    if (entry && address) {
      const at = entry.at && place(entry.at);
      const reader = lineReader(signal);
      if (!reader) throw new AddressBlocked('Address bar verification unavailable.');
      try {
        await address.write(entry, hand, check, signal, async () => (await reader.read({ window, pid, at }))[0]);
      } finally { reader.close(); }
      return;
    }
    await dispatch(hand, step, place, signal, physical, guard);
    address?.sent(step, seen);
  }, !!step && channel(step) === 'pointer');
}

/** Runs with the window in front and stops as soon as the user or another window interferes. */
export async function withFocus<T>(pid: number, window: number, signal: AbortSignal, { hand, lease, shield }: Assistance,
  work: (hand: Hand, check: () => void, first: boolean) => Promise<T>, pointer = false): Promise<T> {
  const valid = () => desktopReachable() && belongsTo(window, pid) && !refusesInput(window);
  if (!valid()) throw new NeedsDesktop('Windows cannot give input to this window.');
  const first = await lease.take(window, pid, pointer ? 'pointer' : 'keyboard', signal);
  const check = () => {
    signal.throwIfAborted();
    if (!valid()) throw new Taken('The target is no longer available.', 'window changed', 'not sent');
    if (foreground() !== window) throw new Taken('The target lost focus before input.', 'focus lost', 'not sent');
    if (pointer ? hand.touched : hand.interrupted) throw new Taken('The user took over before input.', 'user input', 'not sent');
  };
  return lease.use(signal, async () => {
    check();
    return shield(() => hand.scoped(window, () => work(hand, check, first)));
  });
}
