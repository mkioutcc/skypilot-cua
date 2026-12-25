import { inflateSync } from 'node:zlib';

const maxPreallocation = 64 * 1024 * 1024;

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
  // Unfilter in place, compacting out the leading filter bytes as we go.
  for (let y = 0, start = 0; y < height; y++, start += stride) {
    const filter = raw[start + y]!, end = start + stride;
    if (strict && filter > 4) throw new Error('Unsupported PNG filter.');
    raw.copyWithin(start, start + y + 1, end + y + 1);
    if (!filter || filter > 4) continue;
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
          // Flat areas in UI screenshots have an exact Paeth prediction.
          if (up === corner) { raw[i] = raw[i]! + left; continue; }
          if (left === corner) { raw[i] = raw[i]! + up; continue; }
          const a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
          raw[i] = raw[i]! + (a <= b && a <= c ? left : b <= c ? up : corner);
        }
      }
    }
  }
  return raw.subarray(0, stride * height);
}
