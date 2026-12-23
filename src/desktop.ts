import { setTimeout as delay } from 'node:timers/promises';
import { AgentError, StepError, type Input, type Point, type Rect, type WindowMatch } from './contract.js';
import type { Hand } from './hand.js';
import { channel } from './input.js';
import type { Apps } from './targets.js';
import { targetMoved, type Frame, type Grid } from './view.js';
import { Changed, Taken, type Surface, type World } from './world.js';

export type Screen = { name: string; area: Rect };

/** Live images of whole screens. SkyPilot's own windows never appear in them. */
export interface Eye {
  /** The screen the user is working on comes first. */
  screens(): [Screen, ...Screen[]];
  shoot(screen: Screen, settle: boolean, signal: AbortSignal): Promise<Frame>;
  grid(screen: Screen): Promise<Grid>;
}

/** What the operating system knows about windows. */
export interface Shell {
  reachable(): boolean;
  windowAt(at: Point): number;
  foreground(): number;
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

  constructor(private readonly body: Body, private readonly screen: Screen) {}

  async observe(signal: AbortSignal, settle = false) {
    if (!this.body.shell.reachable()) throw new AgentError('The screen is locked or shows an administrator prompt. Unlock it, then ask again.');
    this.seen = await this.body.eye.shoot(this.screen, settle, signal);
    this.front = this.body.shell.foreground();
    return this.seen;
  }

  peek() {
    return this.body.eye.grid(this.screen);
  }

  async perform(step: Input, signal: AbortSignal) {
    const { seen, screen: { area }, body: { eye, hand, shell } } = this;
    if (!seen) throw new Changed('No view yet.');
    if (!shell.reachable()) throw new AgentError('The screen was locked or shows an administrator prompt.');
    await hand.yield(signal, { channel: channel(step), window: this.front });
    // Moving the mouse changes nothing. Keys must not end up in a window the user switched to.
    if (hand.touched && shell.foreground() !== this.front) throw new Taken('The user switched to another window.');
    const place = ([x, y]: Point): Point => [
      Math.min(area.x + area.width - 1, Math.round(area.x + (x + 0.5) * area.width / seen.width - 0.5)),
      Math.min(area.y + area.height - 1, Math.round(area.y + (y + 0.5) * area.height / seen.height - 0.5)),
    ];
    const target = step.kind === 'drag' ? step.path[0] : 'at' in step ? step.at : undefined;
    // Also tells the eye what the screen looked like before this step.
    const now = await eye.grid(this.screen);
    if (target && targetMoved(seen.grid, now, target)) throw new Changed('The screen changed at the target.');
    await shell.shield(async () => {
      const front = shell.foreground();
      if (front !== this.front || hand.interrupted) throw new Taken('The user switched to another window or took over before input.');
      const aim = target ? shell.windowAt(place(target)) : front;
      if (aim !== front && shell.refusesInput(front)) shell.raise(aim);
      if (shell.refusesInput(aim)) {
        throw new StepError('That window runs as administrator, so Windows blocks input to it. Tell the user if there is no other way.');
      }
      await dispatch(hand, step, place, signal);
    });
    this.front = shell.foreground();
  }
}

export async function dispatch(hand: Hand, step: Input, place: (at: Point) => Point, signal: AbortSignal, physical = false,
  guard?: (point: Point) => void) {
  switch (step.kind) {
    case 'click': return await hand.click(place(step.at), signal, { hold: step.hold });
    case 'double_click': return await hand.click(place(step.at), signal, { hold: step.hold, count: 2 });
    case 'right_click': return await hand.click(place(step.at), signal, { hold: step.hold, button: 'right' });
    case 'hover': return await hand.hover(place(step.at), signal, step.hold);
    case 'scroll': return await hand.scroll(place(step.at), step.direction, step.amount, signal);
    case 'key': {
      if (!step.following) return hand.key(step.chord, signal);
      const start = performance.now();
      const front = hand.focus();
      for (const chord of [step.chord, ...step.following]) {
        signal.throwIfAborted();
        if (hand.focus() !== front || performance.now() - start > 2400 || hand.interrupted) {
          throw new Changed('Focus lease ended. Inspect the selection before continuing.');
        }
        await hand.key(chord, signal);
      }
      return;
    }
    case 'type':
      if (step.at) await hand.click(place(step.at), signal);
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
  readonly views: ReadonlyMap<string, Surface>;
  private readonly screens: Screen[];

  constructor(private readonly body: Body, private readonly goal: string) {
    this.screens = body.eye.screens();
    this.views = new Map(this.screens.map(screen => [screen.name, new ScreenView(body, screen)]));
  }

  private screenOf(window: number) {
    const area = this.body.shell.area(window);
    if (!area) return undefined;
    const x = area.x + area.width / 2;
    const y = area.y + area.height / 2;
    return this.screens.find(({ area: s }) => x >= s.x && x < s.x + s.width && y >= s.y && y < s.y + s.height);
  }

  async open(app: string, fresh: boolean, signal: AbortSignal, match: WindowMatch = {}) {
    const { shell, apps, hand } = this.body;
    const before = shell.foreground();
    await hand.yield(signal, { channel: 'pointer' });
    if (shell.foreground() !== before) throw new Taken('The user switched windows before opening the app.');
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
    return (this.screenOf(shell.foreground()) ?? this.screens[0])?.name ?? '';
  }

  async close() {}
}
