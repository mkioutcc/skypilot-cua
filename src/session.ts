import { setTimeout as delay } from 'node:timers/promises';
import type { ModelConfig } from './config.js';
import { AgentError, brief, isGuidance, isInput, parseStep, StepError, type Input, type Step } from './contract.js';
import { think, type Message } from './model.js';
import { instructions } from './prompt.js';
import { identical, mostlySame, type Frame } from './view.js';
import { Changed, NeedsDesktop, type Phase, type Stage, type Surface, type World } from './world.js';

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
      modelMs: Math.round(this.modelMs), elapsedMs: Math.round(performance.now() - this.start) };
  }

  stop() {
    this.stopping.abort();
  }

  /** New wishes replace whatever the model is still writing. */
  steer(correction: string) {
    if (this.stopping.signal.aborted || this.phase === 'closing') throw new AgentError('This task has already ended.');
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
      outcome = await this.loop(arrived, signal, next => { world = next; });
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted) outcome = { kind: 'stopped', reason: timeout.aborted ? 'Time budget exhausted. Check any input already sent.' : 'Stopped. Check any input already sent.' };
      else outcome = { kind: 'failed', reason: error instanceof AgentError ? error.message : `Unexpected problem: ${error instanceof Error ? error.message : 'unknown'}` };
    }
    this.enter('closing');
    await world?.close().catch(() => {});
    if (outcome.kind !== 'done') this.tell('user', `[That task ended: ${outcome.kind === 'planned' ? 'plan only' : outcome.reason}]`);
    return { ...outcome, metrics: this.status() };
  }

  private surface(world: World): Surface {
    const found = world.views.get(this.active);
    if (!found) throw new AgentError('The current view is gone.');
    return found;
  }

  private async look(world: World, signal: AbortSignal, settle = false) {
    this.enter('looking');
    return await this.surface(world).observe(signal, settle);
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
    return think(this.model, { instructions: instructions(world, this.options.instructions), talk, image: frame }, signal);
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

  private async loop(start: World, signal: AbortSignal, moved: (world: World) => void): Promise<Outcome> {
    let world = start;
    this.active = world.views.keys().next().value ?? '';
    let told = '';
    let toldAll = false;
    let delivered = 0;
    const said: string[] = [];
    let still = 0;
    let confused = 0;
    let unsettled = 0;
    let chatty = 0;
    let renewed = 0;
    const plan: Input[] = [];
    const toDesktop = async (why: string): Promise<Frame | undefined> => {
      if (!world.toDesktop) return undefined;
      world = await world.toDesktop(this.active, signal);
      moved(world);
      this.active = world.views.keys().next().value ?? '';
      still = 0;
      this.tell('user', `[${why} You now see the whole screen and control the real pointer. Use new coordinates.]`);
      return await this.look(world, signal, true);
    };
    /** A window can be minimized or closed at any time. The visible desktop then takes over. */
    const see = async (settle = false): Promise<Frame> => {
      try {
        return await this.look(world, signal, settle);
      } catch (error) {
        if (!(error instanceof NeedsDesktop)) throw error;
        const visible = await toDesktop(error.message);
        if (!visible) throw new AgentError(error.message);
        return visible;
      }
    };
    let frame = await see();
    while (true) {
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
      let acted = 0;
      let guided = false;
      let waited = false;
      let finish: Extract<Step, { kind: 'done' | 'ask' }> | undefined;
      let fact = '';
      let escalate = '';
      this.enter('thinking');
      const watching = final && renewed < 2 ? this.outdated(world, seen, AbortSignal.any([turn, begun.signal])).then(late => { if (late) stale.abort(); }) : undefined;
      try {
        for await (const raw of this.reply(world, seen, turn)) {
          if (!written.length) {
            begun.abort();
            await watching;
            turn.throwIfAborted();
          }
          const step = parseStep(raw, seen);
          written.push(brief(raw));
          turn.throwIfAborted();
          if (isGuidance(step)) {
            if (world.kind === 'window' && world.toDesktop && !['say', 'style', 'clear'].includes(step.kind)) throw new NeedsDesktop('Marks need the visible screen.');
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
            this.enter('acting');
            await this.surface(world).perform(step, turn);
            this.dispatched++;
            acted++;
          } else if (step.kind === 'open') {
            if (!this.options.execute) return { kind: 'blocked', reason: `Planning only. The first step is to open ${step.app}.` };
            this.enter('acting');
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
          this.enter('thinking');
        }
        confused = 0;
      } catch (error) {
        signal.throwIfAborted();
        if (stale.signal.aborted) this.turns--;
        else if (revision.aborted) fact = acted ? 'New words from the user. Your remaining steps were not sent.' : '';
        else if (error instanceof Changed) fact = `${error.message} The remaining steps were not sent. Look at the new image before you repeat any of them.`;
        else if (error instanceof NeedsDesktop) escalate = error.message;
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
      if (escalate) {
        const visible = await toDesktop(escalate);
        if (visible) {
          frame = visible;
          continue;
        }
        fact = `${escalate} Not available here. Find another way or ask the user.`;
      }
      // A question written together with steps is often answered by what those steps show.
      if (finish?.kind === 'ask' && final && !acted) return { kind: 'blocked', reason: finish.text };
      const settle = acted > 0 || waited;
      const before = world;
      frame = await see(settle);
      // The new image shows another view, so nothing can be concluded from comparing the two.
      if (world !== before) continue;
      if (fact) this.tell('user', `[${fact}]`);
      if (revision.aborted || !final) continue;
      if (finish?.kind === 'done') {
        // A claim holds for the image the model saw, not for the effect of steps in the same reply.
        if (!acted && (mostlySame(seen.grid, frame.grid) || ++unsettled > 2)) return { kind: 'done', answer: finish.answer, evidence: finish.proof };
        this.tell('user', '[Check the new image. If it shows the result, write done again with that proof.]');
        continue;
      }
      if (acted && identical(seen.grid, frame.grid)) {
        const visible = ++still >= 2 ? await toDesktop('Input in the background had no visible effect.') : undefined;
        if (visible) {
          frame = visible;
          continue;
        }
        if (still >= 4) return { kind: 'blocked', reason: 'Input had no visible effect. The app may be busy, protected or run as administrator.' };
        this.tell('user', `[Sent: ${acted} ${acted === 1 ? 'step' : 'steps'}. The view looks the same as before. If it already shows the result, write done. Otherwise try another way. Never repeat a step that sends, pays or deletes.]`);
      } else if (acted) {
        still = 0;
        // Without this, a dialog that closed after Save looks to the model as if nothing had happened yet.
        if (!fact) this.tell('user', `[Sent: ${acted} ${acted === 1 ? 'step' : 'steps'}, and the view changed. They took effect, do not send them again. Go on from the new image, or write done.]`);
      }
      if (guided && !acted && !waited && !fact) {
        if (++chatty > 1) return { kind: 'done', answer: said.join('\n'), evidence: '' };
        this.tell('user', '[Your marks and reply are on the screen. Write done if that answers the request, otherwise go on.]');
      }
    }
  }
}
