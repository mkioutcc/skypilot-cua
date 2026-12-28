import { inflateSync } from 'node:zlib';

const maxPreallocation = 64 * 1024 * 1024;

function paeth(left: number, up: number, corner: number) {
  if (up === corner) return left;
  if (left === corner) return up;
  const pa = up - corner, pb = left - corner, pc = pa + pb;
  const a = pa < 0 ? -pa : pa, b = pb < 0 ? -pb : pb, c = pc < 0 ? -pc : pc;
  return a <= b && a <= c ? left : b <= c ? up : corner;
}

/** Undo PNG row filters in the inflated buffer. The grid and visual marks
 * share pixel reconstruction, but accept different screenshot layouts. */
export function pngPixels(parts: Buffer[], width: number, height: number, channels: number, purpose: 'grid' | 'marks') {
  const stride = width * channels, length = (stride + 1) * height;
  if (!Number.isSafeInteger(length)) throw new Error('Unsupported PNG layout.');
  const strict = purpose === 'marks';
  // One spare byte lets zlib finish in a single output buffer.
  // For unusually large headers, let zlib grow the output incrementally.
  // Grid payloads can exceed the declared size. Avoid inflating them in tiny chunks.
  const chunkSize = length < maxPreallocation ? Math.max(strict ? 64 : 16 * 1024, length + 1) : undefined;
  let raw = inflateSync(parts.length === 1 ? parts[0]! : Buffer.concat(parts), { maxOutputLength: strict ? length : undefined, chunkSize });
  if (strict && raw.length !== length) throw new Error('Incomplete PNG pixels.');
  if (raw.length < length) {
    // The grid treats absent source bytes as zero. Pad only the last partial
    // row before prediction. Entirely missing rows contribute zero brightness.
    height = Math.ceil(raw.length / (stride + 1));
    const padded = height * (stride + 1);
    if (padded - raw.length > maxPreallocation) throw new Error('Unsupported PNG layout.');
    if (padded > raw.length) raw = Buffer.concat([raw], padded);
  }
  if (!stride || !height) return raw.subarray(0, 0);
  // Unfilter directly from src = start + y + 1 into dst = start (always src > dst),
  // avoiding a full-frame copyWithin pass on filtered rows.
  for (let y = 0, start = 0; y < height; y++, start += stride) {
    const filter = raw[start + y]!, src = start + y + 1, end = start + stride;
    if (strict && filter > 4) throw new Error('Unsupported PNG filter.');
    if (!filter || filter > 4) {
      raw.copyWithin(start, src, src + stride);
    } else if (filter === 1) {
      for (let k = 0; k < channels; k++) raw[start + k] = raw[src + k]!;
      for (let i = start + channels, s = src + channels; i < end; i++, s++) raw[i] = raw[s]! + raw[i - channels]!;
    } else if (filter === 2) {
      if (!y) raw.copyWithin(start, src, src + stride);
      else for (let i = start, s = src, u = start - stride; i < end; i++, s++, u++) raw[i] = raw[s]! + raw[u]!;
    } else if (filter === 3) {
      if (!y) {
        for (let k = 0; k < channels; k++) raw[start + k] = raw[src + k]!;
        for (let i = start + channels, s = src + channels; i < end; i++, s++) raw[i] = raw[s]! + (raw[i - channels]! >> 1);
      } else {
        for (let k = 0; k < channels; k++) raw[start + k] = raw[src + k]! + (raw[start - stride + k]! >> 1);
        for (let i = start + channels, s = src + channels, u = start - stride + channels; i < end; i++, s++, u++) {
          raw[i] = raw[s]! + ((raw[i - channels]! + raw[u]!) >> 1);
        }
      }
    } else if (!y) {
      // Row 0 has up = corner = 0, so Paeth reduces to Sub.
      for (let k = 0; k < channels; k++) raw[start + k] = raw[src + k]!;
      for (let i = start + channels, s = src + channels; i < end; i++, s++) raw[i] = raw[s]! + raw[i - channels]!;
    } else if (channels === 4) {
      // cua-driver emits RGBA8 with Paeth on every row; cache the prior RGBA pixel in locals.
      const prev = start - stride;
      let c0 = raw[prev]!, c1 = raw[prev + 1]!, c2 = raw[prev + 2]!, c3 = raw[prev + 3]!;
      let l0 = (raw[src]! + c0) & 255, l1 = (raw[src + 1]! + c1) & 255;
      let l2 = (raw[src + 2]! + c2) & 255, l3 = (raw[src + 3]! + c3) & 255;
      raw[start] = l0; raw[start + 1] = l1; raw[start + 2] = l2; raw[start + 3] = l3;
      for (let i = start + 4, s = src + 4, u = prev + 4; i < end; i += 4, s += 4, u += 4) {
        const u0 = raw[u]!, u1 = raw[u + 1]!, u2 = raw[u + 2]!, u3 = raw[u + 3]!;
        if (((u0 ^ c0) | (u1 ^ c1) | (u2 ^ c2) | (u3 ^ c3)) === 0) {
          l0 = (raw[s]! + l0) & 255; l1 = (raw[s + 1]! + l1) & 255;
          l2 = (raw[s + 2]! + l2) & 255; l3 = (raw[s + 3]! + l3) & 255;
        } else if (((l0 ^ c0) | (l1 ^ c1) | (l2 ^ c2) | (l3 ^ c3)) === 0) {
          l0 = (raw[s]! + u0) & 255; l1 = (raw[s + 1]! + u1) & 255;
          l2 = (raw[s + 2]! + u2) & 255; l3 = (raw[s + 3]! + u3) & 255;
          c0 = u0; c1 = u1; c2 = u2; c3 = u3;
        } else {
          l0 = (raw[s]! + paeth(l0, u0, c0)) & 255;
          l1 = (raw[s + 1]! + paeth(l1, u1, c1)) & 255;
          l2 = (raw[s + 2]! + paeth(l2, u2, c2)) & 255;
          l3 = (raw[s + 3]! + paeth(l3, u3, c3)) & 255;
          c0 = u0; c1 = u1; c2 = u2; c3 = u3;
        }
        raw[i] = l0; raw[i + 1] = l1; raw[i + 2] = l2; raw[i + 3] = l3;
      }
    } else {
      for (let k = 0; k < channels; k++) raw[start + k] = raw[src + k]! + raw[start - stride + k]!;
      for (let i = start + channels, s = src + channels, u = start - stride + channels; i < end; i++, s++, u++) {
        raw[i] = raw[s]! + paeth(raw[i - channels]!, raw[u]!, raw[u - channels]!);
      }
    }
  }
  return raw.subarray(0, stride * height);
}
