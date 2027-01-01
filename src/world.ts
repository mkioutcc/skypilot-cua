import type { Guidance, Input, WindowMatch } from './contract.js';
import type { Control } from './controls.js';
import type { Query, TerminalResult } from './terminal.js';
import type { NavigationMap } from './navigation.js';
import type { Frame, Grid, Observation } from './view.js';
import type { WindowPixels } from './som.js';

/** Safe for traces. Never derive these values from exception text or screen contents. */
type Interruption = 'target changed' | 'window changed' | 'window moved' | 'target covered'
  | 'target pixels changed' | 'control changed' | 'view unavailable' | 'focus lost' | 'user input' | 'lease expired';
export type Delivery = 'not sent' | 'possibly partial' | 'unknown';

/** A guard can stop a gesture before dispatch or partway through it. */
export class Changed extends Error {
  constructor(message: string, readonly reason: Interruption = 'target changed', public delivery: Delivery = 'not sent') {
    super(message);
  }
}
export class Taken extends Changed {
  constructor(message: string, reason: Interruption = 'user input', delivery: Delivery = 'unknown') {
    super(message, reason, delivery);
  }
}

/** Missing view or uncertain delivery: never retry the last input on this signal. */
export class NeedsDesktop extends Error {}

/** A capability rejection with positive evidence that NO input was attempted. */
export class Unsent extends NeedsDesktop {}

export type WindowTarget = { pid: number; window_id: number; app_name?: string };
export type ButtonCheck = (state: Observation) => boolean;

/** One view the model can see and control: a single window, or a whole screen. */
export interface Surface {
  readonly target?: WindowTarget;
  readonly primaryDisplay?: boolean;
  /** First pixels are available, but the live change subscription still needs a read. */
  readonly previewOnly?: boolean;
  /** What it returns is what the model plans on until the next call. */
  observe(signal: AbortSignal, settle?: boolean, preferSnapshot?: boolean, pixels?: WindowPixels): Promise<Frame>;
  /** One explicitly bound background image. No selection, focus lease, controls or input. */
  reference?(signal: AbortSignal, expected: WindowTarget): Promise<Frame | undefined>;
  /** PID-only CLI aliases have no window handle until explicitly inspected. */
  resolveReference?(signal: AbortSignal): Promise<WindowTarget | undefined>;
  /** A fresh read without pixels. Never used for a model turn or pointer input. */
  readState?(signal: AbortSignal): Promise<Observation | undefined>;
  /** Can re-resolve an element or viewport directly, without pixel coordinates from a model. */
  readonly semanticInput?: boolean;
  /** A bounded, local-only UIA read, when bound to one named background window. */
  navigation?(frame: Frame, signal: AbortSignal): Promise<NavigationMap | undefined>;
  native?(frame: Frame, signal: AbortSignal): Promise<string | undefined>;
  counters?(): { captures: number; reusedFrames: number; accessibilityMs: number; decodeMs: number;
    methodHits?: number; methods?: Record<string, number> };
  /** Learn only from a fresh postcondition on the same target. */
  feedback?(item: Control, verified: boolean): void;
  /** How the view looks right now, without a new image for the model. */
  peek(signal: AbortSignal): Promise<Grid>;
  /** Prefer a real focus lease when background insertion is unreliable. */
  preferFocus?(step: Input, target?: Control): boolean;
  readonly holding?: boolean;
  /** A fresh read still shows the original state after a delivered toggle. */
  unchangedToggle?(target: Control): void;
  /** A browser launched for this task already supplied a verified empty tab. */
  readonly freshTab?: boolean;
  /** The driver selected a different surface in its last receipt. */
  readonly changedView?: boolean;
  promptVisible?(signal: AbortSignal): Promise<boolean>;
  warmTerminal?(signal: AbortSignal): void;
  /** Optional one-line echo verification; ordinary input is always independent. */
  terminal?(query: Query, signal: AbortSignal, submitted: () => void, focus: (active: boolean, first?: boolean) => void): Promise<TerminalResult>;
  /** Wake a read-only condition check on a repaint, with a bounded polling fallback. */
  waitForChange?(ms: number, signal: AbortSignal, onlyNew?: boolean): Promise<boolean>;
  /** A single guarded background write. Never fallback to typing after a partial receipt. */
  fill?(target: Control, value: string, signal: AbortSignal, receipt: AbortSignal): Promise<void>;
  /** Can validate the whole form on the same fresh tree used for UIA Invoke. */
  readonly checksButtons?: boolean;
  /** Throws Changed on a stale target. Recheck learned route permission after the final read. */
  perform(step: Input, signal: AbortSignal, checkRoute?: () => void, target?: Control, receipt?: AbortSignal, checkButton?: ButtonCheck): Promise<void>;
  /** Optional, scoped to the already selected window. No step means re-observe only. */
  assist?: (signal: AbortSignal, step?: Input, acquired?: (first?: boolean) => void, target?: Control) => Promise<Frame | undefined>;
  /** Whether the last background action showed a response near its target. */
  reacted?(steps: Input[], visibly: boolean): void;
  /** The view was still changing this long after it had seemed ready. */
  late?(ms: number): void;
}

export interface World {
  readonly kind: 'window' | 'desktop';
  /** The caller granted one page, with no address bar or OS-level navigation. */
  readonly pageOnly?: boolean;
  readonly destination?: { app: string; screen: string; nativeLaunch(args: Record<string, unknown>): boolean };
  /** How this start relates to the previous request. */
  readonly note?: string;
  /** Live discovery hints for the first request only. Never an input target. */
  startContext?(): string;
  readonly views: ReadonlyMap<string, Surface>;
  follow?(alias: string): string;
  select?(alias: string, signal: AbortSignal): Promise<void>;
  /** Shows an app and returns the view that contains it. */
  open(app: string, fresh: boolean, signal: AbortSignal, match?: WindowMatch): Promise<string>;
  close(): Promise<void>;
}

export type Phase = 'starting' | 'looking' | 'zooming' | 'settling' | 'thinking' | 'acting' | 'listening' | 'reviewing' | 'paused' | 'closing';

/** Where the user follows along. */
export interface Stage {
  phase(phase: Phase): void;
  /** Only a known action name crosses into the UI, never arguments or tool output. */
  activity?(name: string): (returned: boolean) => void;
  view?(target?: WindowTarget, screen?: string): void;
  isForeground?(target: WindowTarget): boolean;
  foreground?(active: boolean, keyboard?: boolean): void;
  taken?(): void;
  /** A deliberate wait. The user may use the computer when it is a long one. */
  rest?(ms: number): void;
  show(step: Guidance, frame: Frame): void;
  /** Resolves when the user had time to object. */
  review(text: string, signal: AbortSignal): Promise<void>;
}

export async function followAction<T>(stage: Stage, name: string, run: () => Promise<T>) {
  const finish = stage.activity?.(name);
  try {
    const result = await run();
    finish?.(true);
    return result;
  } catch (error) {
    finish?.(false);
    throw error;
  }
}
