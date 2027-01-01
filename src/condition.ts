import { setTimeout as delay } from 'node:timers/promises';
import { StepError, type Step } from './contract.js';
import { completeControls, editOf, unique, type Controls } from './controls.js';
import { sameWindow } from './workflow.js';
import type { Frame, Observation } from './view.js';
import type { Surface } from './world.js';

type Wait = Extract<Step, { kind: 'waitFor' | 'waitGone' | 'watchRef' }>;
export type ConditionCheck = (map: Controls) => boolean | undefined;

/** A condition is only a wakeup for the next visual turn. Never infer an action or a result from it. */
export function conditionCheck(step: Wait, before: Frame): ConditionCheck {
  const initial = before.controls;
  if (!initial || !(completeControls(initial) || (initial.pageStatus && step.kind === 'waitFor'))) {
    throw new StepError('No complete window controls. Inspect the image instead.');
  }
  if (step.kind === 'watchRef') {
    const item = initial.items.find(c => c.ref === step.value);
    if (!item || unique(initial, item.label, item.role) !== item ||
        (item.selected === undefined && !editOf(item))) throw new StepError('Watch one current, unique toggle, selection or non-password field.');
    return map => {
      const next = unique(map, item.label, item.role);
      if (!next || item.toggle !== next.toggle || item.selectable !== next.selectable) return;
      if (!editOf(item)) return next.selected === undefined ? undefined : next.selected !== item.selected;
      const same = editOf(item)?.unchanged(next);
      return same === undefined ? undefined : !same;
    };
  }
  const terms = step.value.split('|').map(v => v.trim().toLowerCase());
  const contains = (text: string) => terms.some(term => text.toLowerCase().includes(term));
  const present = (map: Controls) => map.texts.some(contains) || map.items.some(item => contains(item.label));
  // A missing label in a different, partial or never-observed view is not a disappearance.
  let found = present(initial);
  return map => {
    const visible = present(map);
    found ||= visible;
    return step.kind === 'waitFor' ? visible : found && !visible;
  };
}

export function checkState(seen: Frame, now: Observation | undefined, check: ConditionCheck) {
  if (!now?.controls || !(completeControls(now.controls) || (seen.controls?.pageStatus && now.controls.pageStatus)) || !sameWindow(seen, now) ||
      seen.controls?.pageUrl !== now.controls.pageUrl) return;
  return check(now.controls);
}

/** UIA can change without a repaint. A continuously dirty live view must not busy-poll. */
export async function waitForState(surface: Surface, seen: Frame, check: ConditionCheck, deadline: number,
  signal: AbortSignal, wake: () => void) {
  if (!surface.readState) return 'unavailable';
  let interval = 70;
  let polled = false;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const start = performance.now();
    const budget = Math.min(interval, deadline - start);
    // A state-only poll consumes no pixels. After it, wait for a new event
    // instead of repeatedly waking on the same dirty image.
    if (surface.waitForChange && await surface.waitForChange(budget, signal, polled)) wake();
    const rest = Math.min(surface.waitForChange ? 50 : interval, budget) - (performance.now() - start);
    if (rest > 0) await delay(rest, undefined, {signal});
    signal.throwIfAborted();
    const state = await surface.readState(signal);
    polled = true;
    const result = checkState(seen, state, check);
    if (result === undefined) return 'unavailable';
    if (result) return 'observed';
    interval = Math.min(300, interval * 1.5);
  }
  return 'timeout';
}
