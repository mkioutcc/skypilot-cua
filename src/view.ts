import type { Controls } from './controls.js';
import { pngPixels } from './png.js';
import type { Point, Rect, Size } from './contract.js';

/** Average brightness per 8×8 pixel cell. Enough to tell whether part of a view changed. */
export type Grid = { columns: number; rows: number; light: Uint8Array };
/** screen is the area of the desktop, in physical pixels, that a whole-screen image covers. */
/** A state-only read can prove a named condition. It cannot authorize a pixel action. */
export type Observation = Size & { screen?: Rect; window?: number; controls?: Controls;
  scroll?: { y: number; max: number }; document?: number };
export type Frame = Observation & { data: string; mimeType: string; grid: Grid };

export const cell = 8;
const visible = 9;

export function changedCells(a: Grid, b: Grid, around?: { at: Point; reach: number }, least = visible) {
  if (a.columns !== b.columns || a.rows !== b.rows) return a.columns * a.rows;
  const column = around ? Math.floor(around.at[0] / cell) : 0;
  const row = around ? Math.floor(around.at[1] / cell) : 0;
  const left = around ? Math.max(0, column - around.reach) : 0;
  const right = around ? Math.min(a.columns - 1, column + around.reach) : a.columns - 1;
  const top = around ? Math.max(0, row - around.reach) : 0;
  const bottom = around ? Math.min(a.rows - 1, row + around.reach) : a.rows - 1;
  let changed = 0;
  for (let y = top; y <= bottom; y++) {
    for (let i = y * a.columns + left, end = y * a.columns + right; i <= end; i++) {
      if (Math.abs((a.light[i] ?? 0) - (b.light[i] ?? 0)) > least) changed++;
    }
  }
  return changed;
}

/** A blinking caret or a spinner next to the target does not invalidate a plan. A moved control does. */
export const targetMoved = (seen: Grid, now: Grid, at: Point) => changedCells(seen, now, { at, reach: 3 }) > 9;

/** Notices even a word that only changes its color. */
export const identical = (a: Grid, b: Grid) => !changedCells(a, b, undefined, 3);

/** Clock, caret and small animations stay below this share of the view. */
export const mostlySame = (a: Grid, b: Grid) => changedCells(a, b) <= a.columns * a.rows * 0.02;

/** Contrast inside an unchanged region. A mismatch or missing data is never evidence. */
function stableRange(a: Grid, b: Grid, [left, top, right, bottom]: [number, number, number, number]) {
  if (!a.columns || !a.rows || a.columns !== b.columns || a.rows !== b.rows) return;
  let min = 255, max = 0;
  for (let y = Math.floor(top / cell); y < Math.ceil(bottom / cell); y++) {
    for (let x = Math.floor(left / cell); x < Math.ceil(right / cell); x++) {
      const i = y * a.columns + x;
      const v = a.light[i]!;
      if (v === undefined || b.light[i] === undefined || Math.abs(v - b.light[i]!) > 3) return;
      min = Math.min(v, min);
      max = Math.max(v, max);
    }
  }
  return max - min;
}

/** A flat patch cannot establish that a visual answer stayed put. */
export const sameEvidence = (a: Grid, b: Grid, area: [number, number, number, number]) => (stableRange(a,b,area) ?? 0) > visible;
/** Veto a stale region before checking its actual pixels. */
export const regionChanged = (a: Grid, b: Grid, area: [number, number, number, number]) => stableRange(a,b,area) === undefined;

/** Only compare pixels that refer to the same surface and coordinate system. */
export const sameView = (a: Observation, b: Observation) => a.window === b.window && a.width === b.width && a.height === b.height &&
  a.screen?.x === b.screen?.x && a.screen?.y === b.screen?.y && a.screen?.width === b.screen?.width && a.screen?.height === b.screen?.height;

export type DragEvidence = { effect: 'path' | 'endpoints' | 'partial' | 'unchanged' | 'different view' | 'unavailable';
  samples: number; changed: number; longestGap: number; start: boolean; end: boolean };

/** A stroke needs sustained changes along its length. A move can instead
 * change both endpoints. Never count a short prefix as a complete gesture. */
export function dragEvidence(before: Observation & {grid: Grid}, after: Frame, path: Point[], intent?: 'stroke' | 'drop'): DragEvidence {
  const empty = { samples:0, changed:0, longestGap:0, start:false, end:false };
  if (!sameView(before, after) || before.document !== after.document) return { ...empty, effect:'different view' };
  const a = before.grid, b = after.grid;
  if (!a.columns || !a.rows || a.columns !== b.columns || a.rows !== b.rows) return { ...empty, effect:'unavailable' };
  const track = new Set<number>();
  for (let i = 1; i < path.length; i++) {
    const [x, y] = path[i - 1]!, [u, v] = path[i]!;
    const n = Math.max(1, Math.ceil(Math.hypot(u - x, v - y) * 2 / cell));
    for (let k = 0; k <= n; k++) {
      const col = Math.floor((x + (u - x) * k / n) / cell);
      const row = Math.floor((y + (v - y) * k / n) / cell);
      track.add(row * a.columns + col);
    }
  }
  let changed = 0, gap = 0, longestGap = 0;
  for (const i of track) {
    if (Math.abs(a.light[i]! - b.light[i]!) > 3) { changed++; gap = 0; }
    else longestGap = Math.max(longestGap, ++gap);
  }
  const near = (at: Point) => changedCells(a, b, { at, reach: 1 }, 4);
  const first = near(path[0]!), last = near(path.at(-1)!);
  const start = first > 0, end = last > 0;
  const continuous = changed >= Math.ceil(track.size * 0.75) && longestGap <= 2 && start && end;
  const moved = first >= 2 && last >= 2 && !path[0]!.every((v,i) => v === path.at(-1)![i]);
  const effect = intent !== 'drop' && continuous ? 'path' : intent !== 'stroke' && moved ? 'endpoints' :
    changed || start || end ? 'partial' : 'unchanged';
  return { effect, samples: track.size, changed, longestGap, start, end };
}

export function dragEffect(before: Frame, after: Frame, path: Point[]) {
  return dragEvidence(before, after, path).effect;
}

/** Reads an 8-bit PNG into brightness cells without keeping its pixels. */
export function pngGrid(file: Buffer): Grid & { size: Size } {
  let at = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const parts: Buffer[] = [];
  while (at < file.length) {
    const length = file.readUInt32BE(at);
    const type = file.toString('latin1', at + 4, at + 8);
    const body = file.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[body[9] ?? -1] ?? 0;
      if (body[8] !== 8 || !channels || body[12] !== 0) throw new Error('Unsupported PNG layout.');
    } else if (type === 'IDAT') parts.push(body);
    else if (type === 'IEND') break;
    at += length + 12;
  }
  const pixels = pngPixels(parts, width, height, channels, 'grid');
  const columns = Math.ceil(width / cell), rows = Math.ceil(height / cell);
  const available = width ? pixels.length / (width * channels) : 0;
  if (available < height && columns * rows > 64 * 1024 * 1024) throw new Error('Unsupported PNG layout.');
  const light = new Uint8Array(columns * rows);
  // Reduce one clipped cell at a time. Round each pixel before averaging
  // so the thresholds used for verification stay exact, including edges.
  for (let top = 0, index = 0; top < available; top += cell) {
    const bottom = Math.min(top + cell, height), endRow = Math.min(bottom, available);
    for (let left = 0; left < width; left += cell) {
      const right = Math.min(left + cell, width);
      let sum = 0;
      for (let y = top; y < endRow; y++) {
        const end = (y * width + right) * channels;
        for (let i = (y * width + left) * channels; i < end; i += channels) {
          sum += channels < 3 ? pixels[i]! : (pixels[i]! * 77 + pixels[i + 1]! * 150 + pixels[i + 2]! * 29) >> 8;
        }
      }
      light[index++] = sum / ((right - left) * (bottom - top));
    }
  }
  return { size: { width, height }, columns, rows, light };
}
