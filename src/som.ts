import { crc32, deflateSync } from 'node:zlib';
import { pngPixels } from './png.js';
import type { Point, Rect, Size } from './contract.js';
import { pixelGrid, pngGrid, type Frame } from './view.js';
import { center } from './controls.js';

export type SomBadge = Rect & { index: number; ref: string };
type Bitmap = Size & { pixels: Buffer; channels: 3 | 4 };
const signature = Buffer.from('89504e470d0a1a0a', 'hex');

/** The driver's non-interlaced 8-bit RGB/RGBA screenshots. Keep the original
 * channel count: expanding opaque windows just to paint a few pixels is costly. */
export function decodePng(data: string): Bitmap | undefined {
  return decodeBitmap(Buffer.from(data, 'base64'));
}

function decodeBitmap(file: Buffer, forGrid = false): Bitmap | undefined {
  if (!file.subarray(0, 8).equals(signature) || file.length < 33 || file.toString('ascii', 12, 16) !== 'IHDR') return;
  const width = file.readUInt32BE(16), height = file.readUInt32BE(20);
  const channels = file[25] === 6 ? 4 : file[25] === 2 ? 3 : 0;
  if (!channels || !width || !height || width * height > 16_000_000 || file[24] !== 8 || file[28]) return;
  // Only share a canonical header. Keep at most 8 MiB of window pixels.
  if (forGrid && (file.readUInt32BE(8) !== 13 || file.toString('latin1', 12, 16) !== 'IHDR' || width * height > 2_097_152)) return;
  const chunks: Buffer[] = [];
  let ended = false;
  for (let at = 33; at + 12 <= file.length;) {
    const length = file.readUInt32BE(at), type = file.toString('ascii', at + 4, at + 8);
    if (forGrid && (type === 'IHDR' || type !== file.toString('latin1', at + 4, at + 8))) return;
    if (at + 12 + length > file.length) return;
    if (type === 'IDAT') chunks.push(file.subarray(at + 8, at + 8 + length));
    if (type === 'IEND') { ended = true; break; }
    at += 12 + length;
  }
  if (forGrid && !ended) return;
  try { return { width, height, channels, pixels: pngPixels(chunks, width, height, channels, 'marks') }; }
  catch { return; }
}

/** One pending image per session. Once measured, its pixels may be painted
 * exactly once. Repeated annotations decode afresh from the untouched PNG. */
export class WindowPixels {
  private pending?: { data: string; grid: Frame['grid']; image: Bitmap };

  read(data: string) {
    this.pending = undefined;
    const file = Buffer.from(data, 'base64');
    const image = decodeBitmap(file, true);
    // Grid-only layouts and irregular rows retain their original decoder.
    if (!image) return { file, grid: pngGrid(file) };
    const grid = pixelGrid(image.width, image.height, image.channels, image.pixels);
    this.pending = { data, grid, image };
    return { file, grid };
  }

  take(frame: Frame) {
    const pending = this.pending;
    this.pending = undefined;
    if (pending && pending.grid === frame.grid && pending.data === frame.data) return pending.image;
  }
}

function chunk(type: string, body: Buffer) {
  const out = Buffer.allocUnsafe(body.length + 12);
  out.writeUInt32BE(body.length);
  out.write(type, 4);
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

export function encodePng({ width, height, channels, pixels }: Bitmap): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  const stride = width * channels, raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0, at = 0; y < height; y++, at += stride) {
    raw[at + y] = 0;
    pixels.copy(raw, at + y + 1, at, at + stride);
  }
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 4 })), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

// Five bits per row, top to bottom. No platform fonts or antialiasing.
const digits = [
  [14,17,19,21,25,17,14], [4,12,4,4,4,4,14], [14,17,1,2,4,8,31], [30,1,1,14,1,1,30], [2,6,10,18,31,2,2],
  [31,16,16,30,1,1,30], [14,16,16,30,17,17,14], [31,1,2,4,8,8,8], [14,17,17,14,17,17,14], [14,17,17,15,1,1,14],
];
const clamp = (n: number, max: number) => Math.max(0, Math.min(max, Math.round(n)));

/** Only the outgoing model image is painted. Neither the frame nor its verification grid is writable here. */
export function annotateFrame(frame: Frame, { maxItems = 60, project = p => p, source, goal }: {
  maxItems?: number; project?: (p: Point) => Point; source?: WindowPixels; goal?: string;
} = {}) {
  const measured = source?.take(frame);
  if (frame.screen || frame.mimeType !== 'image/png' || !frame.data || !frame.controls?.items.length) return;
  const all = frame.controls.items;
  const limit = Math.max(0, Math.min(60, maxItems));
  let items = all.slice(0, limit);
  // Keep exact names from the request together, even when several rows
  // have that label. Keep the original ref order and fill spare slots from the front.
  if (goal && all.length > limit) {
    const names = new Set(Array.from(goal.matchAll(/「([^「」]+)」|“([^“”]+)”|"([^"]+)"/gu), m => m[1] ?? m[2] ?? m[3]));
    if (names.size) {
      const matched = all.filter(item => names.has(item.label));
      const keep = new Set(matched.slice(0, limit));
      for (const item of all) {
        if (keep.size >= limit) break;
        keep.add(item);
      }
      items = all.filter(item => keep.has(item));
    }
  }
  if (!items.length) return;
  const image = measured ?? decodePng(frame.data);
  if (!image || image.width !== frame.width || image.height !== frame.height) return;
  const { width, height, pixels, channels } = image;
  if (width < (items.length >= 10 ? 15 : 9) || height < 11) return;
  const paint = (x: number, y: number, color: number) => {
    const at = (y * width + x) * channels;
    pixels[at] = color >> 16;
    pixels[at + 1] = color >> 8;
    pixels[at + 2] = color;
    if (channels === 4) pixels[at + 3] = 255;
  };
  const boxes = items.map(({rect: r}) => {
    const [x, y] = project([r.x, r.y]), [right, bottom] = project([r.x + r.width, r.y + r.height]);
    return { l: clamp(x, width-1), t: clamp(y, height-1), r: clamp(right-1, width-1), b: clamp(bottom-1, height-1) };
  });
  // Text-only refs beyond the badge budget still need visible click centres.
  const centres = frame.controls.items.map(item => project(center(item.rect)));
  const badges: SomBadge[] = [];
  for (const [i, { l, t, r, b }] of boxes.entries()) {
    for (let x = l; x <= r; x++) { paint(x, t, 0x5498b3); paint(x, b, 0x5498b3); }
    for (let y = t; y <= b; y++) { paint(l, y, 0x5498b3); paint(r, y, 0x5498b3); }
    const index = all[i] === items[i] ? i + 1 : all.indexOf(items[i]!) + 1;
    // Prefer the large digits for roomy targets. Small tools can share a
    // staggered strip above or below their row without hiding one another.
    const large = width >= 900 && height >= 20 && (r-l+1 >= 30 || b-t+1 >= 20);
    place: for (let scale = large ? 2 : 1; scale >= 1; scale--) {
      const h = scale === 2 ? 20 : 11, w = (3 + 6 * String(index).length) * scale;
      if (w > width) continue;
      for (const top of [t-h+1, b, t+1, b-h, t-2*h+1, b+h, t-3*h+1, b+2*h, t-4*h+1, b+3*h]) {
        const y = clamp(top, height-h);
        for (const left of [l, r-w+1]) {
          const x = clamp(left, width-w);
          if (badges.some(a => x < a.x+a.width && a.x < x+w && y < a.y+a.height && a.y < y+h) ||
              centres.some(([cx,cy]) => cx >= x && cx < x+w && cy >= y && cy < y+h)) continue;
          badges.push({ index, ref: items[i]!.ref, x, y, width:w, height:h });
          break place;
        }
      }
    }
  }
  if (!badges.length) return;
  // Draw after all outlines so nested controls cannot cross out a number.
  for (const { index, x, y, width: w, height: h } of badges) {
    const scale = h === 20 ? 2 : 1;
    for (let j = 0; j < h; j++) {
      const edge = Math.min(j, h - j - 1), inset = edge === 0 ? 3 : edge === 1 ? 1 : 0;
      for (let k = inset; k < w-inset; k++) {
        const border = !edge || Math.min(k, w-k-1) <= (edge === 1 ? 2 : 0);
        paint(x+k, y+j, border ? 0x48d6ff : 0x102037);
      }
    }
    let left = x + 2 * scale;
    for (const digit of String(index)) {
      const rows = digits[Number(digit)]!;
      for (let j = 0; j < 7 * scale; j++) for (let k = 0; k < 5 * scale; k++) {
        if (rows[Math.floor(j / scale)]! & (16 >> Math.floor(k / scale))) paint(left+k, y+scale+1+j, 0xffffff);
      }
      left += 6 * scale;
    }
  }
  return { data: encodePng(image), mimeType: 'image/png' as const, badges };
}
