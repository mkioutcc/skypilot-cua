import { createRequire } from 'node:module';
import { center } from './controls.js';
import { StepError, type Point, type Rect } from './contract.js';
import { mostlySame, pngGrid, targetMoved, type Frame } from './view.js';
import type { Surface } from './world.js';

/** A single image works even with gateways that reject multiple input_image parts.
 * The driver, UIA and postconditions always use the original window, never this atlas. */
export type Lens = {
  image: { data: string; mimeType: string }; width: number; height: number; detail: Rect;
  describe: string; preview: (point: Point) => Point; restore: (raw: unknown) => unknown;
};

export async function focusImage(frame: Frame, goal: string, surface: Surface, signal: AbortSignal): Promise<Lens | undefined> {
  if (!process.versions.electron || frame.screen || !frame.controls || frame.width * frame.height < 480_000 || frame.controls.width * frame.controls.height < 1_200_000 ||
      frame.controls.width * frame.controls.height > 16_000_000 || frame.mimeType !== 'image/png') return;
  const targets = frame.controls.items.filter(c => c.label.length >= 2 && goal.includes(c.label));
  const item = targets[0];
  if (!item || targets.length !== 1 || item.rect.width > 380 || item.rect.height > 260) return;
  const [cx, cy] = center(item.rect);
  const side = frame.width > 1400 ? 440 : 320;
  // A tall window needs room beside the preview for the full-size target.
  const maxHeight = frame.height > frame.width ? 620 : 840;
  const ratio = Math.min((side === 440 ? 1040 : 656) / frame.width, maxHeight / frame.height);
  const w = Math.round(frame.width * ratio), height = Math.round(frame.height * ratio), width = w + side + 8;
  if (height < side || width * height > frame.width * frame.height * 0.8) return;
  const left = w + 8, top = Math.floor((height - side) / 2);
  const needNative = frame.controls.width > frame.width * 1.05;
  const pixels = needNative ? await surface.native?.(frame, signal) : frame.data;
  if (!pixels) return;
  try {
    const { nativeImage } = createRequire(import.meta.url)('electron') as typeof import('electron');
    const source = nativeImage.createFromBuffer(Buffer.from(pixels, 'base64'));
    const size = source.getSize();
    const sx = size.width / frame.width, sy = size.height / frame.height;
    if (!size.width || Math.abs(sx/sy - 1) > 0.01 || item.rect.width * sx > side - 16 || item.rect.height * sy > side - 16) return;
    if (needNative) {
      const scaled = pngGrid(source.resize({ width:frame.width, height:frame.height }).toPNG());
      if (!mostlySame(frame.grid, scaled) || targetMoved(frame.grid, scaled, [cx, cy])) return;
    }
    const crop = { x: Math.max(0, Math.min(size.width - side, Math.round(cx * sx - side / 2))),
      y: Math.max(0, Math.min(size.height - side, Math.round(cy * sy - side / 2))), width: side, height: side };
    const combined = Buffer.alloc(width * height * 4, Buffer.from([36,33,30,255]));
    const paste = (pixels: Buffer, x: number, y: number, span: number, rows: number) => {
      if (pixels.length !== span * rows * 4) throw new Error('Unexpected bitmap size');
      for (let i = 0; i < rows; i++) pixels.copy(combined, ((i + y) * width + x) * 4, i * span * 4, (i + 1) * span * 4);
    };
    paste(source.resize({width:w,height,quality:'best'}).toBitmap(), 0, 0, w, height);
    paste(source.crop(crop).toBitmap(), left, top, side, side);
    const data = nativeImage.createFromBitmap(combined, {width,height}).toPNG().toString('base64');
    // Don't pay a bandwidth penalty for flat windows that already compress well.
    if (data.length >= frame.data.length) return;
    const preview = ([x,y]: Point): Point => [Math.floor(x*w/frame.width),Math.floor(y*height/frame.height)];
    const restorePoint = (p: unknown) => {
      if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)) return p;
      const [x,y] = p;
      if (x >= 0 && x < w && y >= 0 && y < height) return [Math.floor((x+0.5)*frame.width/w),Math.floor((y+0.5)*frame.height/height)];
      if (x >= left && x < width && y >= top && y < top+side) return [Math.floor((x-left+crop.x)/sx),Math.floor((y-top+crop.y)/sy)];
      throw new StepError('Point outside the image panels. Use the original view.');
    };
    function restore(raw: unknown) {
      if (!raw || typeof raw !== 'object') return raw;
      if ('drag' in raw) throw new StepError('Use the original view for drawing or dragging.');
      return Object.fromEntries(Object.entries(raw).map(([k,v]) => [k,
        ['click','double_click','right_click','hover','scroll','at'].includes(k) ? restorePoint(v) : v]));
    }
    return { image:{ data, mimeType:'image/png' }, width, height, detail:crop, preview, restore,
      describe: `Left ${w}×${height}: overview. Right inset (${left},${top}) ${side}×${side}: native detail of the SAME window. Click either panel in attached-image pixels. No clicks in padding.` };
  } catch { return; } // Unavailable codec: deliver the original lossless frame.
}
