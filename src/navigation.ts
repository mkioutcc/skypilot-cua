import type { Controls } from './controls.js';
import { StepError, type Point, type Rect, type Step } from './contract.js';
import { digest, Memory, type Route } from './memory.js';
import { identical, type Frame } from './view.js';
import type { Surface } from './world.js';

type Landmark = { id: string; ref: string; rect: Rect; selected: boolean };
export type NavigationMap = { app: string; scope: string; state: string; items: Landmark[] };

export function navigationMap(tree?: Controls): NavigationMap | undefined {
  if (!tree) return;
  const items = tree.items.filter(e => e.selectable).map(e => ({
    id: digest(e.role, e.label), ref: e.ref, rect: e.rect, selected: !!e.selected,
  }));
  if (items.length < 2 || !items.some(item => item.selected) || new Set(items.map(i => i.id)).size !== items.length) return;
  const scope = digest(tree.app, tree.title);
  const state = digest(scope, items.map(item => [item.id, item.selected]).sort());
  return { app: tree.app, scope, state, items };
}

function hit(map: NavigationMap, [x, y]: Point) {
  const hits = map.items.filter(({ rect: r }) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  return hits.length === 1 && !hits[0]?.selected ? hits[0] : undefined;
}

/** The entire skill language is a bounded sequence of verified, single selection transitions.
 * No generic click macros, arbitrary keypresses, text, generated code or saved pixel positions. */
export class Navigation {
  private readonly path: Route = [];
  private retired = false;
  private readonly key: string;
  private known?: Route;
  private owners?: string[];

  private constructor(private memory: Memory, private map: NavigationMap, private goal: string, private instructions: string, private form?: string[]) {
    this.key = form ? memory.key('form-v1', map.scope, map.state, form, instructions) : memory.key(map.scope, map.state, goal, instructions);
    this.known = memory.lookup(this.key);
  }

  static async start(surface: Surface, frame: Frame, goal: string, instructions: string, signal: AbortSignal, form?: string[]) {
    if (!surface.navigation) return;
    const memory = Memory.enabled();
    if (!memory) return;
    try {
      const map = await surface.navigation(frame, signal);
      if (map) return new Navigation(memory, map, goal, instructions, form);
    } catch (error) { memory.close(); throw error; }
    memory.close();
  }

  private state(map: NavigationMap) { return this.memory.key(map.state, this.instructions); }
  private id(item: Landmark) { return this.memory.key(item.id); }

  get current() { return !this.retired && this.memory.current(); }

  /** Check the learned endpoint, including its role and window, even if a later step fails. */
  destination({ window, document }: Frame) {
    const target = this.known?.at(-1)?.target;
    if (!target || this.form) return;
    const { scope } = this.map;
    return (frame: Frame) => {
      if (frame.window !== window || frame.document !== document || frame.screen) return false;
      const map = navigationMap(frame.controls);
      return map?.scope === scope && map.items.some(item => item.selected && this.id(item) === target);
    };
  }

  /** The only learned part of a form is its navigation prefix, never the values. */
  get atForm() { return !!this.form && this.known?.length === this.path.length && this.current; }

  /** A different request never auto-plays. The model must explicitly request
   * an endpoint named by the user. Prefer fewer hops, then more proven routes. */
  routeTo(label: string) {
    if (this.retired || this.form || this.known || this.path.length || !label.trim() || !this.goal.includes(label) || !this.memory.current()) {
      throw new StepError('No eligible route. Use the current view.');
    }
    const graph = this.memory.graph(this.map.app);
    const endpoints = ['TabItem', 'TreeItem'].map(role => this.memory.key(digest(role, label)));
    const initial = this.state(this.map);
    const queue = [{ state: initial, steps: [] as Route, owners: [] as string[] }];
    const visited = new Set([initial]);
    for (const node of queue) {
      if (node.steps.length >= 6) continue;
      const edges = graph.get(node.state) ?? [];
      for (const { transition, owner } of edges) {
        if (edges.some(e => e.transition.target === transition.target && e.transition.after !== transition.after)) continue;
        const steps = [...node.steps, transition];
        const owners = [...node.owners, owner];
        if (endpoints.includes(transition.target)) {
          this.known = steps;
          this.owners = owners;
          return this.next();
        }
        if (visited.has(transition.after)) continue;
        visited.add(transition.after);
        queue.push({ state: transition.after, steps, owners });
      }
    }
    throw new StepError('That destination is not in local memory. Use the current view.');
  }

  next(): { click: { ref: string } } | undefined {
    const expected = this.known?.[this.path.length];
    if (this.retired || !expected) return;
    const item = this.map.items.find(i => this.id(i) === expected.target);
    if (item && !item.selected && this.state(this.map) === expected.before && this.memory.current()) {
      const r = item.rect;
      const click: Point = [Math.floor(r.x + r.width / 2), Math.floor(r.y + r.height / 2)];
      if (hit(this.map, click) === item) return { click: { ref: item.ref } };
    }
    this.cancel();
  }

  /** Record only a single unmodified navigation click in an otherwise empty turn. */
  async verify(steps: Step[], surface: Surface, before: Frame, after: Frame, signal: AbortSignal) {
    if (this.retired) return;
    const step = steps[0];
    if (step?.kind === 'done' && steps.length === 1) return;
    if (steps.length !== 1 || step?.kind !== 'click' || step.hold.length || this.path.length >= 6) return this.cancel();
    const target = hit(this.map, step.at);
    if (!target) return this.cancel();
    const map = await surface.navigation?.(after, signal);
    const expected = this.known?.[this.path.length];
    if (!map || map.scope !== this.map.scope || !map.items.some(i => i.id === target.id && i.selected) ||
        identical(before.grid, after.grid) || (this.known && expected?.after !== this.state(map))) {
      this.cancel();
      return 'unexpected';
    }
    this.path.push({ before: this.state(this.map), target: this.id(target), after: this.state(map) });
    this.map = map;
    return 'verified';
  }

  cancel(failed = true) {
    if (failed && !this.retired && this.known) this.memory.feedback(this.owners?.[this.path.length] ?? this.key, false);
    this.retired = true;
  }

  finish(success: boolean, verifiedForm = false) {
    try {
      if (this.retired || !success || !this.path.length || (this.form && !verifiedForm)) return false;
      if (this.known) {
        for (const key of new Set(this.owners ?? [this.key])) this.memory.feedback(key, this.path.length === this.known.length);
        return false;
      }
      return this.memory.save(this.key, this.map.app, this.path);
    } finally { this.memory.close(); }
  }
}
