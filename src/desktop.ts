import { setTimeout as delay } from 'node:timers/promises';
import { AgentError, StepError, type Input, type Point, type Rect, type WindowMatch } from './contract.js';
import type { Hand } from './hand.js';
import { channel } from './input.js';
import type { Apps } from './targets.js';
import { targetMoved, type Frame, type Grid } from './view.js';
import { Changed, Taken, type Surface, type WindowTarget, type World } from './world.js';

export type Screen = { name: string; area: Rect; workArea?: Rect; displayId?: number; primary?: boolean };

export function requestedScreen(goal: string, screens: readonly Screen[]) {
  const number = /(?:螢幕|屏幕|顯示器|显示器|screen|monitor|display)\s*#?(\d+)(?!\d)/iu.exec(goal)?.[1];
  if (number) return screens.find(s => s.name === `screen${number}`);
  if (/主(?:螢幕|屏幕|顯示器|显示器)|primary (?:screen|display|monitor)/iu.test(goal)) return screens.find(s => s.primary);
  if (screens.length === 2 && /副(?:螢幕|屏幕|顯示器|显示器)|第二(?:個|台)?(?:螢幕|屏幕)|(?:second|secondary) (?:screen|display|monitor)/iu.test(goal)) {
    return screens.find(s => s.primary === false);
  }
}

/** The centre can fall into a gap between staggered displays. Keep the first on a tie. */
export function screenFor(screens: readonly Screen[], rect?: Rect) {
  if (!rect) return;
  let best: Screen | undefined;
  let most = 0;
  for (const screen of screens) {
    const s = screen.area;
    const width = Math.min(s.x + s.width, rect.x + rect.width) - Math.max(s.x, rect.x);
    const height = Math.min(s.y + s.height, rect.y + rect.height) - Math.max(s.y, rect.y);
    if (width > 0 && height > 0 && width * height > most) {
      best = screen;
      most = width * height;
    }
  }
  return best;
}

/** Live images of whole screens. SkyPilot's own windows never appear in them. */
export interface Eye {
  /** The screen the user is working on comes first. */
  screens(): [Screen, ...Screen[]];
  shoot(screen: Screen, settle: boolean, signal: AbortSignal): Promise<Frame>;
  grid(screen: Screen): Promise<Grid>;
  lossless?(screen: Screen): Promise<string | undefined>;
}

/** What the operating system knows about windows. */
export interface Shell {
  reachable(): boolean;
  windowAt(at: Point): number;
  foreground(): number;
  identify?(window: number): WindowTarget | undefined;
  owned?(window: number, parent: number, pid: number): boolean;
  refusesInput(window: number): boolean;
  area(window: number): Rect | undefined;
  raise(window: number): boolean;
  /** Opens an address or file with its default app. */
  external(target: string): Promise<void>;
  /** Keeps SkyPilot's own windows out of the way of the pointer and keyboard. */
  shield<T>(work: () => Promise<T>): Promise<T>;
}

export type Body = { eye: Eye; hand: Hand; shell: Shell; apps: Apps };

class ScreenView implements Surface {
  private seen?: Frame;
  private front = 0;

  constructor(private readonly body: Body, private readonly screen: Screen, private readonly world: DesktopWorld) {}

  get target() { return this.world.target; }
  get primaryDisplay() { return this.screen.primary; }

  async observe(signal: AbortSignal, settle = false) {
    if (!this.body.shell.reachable()) throw new AgentError('The screen is locked or shows an administrator prompt. Unlock it, then ask again.');
    this.seen = await this.body.eye.shoot(this.screen, settle, signal);
    this.front = this.body.shell.foreground();
    return this.seen;
  }

  peek() {
    return this.body.eye.grid(this.screen);
  }

  async native(frame: Frame, signal: AbortSignal) {
    const valid = () => this.seen === frame && this.body.shell.reachable() && this.body.shell.foreground() === this.front;
    if (!valid()) return;
    const image = await this.body.eye.lossless?.(this.screen);
    signal.throwIfAborted();
    if (valid()) return image;
  }

  async perform(step: Input, signal: AbortSignal) {
    const { seen, screen: { area }, body: { eye, hand, shell } } = this;
    if (!seen) throw new Changed('No view yet.');
    if (!shell.reachable()) throw new AgentError('The screen was locked or shows an administrator prompt.');
    await hand.yield(signal, { channel: channel(step), window: this.front });
    // Moving the mouse changes nothing. Keys must not end up in a window the user switched to.
    if (hand.touched && shell.foreground() !== this.front) throw new Taken('Focus switched to another window before input.', 'focus lost', 'not sent');
    const place = ([x, y]: Point): Point => [
      Math.min(area.x + area.width - 1, Math.round(area.x + (x + 0.5) * area.width / seen.width - 0.5)),
      Math.min(area.y + area.height - 1, Math.round(area.y + (y + 0.5) * area.height / seen.height - 0.5)),
    ];
    const target = step.kind === 'drag' ? step.path[0] : 'at' in step ? step.at : undefined;
    // Also tells the eye what the screen looked like before this step.
    const now = await eye.grid(this.screen);
    if (target && targetMoved(seen.grid, now, target)) throw new Changed('The screen changed at the target.', 'target pixels changed');
    await shell.shield(async () => {
      const front = shell.foreground();
      if (this.world.follow(this.screen.name) !== this.screen.name) throw new Changed('The target moved to another screen. Inspect its new position.');
      if (!target && !this.world.hasKeyboard(this.screen, front)) throw new Taken('The target no longer has keyboard focus.', 'focus lost', 'not sent');
      if (front !== this.front) throw new Taken('Focus switched to another window before input.', 'focus lost', 'not sent');
      if (hand.interrupted) throw new Taken('The user took over before input.', 'user input', 'not sent');
      const aim = target ? shell.windowAt(place(target)) : front;
      if (aim !== front && shell.refusesInput(front)) shell.raise(aim);
      if (shell.refusesInput(aim)) {
        throw new StepError('That window runs as administrator, so Windows blocks input to it. Tell the user if there is no other way.');
      }
      await dispatch(hand, step, place, signal);
    });
    const after = shell.foreground();
    if (after !== this.front && !hand.touched && (!target || after === shell.windowAt(place(target)))) this.world.track(after);
    this.front = after;
  }
}

export async function dispatch(hand: Hand, step: Input, place: (at: Point) => Point, signal: AbortSignal, physical = false,
  guard?: (point: Point) => void) {
  const before = hand.inputs;
  try {
    await gesture(hand, step, place, signal, physical, guard);
  } catch (error) {
    if (error instanceof Changed) error.delivery = hand.inputs === before ? 'not sent' : 'possibly partial';
    throw error;
  }
}

async function gesture(hand: Hand, step: Input, place: (at: Point) => Point, signal: AbortSignal, physical: boolean,
  guard?: (point: Point) => void) {
  switch (step.kind) {
    case 'click': return await hand.click(place(step.at), signal, { hold: step.hold, check: guard });
    case 'double_click': return await hand.click(place(step.at), signal, { hold: step.hold, count: 2, check: guard });
    case 'right_click': return await hand.click(place(step.at), signal, { hold: step.hold, button: 'right', check: guard });
    case 'hover': return await hand.hover(place(step.at), signal, step.hold);
    case 'scroll': return await hand.scroll(place(step.at), step.direction, step.amount, signal);
    case 'key': {
      if (!step.following) return hand.key(step.chord, signal);
      const start = performance.now();
      const front = hand.focus();
      for (const chord of [step.chord, ...step.following]) {
        signal.throwIfAborted();
        if (hand.focus() !== front) throw new Changed('Focus lease ended. The foreground window changed.', 'focus lost');
        if (performance.now() - start > 2400) throw new Changed('Focus lease expired. Inspect the selection before continuing.', 'lease expired');
        if (hand.interrupted) throw new Changed('Keyboard activity interrupted the sequence.', 'user input');
        await hand.key(chord, signal);
      }
      return;
    }
    case 'type':
      if (step.at) await hand.click(place(step.at), signal, { check: guard });
      return await hand.type(step.text, signal, physical);
    case 'drag': {
      const [first, ...rest] = step.path;
      return await hand.drag([place(first), ...rest.map(place)], signal, step.hold, guard);
    }
  }
}

const isAddress = (target: string) => /^(https?|mailto|ms-settings):/i.test(target);
const isFile = (target: string) => /^([a-z]:[\\/]|\\\\)/i.test(target);

/** Everything the user can see, operated with the real pointer and keyboard. */
export class DesktopWorld implements World {
  readonly kind = 'desktop';
  get destination() { return this.body.apps.destination; }
  readonly views: ReadonlyMap<string, Surface>;
  private readonly screens: Screen[];

  private anchor?: WindowTarget;
  target?: WindowTarget;

  constructor(private readonly body: Body, private readonly goal: string, initial?: WindowTarget) {
    const screens = body.eye.screens();
    const requested = requestedScreen(goal, screens);
    this.screens = requested ? [requested, ...screens.filter(s => s !== requested)] : screens;
    this.views = new Map(this.screens.map(screen => [screen.name, new ScreenView(body, screen, this)]));
    if (initial && (!requested || screenFor(screens, body.shell.area(initial.window_id)) === requested)) this.target = this.anchor = initial;
    else if (!requested) this.track(body.shell.foreground());
  }

  hasKeyboard(screen: Screen, front: number) {
    if (this.screens.length === 1) return true;
    if (this.target) return this.target.window_id === front;
    return screenFor(this.screens, this.body.shell.area(front)) === screen;
  }

  track(window: number) {
    if (this.screens.length < 2) return;
    if (this.anchor && this.body.shell.owned?.(window, this.anchor.window_id, this.anchor.pid)) return;
    this.target = this.anchor = this.body.shell.identify?.(window);
  }

  async select() {
    this.target = this.anchor = undefined;
  }

  follow(alias: string) {
    const { shell } = this.body;
    const anchor = this.anchor;
    if (!anchor) return alias;
    if (shell.identify?.(anchor.window_id)?.pid !== anchor.pid) {
      throw new AgentError('The tracked window closed. No other window was substituted.');
    }
    const front = shell.foreground();
    this.target = front !== anchor.window_id && shell.owned?.(front, anchor.window_id, anchor.pid)
      ? { pid: anchor.pid, window_id: front, app_name: anchor.app_name } : anchor;
    const screen = screenFor(this.screens, shell.area(this.target.window_id));
    if (!screen) throw new AgentError('The tracked window is minimized or outside the connected displays.');
    return screen.name;
  }

  async open(app: string, fresh: boolean, signal: AbortSignal, match: WindowMatch = {}) {
    const { shell, apps, hand } = this.body;
    const before = shell.foreground();
    await hand.yield(signal, { channel: 'pointer' });
    if (shell.foreground() !== before) throw new Taken('The foreground window changed before opening the app.', 'focus lost', 'not sent');
    if (isAddress(app) || isFile(app)) {
      if (match.existing || match.title || match.elevated !== undefined) throw new StepError('Use a program name to find an existing window.');
      await shell.external(app);
      for (let i = 0; i < 15 && shell.foreground() === before; i++) await delay(100, undefined, { signal });
    } else {
      const window = await apps.show(app, { ...match, goal: this.goal, fresh, launch: true }, signal);
      if (!shell.raise(window.window_id)) await apps.driver.call('bring_to_front', { pid: window.pid, window_id: window.window_id }, signal);
      hand.own();
      // A new window can take a moment to receive its final place.
      for (let i = 0; i < 20 && shell.foreground() !== window.window_id; i++) await delay(50, undefined, { signal });
      if (shell.foreground() !== window.window_id) throw new StepError('The requested window did not come to the front. Check the current screen.');
    }
    this.track(shell.foreground());
    return (screenFor(this.screens, shell.area(shell.foreground())) ?? this.screens[0])?.name ?? '';
  }

  async close() {}
}
