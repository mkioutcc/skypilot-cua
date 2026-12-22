import { z } from 'zod';

export class AgentError extends Error {}

export const goalSchema = z.string().trim().min(1).max(4000);
export const aliasSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/);
export const pidSchema = z.int().positive().max(0xffffffff);
export type Target = { alias: string; pid: number; window?: number };
export type Targets = [Target, ...Target[]];
export const appSchema = z.strictObject({
  app: z.string().trim().min(1).max(120).describe('Name of a requested app, e.g. mspaint, Notepad or Excel.'),
  title: z.string().trim().min(1).max(240).optional().describe('Optional title fragment from the user, for multiple windows.'),
});
export type App = z.infer<typeof appSchema>;
export type Frame = {
  view: number;
  window: number;
  width: number;
  height: number;
  mimeType: string;
  data: string;
};

const coord = z.int().nonnegative();
const point = z.tuple([coord, coord]);
const at = z.strictObject({ point });
const value = z.string().min(1).max(1500).regex(/^[^\x00-\x1f\x7f]+$/u);
const action = z.union([
  z.strictObject({ click: at }),
  z.strictObject({ double_click: at }),
  z.strictObject({ right_click: at }),
  z.strictObject({ hover: point }),
  z.strictObject({ drag: z.tuple([coord, coord, coord, coord]) }),
  z.strictObject({ scroll: z.strictObject({ x: coord, y: coord, direction: z.enum(['up', 'down', 'left', 'right']), amount: z.int().min(1).max(12) }) }),
  z.strictObject({ type: z.strictObject({ point, value }) }),
  z.strictObject({ insert: value }),
  z.strictObject({ key: z.enum(['tab', 'escape', 'space', 'backspace', 'home', 'end', 'pageup', 'pagedown', 'up', 'down', 'left', 'right', 'enter']) }),
]);
export type Action = z.infer<typeof action>;
const message = z.string().trim().min(1).max(2000);
export const maxActions = 12;
const decision = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('act'), actions: z.array(action).min(1).max(maxActions) }),
  z.strictObject({ kind: z.literal('wait') }),
  z.strictObject({ kind: z.literal('switch'), target: aliasSchema, note: z.string().max(800).optional() }),
  z.strictObject({ kind: z.literal('done'), answer: message, evidence: message }),
  z.strictObject({ kind: z.literal('blocked'), reason: message }),
]);
export type Decision = z.infer<typeof decision>;

function checkBounds(a: Action, frame: Frame) {
  function check([x, y]: [number, number]) {
    if (x >= frame.width || y >= frame.height) throw new AgentError('Point outside the current image. Nothing dispatched.');
  }
  if ('click' in a) check(a.click.point);
  if ('double_click' in a) check(a.double_click.point);
  if ('right_click' in a) check(a.right_click.point);
  if ('type' in a) check(a.type.point);
  if ('hover' in a) check(a.hover);
  if ('scroll' in a) check([a.scroll.x, a.scroll.y]);
  if ('drag' in a) {
    const [x, y, endX, endY] = a.drag;
    check([x, y]);
    check([endX, endY]);
  }
}

export function parseDecision(text: string, frame: Frame): Decision {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AgentError('Model did not return a single JSON decision. Nothing dispatched.');
  }
  const parsed = decision.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.code === 'too_big' && issue.path[0] === 'actions' && issue.path.length === 1) {
      const count = z.object({ actions: z.array(z.unknown()) }).parse(raw).actions.length;
      throw new AgentError(`Model returned ${count} actions; the batch limit is ${maxActions}. Nothing dispatched.`);
    }
    const index = issue?.path[1];
    const where = typeof index === 'number' ? ` at actions[${index}]` : '';
    throw new AgentError(`Invalid decision or unsupported action${where}. Nothing dispatched.`);
  }
  const value = parsed.data;
  if (value.kind === 'act') for (const step of value.actions) checkBounds(step, frame);
  return value;
}
