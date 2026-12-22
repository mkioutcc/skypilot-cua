import type { Step } from './contract.js';
import { changedCells, type Frame, type Grid } from './view.js';

// Only retain a few small grids and action locations, never screenshots, text,
// terminal commands or driver refs. Ignore waits and intentional repeated input.
type Visit = { view: string; grid: Grid; action: string };
function similar(a: Visit, b: Visit) {
  return a.view === b.view && a.action === b.action && a.grid.columns > 0 &&
    a.grid.columns === b.grid.columns && a.grid.rows === b.grid.rows &&
    changedCells(a.grid, b.grid, undefined, 5) <= 3;
}

/** A control can keep changing the screen while alternating between the same
 * states. Compare both the actions AND their resulting views across turns. */
export class Progress {
  private readonly visits: Visit[] = [];
  private repeats = 0;

  observe(alias: string, after: Frame, steps: Step[], stalledDrag = false) {
    const actions: string[] = [];
    for (const step of steps) {
      if (step.kind === 'click' || step.kind === 'right_click' || step.kind === 'double_click') {
        actions.push(step.kind + step.at.map(n => Math.round(n / 12)).join(','));
      } else if (step.kind === 'open' || step.kind === 'switch') {
        actions.push(step.kind);
      } else if (step.kind === 'key' && step.chord.key === 'escape' && !step.following) {
        actions.push('escape');
      } else if (step.kind === 'drag' && stalledDrag) {
        actions.push('drag ' + step.path[0].join(',') + ' to ' + step.path.at(-1)!.join(','));
      } else if (['scroll', 'type', 'key', 'drag', 'hover'].includes(step.kind)) {
        this.clear();
        return 0;
      }
    }
    if (!actions.length) return 0;
    const view = [alias, after.window, after.width, after.height].join('/');
    this.visits.push({ view, grid: after.grid, action: actions.join(' ') });
    if (this.visits.length > 8) this.visits.shift();
    for (let period = 1; period * 2 <= this.visits.length; period++) {
      const recent = this.visits.slice(-period);
      if (recent.every((v, i) => similar(v, this.visits.at(i - period * 2)!))) return ++this.repeats;
    }
    this.repeats = 0;
    return 0;
  }

  clear() {
    this.visits.length = this.repeats = 0;
  }
}
