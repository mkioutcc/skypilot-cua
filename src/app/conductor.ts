import { shell as system } from 'electron';
import { setTimeout as delay } from 'node:timers/promises';
import { historyBudgets } from '../history.js';
import { ConversationLedger } from '../ledger.js';
import { AgentError, StepError, type App, type Mark, type Rect } from '../contract.js';
import { reserveInput, type Delegated } from '../control.js';
import { Driver, type WindowInfo } from '../cua.js';
import { DesktopWorld, requestedScreen, screenFor, type Body, type Shell } from '../desktop.js';
import { desk } from '../assist.js';
import { doubleEscape, Hand } from '../hand.js';
import { Lease, type Hold } from '../lease.js';
import { ConversationConnection, type RelayConfig } from '../model.js';
import type { ContextBudget, Preferences } from '../preferences.js';
import { Session, type Limits, type Result } from '../session.js';
import { openTrace, type Trace } from '../trace.js';
import { Apps, displayLaunch, refersToCurrent, soleTarget, startTarget, WindowWorld } from '../targets.js';
import { egoRequest, EgoWorld } from '../ego.js';
import { belongsTo, desktopReachable, device, foreground, identify, ownedBy, captureRect, productNames, raise, refusesInput, windowAt, windowRect, windowVisible, wake } from '../win32.js';
import type { Frame } from '../view.js';
import type { Stage, WindowTarget, World } from '../world.js';
import { LiveEye } from './eye.js';
import { FocusHistory, startingWindows } from './focus.js';
import type { Mood, ReplyTone, VoiceMode } from './messages.js';
import { explain, type Text } from './text.js';
import type { Bar, Overlay } from './windows.js';

type Setup = { cancelPtt?: () => boolean; bar: Bar; overlay: Overlay; text: Text; preferences: () => Preferences; model: () => Promise<RelayConfig>; restyle: (look: { background?: string; text?: string }) => void };
type Request = Limits & { backgroundOnly?: boolean; goal: string; apps?: App[]; foreground: boolean; plan?: boolean; speaking?: boolean; from?: string };

const noise = /^(嗯+|啊+|呃+|喔+|哦+|欸+|誒+|um+|uh+|hm+|ah+|oh+)[。.!！]?$/iu;

const budgetFor = (budget: ContextBudget) => historyBudgets[budget === 'single' ? 'standard' : budget];

/** Open-mic previews can only prepare a named app. Wait through incomplete
 * lead-ins, including speech recognition's first few characters of a name. */
function previewDelay(words: string) {
  const request = words.trim().replace(/^(?:請你?|幫我|麻煩你?|可以|能不能|\s)+/u, '')
    .replace(/^(?:(?:could|can|would) you |please |help me |i want (?:you )?to )+/iu, '').trim();
  if (!request || /^(?:幫|打|開|打開|啟動|開啟|前往|我想要?|open|launch|start|go to|can you|could you|please)$/iu.test(request)) return;
  const launch = /^(?:打開|開啟|啟動|前往|open\s+|launch\s+|start\s+|go to\s+)(.+)$/iu.exec(request);
  if (launch) return launch[1]!.trim().length >= 3 ? 180 : undefined;
  if (request.length >= 4) return 420;
}

/** Decides who controls the desktop: one task at a time, and the user before everything else. */
export class Conductor {
  private readonly driver = new Driver();
  private readonly hand: Hand;
  private readonly eye: LiveEye;
  private readonly body: Omit<Body, 'apps'>;
  private ledger: ConversationLedger;
  readonly connection = new ConversationConnection();
  private finished?: PromiseWithResolvers<void>;
  private session?: Session;
  private spoken?: Session;
  private pendingWords?: NodeJS.Timeout;
  private stops = 0;
  private mood: Mood = 'idle';
  private writing = false;
  private control?: 'waiting' | 'taken' | 'typing' | 'pointing';
  private userWindow?: WindowTarget;
  private readonly focus = new FocusHistory(() => this.busy);
  private approve?: () => void;
  private task?: Request;
  private target?: WindowTarget;
  private lease?: Lease;
  private hold?: Hold;
  private trace?: Trace;
  /** Where the user's last request worked, and the window they were in when it ended. */
  private last?: { target: WindowTarget; user: number };
  private location?: { screen: string; app?: string };
  private closed = false;
  nextForeground?: boolean;
  private halo?: NodeJS.Timeout;

  constructor(private readonly setup: Setup) {
    this.ledger = this.newLedger();
    // WM_MOUSEACTIVATE precedes the click that gives a pinned bar the keyboard.
    setup.bar.window.hookWindowMessage(0x0021, () => this.captureOrigin());
    this.eye = new LiveEye(() => this.lastUserWindow());
    this.hand = new Hand(device, (paused, taken) => {
      if (this.lease?.asking) {
        if (paused) this.show('ready');
        return;
      }
      if (paused) this.resume = this.control;
      this.control = taken ? 'taken' : paused ? 'waiting' : this.resume;
      this.feel(this.mood);
    }, (event, detail) => this.trace?.(event, detail));
    this.body = { eye: this.eye, hand: this.hand, shell: this.shell() };
  }

  private newLedger() { return new ConversationLedger([], budgetFor(this.setup.preferences().contextBudget)); }

  syncContext(budget: ContextBudget) { this.ledger.setBudget(budgetFor(budget)); }

  get conversation() { return this.ledger.id; }

  get busy() {
    return Boolean(this.session);
  }

  private resume?: typeof this.control;

  private get usingForeground() {
    return this.control === 'typing' || this.control === 'pointing';
  }

  status() {
    return this.session ? { ...this.session.status(), mode: this.usingForeground || this.lease?.held ? 'foreground' : 'background', control: this.control, hold: this.hold } : { phase: 'idle' };
  }

  private ours(window: number) {
    const handle = this.setup.bar.window.isDestroyed() ? undefined : this.setup.bar.window.getNativeWindowHandle();
    return Boolean(handle) && window === Number(handle?.readBigUInt64LE());
  }

  /** Remembers which app the user came from before the bar took the keyboard. */
  captureOrigin() {
    const now = foreground();
    if (!this.busy && now && !this.ours(now) && windowVisible(now)) this.focus.remember(now);
    this.lastUserWindow(now);
  }

  recentApps(): string[] {
    const names = new Map<string, string>();
    for (const window of [this.userWindow, ...this.focus.snapshot()]) {
      if (!window || window.pid === process.pid) continue;
      const apps = window.app_name ? [window.app_name] : productNames(window.pid);
      for (const app of apps) {
        const name = app.trim().replace(/\.exe$/i, '').replace(/\s+/gu, ' ');
        if (!/^[\p{L}\p{N}][\p{L}\p{N} .+#_-]{0,39}$/u.test(name) ||
            /^(?:ShellHost|ApplicationFrameHost|ShellExperienceHost|SearchHost|StartMenuExperienceHost|System|Windows Shell Experience Host|Microsoft Windows Operating System)$/i.test(name)) continue;
        const key = name.toLowerCase();
        if (!names.has(key)) names.set(key, name);
        if (names.size === 8) return [...names.values()];
      }
    }
    return [...names.values()];
  }

  clearFocusHistory() { this.focus.clear(); }

  lastUserWindow(now = foreground()) {
    if (now && !this.ours(now) && !this.lease?.owns(now)) this.userWindow = identify(now);
    const w = this.userWindow;
    if (!w || !belongsTo(w.window_id, w.pid) || !windowVisible(w.window_id)) {
      this.userWindow = undefined;
      return 0;
    }
    return w.window_id;
  }

  acknowledgeBarClick() {
    this.lease?.acknowledgeOwnInteraction();
  }

  /** Words typed in the bar leave the keyboard there for the next ones, unless a task is using the foreground. */
  submitted() {
    this.writing = this.ours(foreground());
    this.lease?.wrote();
    this.acknowledgeBarClick();
    if (this.lease?.held) this.returnFocus();
  }

  /** The user is done with the bar and goes back to the app they came from. */
  leave() {
    this.writing = false;
    this.acknowledgeBarClick();
    this.returnFocus();
  }

  /** The app the user works in, also while the bar has the keyboard. */
  private front() { return this.ours(foreground()) ? this.lastUserWindow() : foreground(); }

  private returnFocus() {
    if (!this.ours(foreground())) return;
    const target = this.lease?.target;
    const window = target && windowVisible(target) ? target : this.lastUserWindow();
    if (!window || !raise(window)) this.setup.bar.window.blur();
  }

  private shell(): Shell {
    return {
      reachable: desktopReachable, windowAt, refusesInput, identify, owned: ownedBy,
      foreground: () => this.front(),
      area: windowRect, raise,
      external: async target => {
        if (/^[a-z]:[\\/]|^\\\\/i.test(target)) {
          const problem = await system.openPath(target);
          if (problem) throw new AgentError(problem);
        } else await system.openExternal(target);
      },
      shield: work => this.setup.bar.shield(() => this.setup.overlay.shield(async () => {
        if (this.ours(foreground())) {
          this.returnFocus();
          await delay(40);
        }
        const follow = setInterval(() => this.setup.overlay.agent(device.cursor()), 16);
        clearTimeout(this.halo);
        try {
          return await work();
        } finally {
          clearInterval(follow);
          this.halo = setTimeout(() => this.setup.overlay.agent(), 700);
        }
      })),
    };
  }

  private locate(screen?: string) {
    const target = this.target;
    if (target && belongsTo(target.window_id, target.pid)) screen = this.eye.location(target.window_id);
    const app = target?.app_name?.replace(/\.exe$/i, '');
    if (this.location?.screen === screen && (!screen || this.location?.app === app)) return;
    this.location = screen ? { screen, app } : undefined;
    this.feel(this.mood);
  }

  private feel(mood: Mood) {
    this.mood = mood;
    const told = this.hold === 'taken' || this.hold === 'waited' ? 'paused' : this.hold === 'ready' ? 'waiting' : this.control;
    this.setup.bar.send({ type: 'mood', mood: told ?? mood, busy: this.busy, task: this.task?.goal, from: this.task?.from,
      foreground: this.usingForeground || !!this.lease?.held, location: this.location });
  }

  /** Says who has the mouse and keyboard, for as long as the task needs the real ones. */
  private show(hold?: Hold) {
    if (hold === this.hold) return;
    this.hold = hold;
    this.trace?.('hold', { state: hold ?? 'released' });
    if (hold && !this.setup.bar.visible) this.setup.bar.show(false);
    this.setup.bar.send({ type: 'hold', hold });
    this.feel(this.mood);
  }

  /** The user lets a paused task go on. */
  proceed() { this.lease?.resume(); }

  private reply(text: string, tone: ReplyTone) {
    this.setup.overlay.reply(text, tone);
  }

  private areaOf(frame: Frame): Rect | undefined {
    if (frame.screen) return frame.screen;
    const target = this.target;
    if (!target || !belongsTo(target.window_id, target.pid) || !windowVisible(target.window_id)) return;
    const rect = captureRect(target.window_id) ?? windowRect(target.window_id);
    return rect && rect.width > 0 && rect.height > 0 ? rect : undefined;
  }

  private stage(conversation: string): Stage {
    const { bar, overlay } = this.setup;
    return {
      isForeground: target => this.front() === target.window_id && belongsTo(target.window_id, target.pid),
      activity: name => {
        const start = performance.now();
        bar.send({ type: 'activity', name });
        return returned => {
          if (conversation === this.conversation) bar.send({ type: 'activity', name, returned, ms: Math.round(performance.now() - start) });
        };
      },
      view: (target, screen) => {
        this.target = target;
        this.locate(screen);
      },
      foreground: (active, keyboard) => {
        this.control = active ? keyboard ? 'typing' : 'pointing' : undefined;
        this.feel(this.mood);
      },
      taken: () => {
        // Inside a hold the bar has already said so, and the user has handed control back.
        if (this.lease?.held) return;
        this.control = 'taken';
        this.feel(this.mood);
      },
      rest: ms => this.lease?.rest(ms),
      phase: phase => {
        if (phase === 'closing') return;
        if (phase === 'starting' || phase === 'acting' || phase === 'listening' || phase === 'reviewing' || phase === 'paused') this.control = undefined;
        this.feel(phase === 'starting' ? 'preparing' : phase);
      },
      show: (step, frame) => {
        if (this.closed || conversation !== this.conversation) return;
        if (step.kind === 'say') {
          if (step.show) overlay.reply(step.text, 'reply', this.areaOf(frame));
        } else if (step.kind === 'clear') overlay.erase();
        else if (step.kind === 'style') this.setup.restyle(step);
        else overlay.draw(step satisfies Mark, frame, this.areaOf(frame));
      },
      review: async (text, signal) => {
        const ms = 4000;
        const approved = new Promise<void>(resolve => { this.approve = resolve; });
        if (!bar.visible) bar.show(false);
        bar.send({ type: 'review', text, ms });
        try {
          await Promise.race([approved, delay(ms, undefined, { signal })]);
          signal.throwIfAborted();
        } finally {
          this.approve = undefined;
          bar.send({ type: 'reviewed' });
        }
      },
    };
  }

  private async arrive({ goal, apps: named, foreground: visible, backgroundOnly, plan, speaking, from }: Request, signal: AbortSignal, origin?: WindowTarget): Promise<World> {
    const auto = !plan && !backgroundOnly && this.lease && { hand: this.hand, lease: this.lease, shield: this.body.shell.shield };
    const displays = this.eye.screens();
    const requestedDisplay = requestedScreen(goal, displays);
    const manual = from === undefined && !plan && !backgroundOnly && !named?.length;
    const recent = manual ? this.focus.snapshot() : [];
    let candidates: WindowInfo[] = [];
    let reason = 'not requested';
    let initial: WindowInfo | undefined;
    let destination;
    const last = from === undefined && this.last && belongsTo(this.last.target.window_id, this.last.target.pid) ? this.last : undefined;
    // Someone who stayed where they were is still talking about the last window. Otherwise they mean the one they went to.
    const starts = auto && !visible && !named?.length && !requestedDisplay
      ? last && last.user === (origin?.window_id ?? 0) ? [last.target, ...(origin ? [origin] : [])] : origin ? [origin] : []
      : [];
    const current = auto && !named?.length && !requestedDisplay && refersToCurrent(goal) && origin;
    let before: WindowInfo | undefined;
    // A named background app can be found directly even on a single display.
    const findNamed = auto && !visible && !named?.length && !speaking;
    const lookup = current || starts.length > 0 || findNamed || (!plan && displays.length > 1 && (requestedDisplay || (auto && (visible || !named?.length))));
    if (lookup) {
      try {
        const rows = await this.driver.windows(signal);
        if (requestedDisplay) destination = displayLaunch(goal, rows, displays, this.body.shell);
        candidates = requestedDisplay ? rows.filter(w => screenFor(displays, windowRect(w.window_id)) === requestedDisplay) : rows;
        initial = (current ? startTarget(goal, candidates, current) : undefined) ??
          soleTarget(goal, candidates, named?.length ? named : undefined, !visible && !requestedDisplay) ??
          starts.map(target => startTarget(goal, candidates, target)).find(Boolean);
        before = last && rows.find(w => w.window_id === last.target.window_id && w.pid === last.target.pid && w.is_on_screen && !w.minimized);
        const row = candidates.find(w => w.pid === origin?.pid && w.window_id === origin.window_id);
        reason = initial ? initial === row ? 'origin' : initial === before ? 'previous' : 'matched' :
          !origin ? 'no origin' : !row ? 'origin not listed' : row.minimized ? 'minimized' :
          !row.is_on_screen ? 'off screen' : 'no match';
      } catch { signal.throwIfAborted(); reason = 'window lookup failed'; }
    }
    const context = (world: World, overview: boolean) => {
      if (manual) {
        const bar = recent.find(w => w.source === 'bar');
        world.startContext = startingWindows(this.driver, signal, {
          rows: lookup || requestedDisplay ? candidates : undefined, origin, inView: overview ? undefined : initial, recent, overview, front: () => this.front(),
        });
        this.trace?.('context', { reason, overview, hooks: this.focus.hooks, recent: recent.length,
          source: recent[0]?.source, origin: !!origin, listed: candidates.length, app: initial?.app_name,
          changedSinceBar: bar && !!origin && (bar.pid !== origin.pid || bar.window_id !== origin.window_id) });
      }
      return world;
    };
    const apps = new Apps(this.driver, destination);
    if (visible && !plan) {
      return context(new DesktopWorld({ ...this.body, apps }, goal, initial), true);
    }

    const requested = named ?? [];
    const first = requestedDisplay ?? (initial && screenFor(displays, windowRect(initial.window_id)));
    if (first) displays.sort((a, b) => Number(b === first) - Number(a === first));
    if (initial && /圈出|標註|標示|指出|在哪裡|在哪裏|怎么|怎麼|where is|show me|point (?:at|to)|highlight/i.test(goal)) {
      initial = undefined;
      reason = 'screen coordinates';
    }
    const known = !!initial && initial === before;
    const place = known ? 'the window the previous request worked in' : initial?.window_id === origin?.window_id ? 'the window the user is in now' : '';
    const note = [initial && place && `This is ${place}. It is only a starting point: open or switch to another app if this request needs one.`,
      before && !known && `The previous request worked in ${JSON.stringify({ app: before.app_name.replace(/\.exe$/i, ''), title: before.title, pid: before.pid, window_id: before.window_id })}. Go back to it with open, "existing":true and its title only if this request continues that work.`]
      .filter(Boolean).join(' ') || undefined;
    const options = { launch: !plan, wake: plan ? undefined : wake, auto: auto || false, initial, note };
    const world = auto ? await WindowWorld.start(apps, goal, requested, options, signal)
      : await WindowWorld.forApps(apps, goal, requested, options, signal);
    const overview = !world.views.size;
    if (initial && overview) reason = 'window connection failed';
    // An overview can answer questions and locate apps, but has no access to Hand.
    if (!requested.length) {
      for (const screen of displays) world.views.set(screen.name, {
        primaryDisplay: screen.primary,
        observe: async (inner, settle) => {
          if (!desktopReachable()) throw new AgentError('The screen is locked or shows an administrator prompt.');
          return await this.eye.shoot(screen, Boolean(settle), inner);
        },
        peek: () => this.eye.grid(screen),
        perform: async () => { throw new StepError('This screen is read-only. Use open with the app name to control its window in the background.'); },
      });
    }
    return context(world, overview);
  }

  private async run(request: Request, ledger: ConversationLedger, gone: AbortSignal): Promise<Result> {
    const conversation = this.conversation;
    const page = request.speaking ? undefined : egoRequest(request.goal,request.apps);
    const { instructions, pace, log, visualMarks } = this.setup.preferences();
    const trace = this.trace = log ? openTrace() : undefined;
    trace?.('start', { from: request.from === undefined ? 'bar' : 'agent', foreground: request.foreground,
      backgroundOnly: !!request.backgroundOnly, followUp: ledger.turns.length > 0 });
    const origin = this.lastUserWindow() && request.from === undefined ? this.userWindow : undefined;
    this.hand.pace = pace;
    this.task = request;
    const lease = this.lease = new Lease(this.hand, desk, { attended: true, show: hold => this.show(hold),
      own: window => this.ours(window), user: () => this.lastUserWindow(), writing: () => this.writing });
    const session = new Session(
      { trace, model: this.setup.model, execute: !request.plan, instructions, visualMarks, maxTurns: request.maxTurns, timeoutMs: request.timeoutMs,
        connection: ledger === this.ledger ? this.connection : undefined,
        computer: page || request.plan || request.backgroundOnly ? undefined : {apps:request.apps, foreground:request.foreground, lease} }, page?.goal ?? request.goal,
      { stage: this.stage(conversation), ledger, speaking: request.speaking });
    this.session = session;
    this.finished = Promise.withResolvers<void>();
    this.feel('preparing');
    if (request.speaking) this.spoken = session;
    const watch = this.watchEscape();
    const track = setInterval(() => {
      if (this.target) this.locate();
      lease.watch();
    }, 350);
    let unlock: (() => void) | undefined;
    try {
      try { unlock = await reserveInput(); }
      catch (error) {
        if (!(error instanceof AgentError)) throw error;
        return { kind: 'blocked', reason: error.message, metrics: session.status() };
      }
      return await session.run(gone, signal => page ? Promise.resolve(new EgoWorld(page.target)) : this.arrive(request, signal, origin));
    } finally {
      clearInterval(watch);
      clearInterval(track);
      this.hand.release();
      await this.eye.release();
      this.session = undefined;
      this.spoken = undefined;
      this.task = undefined;
      this.control = this.resume = undefined;
      const home = lease.end();
      this.lease = undefined;
      unlock?.();
      // The bar keeps the keyboard if the user is in it. Leaving it leads back to where they started.
      if (home && this.ours(foreground()) && windowVisible(home)) this.userWindow = identify(home);
      if (conversation === this.conversation && request.from === undefined && this.target) this.last = { target: this.target, user: this.lastUserWindow() };
      this.target = this.location = undefined;
      this.feel('idle');
      this.finished.resolve();
      this.finished = undefined;
    }
  }

  private report(result: Result) {
    const supersededByNewRequest = Boolean(this.session);
    if (this.closed || supersededByNewRequest) return;
    const { overlay, text } = this.setup;
    switch (result.kind) {
      case 'done': if (result.answer && !overlay.hasNotes) this.reply(result.answer, 'answer'); break;
      case 'planned': this.reply(text.finished, 'answer'); break;
      case 'blocked': this.reply(explain(text, result.reason), 'question'); break;
      case 'stopped': this.reply(text.stopped, 'notice'); break;
      default: this.reply(explain(text, result.reason), 'problem');
    }
  }

  /** Words from the user: a new request, or a correction while something is running. */
  async request(goal: string, speaking = false) {
    if (!this.session && this.setup.preferences().contextBudget === 'single') {
      this.ledger.reset();
      this.last = undefined;
    }
    const conversation = this.conversation;
    if (this.session) {
      try {
        this.session.steer(goal);
        this.lease?.resume();
      } catch {
        // The task ended in this very moment. The words then start a new one.
        await this.finished?.promise;
        if (conversation === this.conversation) await this.request(goal, speaking);
      }
      return;
    }
    this.setup.overlay.erase();
    const foreground = this.nextForeground ?? !this.setup.preferences().background;
    this.nextForeground = undefined;
    const result = await this.run({ goal, speaking, foreground }, this.ledger, new AbortController().signal);
    if (conversation === this.conversation) this.report(result);
  }

  /** A task from a coding agent. It has its own conversation, on the same desktop. */
  async delegate({ goal, apps, foreground: visible, backgroundOnly, plan, from, maxTurns, timeoutMs }: Delegated, gone: AbortSignal): Promise<Result | { kind: 'busy'; reason: string }> {
    if (this.session) return { kind: 'busy', reason: 'SkyPilot is working on another task. Try again when it has finished.' };
    const { bar } = this.setup;
    const conversation = this.conversation;
    this.setup.overlay.erase();
    if (!bar.visible) bar.show(false, true);
    const result = await this.run({ goal, apps, foreground: visible, backgroundOnly, plan, from, maxTurns, timeoutMs }, this.newLedger(), gone);
    if (conversation === this.conversation) this.report(result);
    return result;
  }

  /** Not necessarily the user's words, so a pause they caused stays in place. */
  steer(words: string) {
    if (!this.session) throw new AgentError('No task is running.');
    this.session.steer(words);
  }

  stop(source: 'bar' | 'tray' | 'command' | 'escape' | 'review' | 'voice' | 'reset' | 'quit' | 'suspend' | 'lock' = 'command') {
    if (this.session) this.trace?.('stop', { source });
    this.connection.clear();
    this.session?.stop();
    clearTimeout(this.pendingWords);
    this.stops++;
    if (this.setup.cancelPtt?.()) this.setup.bar.send({ type: 'words', text: '', final: true });
  }

  answerReview(go: boolean) {
    this.lease?.heard();
    if (go) this.approve?.();
    else this.stop('review');
  }

  /** The first clear words already start the work. The rest of the sentence refines it. */
  hear(words: string, final: boolean, mode: VoiceMode = 'open') {
    this.setup.bar.send({ type: 'words', text: words, final });
    clearTimeout(this.pendingWords);
    if (this.spoken) {
      const spoken = this.spoken;
      if (final || mode === 'ptt') this.spoken = undefined;
      if (mode === 'open' && (!final || words.trim())) return spoken.hear(words, final);
      // Never let an interrupted open-mic guess become a request on timeout.
      this.stop('voice');
    }
    if (!words.trim() || noise.test(words)) return;
    if (this.session) {
      if (!final) return;
      try { this.steer(words); }
      catch {
        const conversation = this.conversation, stops = this.stops;
        void this.finished?.promise.then(() => {
          if (conversation === this.conversation && (mode !== 'ptt' || stops === this.stops)) return this.request(words);
        });
      }
    } else if (final) void this.request(words);
    else if (mode === 'open') {
      const ms = previewDelay(words);
      if (ms !== undefined) this.pendingWords = setTimeout(() => { if (!this.session) void this.request(words, true); }, ms);
    }
  }

  /** Reads one key only: whether Escape is down. */
  private watchEscape() {
    const notice = doubleEscape(() => this.stop('escape'));
    return setInterval(() => notice(device.escapeDown(), this.hand.escaping), 20);
  }

  reset() {
    this.stop('reset');
    this.ledger = this.newLedger();
    this.last = undefined;
    this.nextForeground = undefined;
    this.setup.overlay.erase();
    this.setup.bar.send({ type: 'reset' });
  }

  async close() {
    this.closed = true;
    this.focus.close();
    this.stop('quit');
    this.hand.release();
    this.hand.restoreLanguage();
    await this.driver.close().catch(() => {});
  }
}
