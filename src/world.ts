import type { Guidance, Input } from './contract.js';
import type { Frame, Grid } from './view.js';

/** The view no longer matches what the model saw, so the step was not sent. */
export class Changed extends Error {}

/** Background input cannot do this step. The visible desktop can. */
export class NeedsDesktop extends Error {}

/** One view the model can see and control: a single window, or a whole screen. */
export interface Surface {
  /** What it returns is what the model plans on until the next call. */
  observe(signal: AbortSignal, settle?: boolean): Promise<Frame>;
  /** How the view looks right now, without a new image for the model. */
  peek(signal: AbortSignal): Promise<Grid>;
  /** Throws Changed if the target no longer looks like it did in that frame. */
  perform(step: Input, signal: AbortSignal): Promise<void>;
}

export interface World {
  readonly kind: 'window' | 'desktop';
  readonly views: ReadonlyMap<string, Surface>;
  /** Shows an app and returns the view that contains it. */
  open(app: string, fresh: boolean, signal: AbortSignal): Promise<string>;
  /** Moves the work to the visible desktop, where the real pointer is available. */
  toDesktop?(view: string, signal: AbortSignal): Promise<World>;
  close(): Promise<void>;
}

export type Phase = 'starting' | 'looking' | 'thinking' | 'acting' | 'listening' | 'reviewing' | 'paused' | 'closing';

/** Where the user follows along. */
export interface Stage {
  phase(phase: Phase): void;
  show(step: Guidance, frame: Frame): void;
  /** Resolves when the user had time to object. */
  review(text: string, signal: AbortSignal): Promise<void>;
}
