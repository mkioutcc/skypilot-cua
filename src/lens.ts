import { createRequire } from 'node:module';
import { center, type CropSource } from './controls.js';
import { parseStep, StepError, type Point, type Rect, type Size } from './contract.js';
import { decodePng, encodePng } from './som.js';
import { mostlySame, pngGrid, targetMoved, type Frame } from './view.js';
import type { Surface } from './world.js';

/** A single image works even with gateways that reject multiple input_image parts.
 * The driver, UIA and postconditions always use the original window, never this atlas. */
export type Lens = {
  image: { data: string; mimeType: string }; width: number; height: number; detail: Rect; region?: Rect & { source: CropSource };
  describe: string; preview: (point: Point) => Point; restore: (raw: unknown) => unknown;
};

/** Map model pixels before grounding; control references and non-coordinate
 * fields pass through untouched. A second zoom must stay in a single panel. */
function restoreActions(size: Size, toFrame: (point: Point) => Point, split?: number) {
  return (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return raw;
    if ('drag' in raw || 'stroke' in raw) {
      const step = parseStep(raw, size);
      if (step.kind !== 'drag') return raw;
      if (split && step.path.some(([x]) => (x < split) !== (step.path[0][0] < split))) {
        throw new StepError('Keep a continuous path in one image panel.');
      }
      const path = step.path.map(toFrame);
      return step.stroke ? {stroke:path} : {drag:path,hold:step.hold};
    }
    if ('zoom' in raw) {
      const step = parseStep(raw, size);
      if (step.kind !== 'zoom') return raw;
      const [l,t,r,b] = step.area;
      if (split && l < split && r > split) throw new StepError('Zoom in one panel only.');
      const [x,y] = toFrame([r-1,b-1]);
      return {zoom: [...toFrame([l,t]), x+1, y+1]};
    }
    return Object.fromEntries(Object.entries(raw).map(([k,v]) => {
      // Marks are drawn on the window, not on the enlarged image.
      if (['circle','box','arrow'].includes(k) && Array.isArray(v) && v.length === 4 && v.every(Number.isFinite)) {
        return [k,[...toFrame([v[0],v[1]]),...toFrame([v[2],v[3]])]];
      }
      if (k === 'sketch' && Array.isArray(v) && v.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) {
        return [k,v.map(([x,y]) => toFrame([x,y]))];
      }
      if (!['click','double_click','right_click','hover','scroll','point','at'].includes(k) ||
          !Array.isArray(v) || v.length !== 2 || !v.every(Number.isFinite)) return [k,v];
      return [k,toFrame([v[0],v[1]])];
    }));
  };
}

/** A crop is its own coordinate system for one reply. Sample pixel centres
 * directly from the native bitmap; never resize the full window to zoom in. */
export async function zoomImage(frame: Frame, area: [number, number, number, number], surface: Surface, signal: AbortSignal): Promise<Lens | undefined> {
  if (frame.screen || frame.mimeType !== 'image/png' || !frame.data) return;
  const [left, top, right, bottom] = area;
  const region = {x:left, y:top, width:right-left, height:bottom-top};
  if (left < 0 || top < 0 || right > frame.width || bottom > frame.height || region.width < 24 || region.height < 24) return;
  const native = frame.controls && frame.controls.width > frame.width * 1.05 ? await surface.native?.(frame,signal) : undefined;
  signal.throwIfAborted();
  const source = decodePng(native ?? frame.data);
  if (!source) return;
  const sx = source.width / frame.width, sy = source.height / frame.height;
  if (Math.abs(sx / sy - 1) > 0.01 || (!native && (sx !== 1 || sy !== 1))) return;
  const detail = { x: Math.round(left*sx), y: Math.round(top*sy), width: Math.round(region.width*sx), height: Math.round(region.height*sy) };
  const scale = Math.max(1, 768 / Math.max(detail.width, detail.height));
  const width = Math.round(detail.width * scale), height = Math.round(detail.height * scale);
  const { channels } = source;
  const pixels = Buffer.allocUnsafe(width * height * channels);
  for (let y = 0, dest = 0; y < height; y++) {
    const row = Math.floor((top + (y+0.5) * region.height / height) * sy) * source.width;
    for (let x = 0; x < width; x++) {
      const at = (row + Math.floor((left + (x+0.5) * region.width / width) * sx)) * channels;
      for (let c = 0; c < channels; c++) pixels[dest++] = source.pixels[at+c]!;
    }
  }
  const data = encodePng({ width, height, channels, pixels });
  const preview = ([x,y]: Point): Point => [Math.floor((x-left+0.5)*width/region.width), Math.floor((y-top+0.5)*height/region.height)];
  const restore = restoreActions({width,height}, ([x,y]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) throw new StepError('Point outside the zoomed image.');
    return [left + Math.floor((Math.floor(x)+0.5)*region.width/width), top + Math.floor((Math.floor(y)+0.5)*region.height/height)];
  });
  return { image:{ data, mimeType:'image/png' }, width, height, detail, preview, restore,
    region: { ...region, source: native == null ? 'frame' : 'native' },
    describe: `Zoomed detail of [${left},${top},${right},${bottom}] in the SAME window (${width}×${height} pixels). Coordinates map directly back to this region.` };
}

export async function focusImage(frame: Frame, goal: string, surface: Surface, signal: AbortSignal): Promise<Lens | undefined> {
  if (!process.versions.electron || frame.screen || !frame.controls || frame.width * frame.height < 480_000 || frame.controls.width * frame.controls.height < 1_200_000 ||
      frame.controls.width * frame.controls.height > 16_000_000 || frame.mimeType !== 'image/png') return;
  // A drawing may share a name with a toolbar button. Keep full resolution
  // across the canvas. The agent can still choose a zoom explicitly.
  if (/\b(?:draw(?:ing)?|sketch|doodle|illustrate|drag|paint (?:a|the))\b|[畫画](?![面質质家廊])|繪製|绘制|塗鴉|涂鸦|拖曳|拖动/iu.test(goal)) return;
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
    const restore = restoreActions({width,height}, ([x,y]) => {
      if (x >= 0 && x < w && y >= 0 && y < height) return [Math.floor((x+0.5)*frame.width/w),Math.floor((y+0.5)*frame.height/height)];
      if (x >= left && x < width && y >= top && y < top+side) return [Math.floor((x-left+crop.x)/sx),Math.floor((y-top+crop.y)/sy)];
      throw new StepError('Point outside the image panels. Use the original view.');
    }, left);
    return { image:{ data, mimeType:'image/png' }, width, height, detail:crop, preview, restore,
      describe: `Left ${w}×${height}: overview. Right inset (${left},${top}) ${side}×${side}: native detail of the SAME window. Click either panel in attached-image pixels. No clicks in padding.` };
  } catch { return; } // Unavailable codec: deliver the original lossless frame.
}
