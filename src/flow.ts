import { z } from 'zod';
import { StepError } from './contract.js';
import { matchesValue, unique, type Control } from './controls.js';
import { literalFields, sameWindow } from './workflow.js';
import type { prepareReadback } from './ocr.js';
import { identical, sameView, type Frame } from './view.js';

const title = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}]+$/u);
const selection = z.strictObject({ select: title });
const fill = z.strictObject({ field: title, text: z.string().min(1).max(1024).regex(/^[^\p{Cc}]+$/u) });
const condition = z.union([selection, fill]);
const flow = z.strictObject({ flow: z.array(condition).min(1).max(6) });
export type Condition = z.infer<typeof condition>;

/** Plans are data. No loops, code, arbitrary button presses, key events or stored parameters. */
export function parseFlow(value: unknown, goal: string) {
  if (!value || typeof value !== 'object' || !('flow' in value)) return;
  const parsed = flow.safeParse(value);
  if (!parsed.success) throw new StepError('Use at most six named selections and literal field values.');
  const items = parsed.data.flow;
  const fields = items.filter(item => 'text' in item);
  if (fields.length) {
    const exact = literalFields(goal);
    if (items.slice(-fields.length).some(item => !('field' in item)) || (exact ?
        fields.length !== exact.length || fields.some((f, i) => f.field !== exact[i]?.field || f.text !== exact[i]?.text) :
        fields.length !== 1 || !goal.includes(fields[0]!.text) || !goal.includes(fields[0]!.field))) {
      throw new StepError('Finish with the exact fields and values in request order. Never add or change a value.');
    }
  }
  return items;
}

export function resolveCondition(step: Condition, frame: Frame) {
  const field = 'field' in step;
  const item = field ? unique(frame.controls, step.field, 'Edit') : unique(frame.controls, step.select);
  if (!item || (!field && (!item.selectable || item.selected))) {
    throw new StepError('The next flow target is absent, ambiguous or already selected. Replan from the current screenshot.');
  }
  if (field && !matchesValue(item, '')) throw new StepError('The field is not empty or cannot be verified. Do not overwrite it.');
  return field ? { type: step.text, at: { ref: item.ref } } : { click: { ref: item.ref } };
}

export function selected(item: Control, before: Frame, after: Frame) {
  const match = unique(after.controls, item.label, item.role);
  return sameWindow(before, after) &&
    match?.selected && match.selectable && !identical(before.grid, after.grid);
}

const result = z.strictObject({ prefix: title.max(48), digits: z.int().min(1).max(18).optional() });
export type Readback = z.infer<typeof result> & { checkToggle?: (frame: Frame) => boolean };

export function parseReadback(raw: unknown, goal: string, correction?: string) {
  if (!raw || typeof raw !== 'object' || !('readNumber' in raw)) return;
  const spec = result.safeParse(raw.readNumber).data;
  if (!spec || !/[\p{L}]/u.test(spec.prefix) ||
      ![goal, correction].some(text => text?.toLowerCase().includes(spec.prefix.toLowerCase()))) {
    throw new StepError('Read a number only after an exact label given by the user.');
  }
  return spec;
}

export function matchingNumber(lines: string[], spec: Readback) {
  const trim = (s: string) => s.replace(/\s+/gu, '').toLowerCase();
  const prefix = trim(spec.prefix);
  const hits = lines.map(trim).filter(s => s.startsWith(prefix));
  if (hits.length !== 1) return;
  const number = hits[0]?.slice(prefix.length).replace(/^[:：=]/, '');
  if (number && /^[0-9]{1,18}$/.test(number) && (!spec.digits || number.length === spec.digits)) return number;
}

/** Only a new, unique static label confirmed independently in pixels is eligible.
 * Never accept UIA alone, an edit value, a changed focus border, or a guessed answer. */
export async function readNumber(spec: Readback, before: Frame, after: Frame, refresh: () => Promise<Frame>, reader: ReturnType<typeof prepareReadback>) {
  const a = before.controls, b = after.controls;
  if (!reader || !a || !b || !sameWindow(before, after) || !sameView(before, after) ||
      a.pageUrl !== b.pageUrl || a.pageStatus !== b.pageStatus || identical(before.grid, after.grid)) return;
  const number = matchingNumber(b.texts, spec);
  if (!number || matchingNumber(a.texts, spec) === number) return;
  const lines = await reader.read(after);
  if (matchingNumber(lines, spec) !== number) return;
  const current = await refresh();
  if (spec.checkToggle && !spec.checkToggle(current)) return;
  if (current.controls && sameWindow(after, current) && sameView(after, current) &&
      current.controls.pageUrl === b.pageUrl && current.controls.pageStatus === b.pageStatus &&
      matchingNumber(current.controls.texts, spec) === number && identical(current.grid, after.grid)) return number;
}
