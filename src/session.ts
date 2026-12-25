import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { AgentError, brief, isGuidance, isInput, parseStep, StepError, type Input, type Point, type Step } from './contract.js';
import { Computer, computerAction, type ComputerHints } from './computer.js';
import { modelSocket, RelayError, think, type Message, type RelayConfig } from './model.js';
import { parseFlow, parseReadback, readNumber, resolveCondition, selected, type Condition, type Readback } from './flow.js';
import { center, contains, describe, diffControls, fieldPurpose, matchesValue, ground, pixelArea, sameControl, sanitizeLabel, toggleAt, toggleState, unique, type Control } from './controls.js';
import { localIntent, pageHint, queryHint, toggleHint, type Intent } from './intent.js';
import { windowRequest } from './targets.js';
import { draftRequest, exactTask, fieldChanged, fieldMatches, sameWindow } from './workflow.js';
import { ConversationLedger } from './ledger.js';
import { focusImage, zoomImage, type Lens } from './lens.js';
import { annotateFrame } from './som.js';
import type { ResponsesSocket } from './socket.js';
import { diagnostics, parseQuery, type Query } from './terminal.js';
import { Timing } from './timing.js';
import type { Trace } from './trace.js';
import { Navigation } from './navigation.js';
import { staticInstructions, turnDirectives } from './prompt.js';
import { cell, changedCells, dragEvidence, identical, mostlySame, sameEvidence, sameView, type Frame, type Observation } from './view.js';
import { inspectFill, pointChanged, VisualChecks, sameSurface, type FillCheck, type FillResult } from './visual.js';
import { AddressBlocked, opensTab } from './address.js';
import { Progress } from './progress.js';
import { Changed, NeedsDesktop, Taken, Unsent, followAction, type ObservationMode, type Phase, type Stage, type Surface, type World } from './world.js';
import { channel } from './input.js';
import { InputLanguageError } from './language.js';

export type Limits = { maxTurns?: number; timeoutMs?: number };
export type Options = Limits & { visualMarks?: boolean; computer?: ComputerHints; model: () => Promise<RelayConfig>; execute: boolean; instructions: string; trace?: Trace };

type Outcome =
  | { kind: 'done'; answer: string; evidence: string }
  | { kind: 'blocked'; reason: string }
  | { kind: 'planned'; actions: Input[] };
export type Result = (Outcome | { kind: 'stopped' | 'failed'; reason: string }) & { metrics: ReturnType<Session['status']> };

const silent: Stage = { phase() {}, show() {}, async review() {} };

function fillFeedback(result: FillResult) {
  const observation = {
    unavailable: 'The original pixels could not be compared. This is not evidence that the click failed.',
    'different view': 'The view changed. Inspect the original window and region.',
    leak: 'The new color was seen outside the intended boundary. Inspect the spill before any correction.',
    unchanged: 'The intended region still looks unchanged. Inspect the selected tool and color.',
    partial: 'Only part of the intended region changed. Inspect its boundaries and colors.',
    verified: 'The fill is visible inside the boundary.',
  }[result.result];
  return 'Fill click already sent once. ' + observation +
    ' Later actions were withheld. Inspect the fresh image, wait or zoom as needed. Do not repeat this click. Correct only a visible problem or use ask to explain what is unresolved.';
}

function isSelfContainedRequest(goal: string): boolean {
  // Quoted labels and literal field contents (e.g. an "IT" tab) are not pronouns.
  const text = goal.trim().replace(/^(?:請幫我|請|幫我)\s*/u, '').replace(/「[^「」]*」|"[^"]*"/gu, '…');
  return !!text && !/^(?:再|繼續|接著|然後|一樣|同樣|改成|換成)|(?:剛才|剛剛|上一個|上面|那個|這個|它|他|她|那裡|這裡)/u.test(text) &&
    !/\b(?:again|continue|same as before|that one|it|previous|undo that)\b/iu.test(text);
}

function missingView(text: string) {
  return /(?:看不到|找不到|無法(?:看見|看到|取得|讀取|擷取|找到)|没有看到|无法(?:获取|读取|看到|找到)).{0,16}(?:視窗|窗口|螢幕|屏幕|畫面|画面|截圖|截图)|(?:cannot|can't|could not|unable to|couldn't) (?:see|find|capture|read|locate).{0,36}(?:window|display|screen|screenshot)/iu.test(text);
}

const submitLabel = /\b(?:send|submit|delete|remove|pay|buy|ok|confirm|save|close|cancel)\b|送出|傳送|刪除|移除|付款|購買|確定|儲存|關閉|取消/iu;

function batchableControl(step: Input, item: Control): boolean {
  if (item.selectable || item.addressBar) return false;
  if (step.kind === 'type') return item.role === 'Edit' && fieldPurpose(item) !== 'message' &&
    !/[\r\n]/u.test(step.text) && matchesValue(item, '');
  return step.kind === 'click' && !step.hold.length && !step.localEdit && !step.effect && !submitLabel.test(item.label) &&
    (item.role === 'CheckBox' || item.role === 'RadioButton' || (item.role === 'Button' && !!item.toggle));
}

function batchMatch(seen: Frame, state: Observation, step: Input, item: Control) {
  const before = seen.controls, after = state.controls;
  if (!before || !after || !sameWindow(seen, state) || state.width !== seen.width || state.height !== seen.height ||
      after.width !== before.width || after.height !== before.height || after.pageUrl !== before.pageUrl ||
      state.scroll?.y !== seen.scroll?.y) return;
  // A tab switch can replace the form without changing the HWND or title.
  const selectedTabs = (items: Control[]) => items.filter(c => c.role === 'TabItem' && c.selected).map(c => c.label);
  if (!isDeepStrictEqual(selectedTabs(before.items), selectedTabs(after.items))) return;
  const current = unique(after, item.label, item.role);
  if (current && sameControl(current, item) && batchableControl(step, current) &&
      isDeepStrictEqual(center(current.rect), center(item.rect))) return current;
}

/** One request, from its first words to a checked result. The ledger carries over to follow-ups. */
export class Session {
  private readonly start = performance.now();
  private readonly timing = new Timing(this.start);
  private readonly stopping = new AbortController();
  private revision = new AbortController();
  private words: { text: string; final: boolean };
  private moreWords = Promise.withResolvers<void>();
  private readonly corrections: string[] = [];
  private readonly ledger: ConversationLedger;
  private rules = '';
  private readonly stage: Stage;
  readonly talk: Message[];
  private phase: Phase = 'starting';
  private phaseSince = performance.now();
  private active = '';
  private model?: RelayConfig;
  private socket?: ResponsesSocket;
  private computer?: Computer;
  private schema?: string;
  private turns = 0;
  private dispatched = 0;
  private modelMs = 0;
  private navigation?: Navigation;
  private borrowing = false;
  /** Terminals whose text could not be read here. Trying again would only cost time. */
  private readonly unreadable = new WeakSet<Surface>();
  private readonly trace: Trace;
  private readonly stats = {
    focusedFrames: 0, lensMs: 0, foregroundLoans: 0, recoveredViews: 0, grounded: 0, captures: 0, reusedFrames: 0, decodeMs: 0,
    firstActionMs: null as number | null, observeMs: 0, inputMs: 0, uiaMs: 0,
    directSteps: 0, flowSteps: 0, verifiedNumbers: 0, readbackMs: 0,
    terminalSubmissions: 0, terminalReady: 0, terminalWaitMs: 0, terminalReadback: '' as '' | 'uia' | 'ocr',
    localCompletions: 0, verifiedFields: 0, conditionWaits: 0, eventWakeups: 0, batchedKeys: 0,
    verifiedActions: 0, batchedRefs: 0, fastModelCalls: 0, methodHits: 0, methods: {} as Record<string, number>,
    learnedRoutes: 0, reusedSteps: 0, verifiedSelections: 0, unexpectedSelections: 0,
    dragsWithLocalChange: 0, unconfirmedDrags: 0, uncertainInputs: 0, strategyChanges: 0,
    verifiedFills: 0, refusedFills: 0, unconfirmedFills: 0, interruptedInputs: 0,
  };

  constructor(
    private readonly options: Options, goal: string,
    { stage = silent, talk, ledger, speaking = false }: { stage?: Stage; talk?: Message[]; ledger?: ConversationLedger; speaking?: boolean } = {},
  ) {
    this.stage = stage;
    this.trace = options.trace ?? (() => {});
    this.ledger = ledger ?? new ConversationLedger(talk);
    this.talk = this.ledger.turns;
    this.words = { text: goal, final: !speaking };
  }

  status() {
    return { phase: this.phase, target: this.active, turns: this.turns, dispatched: this.dispatched,
      ...this.stats, cuaCalls: this.computer?.calls ?? 0, captures: this.stats.captures + (this.computer?.captures ?? 0),
      ...this.timing.status(), borrowingFocus: this.borrowing, modelMs: Math.round(this.modelMs), elapsedMs: Math.round(performance.now() - this.start) };
  }

  stop() {
    this.stopping.abort();
  }

  /** New wishes replace whatever the model is still writing. */
  steer(correction: string) {
    if (this.stopping.signal.aborted || this.phase === 'closing') throw new AgentError('This task has already ended.');
    this.navigation?.cancel(false);
    this.corrections.push(correction);
    this.ledger.recordCorrection(correction);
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
    this.ledger.recordTurn(role, text);
  }

  async run(caller: AbortSignal, arrive: (signal: AbortSignal) => Promise<World>): Promise<Result> {
    const timeout = this.options.timeoutMs === undefined ? undefined : AbortSignal.timeout(this.options.timeoutMs);
    const signal = AbortSignal.any([caller, this.stopping.signal, ...(timeout ? [timeout] : [])]);
    let world: World | undefined;
    let outcome: Outcome | { kind: 'stopped' | 'failed'; reason: string };
    try {
      this.enter('starting');
      this.model = await this.options.model();
      signal.throwIfAborted();
      if (this.options.execute && this.options.computer) {
        this.computer = new Computer(this.options.computer, undefined, this.stage);
        // The tool catalogue and the visual window have independent driver sessions.
        // Drain both before cleanup, including when just one connection fails.
        const [catalogue, visual] = await Promise.allSettled([this.computer.start(signal), arrive(signal)]);
        if (visual.status === 'rejected') throw visual.reason;
        world = visual.value;
        if (catalogue.status === 'rejected') throw catalogue.reason;
      } else world = await arrive(signal);
      this.rules = staticInstructions(world, this.options.instructions, this.computer?.guide(false));
      this.socket = await modelSocket(this.model);
      void this.socket?.preconnect(signal);
      outcome = await this.loop(world, signal);
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted) outcome = { kind: 'stopped', reason: timeout?.aborted ? 'Time budget exhausted. Check any input already sent.' : 'Stopped. Check any input already sent.' };
      else if (error instanceof NeedsDesktop) outcome = { kind: 'blocked', reason: `${error.message} Check any input already sent. No unconfirmed input was repeated in the foreground.` };
      else outcome = { kind: 'failed', reason: error instanceof AgentError ? error.message : `Unexpected problem: ${error instanceof Error ? error.message : 'unknown'}` };
    }
    this.socket?.close();
    await this.computer?.close().catch(() => {});
    this.enter('closing');
    if (this.navigation?.finish(outcome.kind === 'done' && !!outcome.evidence && !this.corrections.length,
        !!this.stats.localCompletions && !!this.stats.verifiedFields)) this.stats.learnedRoutes++;
    for (const surface of world?.views.values() ?? []) {
      const counts = surface.counters?.();
      if (counts) {
        this.stats.captures += counts.captures;
        this.stats.reusedFrames += counts.reusedFrames;
        this.stats.uiaMs += counts.accessibilityMs;
        this.stats.decodeMs += counts.decodeMs;
        this.stats.methodHits += counts.methodHits ?? 0;
        for (const [name, count] of Object.entries(counts.methods ?? {})) {
          this.stats.methods[name] = (this.stats.methods[name] ?? 0) + count;
        }
      }
    }
    await world?.close().catch(() => {});
    const { requests, cancelledRequests } = this.timing.status();
    this.trace('end', { kind: outcome.kind, turns: this.turns, requests, cancelledRequests, inputs: this.dispatched,
      foregroundLoans: this.stats.foregroundLoans, modelMs: Math.round(this.modelMs), observeMs: this.stats.observeMs, inputMs: this.stats.inputMs,
      firstActionMs: this.stats.firstActionMs ?? undefined, terminalSubmissions: this.stats.terminalSubmissions,
      terminalWaitMs: this.stats.terminalWaitMs, uncertainInputs: this.stats.uncertainInputs, captures: this.stats.captures,
      dragsWithLocalChange: this.stats.dragsWithLocalChange, unconfirmedDrags: this.stats.unconfirmedDrags,
      verifiedFills: this.stats.verifiedFills, refusedFills: this.stats.refusedFills, unconfirmedFills: this.stats.unconfirmedFills,
      interruptedInputs: this.stats.interruptedInputs });
    if (outcome.kind === 'done') this.ledger.recordMilestone(brief({ done: outcome.answer, proof: outcome.evidence }));
    else this.tell('user', `[That task ended: ${outcome.kind === 'planned' ? 'plan only' : outcome.reason}]`);
    return { ...outcome, metrics: this.status() };
  }

  private surface(world: World): Surface {
    if (this.active === '@cua' && this.computer) return this.computer;
    const found = world.views.get(this.active);
    if (!found) throw new AgentError('The current view is gone.');
    return found;
  }

  private async assist(surface: Surface, signal: AbortSignal, step?: Input, target?: Control) {
    signal.throwIfAborted();
    this.navigation?.cancel();
    const acquired = (first = true) => {
      this.borrowing = true;
      if (first) this.stats.foregroundLoans++;
      this.stage.foreground?.(true, !!step && channel(step) === 'keyboard');
    };
    try { return await surface.assist!(signal, step, acquired, target); }
    finally {
      if (this.borrowing) this.stage.foreground?.(false);
      this.borrowing = false;
    }
  }

  /** Never transfer uncertain input. After a no-op the model must see the new frame and
   * choose a different approach before it can borrow focus. */
  private async act(world: World, step: Input, signal: AbortSignal, receipt: AbortSignal, learned: boolean, previous: Input[], target?: Control, fill = false) {
    const surface = this.surface(world);
    this.enter('acting');
    const started = performance.now();
    this.stats.firstActionMs ??= Math.round(started - this.start);
    let route = world.kind === 'desktop' ? 'foreground' : 'background';
    let reason = world.kind === 'desktop' ? 'desktop' : world.pageOnly ? 'page' : 'control';
    let delivered = false;
    let cause: string | undefined;
    let delivery = 'unknown';
    try {
      if (fill && !surface.holding) {
        route = 'field';
        if (!surface.fill || !target || step.kind !== 'type') throw new StepError('No verified background field is available.');
        await surface.fill(target, step.text, signal, receipt);
        delivered = true;
        return false;
      }
      // Console hosts can acknowledge background typing without putting text
      // in the shell. For ordinary mouse/keyboard input use the focused pane.
      const changeMethod = !target && (step.kind === 'drag' || (previous.length && previous.every(input => input.kind !== step.kind)));
      const alternative = surface.assist && (surface.holding || (!learned && (surface.preferFocus?.(step, target) || changeMethod)));
      if (alternative) reason = surface.holding ? 'held' : channel(step) === 'keyboard' ? 'keyboard' : 'pointer';
      if (!alternative) {
        try {
          const checkRoute = learned ? () => {
            if (!this.navigation?.current) throw new Changed('The saved route is no longer active.');
          } : undefined;
          await surface.perform(step, signal, checkRoute, target, receipt);
          delivered = true;
          return false;
        } catch (error) {
          if (!(error instanceof Unsent) || !surface.assist || learned) throw error;
          reason = 'refused';
        }
      }
      route = 'foreground';
      await this.assist(surface, signal, step, target);
      delivered = true;
      return true;
    } catch (error) {
      if (error instanceof Changed) {
        this.stats.interruptedInputs++;
        cause = error.reason;
        delivery = error.delivery;
      } else if (error instanceof Unsent) {
        cause = 'input refused';
        delivery = 'not sent';
      } else if (signal.aborted) cause = 'cancelled';
      else if (error instanceof NeedsDesktop) cause = 'receipt missing';
      throw error;
    } finally {
      const ms = Math.round(performance.now() - started);
      this.stats.inputMs += ms;
      this.trace('step', { turn: this.turns, view: this.active, kind: step.kind, route, reason,
        returned: delivered, delivery: delivered ? 'returned' : delivery, cause, ms });
    }
  }

  private async query(surface: Surface, query: Query, signal: AbortSignal, sent: () => void) {
    if (!surface.terminal || this.unreadable.has(surface)) return 'Terminal shortcut unavailable here. No input sent. Use normal mouse and keyboard actions.';
    this.enter('acting');
    const start = performance.now();
    let state = 'interrupted';
    let source: 'uia' | 'ocr' | undefined;
    let waitMs: number | undefined;
    let submitted = false;
    const focus = (active: boolean, first = false) => {
      this.borrowing = active;
      if (active) {
        this.stats.firstActionMs ??= Math.round(performance.now() - this.start);
        if (first) this.stats.foregroundLoans++;
      }
      this.stage.foreground?.(active, active);
    };
    try {
      const result = await followAction(this.stage, 'terminal', () => surface.terminal!(query, signal, () => {
        submitted = true;
        this.stats.terminalSubmissions++;
        this.dispatched++;
        sent();
      }, focus));
      this.stats.terminalWaitMs += result.waitMs;
      this.stats.terminalReadback = result.source;
      source = result.source;
      waitMs = result.waitMs;
      state = result.ready ? 'ready' : 'waiting';
      if (result.ready) this.stats.terminalReady++;
      return result.ready ? 'Submitted once. The prompt returned. Inspect the output, including errors.' :
        'Submitted once. Prompt not detected. Check the new screenshot for the result; do not assume failure.';
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof StepError) state = 'invalid area';
      if (!(error instanceof NeedsDesktop)) throw error;
      state = error instanceof Unsent ? 'not sent' : submitted ? 'submission unclear' : 'check draft';
      this.unreadable.add(surface);
      // Feed the actual delivery state back with a fresh observation. Never
      // turn an optional shortcut into a session policy or replay it here.
      return error instanceof Unsent ? error.message + ' No input sent. You can use ordinary mouse and keyboard actions instead.' :
        error.message + ' Inspect the current screen for any draft or result before proceeding.';
    } finally {
      const ms = Math.round(performance.now() - start);
      this.stats.inputMs += ms;
      this.trace('terminal', { turn: this.turns, view: this.active, state, submitted, source, waitMs, ms });
      if (this.borrowing) focus(false);
    }
  }

  private async look(world: World, signal: AbortSignal, settle = false, mode?: ObservationMode) {
    this.enter('looking');
    const start = performance.now();
    if (this.active !== '@cua' && world.follow) this.active = world.follow(this.active);
    const surface = this.surface(world);
    try {
      const frame = await surface.observe(signal, settle, mode);
      if (frame.controls && !frame.screen && this.active !== '@cua') {
        const { app, title } = frame.controls;
        this.ledger.anchoredWindow = { app:sanitizeLabel(app), title:sanitizeLabel(title, 120) };
      }
      this.stage.view?.(surface.target, frame.screen ? this.active : undefined);
      this.trace('look', { turn: this.turns, view: this.active, settle, ms: Math.round(performance.now() - start) });
      return frame;
    } catch (error) {
      if (!(error instanceof NeedsDesktop) || !surface.assist) throw error;
      const frame = await this.assist(surface, signal);
      if (!frame) throw error;
      this.stage.view?.(surface.target);
      return frame;
    } finally { this.stats.observeMs += Math.round(performance.now() - start); }
  }

  private async state(world: World, signal: AbortSignal) {
    const surface = this.surface(world);
    if (!surface.readState) return;
    const start = performance.now();
    this.enter('looking');
    try {
      const observation = await surface.readState(signal);
      if (observation) this.stage.view?.(surface.target);
      return observation;
    } finally { this.stats.observeMs += Math.round(performance.now() - start); }
  }

  /** A state-only read never authorizes a new pixel target. Rebind the original
   * control, then let the surface perform its usual last-moment delivery checks. */
  private async rebind(world: World, seen: Frame, step: Input, item: Control, signal: AbortSignal) {
    const surface = this.surface(world);
    try {
      const fresh = await this.state(world, signal);
      if (!fresh) return;
      const current = batchMatch(seen, fresh, step, item);
      // ego-lite requires a pixel-backed observation for edits and non-toggle clicks.
      if (!current || !surface.semanticInput || current.toggle) return current;
      const observed = await this.look(world, signal);
      if (surface === this.surface(world)) return batchMatch(seen, observed, step, item);
    } catch {
      signal.throwIfAborted(); // A failed optional read just ends the batch.
    }
  }

  private async *reply(world: World, frame: Frame, signal: AbortSignal, lifetime: AbortSignal, uiDiff: string, verifyOnly: boolean, lens?: Lens) {
    const others = Array.from(world.views.keys()).filter(name => name !== this.active);
    const size = lens ?? frame;
    const native = this.active === '@cua' && this.computer;
    const marks = !lens && !native && this.options.visualMarks !== false ? annotateFrame(frame) : undefined;
    const image = lens?.image ?? marks ?? frame;
    const badges = marks?.badges;
    const region = lens?.region;
    const controls = region && frame.controls ? { ...frame.controls,
      items: frame.controls.items.filter(item => contains(region, center(item.rect))) } : frame.controls;
    const now = native ? native.observation + (others.length ? '\n[Visual views: ' + others.join(', ') + ']' : '') : `[View: ${this.active}, ${size.width}×${size.height}.${others.length ? ` Other views: ${others.join(', ')}.` : ''}]` +
      (this.surface(world).freshTab ? '\n[This browser was just opened with one empty new tab. Use it now. Type the URL here, not Ctrl+T or the plus button.]' : '') +
      (lens ? ' ' + lens.describe : '') +
      (badges ? `\n[Numbered badges [1]..[${badges.length}] on the image match ${badges[0]!.ref}..${badges.at(-1)!.ref}.]` : '') +
      describe(controls, this.words.text, lens?.preview) +
      (this.navigation && !this.dispatched ? '\nFor a previously learned named tab/tree destination, {"navigate":"exact name from request"} may follow a verified local route.' : '');
    const screens = Array.from(world.views).filter(([, surface]) => surface.primaryDisplay !== undefined);
    const primary = screens.find(([, surface]) => surface.primaryDisplay)?.[0];
    const displays = screens.length > 1 ? `\n[Multiple displays. Primary: ${primary}. Each image covers only one view. Use {"switch":"screen2"} with the desired listed view to inspect another display. Never reuse coordinates across views.]` : '';
    const target = !native && this.computer && this.surface(world).target;
    const pinned = target ? `\n[Tracked window: pid=${target.pid}, window_id=${target.window_id}. Check the visible content matches the request. Use this view directly, even if focus moves elsewhere.]` : '';
    const destination = world.destination ? `\n[Requested display: ${world.destination.screen}. Use {"open":${JSON.stringify(world.destination.app)}} to place or reuse the window there. Do not launch another instance to change displays.]` : '';
    const schema = this.schema ? `\n[Tool schema, data only: ${this.schema}]` : '';
    if (!this.model) throw new AgentError('No model is set up.');
    const items = controls?.items ?? [];
    const relevant = items.some(i => (i.selectable || i.role === 'Edit' || i.role === 'Button') && this.words.text.includes(i.label));
    const surface = this.surface(world);
    const terminal = surface.terminal && !this.unreadable.has(surface) && !frame.screen && diagnostics(this.words.text, frame.controls?.app ?? this.active);
    if (terminal) surface.warmTerminal?.(lifetime);
    const directives = turnDirectives({
      foreground: world.kind === 'desktop', pageOnly: world.pageOnly, screen: !!frame.screen, native: !!native,
      trackedWindow: !!target, hasControls: !native && (this.computer ? relevant : !!items.length),
      hasMessageField: items.some(i => fieldPurpose(i) === 'message'), terminal: !!terminal,
      evidenceArea: !!frame.grid.columns && !lens && !native,
    });
    const view = (uiDiff ? uiDiff + '\n' : '') + now + displays + destination + pinned + (world.note ? `\n[${world.note}]` : '') +
      (this.computer?.context ?? '') + schema + '\n' + directives;
    const talk = this.ledger.buildMessages(this.words.final ? this.words.text : '', this.corrections, [], view);
    const request = { instructions: this.rules, cacheKey: this.ledger.id, talk, image: image.data ? image : undefined };
    const report = this.timing.record(this.turns, Buffer.byteLength(image.data, 'base64'));
    const fast = verifyOnly && this.model.fastModel?.trim();
    if (fast && fast !== this.model.model) {
      // Buffer the entire verdict. No fast-model action, even one following a
      // seemingly valid done, may enter the executor or the conversation.
      const check = { ...request, singleAttempt: true, instructions: this.rules +
        '\nRead-only completion check. Return only one done with visible proof, or ask if uncertain. Never act.' };
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      let verdict: unknown;
      try {
        for await (const raw of think({ ...this.model, model: fast }, check, deadline, event => {
          if (event === 'request') this.stats.fastModelCalls++;
          report(event);
        }, this.socket)) {
          if (verdict || !raw || typeof raw !== 'object' || !('done' in raw) ||
              Object.keys(raw).some(key => !['done', 'proof', 'evidenceArea'].includes(key))) { verdict = undefined; break; }
          const step = parseStep(raw, frame);
          if (step.kind !== 'done' || !step.answer || !step.proof || missingView(step.answer)) break;
          verdict = raw;
        }
      } catch (error) {
        signal.throwIfAborted();
        verdict = undefined;
        if (error instanceof RelayError && (error.status === 400 || error.status === 404)) {
          this.model = { ...this.model, fastModel: undefined };
        }
      }
      signal.throwIfAborted();
      if (verdict) { yield verdict; return; }
    }
    yield* think(this.model, request, signal, report, this.socket, this.options.execute && world.kind === 'window' && !frame.screen);
  }

  /** Repaints are wakeups, never proof. Bound both the number of reads and the
   * delay, since accessibility state can change without a visible repaint. */
  private async until(world: World, first: Frame, test: (frame: Frame) => boolean,
    revision: AbortSignal, signal: AbortSignal, pauses: number[]) {
    let frame = first;
    if (test(frame) || !first.controls) return frame;
    this.stats.conditionWaits++;
    const surface = this.surface(world);
    const waiting = AbortSignal.any([revision, signal]);
    for (const ms of pauses) {
      if (revision.aborted) break;
      try {
        if (surface.waitForChange) {
          if (await surface.waitForChange(ms, waiting)) this.stats.eventWakeups++;
        } else await delay(ms, undefined, { signal: waiting });
      } catch (error) { if (revision.aborted) break; throw error; }
      if (revision.aborted) break;
      frame = await this.look(world, signal);
      if (!sameWindow(first, frame) || test(frame)) break;
    }
    return frame;
  }

  /** Pages keep loading while the model thinks. Resolves to true once the image it got is out of date and the view is calm again. */
  private async outdated(world: World, seen: Frame, signal: AbortSignal, lifetime: AbortSignal) {
    const surface = this.surface(world);
    const since = performance.now();
    let last = seen.grid;
    let changedAt = since;
    let sampled = -Infinity;
    try {
      while (true) {
        // Start the live watch while the model is reading the first snapshot.
        const starting = surface.previewOnly;
        if (!starting && surface.waitForChange && mostlySame(last, seen.grid)) {
          if (!await surface.waitForChange(1000, signal)) continue;
          const gap = 80 - (performance.now() - sampled);
          if (gap > 0) await delay(gap, undefined, { signal });
        } else if (!starting) await delay(100, undefined, { signal });
        sampled = performance.now();
        // Cancelling a packed MCP observation tears down the live watch on some
        // drivers. Drain an in-flight read before acting; only a hard stop cancels it.
        signal.throwIfAborted();
        const now = await surface.peek(lifetime);
        // The first live read may finish after a fast reply. Even then, discard
        // a plan for a different window or a substantially different layout.
        if (starting && (surface.changedView || !mostlySame(seen.grid, now))) return true;
        if (!mostlySame(seen.grid, now) && mostlySame(last, now)) {
          if (signal.aborted) return false;
          surface.late?.(changedAt - since);
          return true;
        }
        if (!mostlySame(last, now)) changedAt = sampled;
        last = now;
      }
    } catch {
      return false;
    }
  }

  /** One exact goal, at most one background input, two independent state checks.
   * No foreground loan and no retry when the operation might already have landed. */
  private async direct(world: World, intent: Intent, signal: AbortSignal): Promise<Outcome | undefined> {
    if ('blocked' in intent) return {kind:'blocked',reason:intent.blocked};
    const surface = this.surface(world);
    const revision = this.revision.signal;
    const turn = AbortSignal.any([signal, revision]);
    const { input, target, check } = intent;
    this.turns++;
    try {
      if (input) {
        this.enter('acting');
        const start = performance.now();
        this.stats.firstActionMs ??= Math.round(start - this.start);
        try {
          await followAction(this.stage, input.kind, () => surface.perform(input, turn, undefined, target, signal));
        } finally { this.stats.inputMs += Math.round(performance.now() - start); }
        this.dispatched++;
        this.stats.directSteps++;
        if (target) this.stats.grounded++;
      }
      const read = async () => check(await this.state(world,signal) ?? await this.look(world,signal));
      let met = await read();
      if (input && met === false) {
        this.stats.conditionWaits++;
        for (const ms of [50,110,220,420]) {
          await delay(ms,undefined,{signal:turn});
          met = await read();
          if (met !== false) break;
        }
      }
      if (revision.aborted) return;
      if (met !== true) {
        if (input && target && met === false) surface.feedback?.(target, false);
        return { kind: 'blocked', reason: input ? '已送出一次，但未確認目標狀態，沒有重送。' : '畫面已改變，無法核對原本的狀態。' };
      }
      const stable = !input || await read();
      if (revision.aborted) return;
      if (!stable) return { kind: 'blocked', reason: '結果未能穩定讀回，沒有重送。' };
      if (input && target) surface.feedback?.(target, true);
      this.stats.verifiedActions++;
      this.stats.localCompletions++;
      this.tell('user', this.words.text);
      this.tell('assistant', brief({ done: intent.answer, proof: intent.proof }));
      return { kind: 'done', answer: intent.answer, evidence: intent.proof };
    } catch (e) {
      signal.throwIfAborted();
      if (revision.aborted) return;
      if (e instanceof Changed || e instanceof StepError || e instanceof NeedsDesktop) return { kind: 'blocked', reason: e.message };
      throw e;
    }
  }

  private async loop(world: World, signal: AbortSignal): Promise<Outcome> {
    const maxTurns = this.options.maxTurns ?? Infinity;
    // Only finalized speech can become a durable goal. Local completions also pass here.
    const waitingForSpeech = !this.words.final;
    if (!waitingForSpeech) this.ledger.recordGoal(this.words.text);
    this.active = world.views.keys().next().value ?? '@cua';
    let told = '';
    let toldAll = false;
    let delivered = 0;
    const said: string[] = [];
    let still = 0;
    const progress = new Progress();
    let visual = new VisualChecks();
    const reconcileFill = (phase: 'recheck' | 'completion', frame: Frame, result: FillResult) => {
      this.trace('verification',{turn:this.turns,kind:'fill',phase,...result});
      const change = visual.updateFill(frame,result.result === 'verified');
      this.stats.verifiedFills += change;
      this.stats.unconfirmedFills -= change;
      if (result.result !== 'verified') this.tell('user','[' + fillFeedback(result) + ']');
      else if (change > 0) this.tell('user','[The previous fill is now visible inside its boundary. No click was repeated. Inspect the result before continuing.]');
    };
    let pendingDrag: { alias: string; before: Frame; step: Extract<Input, { kind: 'drag' }>; partial: boolean } | undefined;
    let unsupportedClaims = 0;
    let unconfirmed: Input[] = [];
    let editCandidate: { frame: Frame; at: Point } | undefined;
    let pendingZoom: { alias: string; frame: Frame; area: Extract<Step, { kind: 'zoom' }>['area'] } | undefined;
    let previousLensView: string | undefined;
    let remaining: Condition[] = [];
    let task: ReturnType<typeof exactTask>;
    let requested: ReturnType<typeof exactTask>;
    let draftOnly = false;
    let direct = false;
    let fromMemory = false;
    let selectedPage: Control | undefined;
    let pendingDestination: ((frame: Frame) => boolean) | undefined;
    const filled: Extract<Condition, { field: string }>[] = [];
    let confused = 0;
    let unsettled = 0;
    let chatty = 0;
    let renewed = false;
    const inspected = new Set<string>();
    let recovered = false;
    const plan: Input[] = [];
    const see = (settle = false, mode?: ObservationMode) => this.look(world, signal, settle, mode);
    let uiDiff = '';
    let pendingVerify = false;
    const independent = world.kind === 'window' && this.options.execute && this.words.final && !this.corrections.length &&
      (!this.talk.length || isSelfContainedRequest(this.words.text));
    // A standing instruction can override an exact action. Learned routes are already keyed by instructions.
    const allowExact = independent && !this.options.instructions.trim();
    const eligible = (goal: string) => world.views.size === 1 || (goal !== this.words.text &&
      Array.from(world.views.values()).filter(v => v.primaryDisplay === undefined).length === 1);
    const focused = world.views.get(this.active);
    if (independent && focused?.promptVisible && focused.target?.app_name) {
      const name = windowRequest(this.words.text, focused.target.app_name, '');
      if (eligible(name) && /^(?:確認|檢查)(?:目前)?(?:終端機|命令列)?(?:是否)?(?:已)?(?:回到|出現)(?:空白)?提示(?:字元|符號)[。？?]?$/u.test(name)) {
        this.enter('looking');
        this.stage.view?.(focused.target);
        const start = performance.now();
        const visible = await focused.promptVisible(signal);
        this.stats.observeMs += Math.round(performance.now()-start);
        if (visible && !this.corrections.length) {
          this.turns++;
          this.stats.terminalReadback = 'uia';
          this.stats.verifiedActions++;
          this.stats.localCompletions++;
          const answer = '目前可見空白的命令提示字元。';
          const proof = '已連續兩次讀取同一終端機的末行，未輸入指令。';
          this.tell('user',this.words.text);
          this.tell('assistant',brief({done:answer,proof}));
          return {kind:'done',answer,evidence:proof};
        }
      }
    }
    // Native UIA state alone is read-only. A page can additionally re-resolve
    // named DOM elements or its own viewport on the execution side.
    if (allowExact && focused && (queryHint(this.words.text) || (focused.semanticInput && pageHint(this.words.text)))) {
      const state = await this.state(world,signal);
      if (state?.controls && !this.corrections.length && !diagnostics(this.words.text,state.controls.app)) {
        const name = windowRequest(this.words.text,state.controls.app,state.controls.title);
        const intent = eligible(name) && localIntent(name,state);
        if (intent && ('blocked' in intent || !intent.input || focused.semanticInput)) {
          const result = await this.direct(world,intent,signal);
          if (result) return result;
        }
      }
    }
    let frame = await see(false,allowExact && toggleHint(this.words.text) ? 'snapshot' : undefined);
    // Never replay across windows, on a desktop overview, or after a correction during observation.
    const goal = frame.controls ? windowRequest(this.words.text, frame.controls.app, frame.controls.title) : this.words.text;
    if (independent && eligible(goal) && !frame.screen && !this.corrections.length) {
      const start = performance.now();
      const terminal = diagnostics(this.words.text, frame.controls?.app ?? this.active);
      if (allowExact && !terminal) {
        const intent = localIntent(goal, frame);
        if (intent) {
          const result = await this.direct(world, intent, signal);
          if (result) return result;
          frame = await see();
        } else {
          task = exactTask(goal, frame);
          draftOnly = !!draftRequest(goal);
          if (task?.fields && task.matches(frame)) {
            const confirmed = await see();
            if (!this.corrections.length && task.stable(frame,confirmed)) {
              const answer = /[\u3400-\u9fff]/u.test(goal[0]!) ? '欄位內容已符合要求，未重複輸入或送出。' :
                'The requested text was already in place. No input or submission was needed.';
              this.stats.localCompletions++;
              this.stats.verifiedFields += task.fields.length;
              this.tell('user',this.words.text);
              this.tell('assistant',brief({done:answer,proof:task.proof}));
              return {kind:'done',answer,evidence:task.proof};
            }
            frame = confirmed;
            task = undefined;
          }
          if (!this.corrections.length && draftOnly && (!this.surface(world).fill || !task?.fields?.every(f =>
            matchesValue(unique(frame.controls,f.field,'Edit'),'')))) {
            return {kind:'blocked',reason:'無法確認唯一且空白的輸入欄位，已保留原有內容，未送出。'};
          }
        }
      }
      if (!terminal && !this.corrections.length && world.views.size === 1) {
        this.navigation = await Navigation.start(this.surface(world), frame, this.words.text, this.options.instructions, signal,
          task?.fields?.map(f => f.field));
      }
      if (task?.route && task.route.length <= maxTurns) remaining.push(...task.route);
      else if (task?.fields && task.fields.length <= maxTurns && this.surface(world).fill &&
          task.fields.every(f => matchesValue(unique(frame.controls, f.field, 'Edit'), ''))) {
        // No navigation inference. Every named destination must already be visible and empty.
        remaining.push(...task.fields);
      }
      direct = remaining.length > 0;
      if (direct) requested = task;
      this.stats.uiaMs += Math.round(performance.now() - start);
    }
    while (true) {
      signal.throwIfAborted();
      if (this.corrections.length !== delivered) {
        uiDiff = '';
        pendingVerify = false;
        inspected.clear();
        recovered = false;
        this.navigation?.cancel(false);
        progress.clear();
        visual = new VisualChecks();
        pendingDrag = undefined;
        still = unsupportedClaims = 0;
        unconfirmed = [];
        editCandidate = undefined;
        pendingZoom = undefined;
        previousLensView = undefined;
        remaining = [];
        task = undefined;
        requested = undefined;
        draftOnly = false;
        fromMemory = false;
        selectedPage = undefined;
        pendingDestination = undefined;
        filled.length = 0;
      }
      const { text, final } = this.words;
      if (final) {
        if (!toldAll && waitingForSpeech) this.ledger.recordGoal(text);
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

      if (this.turns >= maxTurns) return { kind: 'blocked', reason: 'Turn budget exhausted. The task may be incomplete.' };
      this.turns++;
      const revision = this.revision.signal;
      const stale = new AbortController();
      const begun = new AbortController();
      const turn = AbortSignal.any([signal, revision, stale.signal]);
      const seen = frame;
      if (seen.screen) inspected.add(this.active);
      if (this.active === '@cua' && this.computer?.desktop && process.platform === 'win32') {
        for (const [name, surface] of world.views) if (surface.primaryDisplay) inspected.add(name);
      }
      const initialView = this.active;
      const initialSurface = this.surface(world);
      let checkpoint: Frame | undefined;
      let fillCheck: FillCheck | undefined;
      let verifyPoint: Point | undefined;
      let pixelClicked = false;
      let proposed: unknown;
      let changedDrags = 0;
      let interrupted = false;
      let uncertainDelivery = false;
      const written: string[] = [];
      const steps: Step[] = [];
      const continuation = remaining.shift();
      let reuse = !continuation && this.turns < maxTurns ? this.navigation?.next() : undefined;
      const local = !!(reuse || continuation);
      if (draftOnly && !continuation) return {kind:'blocked',reason:'未能確認完整草稿，已停止，未送出。'};
      let condition = continuation;
      let expected: Control | undefined;
      const batch = new Set<Control>();
      const batchedToggles: Control[] = [];
      const edits: { item: Control; text: string }[] = [];
      let writing: Control | undefined;
      let draft: { item: Control; field: string; text: string } | undefined;
      let readback: Readback | undefined;
      let acted = 0;
      let assisted = false;
      let guided = false;
      let waited = false;
      let submitted = false;
      let finish: Extract<Step, { kind: 'done' | 'ask' }> | undefined;
      let fact = '';
      let ended = 'reply complete';
      const encoding = performance.now();
      const began = encoding;
      const zoom = pendingZoom;
      pendingZoom = undefined;
      let lens: Lens | undefined;
      if (!local && final && this.active !== '@cua') {
        const surface = this.surface(world);
        if (zoom) {
          if (zoom.alias === this.active && sameView(zoom.frame, seen) && zoom.frame.document === seen.document &&
              zoom.frame.controls?.app === seen.controls?.app && zoom.frame.controls?.title === seen.controls?.title) {
            lens = await zoomImage(seen, zoom.area, surface, signal);
          }
          if (!lens) uiDiff = '[Zoom unavailable or view changed. Inspect the full image instead.]';
        } else if (editCandidate?.frame === seen) {
          const [x,y] = editCandidate.at;
          lens = await zoomImage(seen, [Math.max(0,x-160), Math.max(0,y-160), Math.min(seen.width,x+160), Math.min(seen.height,y+160)], surface, signal);
        } else if (previousLensView !== this.active && !this.corrections.length) {
          // Leave a full view after a detail turn (e.g. for a drag), but a
          // matching target may first appear many turns into the task.
          lens = await focusImage(seen, text, surface, signal);
        }
      }
      previousLensView = lens ? this.active : undefined;
      if (revision.aborted) { this.turns--; frame = await see(); continue; }
      this.stats.lensMs += Math.round(performance.now() - encoding);
      if (lens) this.stats.focusedFrames++;
      this.enter(local ? 'acting' : 'thinking');
      let nativeStep = false;
      // Cancel once for a real layout change. On a dynamic view let the next
      // answer finish, but never send an action against the superseded layout.
      let superseded = false;
      const watching = this.active !== '@cua' && !local && final ? this.outdated(world, seen, AbortSignal.any([turn, begun.signal]), signal).then(late => {
        superseded = late;
        if (late && !renewed) stale.abort();
      }) : undefined;
      try {
        const source = reuse ? [reuse] : continuation ? [{}] : this.reply(world, seen, turn, signal, uiDiff, pendingVerify, lens);
        pendingVerify = false;
        uiDiff = '';
        for await (let raw of source) {
          proposed = raw;
          if (!written.length) {
            begun.abort();
            await watching;
            turn.throwIfAborted();
            if (!local) this.schema = undefined;
          }
          if (superseded && !(raw && typeof raw === 'object' && 'done' in raw && Object.keys(raw).every(k => ['done', 'proof', 'evidenceArea'].includes(k)))) {
            throw new Changed('The view changed during planning. No action was sent.');
          }
          // A stroke has its own readback. A later, non-drag operation needs
          // the new view and its own references before it can be planned.
          if (checkpoint && !(raw && typeof raw === 'object' && 'drag' in raw)) { ended = 'drag readback'; break; }
          if (batch.size && !(raw && typeof raw === 'object' && ('click' in raw || 'type' in raw || 'done' in raw || 'ask' in raw))) {
            ended = 'look first';
            fact = 'Earlier steps ran. Remaining steps need a fresh frame.';
            break;
          }
          let command = computerAction(raw);
          // Native launches otherwise bypass window reuse and monitor selection.
          if (command && 'cua' in command && command.cua === 'launch_app' && world.destination?.nativeLaunch(command.args)) {
            if (!final || acted || nativeStep) { ended = 'look first'; break; }
            raw = { open: world.destination.app };
            command = undefined;
          }
          if (nativeStep && !command) { ended = 'native call'; break; }
          if (command) {
            if (!this.computer) throw new StepError('Native tools are not available in this restricted session. Use the scoped visual view.');
            if (!final || acted) { ended = 'look first'; break; }
            this.navigation?.cancel(false);
            remaining = [];
            task = undefined;
            progress.clear();
            this.timing.mark('validStepMs');
            this.enter('acting');
            written.push(brief('cua' in command ? {cua:command.cua} : 'locate' in command ? {locate:'[page]'} : command));
            const started = performance.now();
            turn.throwIfAborted();
            // A correction discards the unsent tail, not the receipt of an action in flight.
            if (this.active !== '@cua') this.computer.track(this.surface(world).target);
            const lease = this.options.computer?.lease;
            const held = lease?.held;
            const receipt = await this.computer.execute(command, signal, turn);
            if (!held && lease?.held) this.stats.foregroundLoans++;
            this.stats.inputMs += Math.round(performance.now() - started);
            this.trace('step', { turn: this.turns, kind: 'cua' in command ? command.cua : 'describe' in command ? 'describe' : 'locate', route: 'driver',
              delivery: this.computer.delivery, sent: receipt.dispatched, uncertain: !!receipt.uncertain, ms: Math.round(performance.now() - started) });
            if ('describe' in command && this.active !== '@cua' && this.surface(world).target) {
              // A schema has no pixels and must not replace the selected visual window.
              this.schema = this.computer.latest;
              ended = 'tool schema';
              break;
            }
            if (receipt.dispatched) {
              this.stats.firstActionMs ??= Math.round(started - this.start);
              this.dispatched++;
            }
            this.active = '@cua';
            nativeStep = true;
            if ((receipt.uncertain || this.computer.needsObservation) && !turn.aborted) {
              if (receipt.uncertain) this.stats.uncertainInputs++;
              this.enter('looking');
              await this.computer.checkInput(turn);
            }
            if (!receipt.more || turn.aborted) { ended = 'native call'; break; }
            this.enter('thinking');
            continue;
          }
          const query = parseQuery(raw);
          if (query) {
            progress.clear();
            if (!final) continue;
            if (acted) { ended = 'look first'; break; } // Inspect the preceding action before trying a shortcut.
            if (!this.options.execute) {
              plan.push({ kind: 'type', text: query.terminal }, { kind: 'key', chord: { key: 'enter', hold: [] } });
              break;
            }
            this.timing.mark('validStepMs');
            this.timing.mark('firstInputMs');
            written.push(brief({ terminal: query.terminal }));
            ended = 'terminal shortcut';
            fact = await this.query(this.surface(world), query, turn, () => {
              submitted = true;
              acted++;
            });
            break;
          }
          if (raw && typeof raw === 'object' && 'navigate' in raw) {
            if (!this.navigation || typeof raw.navigate !== 'string' || Object.keys(raw).length !== 1 || written.length) {
              throw new StepError('No compatible route. Use controls from the current image.');
            }
            reuse = this.navigation.routeTo(raw.navigate);
            if (!reuse) throw new StepError('Route is no longer valid. Inspect the image.');
          }
          if (reuse) pendingDestination ??= this.navigation?.destination(seen);
          const flow = parseFlow(raw, text);
          if (flow) {
            if (written.length || !seen.controls || !final) throw new StepError('Start a flow only on a fresh view with controls.');
            [condition, ...remaining] = flow;
          }
          if (!condition && !reuse) task = undefined;
          if (condition && 'field' in condition) {
            if (this.corrections.length) throw new StepError('Use the revised request, not a prior form workflow.');
            if (fromMemory && !this.navigation?.atForm) throw new StepError('The saved form route was disabled.');
            for (const f of remaining) {
              if (!('field' in f)) continue;
              const hits = seen.controls?.items.filter(c => c.role === 'Edit' && c.label === f.field) ?? [];
              if (hits.length && (hits.length !== 1 || !matchesValue(hits[0], ''))) {
                throw new StepError('The form contains an ambiguous or non-empty destination. Do not overwrite it.');
              }
            }
          }
          const action = reuse ?? (condition ? resolveCondition(condition, seen) : lens ? lens.restore(raw) : raw);
          const resolved = ground(action, seen);
          const step = parseStep(resolved.raw, seen);
          const plain = step.kind === 'click' && !step.hold.length;
          let target = resolved.item ?? (plain ? toggleAt(seen.controls, step.at) : undefined);
          // A previous click may have changed the tool or the pixels around a
          // subsequent target. Its image belongs to the next decision only.
          if (pixelClicked && isInput(step) && step.kind !== 'key' && (step.kind !== 'type' || step.at)) {
            ended = 'look first';
            fact = 'Previous click sent once. Later pointer actions were not sent. Inspect this fresh frame and choose the next target.';
            break;
          }
          if (step.kind === 'click' && (step.effect || !target) && acted) { ended = 'look first'; break; }
          if (step.kind === 'click' && step.effect === 'fill' &&
              (target || seen.controls?.items.some(item=>contains(item.rect,step.at)))) {
            visual.record('unsent click',this.surface(world),seen,step.at,false);
            throw new StepError('Use a fill point on the visible surface, outside controls.');
          }
          const canBatch = resolved.item && isInput(step) && !seen.screen && !!this.surface(world).readState &&
            !condition && !reuse && !(raw && typeof raw === 'object' && 'readNumber' in raw) &&
            batchableControl(step, resolved.item) && unique(seen.controls, resolved.item.label, resolved.item.role) === resolved.item;
          if ((resolved.item && (acted || plan.length)) || (acted && target?.toggle) || (batch.size && isInput(step))) {
            if (!canBatch || !resolved.item || !isInput(step) || !acted || assisted || batch.size !== acted ||
                batch.size >= 6 || batch.has(resolved.item)) {
              ended = 'look first';
              fact = 'Earlier steps ran. Remaining steps need a fresh frame.';
              break;
            }
            target = await this.rebind(world, seen, step, resolved.item, turn);
            turn.throwIfAborted();
            if (!target) {
              ended = 'layout changed';
              fact = 'The view changed after earlier batched steps. Remaining steps were not sent. Inspect this frame.';
              break;
            }
          }
          const candidate = editCandidate;
          if (step.kind === 'click' && step.localEdit && (!plain || acted || target || candidate?.frame !== seen || !this.surface(world).assist ||
              step.at.some((v, axis) => Math.abs(v - candidate.at[axis]!) > 2 * cell) ||
              !pixelArea(seen.controls, step.at))) {
            throw new StepError('No matching unconfirmed pixel edit. Inspect the current view first.');
          }
          if (step.kind === 'zoom' && (!final || acted)) { ended = 'look first'; break; }
          if (step.kind === 'drag' && acted && !checkpoint) {
            ended = 'look first';
            fact = 'Inspect the new tool, selection or popup first. The drag and later actions were not sent.';
            break;
          }
          const read = parseReadback(raw, text);
          if (read && (step.kind !== 'click' || written.length || !final)) throw new StepError('Use readNumber on a single click.');
          if (!local) this.timing.mark('validStepMs');
          steps.push(step);
          written.push(brief(condition ?? (lens ? action : raw)));
          turn.throwIfAborted();
          if (isGuidance(step)) {
            if (world.kind === 'window' && !seen.screen && !['say', 'style', 'clear'].includes(step.kind)) throw new StepError('This window has no screen coordinates. Describe the location in words instead.');
            guided = true;
            if (step.kind === 'say') {
              said.push(step.text);
              this.ledger.recordMilestone(brief({ say: step.text }));
            } else if ('label' in step && step.label) said.push(step.label);
            this.stage.show(step, seen);
          } else if (isInput(step)) {
            if (!final) continue;
            if (!this.options.execute) {
              plan.push(step);
              continue;
            }
            if (!acted && (step.kind === 'type' || (step.kind === 'key' && step.chord.key === 'enter')) &&
                unconfirmed.some(input => isDeepStrictEqual(input, step))) {
              throw new StepError('The last identical input is unconfirmed. I will look again instead of repeating it. Check the draft, prompt or output before continuing.');
            }
            if (this.surface(world).freshTab && opensTab(step, seen)) {
              ended = 'tab exists';
              fact = 'The launch already supplied the requested empty new tab. No extra tab or later steps were sent. Use this tab for the URL.';
              break;
            }
            const surface = this.surface(world);
            if (step.kind === 'click' && visual.uncertain(surface,seen,step.at)) {
              // This belongs to the existing receipt. A second label on the
              // same target must not create another outstanding edit.
              ended = 'unconfirmed click';
              fact = 'This click may have arrived. Inspect the original result without repeating it. No new click or later step was sent.';
              remaining = [];
              task = undefined;
              this.navigation?.cancel(false);
              break;
            }
            if (step.kind === 'click' && !target && !acted) {
              const check = await visual.click(step,seen,surface,turn,async () => {
                const current = await see(false,'verify controls');
                if (this.active !== initialView || this.surface(world) !== surface) return;
                // A new region's preflight may be the first usable observation
                // of the previous edit. Check it before replacing the crop.
                if (visual.fillPending) {
                  const prior = await visual.confirm(surface,current,turn);
                  turn.throwIfAborted();
                  if (prior?.result === 'verified') reconcileFill('recheck',current,prior);
                }
                return current;
              });
              turn.throwIfAborted();
              if (typeof check === 'string') {
                this.trace('verification', {turn:this.turns, kind:'fill', phase:'before', result:check, delivery:'not sent'});
                this.stats.refusedFills++;
                visual.record('fill',surface,seen,step.at,false);
                ended = 'fill refused';
                fact = (check === 'open' ? 'The connected region reaches the outside margin. Inspect and close the gap before filling.' :
                  check === 'changed' ? 'The region changed since the last observation. Inspect its boundary again.' :
                  'Cannot verify the boundary in the original image. Inspect a lossless view of the whole region.') +
                  ' No click or later action was sent. Do not claim the requested fill is complete.';
                break;
              }
              fillCheck = check;
              if (fillCheck) this.trace('verification', {turn:this.turns, kind:'fill', phase:'before', result:'closed', expected:fillCheck.region.count});
            }
            if (step.kind === 'drag' && pendingDrag?.alias === this.active && isDeepStrictEqual(pendingDrag.step.path, step.path)) {
              throw new StepError('That gesture is still unconfirmed. Inspect the result and do not replay it.');
            }
            if (!local) this.timing.mark('firstInputMs');
            if (condition && 'field' in condition) writing = resolved.item;
            if (!writing && step.kind === 'type' && target && fieldPurpose(target) === 'message') {
              if (/[\r\n]/u.test(step.text)) throw new StepError('A line break could send the message. Enter the draft separately and inspect it first.');
              if (matchesValue(target,'')) draft = {item:target,field:target.label,text:step.text};
            }
            const useValue = !!writing || (step.kind === 'type' && (!!draft || !!canBatch) && text.includes(step.text) && !!this.surface(world).fill);
            if (world.kind === 'desktop') this.stage.foreground?.(true, channel(step) === 'keyboard');
            try {
              assisted = (await followAction(this.stage, reuse ? 'navigate' : step.kind, () =>
                this.act(world, step, turn, signal, !!reuse, acted ? [] : unconfirmed, target, useValue))) || assisted;
            } finally {
              if (world.kind === 'desktop') this.stage.foreground?.(false);
            }
            if (step.kind === 'key' && step.following) this.stats.batchedKeys += step.following.length + 1;
            if (target) this.stats.grounded++;
            if (reuse) this.stats.reusedSteps++;
            else if (pendingDestination?.(seen)) pendingDestination = undefined; // Continued from the verified destination.
            this.dispatched++;
            acted++;
            visual.sent(step);
            if (step.kind === 'click') {
              visual.record('unsent click',surface,seen,step.at,true);
            }
            if (step.kind === 'click' && !canBatch) {
              pixelClicked = true;
              if (step.effect === 'change' || step.localEdit) verifyPoint = step.at;
            }
            if (step.kind === 'drag') {
              const before = checkpoint ?? seen;
              this.navigation?.cancel(false);
              checkpoint = await see();
              let evidence = dragEvidence(before, checkpoint, step.path, step.effect);
              // Rendering can lag behind mouse-up. Wait only for a new
              // observation. Never issue another drag to test delivery.
              if ((evidence.effect === 'unchanged' || evidence.effect === 'partial') && !revision.aborted) {
                checkpoint = await see(true);
                evidence = dragEvidence(before, checkpoint, step.path, step.effect);
              }
              const {effect} = evidence;
              this.trace('verification', { turn:this.turns, kind:'drag', phase:'after', ...evidence });
              if (effect !== 'path' && effect !== 'endpoints') {
                this.stats.unconfirmedDrags++;
                if (!pendingDrag?.partial) pendingDrag = { alias: initialView, before, step, partial:effect !== 'unchanged' };
                fact = 'Drag sent once. ' + (effect === 'unchanged' ? 'No visible change along its path or at both ends.' :
                  effect === 'partial' ? 'Only part of the requested gesture is visible. Check both ends and any missing segments.' :
                  'The view changed or local pixels could not be compared.') +
                  ' Later actions were not sent. Check the actual target area, focus, tool state and overlays. Try another approach. Do not replay the drag automatically.';
                ended = 'drag readback';
                break;
              }
              if (pendingDrag?.alias === this.active && !pendingDrag.partial) pendingDrag = undefined;
              changedDrags++;
              this.stats.dragsWithLocalChange++;
              visual.watch(surface,before,step);
              if (effect === 'endpoints') {
                ended = 'drop readback';
                fact = 'Both endpoints changed. Inspect the actual destination before continuing. Later actions were not sent.';
                break;
              }
              if (effect === 'path' && !revision.aborted) {
                const result = await visual.stroke(step,checkpoint,surface,turn,async () => {
                  this.trace('verification',{turn:this.turns,kind:'boundary',phase:'reread',result:'unavailable'});
                  checkpoint = await see();
                  turn.throwIfAborted();
                  if (surface === this.surface(world) && dragEvidence(before,checkpoint,step.path,step.effect).effect === 'path') return checkpoint;
                });
                if (result) {
                  this.trace('verification',{turn:this.turns,kind:'boundary',phase:'after',result});
                  if (result !== 'closed') {
                    ended = 'boundary unconfirmed';
                    fact = 'The outline may be open or its boundary could not be verified. Inspect the joins at high detail. No later actions were sent.';
                    break;
                  }
                }
              }
              if (!mostlySame(before.grid, checkpoint.grid) || revision.aborted) {
                ended = 'layout changed';
                fact = 'The layout changed during the drag. Inspect the new view before continuing.';
                break;
              }
            }
            if (condition) {
              this.stats.flowSteps++;
              if (local && direct && task) this.stats.directSteps++;
            }
            if (step.kind === 'click' && resolved.item?.selectable && !resolved.item.selected) expected = resolved.item;
            if (canBatch && resolved.item && target) {
              if (batch.size) this.stats.batchedRefs++;
              batch.add(resolved.item);
              if (step.kind === 'type') edits.push({ item: target, text: step.text });
            }
            if (plain && target && (target.toggle || canBatch)) batchedToggles.push(target);
            readback = read;
            if (this.surface(world).changedView) { ended = 'window changed'; break; }
            if (reuse || condition || readback || expected || (batchedToggles.length && !canBatch) ||
                (resolved.item && ['TabItem', 'TreeItem', 'MenuItem', 'Hyperlink'].includes(resolved.item.role)) ||
                (step.kind === 'type' && target && fieldPurpose(target) === 'message')) { ended = 'verify control'; break; }
            if (fillCheck || verifyPoint || (step.kind === 'click' && step.effect === 'tool')) {
              ended = 'visual readback';
              break;
            }
          } else if (step.kind === 'open') {
            if (!this.options.execute) return { kind: 'blocked', reason: `Planning only. The first step is to open ${step.app}.` };
            this.enter('acting');
            this.stats.firstActionMs ??= Math.round(performance.now() - this.start);
            const previous = this.active;
            this.active = await followAction(this.stage, step.kind, () =>
              world.open(step.app, step.fresh, turn, { title: step.title, existing: step.existing, elevated: step.elevated }));
            if (world.kind === 'window' && this.active === previous) {
              fact = 'The requested window is already the current view. No additional window was opened. Use this view or find a different existing window. Reopening does not elevate privileges.';
            } else {
              this.dispatched++;
              acted++;
              fact = `Now viewing ${step.app}.`;
            }
            ended = 'opened app';
            break;
          } else if (step.kind === 'switch') {
            if (!world.views.has(step.target)) throw new StepError(`Unknown view ${step.target}.`);
            await followAction(this.stage, step.kind, async () => world.select?.(step.target, turn));
            this.active = step.target;
            fact = `Now showing ${step.target}.`;
            ended = 'switched view';
            break;
          } else if (step.kind === 'zoom') {
            if (seen.screen || !seen.data || seen.mimeType !== 'image/png' || this.active === '@cua') {
              throw new StepError('Zoom requires a visual window image.');
            }
            pendingZoom = { alias: this.active, frame: seen, area: step.area };
            ended = 'zoom';
            break;
          } else if (step.kind === 'wait') {
            waited = true;
            this.stage.rest?.(step.ms);
            await followAction(this.stage, step.kind, () => delay(step.ms, undefined, { signal: turn }));
          } else if (step.kind === 'review') {
            if (!this.options.execute) continue;
            this.enter('reviewing');
            await this.stage.review(step.text, turn);
          } else {
            finish = step;
            ended = step.kind;
            break;
          }
          if (!reuse) this.enter('thinking');
        }
        confused = 0;
      } catch (error) {
        remaining = [];
        task = undefined;
        fromMemory = false;
        this.navigation?.cancel(!revision.aborted);
        signal.throwIfAborted();
        ended = stale.signal.aborted ? 'view changed while thinking' : revision.aborted && !(error instanceof AgentError) ? 'new words' :
          error instanceof InputLanguageError ? 'keyboard layout' : error instanceof Changed ? error.reason :
          error instanceof Unsent ? 'input not accepted' : error instanceof NeedsDesktop ? 'delivery unclear' : error instanceof StepError ? 'invalid step' : 'error';
        if (stale.signal.aborted) this.turns--;
        else if (revision.aborted && !(error instanceof AgentError)) fact = acted ? 'New words from the user. Your remaining steps were not sent.' : '';
        else if (error instanceof AddressBlocked || error instanceof InputLanguageError) return { kind: 'blocked', reason: error.message };
        else if (error instanceof Changed) {
          if (error instanceof Taken) this.stage.taken?.();
          interrupted = true;
          fact = error.message + ' Current step: ' + error.delivery + '.' +
            (acted ? ` The ${acted === 1 ? 'step' : acted + ' steps'} before it ${acted === 1 ? 'was' : 'were'} sent.` : '') +
            ' Remaining actions were not sent. Inspect the new image for partial input before choosing another action.';
        } else if (error instanceof NeedsDesktop && (condition || draft || reuse || this.surface(world).assist)) {
          // The next decision belongs to the model, never to an automatic replay.
          writing = undefined;
          interrupted = true;
          uncertainDelivery = !(error instanceof Unsent);
          if (uncertainDelivery) this.stats.uncertainInputs++;
          fact = error.message + (error instanceof Unsent ? ' No input sent.' : ' Delivery uncertain. Do not repeat the action.') +
            ' Remaining actions cancelled. Inspect the new view before choosing another action.';
        } else if (error instanceof StepError) {
          if (this.options.execute) visual.rejectedStep(proposed);
          if (++confused > 3) throw new AgentError(`The model could not continue: ${error.message}`);
          fact = error.message + (nativeStep ? ' Inspect the earlier Cua receipts. Do not replay them.' :
            acted ? ' The steps before it were sent.' : ' Nothing was sent.');
        } else throw error;
        const last = steps.at(-1);
        const unsent = error instanceof Unsent || (error instanceof Changed && error.delivery === 'not sent');
        if (interrupted && last?.kind === 'click') {
          visual.record(unsent ? 'unsent click' : 'interrupted',this.surface(world),seen,last.at,false);
          if (fillCheck) visual.record('fill',this.surface(world),seen,last.at,false);
        }
        if (interrupted && last?.kind === 'drag') {
          this.stats.unconfirmedDrags++;
          if (!pendingDrag?.partial) pendingDrag = {alias:initialView, before:checkpoint ?? seen, step:last, partial:!unsent};
          this.trace('verification',{turn:this.turns,kind:'drag',phase:'after',effect:'interrupted'});
        }
      } finally {
        begun.abort();
        await watching;
        const timing = local ? undefined : this.timing.samples.at(-1);
        this.trace('turn', { turn: this.turns, view: initialView, local, steps: steps.length, inputs: acted, ended,
          firstTextMs: timing?.firstTextMs, validStepMs: timing?.validStepMs, ms: Math.round(performance.now() - began) });
        if (written.length) this.tell('assistant', written.join('\n'));
      }
      if (stale.signal.aborted) {
        renewed = true;
        frame = await see();
        continue;
      }
      if (acted || waited || revision.aborted || initialView !== this.active) renewed = false;
      if (acted || waited || ended === 'zoom') unsupportedClaims = 0;
      if (nativeStep) {
        if (fact) this.tell('user', '[' + fact + ']');
        frame = await see();
        unconfirmed = [];
        still = 0;
        continue;
      }
      if (plan.length) return { kind: 'planned', actions: plan };
      if (finish && final && !acted && !interrupted && !revision.aborted && !recovered &&
          this.turns < maxTurns && missingView(finish.kind === 'ask' ? finish.text : finish.answer)) {
        const target = this.surface(world).target;
        const next = Array.from(world.views).find(([name, surface]) => surface.primaryDisplay !== undefined && !inspected.has(name))?.[0];
        let retry = false;
        if (this.active !== '@cua' && world.follow && world.follow(this.active) !== this.active) {
          retry = true;
        } else if (target && this.computer) {
          if (this.active !== '@cua') this.computer.track(target);
          if (await this.computer.recover(signal)) {
            this.active = '@cua';
            retry = true;
          }
        } else if (!target && next && (seen.screen || (this.active === '@cua' && this.computer?.desktop)) &&
            /螢幕|屏幕|顯示器|显示器|monitor|display|screen/i.test(text)) {
          await world.select?.(next, signal);
          this.active = next;
          retry = true;
        }
        if (retry) {
          recovered = true;
          this.navigation?.cancel();
          this.stats.recoveredViews++;
          frame = await see();
          this.tell('user', '[Fresh read-only observation after losing sight of the target. Inspect this view before answering. No input was repeated.]');
          continue;
        }
      }
      // A question written together with steps is often answered by what those steps show.
      if (finish?.kind === 'ask' && final && !acted && !revision.aborted) {
        this.navigation?.cancel();
        return { kind: 'blocked', reason: finish.text };
      }
      const settle = (acted > 0 && !writing && !submitted) || waited;
      frame = checkpoint && !interrupted && !revision.aborted ? checkpoint : await see(settle || interrupted);
      editCandidate = undefined;
      // A missing image is not evidence of a failed edit. Count comparable
      // observations, not read attempts. Only re-read the same target; there
      // is no path back to input dispatch from this loop.
      const readFill = async (stage: 'after' | 'recheck' | 'completion', inspect: () => Promise<FillResult | undefined>) => {
        let samples = 0, missing = 0;
        while (!revision.aborted) {
          const result = await inspect();
          if (!result || revision.aborted) return;
          this.trace('verification',{turn:this.turns,kind:'fill',phase:'sample',stage,
            attempt:samples+missing+1, controls:!!frame.controls, ...result});
          if (result.result === 'different view' || result.result === 'leak') return result;
          if (result.result === 'unavailable') {
            if ((stage !== 'after' && visual.fillPending) || ++missing > 2) return result;
          } else if (++samples >= (stage === 'after' ? 2 : 1)) return result;
          frame = await see(result.result === 'unchanged' || result.result === 'partial','verify controls');
        }
      };
      const confirmFill = async (stage: 'recheck' | 'completion') => {
        const latest = await readFill(stage,() => visual.confirm(this.surface(world),frame,signal));
        if (latest && !revision.aborted) reconcileFill(stage,frame,latest);
      };
      // Let a new observation resolve a pending change before the next edit.
      if (visual.fillPending && !acted && !finish && (waited || ended === 'zoom' || ended === 'switched view')) {
        await confirmFill('recheck');
      }
      if (ended === 'zoom') continue;
      if ((fillCheck || verifyPoint) && acted && !interrupted && !revision.aborted) {
        const surface = initialSurface;
        const current = () => initialView === this.active && surface === this.surface(world) && sameSurface(seen, frame);
        this.navigation?.cancel(false);
        if (fillCheck) {
          const check = fillCheck;
          const result = await readFill('after',async () => current() ?
            inspectFill(check,frame,surface,signal) : {result:'different view'});
          if (!result) continue; // A correction superseded the pending check.
          // An image without its control map can confirm pixels, but is a poor
          // basis for the next action. Restore the model's view before it plans
          // a new click, keeping the strict title check at dispatch.
          if (seen.controls && !frame.controls && current()) frame = await see(false,'verify controls');
          if (revision.aborted) continue;
          this.trace('verification',{turn:this.turns,kind:'fill',phase:'after',...result});
          visual.trackFill(surface,seen,check,result.result === 'verified');
          if (result.result !== 'verified') {
            this.stats.unconfirmedFills++;
            this.tell('user','[' + fillFeedback(result) + ']');
            remaining = [];
            task = undefined;
            continue;
          } else {
            this.stats.verifiedFills++;
            fact = 'The bounded fill changed the interior and stayed within its boundary. Inspect the actual result before finishing. Later actions were not sent.';
          }
        } else if (verifyPoint) {
          const at = verifyPoint;
          const changed = () => current() && pointChanged(seen,frame,at);
          if (current() && !changed()) frame = await see(true);
          const verified = changed();
          this.trace('verification',{turn:this.turns,kind:'click',phase:'after',result:verified ? 'local change' : 'unconfirmed'});
          visual.record('change',surface,seen,at,verified);
          if (verified) visual.watch(surface,seen,at);
          else {
            fact = 'No confirmed change at the requested point. Inspect that area. Do not repeat the click or report success.';
          }
        }
      }
      // A repaint can precede its accessibility tree. Refresh a missing control
      // readback once on the same view, without repeating any input.
      const confirming = expected || edits.length || batchedToggles.length || (pendingDestination && finish?.kind === 'done');
      if (confirming && !revision.aborted && !frame.controls && sameView(seen, frame)) frame = await see(false,'verify controls');
      if (batchedToggles.length && !revision.aborted) {
        const state = (f: Frame, item: Control) => {
          if (initialView !== this.active || !sameView(seen, f) || !sameWindow(seen, f)) return;
          const current = toggleState(f.controls, item);
          if (current !== undefined) return current;
          const match = unique(f.controls, item.label, item.role);
          // Windows can include a DWM border in the final tree but not the
          // cropped snapshot. Allow rounding only for readback, never dispatch.
          const border = Math.max(Math.abs(seen.controls!.width-f.controls!.width), Math.abs(seen.controls!.height-f.controls!.height));
          const rounding = border > 0 && border <= 2 ? 1 : 0;
          if (match && sameControl({ ...match, selected: item.selected }, item) &&
              center(match.rect).every((v, axis) => Math.abs(v - center(item.rect)[axis]!) <= rounding)) return match.selected;
        };
        const settled = (f: Frame) => batchedToggles.every(item => {
          const value = state(f,item);
          return item.selected === undefined || (value !== undefined && value !== item.selected);
        });
        frame = await this.until(world, frame, settled, revision, signal, [50, 110, 220, 420]);
        for (const [index, item] of batchedToggles.entries()) {
          const current = item.selected === undefined ? undefined : state(frame, item);
          if (!revision.aborted && item.selected !== undefined) {
            const confirmed = current !== undefined && current !== item.selected;
            this.trace('verification',{turn:this.turns,kind:'control',phase:'after',
              result:confirmed ? 'verified' : current === undefined ? 'unavailable' : 'unchanged'});
            visual.record('control',this.surface(world),seen,center(item.rect),confirmed);
            if (confirmed) visual.record('interrupted',this.surface(world),seen,center(item.rect),true);
          }
          if (current !== undefined && !assisted && !revision.aborted) {
            if (current === item.selected) this.surface(world).unchangedToggle?.(item);
            this.surface(world).feedback?.(item, current !== item.selected);
            if (current !== item.selected) this.stats.verifiedActions++;
          }
          const result = current === undefined ? 'Click sent once. Toggle state unavailable. Inspect the new view. Do not replay uncertain input.' :
            current === item.selected ? `Click sent once. The control is still ${current ? 'selected' : 'unselected'}. Check the intended state before choosing another action.` :
            `Control state verified: now ${current ? 'selected' : 'unselected'}. Check the actual result before reporting completion.`;
          const prefix = batchedToggles.length > 1 ? `Toggle ${index + 1}: ` : '';
          fact += (fact ? ' ' : '') + prefix + result;
        }
      }
      if (edits.length && !revision.aborted) {
        let incomplete = false;
        for (const {item, text} of edits) {
          const field = unique(frame.controls, item.label, 'Edit');
          const confirmed = !!field && sameWindow(seen, frame) && sameControl(field, item) && matchesValue(field, text);
          visual.record('control',this.surface(world),seen,center(item.rect),confirmed);
          if (confirmed) this.stats.verifiedFields++;
          else incomplete = true;
        }
        if (incomplete) fact += ' Field write unconfirmed. Inspect the current values before acting.';
      }
      if (changedDrags) this.tell('user', '[Local changes observed for ' + changedDrags + ' drag(s). Inspect the actual result before claiming success.]');
      if (pendingDrag?.alias === this.active && !interrupted && !acted) {
        const evidence = dragEvidence(pendingDrag.before, frame, pendingDrag.step.path, pendingDrag.step.effect);
        if (evidence.effect === 'path' || evidence.effect === 'endpoints') {
          const surface = this.surface(world);
          visual.watch(surface,pendingDrag.before,pendingDrag.step);
          if (evidence.effect === 'path') await visual.stroke(pendingDrag.step,frame,surface,signal);
          this.trace('verification',{turn:this.turns,kind:'drag',phase:'late',...evidence});
          pendingDrag = undefined;
          this.tell('user', '[A later observation shows local changes at the previous drag. Inspect the result.]');
        }
      }
      if (revision.aborted || assisted || !final || (condition && !sameWindow(seen, frame))) {
        remaining = [];
        task = undefined;
      }
      if (expected && !revision.aborted) {
        // Some apps announce selection before the panel is drawn, others after it.
        // Observe only. Do not re-issue the click while waiting for independent evidence.
        if (sameWindow(seen, frame)) {
          frame = await this.until(world, frame, f => !!selected(expected!, seen, f), revision, signal, [50, 110, 220, 420]);
        }
        const confirmed = !!selected(expected, seen, frame);
        if (!revision.aborted) visual.record('control',this.surface(world),seen,center(expected.rect),confirmed);
        if (confirmed) {
          if (!assisted && !revision.aborted) this.surface(world).feedback?.(expected, true);
          this.stats.verifiedActions++;
          selectedPage = expected;
          fact = 'Selection verified. Check the content before reporting completion.';
        } else {
          if (!assisted && !revision.aborted && sameWindow(seen,frame) &&
              unique(frame.controls, expected.label, expected.role)?.selected === false) this.surface(world).feedback?.(expected, false);
          remaining = [];
          task = undefined;
          fact = 'The expected selection was not confirmed. Remaining steps were not sent. Inspect this frame.';
        }
      }
      if (draft && !revision.aborted && (!interrupted || uncertainDelivery)) {
        const message = draft;
        const confirmed = (f: Frame) => fieldChanged(message.item,message,seen,f);
        frame = await this.until(world,frame,confirmed,revision,signal,[50,120,240]);
        if (!revision.aborted && !confirmed(frame)) {
          return {kind:'blocked',reason:'無法核對訊息草稿的完整內容。請檢查輸入欄位，未再按 Enter。'};
        }
        if (!revision.aborted) {
          this.stats.verifiedFields++;
          fact = 'The message field contains the draft. Later steps were not sent. Check the recipient and whether sending was requested.';
        }
      }
      if (writing && condition && 'field' in condition && !revision.aborted) {
        const field = condition;
        frame = await this.until(world, frame, f => fieldChanged(writing!, field, seen, f), revision, signal, [50, 120, 240]);
        const confirmed = fieldChanged(writing, field, seen, frame);
        if (!revision.aborted) visual.record('control',this.surface(world),seen,center(writing.rect),!!confirmed);
        if (!revision.aborted && !confirmed) {
          this.navigation?.cancel();
          remaining = [];
          task = undefined;
          fact = 'Field write unconfirmed. No further fields were filled. Check the current value before acting.';
        } else if (!revision.aborted) {
          if (!task?.fields) this.navigation?.cancel(false);
          filled.push(field);
          this.stats.verifiedFields++;
        }
      }
      if (readback && !revision.aborted && !assisted && final && !visual.pending && !pendingDrag) {
        const start = performance.now();
        const number = await readNumber(readback, seen, frame, async () => frame = await see(), signal);
        this.stats.readbackMs += Math.round(performance.now() - start);
        if (number && !revision.aborted) {
          this.stats.verifiedNumbers++;
          const proof = readback.prefix + ': ' + number;
          this.tell('assistant', brief({ done: number, proof }));
          return { kind: 'done', answer: number, evidence: proof };
        }
        fact = 'Automatic readback was inconclusive. Inspect the result here. Do not repeat the click.';
      }
      if (this.navigation && !revision.aborted && !writing) {
        const start = performance.now();
        const selection = await this.navigation.verify(steps, this.surface(world), seen, frame, signal);
        this.stats.uiaMs += Math.round(performance.now() - start);
        if (selection === 'verified') {
          this.stats.verifiedSelections++;
          if (reuse && this.navigation.atForm && task?.fields && !remaining.length) {
            remaining.push(...task.fields);
            fromMemory = true;
          }
          fact = 'The navigation target is now selected. Verify the requested content in the new image before reporting success.';
        } else if (selection === 'unexpected') {
          this.stats.unexpectedSelections++;
          remaining = [];
          task = undefined;
          fact = 'Selection unconfirmed. Check the new image for an error or an unexpected view. Do not repeat the click.';
        }
      }
      const next = remaining[0];
      if (next && !revision.aborted) {
        const available = (f: Frame) => !!f.controls?.items.some(c => 'field' in next ?
          c.role === 'Edit' && c.label === next.field : c.label === next.select);
        const previous = frame;
        frame = await this.until(world, frame, available, revision, signal, [60, 120, 240, 450, 650]);
        if (!sameWindow(previous, frame) || !available(frame) || !filled.every(f => fieldMatches(frame, f)) ||
            (selectedPage && !unique(frame.controls, selectedPage.label, selectedPage.role)?.selected)) {
          remaining = [];
          task = undefined;
          this.navigation?.cancel(!revision.aborted);
          fact = 'The expected page or field did not appear or changed. No remaining input was sent. Inspect the new view.';
        }
      }
      if (task && !remaining.length && !revision.aborted && !visual.pending && !pendingDrag && (task.route ? this.stats.directSteps === task.route.length :
          task.fields?.length === filled.length) && task.matches(frame)) {
        const confirmed = await see();
        if (!revision.aborted && task.stable(frame, confirmed)) {
          this.stats.localCompletions++;
          this.tell('assistant', brief({ done: task.answer, proof: task.proof }));
          return { kind: 'done', answer: task.answer, evidence: task.proof };
        }
        frame = confirmed;
        task = undefined;
      }
      if (fact) this.tell('user', `[${fact}]`);
      if (revision.aborted || !final) { remaining = []; continue; }
      const repeated = progress.observe(this.active, frame, steps, pendingDrag?.alias === this.active && !changedDrags);
      if (repeated) {
        this.stats.strategyChanges++;
        this.navigation?.cancel(false);
        remaining = [];
        task = undefined;
        frame = await see();
        this.tell('user', '[Repeated actions returned to the same visible state. I re-observed it. Check what is already selected or open. Change strategy using another visible target, direct input or a shortcut. Do not replay an uncertain action.]');
        if (repeated >= 4 && steps.some(s => s.kind !== 'switch')) return { kind: 'blocked', reason: 'The same actions and views keep recurring without confirmed progress.' };
      }
      // Append to the next user observation, not the durable action log, even for verified selections.
      const changedView = acted > 0 && !identical(seen.grid, frame.grid);
      if (changedView || ended === 'layout changed') uiDiff = diffControls(seen.controls, frame.controls);
      if (finish?.kind === 'done') {
        const reverted = !acted && visual.lostResult(this.surface(world),frame);
        if (reverted) {
          this.trace('verification',{turn:this.turns,kind:reverted,phase:'completion',result:'unconfirmed'});
          if (++unsupportedClaims >= 2) return {kind:'blocked',reason:'重看目標區域後仍無法確認先前的操作結果，未重送輸入。'};
          this.tell('user','[The previous ' + reverted + ' is no longer confirmed in this view. Check the original target, wait or zoom if needed, or explain the unresolved result with ask. Do not replay the input.]');
          continue;
        }
        if (!acted) await confirmFill('completion');
        if (revision.aborted) continue;
        if (visual.pending) {
          this.trace('verification',{turn:this.turns,kind:visual.pending,phase:'completion',result:'unconfirmed'});
          if (++unsupportedClaims >= 2) return {kind:'blocked',reason:visual.reason};
          this.tell('user', '[Unconfirmed ' + visual.pending + '. A stable image is not proof. Inspect the actual target, fix the unresolved result, or explain what remains with ask. Do not replay an uncertain action.]');
          continue;
        }
        // A stable intermediate page cannot substantiate completion of a named route.
        if (!acted && pendingDestination && (!pendingDestination(seen) || !pendingDestination(frame))) {
          return { kind: 'blocked', reason: '無法確認已到達指定的導覽目標，已停止。' };
        }
        if (requested && !acted && !requested.stable(seen,frame)) {
          return {kind:'blocked',reason:'目前讀回的狀態與要求不符，無法確認完成。'};
        }
        if (this.active === '@cua' && !this.computer?.observed) {
          this.tell('user', '[No successful observation yet. Inspect the target before reporting success or explain what is missing with ask.]');
          continue;
        }
        if (pendingDrag) {
          this.trace('verification',{turn:this.turns,kind:'drag',phase:'completion',result:'unconfirmed'});
          if (++unsupportedClaims >= 2) return { kind: 'blocked', reason: 'No visible result at the drag target. The requested change is unconfirmed.' };
          this.tell('user', '[No visible result at the drag target. A pointer or toolbar change is insufficient evidence. Inspect the image, try a different strategy, or report the unresolved step with ask.]');
          continue;
        }
        if (!finish.proof && (this.stats.dragsWithLocalChange || this.stats.verifiedFills)) {
          if (++unsupportedClaims >= 2) return {kind:'blocked',reason:'尚未取得操作結果的具體畫面證據，請檢查目標區域。'};
          this.tell('user','[Describe the visible result at the actual target in proof. If unsure, inspect the area or explain the unfinished work with ask.]');
          continue;
        }
        // A claim holds for the image the model saw, not for the effect of steps in the same reply.
        const area = !lens && finish.evidenceArea;
        const verified = area ? seen.controls?.title === frame.controls?.title && sameEvidence(seen.grid, frame.grid, area) : mostlySame(seen.grid, frame.grid);
        if (!acted && sameView(seen, frame) && verified) return { kind: 'done', answer: finish.answer, evidence: finish.proof };
        if (!acted && ++unsettled > 2) {
          if (!this.dispatched && !area) return { kind: 'done', answer: finish.answer, evidence: finish.proof };
          return { kind: 'blocked', reason: 'The view kept changing. Check the result before continuing.' };
        }
        pendingVerify = acted > 0;
        this.tell('user', '[Check the new image. If it shows the result, write done again with that proof.]');
        continue;
      }
      unconfirmed = [];
      const lastInput = steps.at(-1);
      if (acted && !assisted && !interrupted && initialView === this.active && sameView(seen, frame)) {
        const input = steps.filter(isInput).at(-1);
        if (input) {
          const at = 'at' in input && input.at;
          const changed = at ? changedCells(seen.grid, frame.grid, {at, reach: 4}, 3) >= 2 : changedView;
          this.surface(world).reacted?.([input], changed);
        }
      }
      if (uncertainDelivery && initialView === this.active && sameView(seen, frame) &&
          (lastInput?.kind === 'type' || lastInput?.kind === 'key')) unconfirmed = [lastInput];
      if (pendingDrag && checkpoint) {
        // Keep the specific local observation, even if unrelated chrome moved.
        this.stats.strategyChanges++;
      } else if (batchedToggles.length) {
        still = 0;
      } else if (acted && initialView === this.active && sameView(seen, frame) && !changedView) {
        if (!reuse) unconfirmed = steps.filter(isInput).filter(s => !assisted || s.kind === 'type' || (s.kind === 'key' && s.chord.key === 'enter'));
        still++;
        if (repeated && world.kind === 'window' && still >= 2 && !this.surface(world).assist) throw new NeedsDesktop('Background input had no visible effect.');
        if (repeated && still >= 4) return { kind: 'blocked', reason: 'Input had no visible effect. The app may be busy, protected or run as administrator.' };
        this.tell('user', `[Sent: ${acted} ${acted === 1 ? 'step' : 'steps'}. The view looks the same as before. If it already shows the result, write done. Otherwise try another way. Never repeat a step that sends, pays or deletes.]`);
      } else if (acted) {
        still = 0;
        // Without this, a dialog that closed after Save looks to the model as if nothing had happened yet.
        if (!fact) this.tell('user', `[Sent: ${acted} ${acted === 1 ? 'step' : 'steps'}, and the view changed. The result is not verified yet; do not send them again. Check the new image for errors and the requested result.]`);
      }
      const click = steps.length === 1 && steps[0];
      if (click && click.kind === 'click' && !click.hold.length && acted && !assisted && !interrupted && !batchedToggles.length && !readback &&
          !expected && !reuse && initialView === this.active && sameView(seen, frame) && sameWindow(seen, frame) &&
          this.surface(world).assist && pixelArea(seen.controls, click.at) && pixelArea(frame.controls, click.at) &&
          !changedCells(seen.grid, frame.grid, { at: click.at, reach: 2 }, 3)) {
        editCandidate = { frame, at: click.at };
        this.tell('user', '[No local pixel change at the click. This alone does not prove failure. Only for a reversible canvas edit, if you can see the intended mark is absent, choose a new {"click":[x,y],"localEdit":true} there to use the guarded pointer. Never use for controls or uncertain actions.]');
      }
      if (guided && !acted && !waited && !fact && !pendingDrag && !visual.pending) {
        if (++chatty > 1) return { kind: 'done', answer: said.join('\n'), evidence: '' };
        this.tell('user', '[Your marks and reply are on the screen. Write done if that answers the request, otherwise go on.]');
      }
    }
  }
}
