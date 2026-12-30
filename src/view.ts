import type { Controls } from './controls.js';
import { pngPixels } from './png.js';
import type { Input, Point, Rect, Size } from './contract.js';

/** Average brightness per 8×8 pixel cell. Enough to tell whether part of a view changed. */
export type Grid = { columns: number; rows: number; light: Uint8Array };
/** screen is the area of the desktop, in physical pixels, that a whole-screen image covers. */
/** A state-only read can prove a named condition. It cannot authorize a pixel action. */
export type Observation = Size & { screen?: Rect; window?: number; controls?: Controls;
  scroll?: { y: number; max: number }; document?: number };
export type Frame = Observation & { data: string; mimeType: string; grid: Grid };

export const cell = 8;
const visible = 9;

export function changedCells(a: Grid, b: Grid, around?: { at: Point; reach: number }, least = visible, ignore?: ReadonlySet<number>) {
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
      if (!ignore?.has(i) && Math.abs((a.light[i] ?? 0) - (b.light[i] ?? 0)) > least) changed++;
    }
  }
  return changed;
}

export function pathCells(grid: Grid, path: Point[], pad = 0, cells = new Set<number>()) {
  if (!grid.columns || !grid.rows) return cells;
  for (let i = 1; i < path.length; i++) {
    const [x, y] = path[i - 1]!, [u, v] = path[i]!;
    const n = Math.max(1, Math.ceil(Math.hypot(u - x, v - y) * 2 / cell));
    for (let k = 0; k <= n; k++) {
      const col = Math.min(grid.columns - 1, Math.max(0, Math.floor((x + (u - x) * k / n) / cell)));
      const row = Math.min(grid.rows - 1, Math.max(0, Math.floor((y + (v - y) * k / n) / cell)));
      for (let r = Math.max(0, row - pad); r <= Math.min(grid.rows - 1, row + pad); r++) {
        for (let c = Math.max(0, col - pad); c <= Math.min(grid.columns - 1, col + pad); c++) {
          cells.add(r * grid.columns + c);
        }
      }
    }
  }
  return cells;
}

/** A blinking caret or a spinner next to the target does not invalidate a plan. A moved control does. */
export function targetMoved(seen: Grid, now: Grid, at: Point, step?: Input,
  drawn?: { base: Grid; ink: ReadonlySet<number> }) {
  if (changedCells(seen, now, { at, reach: 3 }) <= 9) return false;
  // Ignore only cells along earlier strokes in this turn; check the target
  // against seen and the surrounding/whole view against the post-focus base.
  if (step?.kind === 'drag' && step.stroke && drawn?.ink.size &&
      changedCells(seen, now, { at, reach: 3 }, visible, drawn.ink) <= 9 &&
      changedCells(drawn.base, now, { at, reach: 10 }, visible, drawn.ink) <= 16 &&
      changedCells(drawn.base, now, undefined, visible, drawn.ink) <= drawn.base.columns * drawn.base.rows * 0.02) return false;
  // An earlier click can repaint the neighbourhood of the next one. Keep
  // comparing the target itself and the layout to the agent's original view.
  if (step?.kind === 'click' && step.followsPixelClick &&
      !changedCells(seen, now, { at, reach: 0 }) && mostlySame(seen, now)) return false;
  return true;
}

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
  const track = pathCells(a, path);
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
  const pixels = pngPixels(parts, width, height, channels, 'grid');
  return pixelGrid(width, height, channels, pixels);
}

export function pixelGrid(width: number, height: number, channels: number, pixels: Buffer) {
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
