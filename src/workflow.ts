import { editOf, unique, type Control } from './controls.js';
import type { Condition } from './flow.js';
import { cell, mostlySame, type Frame } from './view.js';

type Field = Extract<Condition, { field: string }>;
type Tab = Extract<Condition, { select: string }>;

/** Only a complete, literal request has a locally decidable end state. No fuzzy matching,
 * generated values, hidden suffixes, overwrites, arbitrary button presses or submission. */
export function literalFields(goal: string): Field[] | undefined {
  const english = /^Fill /i.test(goal);
  const parts = goal.replace(/[.。]$/u, '').split(english ? ' and ' : '，');
  if (parts.length > 4) return;
  const fields: Field[] = [];
  for (const [i, part] of parts.entries()) {
    const match = english ? /^"([^"\p{C}]{1,80})" with "([^"\p{C}]{1,256})"$/iu.exec(i ? part : part.slice(5)) :
      /^在「([^「」\p{C}]{1,80})」欄位輸入「([^「」\p{C}]{1,256})」$/u.exec(part);
    const field = match?.[1], text = match?.[2];
    if (!field || field.trim() !== field || !text?.trim() || fields.some(f => f.field === field)) return;
    fields.push({ field, text });
  }
  return fields;
}

function tabs(goal: string, frame: Frame): Tab[] | undefined {
  const single = /^(?:switch to|select|open) (?:the )?"([^"\p{C}]{1,80})" tab[.!]?$/iu.exec(goal) ??
    /^(?:切換到|切換至|選取|點選|開啟)「([^「」\p{C}]{1,80})」(?:分頁|頁籤)[。！]?$/u.exec(goal);
  const multi = /^依序切換到(「[^「」\p{C}]{1,80}」(?:、?「[^「」\p{C}]{1,80}」){1,5})(?:分頁|頁籤)[。！]?$/u.exec(goal);
  const labels = single?.[1] ? [single[1]] : Array.from(multi?.[1]?.matchAll(/「([^」]+)」/g) ?? [], m => m[1]!);
  if (!labels.length || new Set(labels).size !== labels.length) return;
  for (const label of labels) {
    const item = unique(frame.controls, label);
    if (item?.role !== 'TabItem' || !item.selectable || item.selected !== false) return;
  }
  return labels.map(select => ({ select }));
}

export function sameWindow(before: Frame, after: Frame) {
  return before.window === after.window && !!before.controls && !!after.controls && before.controls.app === after.controls.app &&
    before.controls.title === after.controls.title && !after.screen;
}

export function fieldMatches(frame: Frame, step: Field) {
  return !!editOf(unique(frame.controls, step.field, 'Edit'))?.matches(step.text);
}

export function fieldChanged(item: Control, step: Field, before: Frame, after: Frame) {
  if (!sameWindow(before, after) || !fieldMatches(after, step) || before.width !== after.width || before.height !== after.height) return false;
  const { x, y, width, height } = item.rect;
  for (let row = Math.floor(y / cell); row < Math.ceil((y + height) / cell); row++) {
    for (let col = Math.floor(x / cell); col < Math.ceil((x + width) / cell); col++) {
      const i = row * before.grid.columns + col;
      if (Math.abs((before.grid.light[i] ?? 0) - (after.grid.light[i] ?? 0)) > 3) return true;
    }
  }
  return false;
}

/** A frame-local proof is useful only for the *entire* request. Never finish a compound
 * instruction just because one of its conditions succeeded. */
export function exactTask(goal: string, initial: Frame) {
  if (!initial.controls || initial.screen) return;
  const route = tabs(goal, initial);
  const fields = route ? undefined : literalFields(goal);
  if (!route && !fields) return;
  const last = route?.at(-1);
  const matches = (frame: Frame) => {
    if (!sameWindow(initial, frame)) return false;
    if (last) {
      const item = unique(frame.controls, last.select);
      return item?.role === 'TabItem' && item.selectable && item.selected === true;
    }
    return fields!.every(field => fieldMatches(frame, field));
  };
  const chinese = /[\u3400-\u9fff]/u.test(goal[0]!);
  const answer = last ? (chinese ? '已切換到「' + last.select + '」分頁。' : 'Switched to the "' + last.select + '" tab.') :
    (chinese ? '已填入 ' + fields!.length + ' 個欄位，未按送出。' : 'Filled ' + fields!.length + (fields!.length === 1 ? ' field.' : ' fields.') + ' No form submission was requested.');
  const proof = last ? (chinese ? '重新讀取畫面後，該分頁仍處於選取狀態。' : 'The tab is selected on a fresh view.') :
    (chinese ? '重新讀取各欄位後，內容均與要求相符。' : 'Every field matched the requested value on a fresh view.');
  return { route, fields, answer, proof, matches,
    stable: (first: Frame, second: Frame) => matches(first) && matches(second) && mostlySame(first.grid, second.grid) };
}
