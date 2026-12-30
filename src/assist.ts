import { AddressBlocked, type AddressBar } from './address.js';
import { lineReader } from './ocr.js';
import type { Input, Point, Rect } from './contract.js';
import { dispatch, type Shell } from './desktop.js';
import { Hand } from './hand.js';
import { channel } from './input.js';
import { Lease, type Desk } from './lease.js';
import type { Trace } from './trace.js';
import { belongsTo, captureRect, desktopReachable, device, foreground, identify, nonActivating, ownedBy, raise, refusesInput, standaloneWindow, windowAt, windowVisible } from './win32.js';
import { pathCells, sameView, targetMoved, type Frame, type Grid } from './view.js';
import { Changed, NeedsDesktop, Taken } from './world.js';

export type Assistance = { hand: Hand; lease: Lease; shield: Shell['shield'] };
export const desk: Desk = { foreground, raise: window => !refusesInput(window) && raise(window), pid: window => identify(window)?.pid, visible: windowVisible };

// Physical bounds, post-focus base grid, and accumulated ink of this frame's strokes, valid only within its focus lease.
const drawingState = new WeakMap<Frame, { bounds: Rect; base: Grid; ink: Set<number> }>();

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
    const drawing = step?.kind === 'drag' && !!step.stroke && owner === window && seen?.window === window;
    const saved = drawing && !first && seen ? drawingState.get(seen) : undefined;
    const fastContinue = step?.kind === 'drag' && step.followsDrag ? saved : undefined;
    if (saved && !standaloneWindow(window, pid)) throw new Changed('A dialog opened between strokes.', 'window changed');
    // The ink can overlap the next starting point. Recheck the real HWND,
    // bounds, focus and every hit-test below without capturing our own ink.
    const frame = fastContinue && seen ? seen : await read();
    if (!step) return frame;
    if (owner !== window && !ownedBy(window, owner, pid)) throw new Changed('The popup closed or changed owners.', 'window changed');
    const target = step.kind === 'drag' ? step.path[0] : 'at' in step ? step.at : undefined;
    const entry = seen && address?.entry(step, seen);
    if (!seen || (!entry && target && !frame.grid.columns)) throw new Changed('No comparable target image. No input sent.', 'view unavailable');
    if (!sameView(seen, frame)) throw new Changed('The target window or its dimensions changed.', 'window changed');
    if (!entry && target && targetMoved(seen.grid, frame.grid, target, step, saved)) {
      throw new Changed('Pixels near the target changed since the last observation. No input sent. Inspect the new image.', 'target pixels changed');
    }
    check();
    const area = captureRect(window);
    if (saved && (!area || area.x !== saved.bounds.x || area.y !== saved.bounds.y ||
        area.width !== saved.bounds.width || area.height !== saved.bounds.height)) {
      throw new Changed('The canvas window moved between strokes.', 'window moved');
    }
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
      if (drawing && !standaloneWindow(window, pid)) throw new Changed('A dialog opened over the canvas.', 'window changed');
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
    const paced = physical || (drawing && (!!seen.controls?.pageUrl || seen.controls?.items.some(c => c.addressBar)));
    await dispatch(hand, step, place, signal, paced, guard);
    if (drawing && area) {
      const ink = saved?.ink ?? new Set<number>();
      pathCells(seen.grid, step.path, 1, ink);
      drawingState.set(seen, { bounds: area, base: saved?.base ?? frame.grid, ink });
    }
    address?.sent(step, seen);
  }, { pointer: !!step && channel(step) === 'pointer', continuing: step?.kind === 'drag' && step.followsDrag });
}

/** Runs with the window in front and stops as soon as the user or another window interferes. */
export async function withFocus<T>(pid: number, window: number, signal: AbortSignal, { hand, lease, shield }: Assistance,
  work: (hand: Hand, check: () => void, first: boolean) => Promise<T>,
  { pointer = false, continuing = false } = {}): Promise<T> {
  const valid = () => desktopReachable() && belongsTo(window, pid) && !refusesInput(window);
  if (!valid()) throw new NeedsDesktop('Windows cannot give input to this window.');
  const first = await lease.take(window, pid, pointer ? 'pointer' : 'keyboard', signal, continuing);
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
