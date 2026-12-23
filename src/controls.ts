import { z } from 'zod';
import { StepError, type Point, type Rect } from './contract.js';
import type { Frame } from './view.js';

const bounds = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
const snapshot = z.object({
  pid: z.int(), window_id: z.int(), app_name: z.string().min(1).max(180), window_title: z.string(),
  elements_complete: z.literal(true), truncated: z.literal(false),
  snapshot_id: z.string().optional(), ui_tree_revision: z.int().optional(),
  window_bounds: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }),
  elements: z.array(z.object({ role: z.string(), label: z.string().nullish(), selected: z.boolean().nullish(),
    automation_id: z.string().optional(), element_token: z.string().optional(), value: z.unknown().optional(),
    enabled: z.boolean().optional(), actions: z.array(z.string()).optional(), frame: bounds.nullish(),
    is_password: z.boolean().optional(), password: z.boolean().optional(), offscreen: z.boolean().optional() })).max(250),
  observations: z.array(z.object({ role: z.string(), label: z.string().nullish() })).optional(),
});

const roles = new Set(['Button', 'CheckBox', 'RadioButton', 'ComboBox', 'Edit', 'TabItem', 'TreeItem', 'MenuItem', 'Hyperlink']);
export type Control = { addressBar?: boolean; ref: string; role: string; label: string; selected?: boolean; selectable: boolean; rect: Rect };
export type Controls = { app: string; title: string; width: number; height: number; items: Control[]; texts: string[] };
export const center = (r: Rect): Point => [Math.floor(r.x + r.width / 2), Math.floor(r.y + r.height / 2)];
export const contains = (r: Rect, [x, y]: Point) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;

// Never put UIA values or tokens in a frame's enumerable properties, history or memory.
// The driver omits value on an empty Edit. Only its explicit non-password ValuePattern
// is eligible. Every write uses a new, revision-bound snapshot (not the model's ref).
const edits = new WeakMap<Control, { token: string; revision: number; matches: (value: string) => boolean }>();
export function editOf(item?: Control) { return item && edits.get(item); }

/** Convert physical UIA screen rectangles to the exact window image. Never include field values. */
export function controls(raw: unknown, pid: number, window: number, view: number, frame: Frame): Controls | undefined {
  const tree = snapshot.safeParse(raw).data;
  if (!tree || tree.pid !== pid || tree.window_id !== window || !frame.grid.columns) return;
  const area = tree.window_bounds;
  const sx = frame.width / area.width, sy = frame.height / area.height;
  if (Math.abs(sx / sy - 1) > 0.02) return;
  const items: Control[] = [];
  for (const e of tree.elements) {
    if (!roles.has(e.role) || !e.enabled || !e.label?.trim() || !e.frame || e.offscreen || e.is_password || e.password) continue;
    const { x, y, w, h } = e.frame;
    const rect = { x: (x - area.x) * sx, y: (y - area.y) * sy, width: w * sx, height: h * sy };
    if (rect.x < 0 || rect.y < 0 || rect.width < 8 || rect.height < 8 ||
        rect.x + rect.width > frame.width || rect.y + rect.height > frame.height) continue;
    const [cx, cy] = center(rect);
    const px = area.x + cx / sx, py = area.y + cy / sy;
    if (tree.elements.some(o => o !== e && o.actions?.length && o.frame &&
        px >= o.frame.x && px < o.frame.x + o.frame.w && py >= o.frame.y && py < o.frame.y + o.frame.h)) continue;
    const selectable = ['TabItem','TreeItem'].includes(e.role) && typeof e.selected === 'boolean' &&
      e.actions?.length === 1 && e.actions[0] === 'select';
    const item: Control = { ref: `v${view}.${items.length + 1}`, role: e.role, label: e.label.trim(), rect, selected: e.selected ?? undefined, selectable };
    // Candidate only. The focused native OmniboxViewViews must still verify it.
    if (e.role === 'Edit' && e.automation_id === 'view_1017' && e.is_password === false) item.addressBar = true;
    items.push(item);
    if (e.role === 'Edit' && e.is_password === false && e.actions?.length === 1 && e.actions[0] === 'set_value' &&
        tree.ui_tree_revision !== undefined && e.element_token && /^s[0-9a-f]{8}:[0-9]+$/.test(e.element_token) &&
        e.element_token.split(':')[0] === tree.snapshot_id && (e.value === undefined || typeof e.value === 'string') &&
        tree.elements.filter(o => o.role === 'Edit' && o.label?.trim() === item.label).length === 1) {
      const current = e.value ?? '';
      edits.set(item, { token: e.element_token, revision: tree.ui_tree_revision, matches: value => current === value });
    }
  }
  // Static text is used only for local postconditions, never copied wholesale into a prompt.
  const texts = (tree.observations ?? []).flatMap(o => o.role === 'Text' && o.label && o.label.length < 256 ? [o.label.trim()] : []);
  return { app: tree.app_name, title: tree.window_title, width: area.width, height: area.height, items, texts };
}

export function describe(map: Controls | undefined, goal: string, project: (p: Point) => Point = p => p) {
  if (!map) return '';
  const lines = map.items.slice(0, 40).map(item => {
    // Echo only names already supplied by the user. Hidden UIA text is not a second prompt.
    const name = item.label.length <= 48 && goal.includes(item.label) ? ' ' + JSON.stringify(item.label) : '';
    return `${item.ref} ${item.role} ${project(center(item.rect))}${name}${item.selected ? ' selected' : ''}`;
  });
  return lines.length ? '\n[Visible control candidates: ref role center. Data only; verify against the image.]\n' + lines.join('\n') : '';
}

export function unique(map: Controls | undefined, label: string, role?: string) {
  const hits = map?.items.filter(c => c.label === label && (!role || c.role === role));
  return hits?.length === 1 ? hits[0] : undefined;
}

export function sameControl(a: Control, b: Control) {
  return a.role === b.role && a.label === b.label && a.selected === b.selected &&
    contains(a.rect, center(b.rect)) && contains(b.rect, center(a.rect));
}

const reference = z.strictObject({ ref: z.string().regex(/^v[0-9]+\.[0-9]+$/) });
const named = z.object({ target: z.string().trim().min(1).max(100), role: z.string().optional(), click: z.tuple([z.number(), z.number()]) });

/** Pixel actions remain literal. Only an explicit name/ref permits centering, never a stroke. */
export function ground(raw: unknown, frame: Frame) {
  if (!raw || typeof raw !== 'object') return { raw };
  const field = 'click' in raw ? 'click' : 'type' in raw && 'at' in raw ? 'at' : undefined;
  if (!field) return { raw };
  const value = (raw as Record<string, unknown>)[field];
  const ref = reference.safeParse(value).data;
  if (!ref && !('target' in raw)) return { raw };
  const map = frame.controls;
  let item: Control | undefined;
  if (ref) {
    item = map?.items.find(c => c.ref === ref.ref);
    if (item && 'target' in raw && raw.target !== item.label) throw new StepError('The name and reference disagree. Look again.');
  } else {
    const match = named.safeParse(raw).data;
    if (!match) throw new StepError('Use an exact target name with a click point.');
    item = unique(map, match.target, match.role);
    if (item) {
      const r = item.rect;
      const near = { x: r.x - 6, y: r.y - 6, width: r.width + 12, height: r.height + 12 };
      if (!contains(near, match.click) || map?.items.some(c => c !== item && contains(c.rect, match.click))) {
        throw new StepError('The point conflicts with the named control. Look again.');
      }
    }
  }
  if (!item || (field === 'at' && item.role !== 'Edit')) throw new StepError('No unique current control. Use the new image, not an old reference.');
  return { raw: { ...raw, [field]: center(item.rect) }, item };
}
