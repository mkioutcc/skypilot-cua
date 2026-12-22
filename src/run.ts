import { LiveWindow } from './cua.js';
import { AgentError, type Action, type App, type Decision, type Frame, type Targets } from './contract.js';
import { resolveTargets } from './targets.js';
import type { ModelConfig } from './config.js';
import { decide } from './responses.js';

export type Settings = {
  model: ModelConfig;
  targets?: Targets;
  execute: boolean;
  foreground: boolean;
  maxTurns: number;
  timeoutMs: number;
};

type Outcome = Extract<Decision, { kind: 'done' | 'blocked' }>
  | { kind: 'planned'; actions: Action[] }
  | { kind: 'stopped' | 'failed'; reason: string };

type Phase = 'starting' | 'observing' | 'thinking' | 'checking' | 'acting' | 'closing';

export class Run {
  private readonly start = performance.now();
  private readonly stopRequest = new AbortController();
  private revision = new AbortController();
  private readonly corrections: string[] = [];
  private readonly windows = new Map<string, LiveWindow>();
  private phase: Phase = 'starting';
  private turns = 0;
  private dispatched = 0;
  private modelMs = 0;
  private active = '';

  constructor(private readonly settings: Settings) {}

  status() {
    let updates = 0;
    let calls = 0;
    for (const win of this.windows.values()) {
      updates += win.updates;
      calls += win.calls;
    }
    return { phase: this.phase, turns: this.turns, dispatched: this.dispatched, calls, updates,
      modelMs: Math.round(this.modelMs), elapsedMs: Math.round(performance.now() - this.start) };
  }

  stop() {
    this.stopRequest.abort();
  }

  steer(correction: string) {
    if (this.corrections.length >= 8 || this.stopRequest.signal.aborted || this.phase === 'closing') {
      throw new AgentError('Cannot accept another correction.');
    }
    this.corrections.push(correction);
    this.revision.abort();
    this.revision = new AbortController();
  }

  async execute(goal: string, caller: AbortSignal, apps?: App[]) {
    const timeout = AbortSignal.timeout(this.settings.timeoutMs);
    const signal = AbortSignal.any([caller, timeout, this.stopRequest.signal]);
    let outcome: Outcome;
    try {
      const targets = this.settings.targets ?? await resolveTargets(goal, apps, signal, this.settings.execute);
      this.active = targets[0].alias;
      for (const target of targets) {
        const win = new LiveWindow(signal, target.window);
        this.windows.set(target.alias, win);
        await win.connect(target.pid, this.settings.foreground && this.settings.execute);
      }
      outcome = await this.loop(goal, signal);
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted) {
        const reason = timeout.aborted ? 'Time budget exhausted.' : 'Cancelled.';
        outcome = { kind: 'stopped', reason: reason + ' Check any input already sent.' };
      } else {
        outcome = { kind: 'failed', reason: error instanceof AgentError ? error.message : 'Driver connection or observation failed. Check the target before retrying.' };
      }
    } finally {
      this.phase = 'closing';
      await Promise.allSettled(Array.from(this.windows.values(), win => win.close()));
    }
    const { phase, ...metrics } = this.status();
    return { ...outcome, target: this.active, metrics };
  }

  private async loop(goal: string, signal: AbortSignal): Promise<Outcome> {
    const targets = Array.from(this.windows.keys());
    const recent: string[] = [];
    let win = this.windows.get(this.active);
    if (!win) throw new AgentError('No target selected.');
    this.phase = 'observing';
    let frame = await win.observe();
    let lastInput: Frame | undefined;
    while (this.turns < this.settings.maxTurns) {
      signal.throwIfAborted();
      this.phase = 'thinking';
      this.turns++;
      const revision = this.revision.signal;
      const begin = performance.now();
      let decision: Decision;
      try {
        decision = await decide(this.settings.model, {
          goal, corrections: this.corrections, recent: recent.slice(-6), targets, active: this.active, frame,
        }, AbortSignal.any([signal, revision]));
      } catch (err) {
        if (!revision.aborted) throw err;
        this.phase = 'observing';
        frame = await win.observe();
        continue;
      } finally {
        this.modelMs += performance.now() - begin;
      }
      signal.throwIfAborted();
      this.phase = 'checking';
      // Cua rechecks pixels for point actions. Keys lack that guard, and a result needs current evidence.
      const verify = decision.kind === 'done' ||
        (decision.kind === 'act' && decision.actions.some(action => 'insert' in action || 'key' in action));
      const latest = verify ? await win.observe() : await win.refreshIfChanged(frame);
      const changed = latest.window !== frame.window || latest.data !== frame.data;
      frame = latest;
      signal.throwIfAborted();
      if (changed || revision.aborted) continue;
      this.phase = 'observing';
      switch (decision.kind) {
        case 'blocked': return decision;
        case 'wait':
          frame = await win.observe(true);
          continue;
        case 'switch': {
          const other = this.windows.get(decision.target);
          if (!other || other === win) throw new AgentError('Unknown or already active target.');
          recent.push(`${this.active} → ${decision.target}: ${decision.note ?? ''}`);
          this.active = decision.target;
          win = other;
          frame = await win.observe();
          continue;
        }
        case 'done':
        case 'act': {
          if (lastInput?.window === frame.window && lastInput.data === frame.data) {
            return { kind: 'blocked', reason: 'No visible change after input. Check the app before continuing.' };
          }
          if (decision.kind === 'done') return decision;
          const { actions } = decision;
          if (!this.settings.execute) return { kind: 'planned', actions };
          if (this.turns === this.settings.maxTurns) break;
          this.phase = 'acting';
          lastInput = frame;
          frame = await win.act(frame, actions);
          this.dispatched += actions.length;
          recent.push(`${this.active} sent: ${actions.map(a => Object.keys(a)[0]).join(', ')}`);
          if (lastInput.data === frame.data) {
            this.phase = 'observing';
            frame = await win.observe(true);
            if (!this.settings.foreground && actions.some(a => 'drag' in a) && lastInput.data === frame.data) {
              return { kind: 'blocked', reason: 'Background drag produced no visible change. Inspect the canvas before retrying. Foreground mode uses the real pointer.' };
            }
          }
          continue;
        }
      }
    }
    return { kind: 'blocked', reason: 'Turn budget exhausted. No further input sent.' };
  }
}
