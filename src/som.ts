import { crc32, deflateSync, inflateSync } from 'node:zlib';
import type { Point, Rect, Size } from './contract.js';
import type { Frame } from './view.js';

export type SomBadge = Rect & { index: number; ref: string };
type Bitmap = Size & { pixels: Buffer; channels: 3 | 4 };
const signature = Buffer.from('89504e470d0a1a0a', 'hex');

/** The driver's non-interlaced 8-bit RGB/RGBA screenshots. Keep the original
 * channel count: expanding opaque windows just to paint a few pixels is costly. */
export function decodePng(data: string): Bitmap | undefined {
  const file = Buffer.from(data, 'base64');
  if (!file.subarray(0, 8).equals(signature) || file.length < 33 || file.toString('ascii', 12, 16) !== 'IHDR') return;
  const width = file.readUInt32BE(16), height = file.readUInt32BE(20);
  const channels = file[25] === 6 ? 4 : file[25] === 2 ? 3 : 0;
  if (!channels || !width || !height || width * height > 16_000_000 || file[24] !== 8 || file[28]) return;
  const chunks: Buffer[] = [];
  for (let at = 33; at + 12 <= file.length;) {
    const length = file.readUInt32BE(at), type = file.toString('ascii', at + 4, at + 8);
    if (at + 12 + length > file.length) return;
    if (type === 'IDAT') chunks.push(file.subarray(at + 8, at + 8 + length));
    if (type === 'IEND') break;
    at += 12 + length;
  }
  const stride = width * channels, length = (stride + 1) * height;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: length, chunkSize: Math.max(64, length + 1) }); }
  catch { return; }
  if (raw.length !== length) return;
  // Unfilter in place, compacting out the leading filter bytes as we go.
  for (let y = 0, start = 0; y < height; y++, start += stride) {
    const filter = raw[start + y]!, end = start + stride;
    if (filter > 4) return;
    raw.copyWithin(start, start + y + 1, end + y + 1);
    if (!filter) continue;
    if (filter === 1) {
      for (let i = start + channels; i < end; i++) raw[i] = raw[i]! + raw[i - channels]!;
    } else if (filter === 2) {
      if (y) for (let i = start; i < end; i++) raw[i] = raw[i]! + raw[i - stride]!;
    } else {
      for (let i = start; i < end; i++) {
        const left = i >= start + channels ? raw[i - channels]! : 0, up = y ? raw[i - stride]! : 0;
        if (filter === 3) raw[i] = raw[i]! + ((left + up) >> 1);
        else {
          const corner = y && i >= start + channels ? raw[i - stride - channels]! : 0;
          const a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
          raw[i] = raw[i]! + (a <= b && a <= c ? left : b <= c ? up : corner);
        }
      }
    }
  }
  return { width, height, channels, pixels: raw.subarray(0, stride * height) };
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
export function annotateFrame(frame: Frame, { maxItems = 60, project = p => p }: { maxItems?: number; project?: (p: Point) => Point } = {}) {
  if (frame.screen || frame.mimeType !== 'image/png' || !frame.data || !frame.controls?.items.length) return;
  const items = frame.controls.items.slice(0, Math.max(0, Math.min(60, maxItems)));
  if (!items.length) return;
  const image = decodePng(frame.data);
  if (!image || image.width !== frame.width || image.height !== frame.height) return;
  const { width, height, pixels, channels } = image;
  const scale = width >= 900 ? 2 : 1, h = 7 * scale + 6;
  if (width < (items.length >= 10 ? 11 : 5) * scale + 8 || height < h) return;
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
  const badges: SomBadge[] = [];
  for (const [i, { l, t, r, b }] of boxes.entries()) {
    for (let x = l; x <= r; x++) { paint(x, t, 0x5498b3); paint(x, b, 0x5498b3); }
    for (let y = t; y <= b; y++) { paint(l, y, 0x5498b3); paint(r, y, 0x5498b3); }
    const index = i + 1, w = (index < 10 ? 5 : 11) * scale + 8;
    // Prefer a corner just outside the control. Score all corners against
    // previous badges and neighbouring button centres. For a toolbar flush
    // against the image edge, stagger into a second row as a last resort.
    let best = Infinity, x = 0, y = 0;
    for (const top of [t - h + 1, t + 1, b, b - h, t - 2*h + 1, b + h]) {
      for (const left of [l, r - w + 1]) {
        const u = clamp(left, width - w), v = clamp(top, height - h);
        let cost = 0;
        for (const a of badges) {
          const dx = Math.min(u+w, a.x+a.width) - Math.max(u,a.x);
          const dy = Math.min(v+h, a.y+a.height) - Math.max(v,a.y);
          if (dx > 0 && dy > 0) cost += dx * dy;
        }
        for (const a of boxes) {
          const cx = (a.l+a.r)/2, cy = (a.t+a.b)/2;
          if (cx >= u && cx < u+w && cy >= v && cy < v+h) cost += w*h;
        }
        if (cost < best) { best = cost; x = u; y = v; }
      }
      if (!best) break;
    }
    badges.push({ index, ref: items[i]!.ref, x, y, width: w, height: h });
  }
  // Draw after all outlines so nested controls cannot cross out a number.
  for (const { index, x, y, width: w } of badges) {
    for (let j = 0; j < h; j++) {
      const edge = Math.min(j, h - j - 1), inset = edge === 0 ? 3 : edge === 1 ? 1 : 0;
      for (let k = inset; k < w-inset; k++) {
        const border = !edge || Math.min(k, w-k-1) <= (edge === 1 ? 2 : 0);
        paint(x+k, y+j, border ? 0x48d6ff : 0x102037);
      }
    }
    let left = x + 4;
    for (const digit of String(index)) {
      const rows = digits[Number(digit)]!;
      for (let j = 0; j < 7 * scale; j++) for (let k = 0; k < 5 * scale; k++) {
        if (rows[Math.floor(j / scale)]! & (16 >> Math.floor(k / scale))) paint(left+k, y+3+j, 0xffffff);
      }
      left += 6 * scale;
    }
  }
  return { data: encodePng(image), mimeType: 'image/png' as const, badges };
}
