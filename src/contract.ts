import { z } from 'zod';
import { curve, ellipse } from './stroke.js';

export { AgentError } from './agent-error.js';

/** The model wrote a step that cannot run. It gets the message back and another try. */
export class StepError extends Error {
  constructor(message: string, readonly code: 'invalid json' | 'truncated json' | 'no actions' | 'unknown action' |
    'multiple actions' | 'arguments' | 'out of bounds' | 'reference' | 'stream interrupted' | 'context' = 'context',
    readonly action?: Verb) { super(message); }
}

export const goalSchema = z.string().trim().min(1).max(8000);
export const aliasSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/);
export const pidSchema = z.int().positive().max(0xffffffff);
export type Target = { alias: string; pid: number; window?: number };
export type Targets = [Target, ...Target[]];
export const appSchema = z.strictObject({
  app: z.string().trim().min(1).max(120).describe('Name of a requested app, e.g. Paint, Notepad or Excel.'),
  title: z.string().trim().min(1).max(240).optional().describe('Window title fragment supplied by the user. For an explicitly named ego-lite agent page, use space:Task Name/p1.'),
});
export type App = z.infer<typeof appSchema>;

export type Point = [number, number];
export type Size = { width: number; height: number };
export type Rect = Size & { x: number; y: number };
export type Modifier = 'ctrl' | 'shift' | 'alt' | 'meta';
export type Chord = { hold: Modifier[]; key: string };

export type Input =
  // Only the session can mark a continuation. It is not a model argument.
  | { kind: 'click'; at: Point; hold: Modifier[]; localEdit?: boolean; followsPixelClick?: boolean }
  | { kind: 'double_click' | 'right_click' | 'hover'; at: Point; hold: Modifier[] }
  | { kind: 'drag'; path: [Point, Point, ...Point[]]; hold: Modifier[]; stroke?: boolean; followsDrag?: boolean }
  | { kind: 'scroll'; at: Point; direction: 'up' | 'down' | 'left' | 'right'; amount: number }
  | { kind: 'type'; text: string; at?: Point }
  | { kind: 'key'; chord: Chord; following?: Chord[] };

export type Mark =
  | { kind: 'point'; at: Point; label: string }
  | { kind: 'circle' | 'box' | 'arrow'; from: Point; to: Point; label: string }
  | { kind: 'sketch'; path: [Point, Point, ...Point[]]; label: string }
  | { kind: 'note'; at?: Point; label: string };

export type Guidance = Mark
  | { kind: 'say'; text: string; show?: boolean }
  | { kind: 'clear' }
  | { kind: 'style'; background?: string; text?: string };

export type WindowMatch = { title?: string; existing?: boolean; elevated?: boolean };
export type Step = Input | Guidance
  | ({ kind: 'open'; app: string; fresh: boolean } & WindowMatch)
  | { kind: 'switch'; target: string }
  | { kind: 'peek'; target: string }
  | { kind: 'wait'; ms: number }
  | { kind: 'waitFor'; value: string; ms: number }
  | { kind: 'waitGone'; value: string; ms: number }
  | { kind: 'watchRef'; value: string; ms: number }
  | { kind: 'zoom'; area: [number, number, number, number] }
  | { kind: 'review'; text: string }
  | { kind: 'done'; answer: string; proof: string; evidenceArea?: [number, number, number, number] }
  | { kind: 'ask'; text: string };

const inputs = new Set(['click', 'double_click', 'right_click', 'hover', 'drag', 'scroll', 'type', 'key']);
const guidance = new Set(['point', 'circle', 'box', 'arrow', 'sketch', 'note', 'say', 'clear', 'style']);
export const isInput = (step: Step): step is Input => inputs.has(step.kind);
export const isGuidance = (step: Step): step is Guidance => guidance.has(step.kind);

const names: Record<string, string> = {
  control: 'ctrl', cmd: 'meta', command: 'meta', win: 'meta', windows: 'meta', super: 'meta', option: 'alt',
  return: 'enter', esc: 'escape', del: 'delete', ins: 'insert', spacebar: 'space', ' ': 'space', pgup: 'pageup', pgdn: 'pagedown',
  page_up: 'pageup', page_down: 'pagedown', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right', prtsc: 'printscreen',
};
export const namedKeys = ['enter', 'tab', 'escape', 'space', 'backspace', 'delete', 'insert', 'home', 'end', 'pageup', 'pagedown',
  'up', 'down', 'left', 'right', 'printscreen', 'capslock', 'menu', 'meta', 'alt'] as const;
const known = new Set<string>(namedKeys);

function isModifier(key: string): key is Modifier {
  return key === 'ctrl' || key === 'shift' || key === 'alt' || key === 'meta';
}

export function parseChord(text: string): Chord {
  const plus = text.length > 1 && text.endsWith('+');
  const parts = (plus ? text.slice(0, -1).replace(/\+$/, '') : text).split('+').map(part => {
    const name = part.length === 1 ? part.toLowerCase() : part.trim().toLowerCase();
    return names[name] ?? name;
  }).filter(Boolean);
  const key = plus ? '+' : parts.pop() ?? '';
  const hold: Modifier[] = [];
  for (const part of parts) {
    if (!isModifier(part)) throw new StepError(`Unknown modifier in key "${text}".`, 'arguments');
    if (!hold.includes(part)) hold.push(part);
  }
  const usable = known.has(key) || /^f([1-9]|1\d|2[0-4])$/.test(key) || /^[!-~]$/.test(key);
  if (!usable) throw new StepError(`Unknown key "${text}".`, 'arguments');
  return { hold, key };
}

const coordinate = z.number().min(0).transform(Math.round);
const point = z.tuple([coordinate, coordinate]);
const area = z.tuple([coordinate, coordinate, coordinate, coordinate]);
const path = z.tuple([point, point], point).refine(points => points.length <= 600);
const radius = z.number().min(1).max(16384);
const degrees = z.number().min(-360).max(360);
const stroke = z.strictObject({
  stroke: z.union([
    path,
    z.strictObject({ ellipse: z.tuple([coordinate, coordinate, radius, radius]) }),
    z.strictObject({ arc: z.tuple([coordinate, coordinate, radius, radius, degrees, degrees])
      .refine(([, , , , a, b]) => a !== b && Math.abs(a - b) <= 360) }),
    z.strictObject({ rect: area }),
  ]),
  smooth: z.boolean().optional(),
}).transform(({ stroke, smooth }) => {
  if (Array.isArray(stroke)) return smooth ? curve(stroke) : stroke;
  if ('ellipse' in stroke) return ellipse(...stroke.ellipse);
  if ('arc' in stroke) return ellipse(...stroke.arc);
  const [l,t,r,b] = stroke.rect;
  return [[l,t],[r,t],[r,b],[l,b],[l,t]];
}).pipe(path);
const hold = z.array(z.string()).max(4).default([]).transform((keys, ctx) => keys.flatMap(raw => {
  const key = names[raw.toLowerCase()] ?? raw.toLowerCase();
  if (isModifier(key)) return [key];
  ctx.addIssue({ code: 'custom', message: `Unknown modifier ${raw}` });
  return [];
}));
const words = z.string().trim().min(1).max(4000);
const label = z.string().trim().max(600).default('');
const color = z.string().regex(/^#[0-9a-f]{6}$/i);

function corners([x1, y1, x2, y2]: z.infer<typeof area>): { from: Point; to: Point } {
  return { from: [x1, y1], to: [x2, y2] };
}

function cursorOnly({key, hold}: Chord) {
  return hold.every(m => m === 'ctrl' || m === 'shift') &&
    (['home','end','up','down','left','right','pageup','pagedown'].includes(key) ||
      (key === 'a' && hold.length === 1 && hold[0] === 'ctrl'));
}

/** Only keys already decoded in the same delta can share a lease. Never wait for
 * another token or join across typing, review, navigation or modifier commands. */
export function* groupKeys(steps: unknown[]) {
  let keys: string[] = [];
  function* flush() {
    if (keys.length) yield keys.length === 1 ? { key: keys[0] } : { keys };
    keys = [];
  }
  for (const step of steps) {
    if (step && typeof step === 'object' && Object.keys(step).length === 1) {
      const group = 'key' in step ? [step.key] : 'keys' in step && Array.isArray(step.keys) ? step.keys : [];
      if (group.length && group.length <= 6 && group.every(key => {
        if (typeof key !== 'string' || key.length > 48) return false;
        try { return cursorOnly(parseChord(key)); } catch { return false; }
      })) {
        if (keys.length + group.length > 6) yield* flush();
        keys.push(...group);
        if (keys.length === 6) yield* flush();
        continue;
      }
    }
    yield* flush();
    yield step;
  }
  yield* flush();
}

const timeout = z.int().min(0).max(10000).default(3000);
const phrase = z.string().trim().min(1).max(180).refine(value => {
  const alternatives = value.split('|');
  return alternatives.length <= 6 && alternatives.every(part => part.trim() && !/\p{C}/u.test(part));
});

const verbs = {
  click: z.object({ click: point, hold, localEdit: z.boolean().optional() })
    .transform(({ click: at, ...options }) => ({ kind: 'click' as const, at, ...options })),
  double_click: z.object({ double_click: point, hold }).transform(v => ({ kind: 'double_click' as const, at: v.double_click, hold: v.hold })),
  right_click: z.object({ right_click: point, hold }).transform(v => ({ kind: 'right_click' as const, at: v.right_click, hold: v.hold })),
  hover: z.object({ hover: point, hold }).transform(v => ({ kind: 'hover' as const, at: v.hover, hold: v.hold })),
  drag: z.object({ drag: path, hold }).transform(v => ({ kind: 'drag' as const, path: v.drag, hold: v.hold })),
  stroke: stroke.transform(path => ({ kind: 'drag' as const, stroke: true, path, hold: [] })),
  scroll: z.object({ scroll: point, direction: z.enum(['up', 'down', 'left', 'right']).default('down'), amount: z.number().min(1).max(50).default(3) })
    .transform(v => ({ kind: 'scroll' as const, at: v.scroll, direction: v.direction, amount: Math.round(v.amount) })),
  type: z.object({ type: z.string().min(1).max(12000), at: point.optional() }).transform(v => ({ kind: 'type' as const, text: v.type.replace(/\r\n?/g, '\n'), at: v.at })),
  // The model may request any ordinary key sequence. Only automatic grouping
  // above is limited to cursor movements and text selection.
  keys: z.strictObject({ keys: z.array(z.string().min(1).max(60)).min(1) }).transform(({ keys }) => {
    const chords = keys.map(parseChord);
    return { kind: 'key' as const, chord: chords[0]!, following: chords.slice(1) };
  }),
  key: z.object({ key: z.string().min(1).max(60) }).transform(v => ({ kind: 'key' as const, chord: parseChord(v.key) })),
  open: z.object({ open: z.string().trim().min(1).max(2000), new: z.boolean().default(false),
    title: appSchema.shape.title, existing: z.boolean().optional(), elevated: z.boolean().optional(),
  }).transform(({ open, new: fresh, ...match }) => ({ kind: 'open' as const, app: open, fresh, ...match })),
  switch: z.object({ switch: aliasSchema }).transform(v => ({ kind: 'switch' as const, target: v.switch })),
  peek: z.strictObject({ peek: aliasSchema }).transform(v => ({ kind: 'peek' as const, target: v.peek })),
  zoom: z.object({ zoom: area }).transform(({ zoom }) => ({ kind: 'zoom' as const, area: zoom })),
  wait: z.object({ wait: z.number().min(0) }).transform(v => ({ kind: 'wait' as const, ms: Math.min(5000, v.wait) })),
  waitFor: z.strictObject({ waitFor: phrase, timeout }).transform(v => ({ kind: 'waitFor' as const, value: v.waitFor, ms: v.timeout })),
  waitGone: z.strictObject({ waitGone: phrase, timeout }).transform(v => ({ kind: 'waitGone' as const, value: v.waitGone, ms: v.timeout })),
  watchRef: z.strictObject({ watchRef: z.string().regex(/^v\d+\.\d+$/), timeout }).transform(v => ({ kind: 'watchRef' as const, value: v.watchRef, ms: v.timeout })),
  point: z.object({ point, label }).transform(v => ({ kind: 'point' as const, at: v.point, label: v.label })),
  circle: z.object({ circle: area, label }).transform(v => ({ kind: 'circle' as const, ...corners(v.circle), label: v.label })),
  box: z.object({ box: area, label }).transform(v => ({ kind: 'box' as const, ...corners(v.box), label: v.label })),
  arrow: z.object({ arrow: area, label }).transform(v => ({ kind: 'arrow' as const, ...corners(v.arrow), label: v.label })),
  sketch: z.object({ sketch: path, label }).transform(v => ({ kind: 'sketch' as const, path: v.sketch, label: v.label })),
  note: z.object({ note: words, at: point.optional() }).transform(v => ({ kind: 'note' as const, label: v.note, at: v.at })),
  say: z.object({ say: words, show: z.boolean().optional() })
    .transform(v => ({ kind: 'say' as const, text: v.say, ...(v.show ? { show: true } : {}) })),
  clear: z.object({ clear: z.unknown() }).transform(() => ({ kind: 'clear' as const })),
  style: z.object({ style: z.object({ background: color.optional(), text: color.optional() }) }).transform(v => ({ kind: 'style' as const, ...v.style })),
  review: z.object({ review: words }).transform(v => ({ kind: 'review' as const, text: v.review })),
  done: z.object({ done: z.string().trim().max(8000), proof: z.string().trim().max(4000).default(''), evidenceArea: area.optional() })
    .transform(({ done, ...evidence }) => ({ kind: 'done' as const, answer: done, ...evidence })),
  ask: z.object({ ask: words }).transform(v => ({ kind: 'ask' as const, text: v.ask })),
};
type Verb = keyof typeof verbs;
const isVerb = (key: string): key is Verb => Object.hasOwn(verbs, key);

function points(step: Step): Point[] {
  switch (step.kind) {
    case 'drag': case 'sketch': return step.path;
    case 'circle': case 'box': case 'arrow': return [step.from, step.to];
    case 'click': case 'double_click': case 'right_click': case 'hover': case 'scroll': case 'point': return [step.at];
    case 'type': case 'note': return step.at ? [step.at] : [];
    default: return [];
  }
}

export function parseStep(raw: unknown, view: Size): Step {
  if (typeof raw !== 'object' || raw === null) throw new StepError('Each line must be one JSON object.', 'arguments');
  // "type" may carry "at"; "point" and "note" labels never collide with other verbs.
  const found = Object.keys(raw).filter(isVerb);
  const [verb, other] = found;
  if (!verb) throw new StepError(`Unknown step: ${JSON.stringify(raw).slice(0, 120)}`, 'unknown action');
  if (other) throw new StepError(`Write "${verb}" and "${other}" as two lines.`, 'multiple actions', verb);
  let parsed;
  try { parsed = verbs[verb].safeParse(raw); }
  catch (error) {
    if (error instanceof StepError) throw new StepError(error.message, error.code, error.action ?? verb);
    throw error;
  }
  if (!parsed.success) throw new StepError(`Invalid "${verb}": ${parsed.error.issues[0]?.message ?? 'wrong format'}.`, 'arguments', verb);
  const step: Step = parsed.data;
  if (step.kind === 'zoom') {
    const [left, top, right, bottom] = step.area;
    if (right - left < 24 || bottom - top < 24 || right > view.width || bottom > view.height) {
      throw new StepError('Zoom needs a visible [left,top,right,bottom] region at least 24×24 pixels.', 'arguments', 'zoom');
    }
  }
  if (step.kind === 'done' && step.evidenceArea) {
    const [left, top, right, bottom] = step.evidenceArea;
    if (!step.proof || left >= right || top >= bottom || right > view.width || bottom > view.height) {
      throw new StepError('Provide proof and a visible evidenceArea [left,top,right,bottom] in this image.', 'arguments', 'done');
    }
  }
  for (const [x, y] of points(step)) {
    if (x >= view.width || y >= view.height) throw new StepError(`[${x},${y}] is outside the ${view.width}×${view.height} image.`, 'out of bounds', verb);
  }
  return step;
}

/** What the conversation keeps of a step. Long strokes would crowd out useful context. */
export function brief(raw: unknown) {
  const text = JSON.stringify(raw, (_key, value: unknown) => {
    if (Array.isArray(value) && value.length > 6 && Array.isArray(value[0])) return `${value.length} points from ${JSON.stringify(value[0])} to ${JSON.stringify(value.at(-1))}`;
    return typeof value === 'string' && value.length > 400 ? value.slice(0, 400) + '…' : value;
  });
  return text ?? '';
}
