import type { Controls } from './controls.js';
import { inflateSync } from 'node:zlib';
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

/** Only useful for a visual answer, never for authorizing input. A flat patch
 * (including an unavailable grid) cannot establish that the evidence stayed put. */
export function sameEvidence(a: Grid, b: Grid, [left, top, right, bottom]: [number, number, number, number]) {
  if (!a.columns || a.columns !== b.columns || a.rows !== b.rows) return false;
  let min = 255, max = 0;
  for (let y = Math.floor(top / cell); y < Math.ceil(bottom / cell); y++) {
    for (let x = Math.floor(left / cell); x < Math.ceil(right / cell); x++) {
      const i = y * a.columns + x;
      const v = a.light[i]!;
      if (Math.abs(v - b.light[i]!) > 3) return false;
      min = Math.min(v, min);
      max = Math.max(v, max);
    }
  }
  return max - min > visible;
}

/** Only compare pixels that refer to the same surface and coordinate system. */
export const sameView = (a: Frame, b: Frame) => a.window === b.window && a.width === b.width && a.height === b.height &&
  a.screen?.x === b.screen?.x && a.screen?.y === b.screen?.y && a.screen?.width === b.screen?.width && a.screen?.height === b.screen?.height;

/** Sample along the polyline, not its bounding box. Ignore isolated specks
 * on long paths (e.g. a brush cursor). Endpoints also matter for drag/drop.
 * This reports local change only, never what the change means. */
export function dragEffect(before: Frame, after: Frame, path: Point[]) {
  if (!sameView(before, after)) return 'different view';
  const a = before.grid, b = after.grid;
  if (!a.columns || a.columns !== b.columns || a.rows !== b.rows) return 'unavailable';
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
  let changed = 0;
  for (const i of track) if (Math.abs(a.light[i]! - b.light[i]!) > 3) changed++;
  if (changed >= Math.max(1, Math.ceil(track.size / 8))) return 'path';
  const near = (at: Point) => changedCells(a, b, { at, reach: 1 }, 4);
  if (near(path[0]!) >= 2 && near(path.at(-1)!) >= 2) return 'endpoints';
  return 'unchanged';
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
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const columns = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const sums = new Float64Array(columns * rows);
  const counts = new Uint32Array(columns * rows);
  let previous = new Uint8Array(stride);
  let line = new Uint8Array(stride);
  for (let y = 0, source = 0; y < height; y++) {
    const filter = raw[source++] ?? 0;
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? line[i - channels] ?? 0 : 0;
      const up = previous[i] ?? 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const corner = i >= channels ? previous[i - channels] ?? 0 : 0;
        const base = left + up - corner;
        const a = Math.abs(base - left);
        const b = Math.abs(base - up);
        const c = Math.abs(base - corner);
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      line[i] = (raw[source++] ?? 0) + guess;
    }
    const start = (y >> 3) * columns;
    for (let x = 0; x < width; x++) {
      const i = x * channels;
      const light = channels < 3 ? line[i] ?? 0 : ((line[i] ?? 0) * 77 + (line[i + 1] ?? 0) * 150 + (line[i + 2] ?? 0) * 29) >> 8;
      const index = start + (x >> 3);
      sums[index] = (sums[index] ?? 0) + light;
      counts[index] = (counts[index] ?? 0) + 1;
    }
    [previous, line] = [line, previous];
  }
  return { size: { width, height }, columns, rows, light: Uint8Array.from(sums, (sum, i) => sum / (counts[i] || 1)) };
}
