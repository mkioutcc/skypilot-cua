import { setTimeout as delay } from 'node:timers/promises';
import type { ModelConfig } from './config.js';
import { AgentError, brief, isGuidance, isInput, parseStep, StepError, type Input, type Step } from './contract.js';
import { think, type Message } from './model.js';
import { Navigation } from './navigation.js';
import { instructions } from './prompt.js';
import { identical, mostlySame, type Frame } from './view.js';
import { Changed, NeedsDesktop, Unsent, type Phase, type Stage, type Surface, type World } from './world.js';

export type Limits = { maxTurns: number; timeoutMs: number };
export type Options = Limits & { model: () => Promise<ModelConfig>; execute: boolean; instructions: string };

type Outcome =
  | { kind: 'done'; answer: string; evidence: string }
  | { kind: 'blocked'; reason: string }
  | { kind: 'planned'; actions: Input[] };
export type Result = (Outcome | { kind: 'stopped' | 'failed'; reason: string }) & { metrics: ReturnType<Session['status']> };

const silent: Stage = { phase() {}, show() {}, async review() {} };

/** One request, from its first words to a checked result. The talk array carries over to follow-ups. */
export class Session {
  private readonly start = performance.now();
  private readonly stopping = new AbortController();
  private revision = new AbortController();
  private words: { text: string; final: boolean };
  private moreWords = Promise.withResolvers<void>();
  private readonly corrections: string[] = [];
  private readonly reports: string[] = [];
  private readonly stage: Stage;
  readonly talk: Message[];
  private phase: Phase = 'starting';
  private phaseSince = performance.now();
  private active = '';
  private model?: ModelConfig;
  private turns = 0;
  private dispatched = 0;
  private modelMs = 0;
  private navigation?: Navigation;
  private borrowing = false;
  private readonly stats = {
    foregroundLoans: 0, requests: 0, cancelledRequests: 0, imageBytes: 0, firstTokenMs: null as number | null,
    firstActionMs: null as number | null, observeMs: 0, inputMs: 0, uiaMs: 0,
    learnedRoutes: 0, reusedSteps: 0, verifiedSelections: 0, unexpectedSelections: 0,
  };

  constructor(
    private readonly options: Options, goal: string,
    { stage = silent, talk = [], speaking = false }: { stage?: Stage; talk?: Message[]; speaking?: boolean } = {},
  ) {
    this.stage = stage;
    this.talk = talk;
    this.words = { text: goal, final: !speaking };
  }

  status() {
    return { phase: this.phase, target: this.active, turns: this.turns, dispatched: this.dispatched,
      ...this.stats, borrowingFocus: this.borrowing, modelMs: Math.round(this.modelMs), elapsedMs: Math.round(performance.now() - this.start) };
  }

  stop() {
    this.stopping.abort();
  }

  /** New wishes replace whatever the model is still writing. */
  steer(correction: string) {
    if (this.stopping.signal.aborted || this.phase === 'closing') throw new AgentError('This task has already ended.');
    this.navigation?.cancel();
    this.corrections.push(correction);
    this.revise();
  }

  /** Speech recognition refines the request while the first step is already under way. */
  hear(text: string, final: boolean) {
    if (this.words.final) return;
    this.words = { text, final };
    this.moreWords.resolve();
    this.moreWords = Promise.withResolvers();
    if (final) this.revise();
  }

  private revise() {
    this.revision.abort();
    this.revision = new AbortController();
  }

  private enter(phase: Phase) {
    const now = performance.now();
    if (this.phase === 'thinking') this.modelMs += now - this.phaseSince;
    this.phaseSince = now;
    this.phase = phase;
    this.stage.phase(phase);
  }

  private tell(role: Message['role'], text: string) {
    const last = this.talk.at(-1);
    if (last?.role === role) last.text += `\n${text}`;
    else this.talk.push({ role, text });
    if (this.talk.length > 60) this.talk.splice(0, this.talk.length - 50);
  }

  async run(caller: AbortSignal, arrive: (signal: AbortSignal) => Promise<World>): Promise<Result> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = AbortSignal.any([caller, timeout, this.stopping.signal]);
    let world: World | undefined;
    let outcome: Outcome | { kind: 'stopped' | 'failed'; reason: string };
    try {
      this.enter('starting');
      const [model, arrived] = await Promise.all([this.options.model(), arrive(signal).then(ready => world = ready)]);
      this.model = model;
      outcome = await this.loop(arrived, signal);
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted) outcome = { kind: 'stopped', reason: timeout.aborted ? 'Time budget exhausted. Check any input already sent.' : 'Stopped. Check any input already sent.' };
      else if (error instanceof NeedsDesktop) outcome = { kind: 'blocked', reason: `${error.message} Check any input already sent. No unconfirmed input was repeated in the foreground.` };
      else outcome = { kind: 'failed', reason: error instanceof AgentError ? error.message : `Unexpected problem: ${error instanceof Error ? error.message : 'unknown'}` };
    }
    this.enter('closing');
    if (this.navigation?.finish(outcome.kind === 'done' && !!outcome.evidence && !this.corrections.length)) this.stats.learnedRoutes++;
    await world?.close().catch(() => {});
    if (outcome.kind !== 'done') this.tell('user', `[That task ended: ${outcome.kind === 'planned' ? 'plan only' : outcome.reason}]`);
    return { ...outcome, metrics: this.status() };
  }

  private surface(world: World): Surface {
    const found = world.views.get(this.active);
    if (!found) throw new AgentError('The current view is gone.');
    return found;
  }

  private async assist(surface: Surface, signal: AbortSignal, step?: Input) {
    signal.throwIfAborted();
    this.navigation?.cancel();
    this.borrowing = true;
    this.stats.foregroundLoans++;
    this.stage.foreground?.(true);
    try { return await surface.assist!(signal, step); }
    finally {
      this.borrowing = false;
      this.stage.foreground?.(false);
    }
  }

  /** Never transfer uncertain input. After a no-op the model must see the new frame and
   * choose a different approach before it can borrow focus. */
  private async act(surface: Surface, step: Input, signal: AbortSignal, learned: boolean, previous: Input[]) {
    this.enter('acting');
    const started = performance.now();
    this.stats.firstActionMs ??= Math.round(started - this.start);
    try {
      const alternative = surface.assist && !learned && previous.length && previous.every(input => input.kind !== step.kind);
      if (!alternative) {
        try {
          await surface.perform(step, signal, learned);
          return false;
        } catch (error) {
          if (!(error instanceof Unsent) || !surface.assist || learned) throw error;
        }
      }
      await this.assist(surface, signal, step);
      return true;
    } finally { this.stats.inputMs += Math.round(performance.now() - started); }
  }

  private async look(world: World, signal: AbortSignal, settle = false) {
    this.enter('looking');
    const start = performance.now();
    const surface = this.surface(world);
    try { return await surface.observe(signal, settle); }
    catch (error) {
      if (!(error instanceof NeedsDesktop) || !surface.assist) throw error;
      const frame = await this.assist(surface, signal);
      if (!frame) throw error;
      return frame;
    } finally { this.stats.observeMs += Math.round(performance.now() - start); }
  }

  private reply(world: World, frame: Frame, signal: AbortSignal) {
    const others = Array.from(world.views.keys()).filter(name => name !== this.active);
    const now = `[View: ${this.active}, ${frame.width}×${frame.height}.${others.length ? ` Other views: ${others.join(', ')}.` : ''}]`;
    const last = this.talk.at(-1);
    const goal = this.talk.length > 12 && this.words.final
      ? [`[Original request: ${this.words.text}]`, ...this.corrections.map(text => `[Later instruction, takes precedence: ${text}]`), ''].join('\n')
      : '';
    const talk = last?.role === 'user' ? [...this.talk.slice(0, -1), { role: last.role, text: `${last.text}\n${goal}${now}` }]
      : [...this.talk, { role: 'user' as const, text: goal + now }];
    // Only restore observations that have rolled out of this task's history. Never replay actions as reminders.
    const earlier = this.reports.filter(report => !talk.some(m => m.role === 'assistant' && m.text.includes(report)));
    if (earlier.length) talk.unshift({ role: 'assistant', text: earlier.join('\n') });
    if (!this.model) throw new AgentError('No model is set up.');
    let sent = 0;
    return think(this.model, { instructions: instructions(world, this.options.instructions, Boolean(frame.screen)), talk, image: frame }, signal, event => {
      if (event === 'request') {
        sent = performance.now();
        this.stats.requests++;
        this.stats.imageBytes += Buffer.byteLength(frame.data, 'base64');
      } else if (event === 'text') this.stats.firstTokenMs ??= Math.round(performance.now() - sent);
      else this.stats.cancelledRequests++;
    });
  }

  /** Pages keep loading while the model thinks. Resolves to true once the image it got is out of date and the view is calm again. */
  private async outdated(world: World, seen: Frame, signal: AbortSignal) {
    const surface = this.surface(world);
    let last = seen.grid;
    try {
      while (true) {
        await delay(100, undefined, { signal });
        const now = await surface.peek(signal);
        if (!mostlySame(seen.grid, now) && mostlySame(last, now)) return !signal.aborted;
        last = now;
      }
    } catch {
      return false;
    }
  }

  private async loop(world: World, signal: AbortSignal): Promise<Outcome> {
    this.active = world.views.keys().next().value ?? '';
    let told = '';
    let toldAll = false;
    let delivered = 0;
    const said: string[] = [];
    let still = 0;
    let unconfirmed: Input[] = [];
    let confused = 0;
    let unsettled = 0;
    let chatty = 0;
    let renewed = 0;
    const plan: Input[] = [];
    const see = (settle = false) => this.look(world, signal, settle);
    let frame = await see();
    // No replay on plans, speech, follow-ups, cross-window tasks or a desktop overview.
    if (world.kind === 'window' && world.views.size === 1 && !frame.screen && this.options.execute &&
        this.words.final && !this.talk.length && !this.corrections.length) {
      const start = performance.now();
      this.navigation = await Navigation.start(this.surface(world), frame, this.words.text, this.options.instructions, signal);
      this.stats.uiaMs += Math.round(performance.now() - start);
    }
    while (true) {
      signal.throwIfAborted();
      if (this.corrections.length) this.navigation?.cancel();
      const { text, final } = this.words;
      if (final) {
        if (!toldAll) this.tell('user', told ? `[The user finished speaking. Words may be misheard, so go by what makes sense. The complete request:]\n${text}` : text);
        toldAll = true;
      } else if (told === text) {
        this.enter('listening');
        await Promise.race([this.moreWords.promise, delay(20000, undefined, { signal })]);
        signal.throwIfAborted();
        if (this.words.text === text && !this.words.final) this.words = { text, final: true };
        frame = await see();
        continue;
      } else this.tell('user', `[The user is still speaking, the sentence may change and some words may be misheard. Only open the app or page they clearly named, otherwise write {"wait":0}.]\n${text}`);
      told = text;
      for (const correction of this.corrections.slice(delivered)) this.tell('user', correction);
      delivered = this.corrections.length;

      if (this.turns >= this.options.maxTurns) return { kind: 'blocked', reason: 'Turn budget exhausted. The task may be incomplete.' };
      this.turns++;
      const revision = this.revision.signal;
      const stale = new AbortController();
      const begun = new AbortController();
      const turn = AbortSignal.any([signal, revision, stale.signal]);
      const seen = frame;
      const written: string[] = [];
      const steps: Step[] = [];
      const reuse = this.turns < this.options.maxTurns ? this.navigation?.next() : undefined;
      let acted = 0;
      let assisted = false;
      let guided = false;
      let waited = false;
      let finish: Extract<Step, { kind: 'done' | 'ask' }> | undefined;
      let fact = '';
      this.enter(reuse ? 'acting' : 'thinking');
      const watching = !reuse && final && renewed < 2 ? this.outdated(world, seen, AbortSignal.any([turn, begun.signal])).then(late => { if (late) stale.abort(); }) : undefined;
      try {
        for await (const raw of reuse ? [reuse] : this.reply(world, seen, turn)) {
          if (!written.length) {
            begun.abort();
            await watching;
            turn.throwIfAborted();
          }
          const step = parseStep(raw, seen);
          steps.push(step);
          written.push(brief(raw));
          turn.throwIfAborted();
          if (isGuidance(step)) {
            if (world.kind === 'window' && !seen.screen && !['say', 'style', 'clear'].includes(step.kind)) throw new StepError('This window has no screen coordinates. Describe the location in words instead.');
            guided = true;
            if (step.kind === 'say') {
              said.push(step.text);
              const report = brief({ say: step.text });
              if (!this.reports.includes(report)) this.reports.push(report);
              if (this.reports.length > 20) this.reports.shift();
            } else if ('label' in step && step.label) said.push(step.label);
            this.stage.show(step, seen);
          } else if (isInput(step)) {
            if (!final) continue;
            if (!this.options.execute) {
              plan.push(step);
              continue;
            }
            assisted = await this.act(this.surface(world), step, turn, !!reuse, acted ? [] : unconfirmed);
            if (reuse) this.stats.reusedSteps++;
            this.dispatched++;
            acted++;
            if (assisted) break; // The window may have changed: discard streamed steps and observe.
          } else if (step.kind === 'open') {
            if (!this.options.execute) return { kind: 'blocked', reason: `Planning only. The first step is to open ${step.app}.` };
            this.enter('acting');
            this.stats.firstActionMs ??= Math.round(performance.now() - this.start);
            this.active = await world.open(step.app, step.fresh, turn);
            this.dispatched++;
            acted++;
            fact = `Opened ${step.app}.`;
            break;
          } else if (step.kind === 'switch') {
            if (!world.views.has(step.target)) throw new StepError(`Unknown view ${step.target}.`);
            this.active = step.target;
            fact = `Now showing ${step.target}.`;
            break;
          } else if (step.kind === 'wait') {
            waited = true;
            await delay(step.ms, undefined, { signal: turn });
          } else if (step.kind === 'review') {
            if (!this.options.execute) continue;
            this.enter('reviewing');
            await this.stage.review(step.text, turn);
          } else {
            finish = step;
            break;
          }
          if (!reuse) this.enter('thinking');
        }
        confused = 0;
      } catch (error) {
        this.navigation?.cancel();
        signal.throwIfAborted();
        if (stale.signal.aborted) this.turns--;
        else if (revision.aborted) fact = acted ? 'New words from the user. Your remaining steps were not sent.' : '';
        else if (error instanceof Changed) fact = `${error.message} The remaining steps were not sent. Look at the new image before you repeat any of them.`;
        else if (error instanceof StepError) {
          if (++confused > 3) throw new AgentError(`The model could not continue: ${error.message}`);
          fact = `${error.message}${acted ? ' The steps before it were sent.' : ' Nothing was sent.'}`;
        } else throw error;
      } finally {
        begun.abort();
        await watching;
        if (written.length) this.tell('assistant', written.join('\n'));
      }
      if (stale.signal.aborted) {
        renewed++;
        frame = await see();
        continue;
      }
      renewed = 0;
      if (plan.length) return { kind: 'planned', actions: plan };
      // A question written together with steps is often answered by what those steps show.
      if (finish?.kind === 'ask' && final && !acted && !revision.aborted) {
        this.navigation?.cancel();
        return { kind: 'blocked', reason: finish.text };
      }
      const settle = acted > 0 || waited;
      frame = await see(settle);
      if (this.navigation && !revision.aborted) {
        const start = performance.now();
        const selection = await this.navigation.verify(steps, this.surface(world), seen, frame, signal);
        this.stats.uiaMs += Math.round(performance.now() - start);
        if (selection === 'verified') {
          this.stats.verifiedSelections++;
          fact = 'The navigation target is now selected. Verify the requested content in the new image before reporting success.';
        } else if (selection === 'unexpected') {
          this.stats.unexpectedSelections++;
          fact = 'Selection unconfirmed. Check the new image for an error or an unexpected view. Do not repeat the click.';
        }
      }
      if (fact) this.tell('user', `[${fact}]`);
      if (revision.aborted || !final) continue;
      if (finish?.kind === 'done') {
        // A claim holds for the image the model saw, not for the effect of steps in the same reply.
        if (!acted && mostlySame(seen.grid, frame.grid)) return { kind: 'done', answer: finish.answer, evidence: finish.proof };
        if (!acted && ++unsettled > 2) {
          if (!this.dispatched) return { kind: 'done', answer: finish.answer, evidence: finish.proof };
          return { kind: 'blocked', reason: 'The view kept changing. Check the result before continuing.' };
        }
        this.tell('user', '[Check the new image. If it shows the result, write done again with that proof.]');
        continue;
      }
      unconfirmed = [];
      if (acted && identical(seen.grid, frame.grid)) {
        if (!assisted && !reuse) unconfirmed = steps.filter(isInput);
        still++;
        if (world.kind === 'window' && still >= 2) throw new NeedsDesktop('Background input had no visible effect.');
        if (still >= 4) return { kind: 'blocked', reason: 'Input had no visible effect. The app may be busy, protected or run as administrator.' };
        this.tell('user', `[Sent: ${acted} ${acted === 1 ? 'step' : 'steps'}. The view looks the same as before. If it already shows the result, write done. Otherwise try another way. Never repeat a step that sends, pays or deletes.]`);
      } else if (acted) {
        still = 0;
        // Without this, a dialog that closed after Save looks to the model as if nothing had happened yet.
        if (!fact) this.tell('user', `[Sent: ${acted} ${acted === 1 ? 'step' : 'steps'}, and the view changed. The result is not verified yet; do not send them again. Check the new image for errors and the requested result.]`);
      }
      if (guided && !acted && !waited && !fact) {
        if (++chatty > 1) return { kind: 'done', answer: said.join('\n'), evidence: '' };
        this.tell('user', '[Your marks and reply are on the screen. Write done if that answers the request, otherwise go on.]');
      }
    }
  }
}
