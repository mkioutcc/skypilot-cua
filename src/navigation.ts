import { z } from 'zod';
import type { Point, Rect, Step } from './contract.js';
import { digest, Memory, type Route } from './memory.js';
import { identical, type Frame } from './view.js';
import type { Surface } from './world.js';

const bounds = z.object({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() });
const snapshot = z.object({
  pid: z.number(), window_id: z.number(), app_name: z.string().min(1).max(180), window_title: z.string(),
  elements_complete: z.literal(true), truncated: z.literal(false),
  window_bounds: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }),
  elements: z.array(z.object({ role: z.string(), label: z.string().optional(), selected: z.boolean().optional(),
    enabled: z.boolean().optional(), actions: z.array(z.string()).optional(), frame: bounds.optional() })).max(250),
});

type Landmark = { id: string; rect: Rect; selected: boolean };
export type NavigationMap = { app: string; scope: string; state: string; items: Landmark[] };

/** UIA rectangles are screen pixels, not necessarily pixels of the live image. No values or text leave this map. */
export function navigationMap(raw: unknown, pid: number, window: number, frame: Frame): NavigationMap | undefined {
  const tree = snapshot.safeParse(raw).data;
  if (!tree || tree.pid !== pid || tree.window_id !== window || !frame.grid.columns) return;
  const area = tree.window_bounds;
  const sx = frame.width / area.width, sy = frame.height / area.height;
  if (Math.abs(sx / sy - 1) > 0.02) return;
  const items: Landmark[] = [];
  for (const e of tree.elements) {
    if (e.role !== 'TabItem' && e.role !== 'TreeItem') continue;
    if (!e.enabled || !e.label?.trim() || !e.frame || typeof e.selected !== 'boolean' ||
        e.actions?.length !== 1 || e.actions[0] !== 'select') continue;
    const { x, y, w, h } = e.frame;
    const rect = { x: (x - area.x) * sx, y: (y - area.y) * sy, width: w * sx, height: h * sy };
    if (rect.x < 0 || rect.y < 0 || rect.width < 8 || rect.height < 8 ||
        rect.x + rect.width > frame.width || rect.y + rect.height > frame.height) continue;
    const id = digest(e.role, e.label);
    if (items.some(item => item.id === id)) return; // Ambiguous, never guess by order.
    items.push({ id, selected: e.selected, rect });
  }
  if (items.length < 2 || !items.some(item => item.selected)) return;
  // A close button over the tab or an overlay over a tree item is not navigation.
  for (const { rect } of items) {
    const x = area.x + (rect.x + rect.width / 2) / sx;
    const y = area.y + (rect.y + rect.height / 2) / sy;
    if (tree.elements.some(e => e.role !== 'TabItem' && e.role !== 'TreeItem' && e.actions?.length && e.frame &&
      x >= e.frame.x && x < e.frame.x + e.frame.w && y >= e.frame.y && y < e.frame.y + e.frame.h)) return;
  }
  const scope = digest(tree.app_name, tree.window_title);
  const state = digest(scope, items.map(item => [item.id, item.selected]).sort());
  return { app: tree.app_name, scope, state, items };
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
  private readonly known?: Route;

  private constructor(private memory: Memory, private map: NavigationMap, goal: string, instructions: string) {
    this.key = memory.key(map.scope, map.state, goal, instructions);
    this.known = memory.lookup(this.key);
  }

  static async start(surface: Surface, frame: Frame, goal: string, instructions: string, signal: AbortSignal) {
    if (!surface.navigation) return;
    const memory = Memory.enabled();
    if (!memory) return;
    try {
      const map = await surface.navigation(frame, signal);
      if (map) return new Navigation(memory, map, goal, instructions);
    } catch (error) { memory.close(); throw error; }
    memory.close();
  }

  private state(map: NavigationMap) { return this.memory.key(map.state); }
  private id(item: Landmark) { return this.memory.key(item.id); }

  next(): { click: Point } | undefined {
    const expected = this.known?.[this.path.length];
    if (this.retired || !expected) return;
    const item = this.map.items.find(i => this.id(i) === expected.target);
    if (item && !item.selected && this.state(this.map) === expected.before && this.memory.current()) {
      const r = item.rect;
      const click: Point = [Math.floor(r.x + r.width / 2), Math.floor(r.y + r.height / 2)];
      if (hit(this.map, click) === item) return { click };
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

  cancel() {
    if (!this.retired && this.known) this.memory.feedback(this.key, false);
    this.retired = true;
  }

  finish(success: boolean) {
    try {
      if (this.retired || !success || !this.path.length) return false;
      if (this.known) {
        this.memory.feedback(this.key, this.path.length === this.known.length);
        return false;
      }
      return this.memory.save(this.key, this.map.app, this.path);
    } finally { this.memory.close(); }
  }
}
