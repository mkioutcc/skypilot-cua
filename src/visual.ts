import type { Area, Point, Input } from './contract.js';
import { decodePng } from './som.js';
import { changedCells, dragEvidence, regionChanged, sameView, targetMoved, type Frame, type Observation, type Grid } from './view.js';
import type { Surface } from './world.js';

type Drag = Extract<Input, {kind:'drag'}>;
type Click = Extract<Input, {kind:'click'}>;
type Bounds = { within: Area; at: Point };
type Patch = { width: number; height: number; pixels: Uint32Array; seed: number; sourceWidth: number; sourceHeight: number };
type Component = { mask: Uint8Array; count: number };
export type FillCheck = Bounds & { before: Patch; region: Component; readbackTitle?: string };
type ImageIssue = 'bounds changed' | 'original missing' | 'invalid image' | 'scale changed' | 'region too large'
  | 'pixel read failed' | 'region changed';
export type FillResult = { result:'unavailable'; reason:ImageIssue } | { result:'different view' } |
  { result:'verified' | 'leak' | 'unchanged' | 'partial'; changed:number; outside:number; expected:number };

export function sameSurface(a: Frame, b: Frame) {
  return sameView(a,b) && a.document === b.document && a.scroll?.y === b.scroll?.y &&
    a.controls?.pageUrl === b.controls?.pageUrl;
}

export function pointChanged(before: Frame, after: Frame, at: Point) {
  return sameSurface(before,after) && !!before.grid.columns && before.grid.columns === after.grid.columns &&
    before.grid.rows === after.grid.rows && changedCells(before.grid,after.grid,{at,reach:1},3) > 0;
}

function spaceOf(frame: Frame) {
  return JSON.stringify([frame.window,frame.width,frame.height,frame.screen,frame.document,frame.scroll?.y,frame.controls?.pageUrl]);
}

/** Infer a closed outline from geometry, never the title, executable, prompt
 * language or a fixed toolbar. A drop and an open stroke have no interior. */
function outline(step: Drag, frame: Frame): Bounds | undefined {
  const path = step.path, [x,y] = path[0], [u,v] = path.at(-1)!;
  if (step.effect === 'drop' || path.length < 4 || Math.hypot(x-u,y-v) > 1) return;
  const xs = path.map(p => p[0]), ys = path.map(p => p[1]);
  const l = Math.min(...xs), r = Math.max(...xs), t = Math.min(...ys), b = Math.max(...ys);
  if (r-l < 6 || b-t < 6) return;
  // Find an interior seed even for concave outlines whose centre is outside.
  let best = 0, at: Point | undefined;
  for (const f of [0.5, 0.33, 0.67, 0.2, 0.8]) {
    const row = Math.round(t+(b-t)*f);
    const intersections = crossings(path, row);
    for (let i=1; i<intersections.length; i+=2) {
      const left=intersections[i-1]!, right=intersections[i]!;
      if (right-left > best) {
        best=right-left;
        at=[Math.round((left+right)/2),row];
      }
    }
  }
  if (at && best >= 5) return {at, within:[Math.max(0,l-4),Math.max(0,t-4),Math.min(frame.width,r+5),Math.min(frame.height,b+5)]};
}

function crossings(path: Point[], y: number) {
  const xs: number[] = [];
  for (let i=0, j=path.length-1; i<path.length; j=i++) {
    const [x1,y1]=path[j]!, [x2,y2]=path[i]!;
    if ((y1 > y) !== (y2 > y)) xs.push(x1+(x2-x1)*(y-y1)/(y2-y1));
  }
  return xs.sort((a,b)=>a-b);
}

function inside(path: Point[], [x,y]: Point) {
  return crossings(path,y).filter(u=>u>x).length % 2 === 1;
}

// Use original, unannotated pixels. A downsampled preview can close a single
// pixel opening. Keep only a bounded crop, never a second full image in history.
async function patch(frame: Frame, surface: Surface, bounds: Bounds, signal: AbortSignal, readbackTitle?: string): Promise<Patch | ImageIssue> {
  const [l,t,r,b] = bounds.within;
  if (l < 0 || t < 0 || r > frame.width || b > frame.height || r-l < 3 || b-t < 3) return 'bounds changed';
  const source = frame.screen ?? frame.controls;
  const scaled = source ? source.width > frame.width * 1.02 || source.height > frame.height * 1.02 : !!surface.native;
  try {
    const data = scaled || frame.screen ? await surface.native?.(frame, signal, readbackTitle) :
      frame.mimeType === 'image/png' ? frame.data : undefined;
    signal.throwIfAborted();
    if (!data) return 'original missing';
    const image = decodePng(data);
    if (!image) return 'invalid image';
    const sx = image.width / frame.width, sy = image.height / frame.height;
    if (Math.abs(sx/sy-1) > 0.02 || sx < 0.98 || sy < 0.98) return 'scale changed';
    if (scaled && source && (Math.abs(image.width/source.width-1)>0.02 || Math.abs(image.height/source.height-1)>0.02)) return 'scale changed';
    const left=Math.floor(l*sx), top=Math.floor(t*sy);
    const width=Math.min(image.width,Math.ceil(r*sx))-left, height=Math.min(image.height,Math.ceil(b*sy))-top;
    if (width * height > 4_000_000) return 'region too large';
    const x = Math.floor((bounds.at[0]+0.5)*sx)-left, y = Math.floor((bounds.at[1]+0.5)*sy)-top;
    if (x<1 || y<1 || x>=width-1 || y>=height-1) return 'bounds changed';
    const pixels=new Uint32Array(width*height), src=image.pixels;
    for(let row=0, i=0; row<height; row++) {
      let p=((row+top)*image.width+left)*image.channels;
      for(let col=0; col<width; col++, p+=image.channels) {
        pixels[i++]=src[p]! << 16 | src[p+1]! << 8 | src[p+2]!;
      }
    }
    return {width,height,pixels,seed:y*width+x,sourceWidth:image.width,sourceHeight:image.height};
  } catch { signal.throwIfAborted(); return 'pixel read failed'; }
}

function near(a: number, b: number) {
  return Math.abs((a & 255)-(b & 255)) <= 8 && Math.abs(((a>>8)&255)-((b>>8)&255)) <= 8 &&
    Math.abs((a>>16)-(b>>16)) <= 8;
}

/** Four-connected seed component. Touching any side of the supplied exterior
 * margin means there is no proof of enclosure. Never try a fill to find out. */
function enclosed({pixels,seed,width,height}: Patch): Component | undefined {
  const mask = new Uint8Array(pixels.length), queue = new Uint32Array(pixels.length);
  const color = pixels[seed]!;
  let count = 0;
  const visit = (i: number) => {
    if (!mask[i] && near(pixels[i]!,color)) {
      mask[i]=1;
      queue[count++]=i;
    }
  };
  visit(seed);
  for (let cursor=0; cursor<count; cursor++) {
    const i=queue[cursor]!;
    if (i<width || i>=width*(height-1) || i%width===0 || i%width===width-1) return;
    visit(i-1); visit(i+1); visit(i-width); visit(i+width);
  }
  return {mask,count};
}

async function prepareFill(frame: Frame, surface: Surface, bounds: Bounds, signal: AbortSignal) {
  const before = await patch(frame, surface, bounds, signal);
  if (typeof before === 'string') return 'unavailable';
  const region = enclosed(before);
  if (!region) return 'open';
  return { ...bounds, before, region, readbackTitle:frame.controls?.title };
}

// Scope inferred boundaries to one surface and coordinate system. No pixels,
// control labels or caller-supplied text survive in this list.
type Shape = Bounds & { path: Point[] };
type Issue = { kind:'boundary' | 'fill' | 'change' | 'interrupted' | 'unsent click' | 'control'; surface: Surface; space: string; at: Point };
export class VisualChecks {
  private surface?: Surface;
  private space = '';
  private shapes: Shape[] = [];
  private drawn?: Area;
  private readonly issues: Issue[] = [];
  private readonly rejected = new Set<'drag' | 'fill' | 'change' | 'tool'>();
  private latest?: { surface: Surface; space: string; check: FillCheck; verified: boolean };
  private gesture?: { surface: Surface; space: string; before: Observation & {grid: Grid}; move: Drag | Point };

  get pending() { return this.issues[0]?.kind ?? this.rejected.values().next().value; }

  /** A rejected visual instruction has no input receipt. A later assertion
   * cannot turn that parse error into a successful edit. */
  rejectedStep(raw: unknown) {
    if (!raw || typeof raw !== 'object') return;
    if ('drag' in raw) this.rejected.add('drag');
    if ('click' in raw) {
      const effect = 'effect' in raw && raw.effect;
      if ('within' in raw || effect === 'fill') this.rejected.add('fill');
      else if (effect === 'change' || effect === 'tool') this.rejected.add(effect);
    }
  }

  get reason() {
    switch (this.pending) {
      case 'fill': return '無法確認填色區域已封閉並完成填色，請檢查輪廓和填色結果。';
      case 'boundary': return '無法確認輪廓已閉合，請檢查接縫。';
      case 'interrupted': return '點擊可能已送達，請檢查目標狀態。沒有重複點擊。';
      case 'unsent click': return '目標改變，點擊尚未送出，請確認目前的目標。';
      case 'control': return '控制項的狀態未通過核對，請檢查實際結果。';
      default: return '無法確認指定位置的變化，請檢查實際結果。';
    }
  }

  private find(kind: Issue['kind'], surface: Surface, frame: Frame, at: Point) {
    if (!this.issues.length) return -1;
    const space = spaceOf(frame);
    return this.issues.findIndex(issue => issue.kind === kind && issue.surface === surface &&
      (kind === 'unsent click' || (issue.space === space && Math.hypot(at[0]-issue.at[0],at[1]-issue.at[1]) <= 2)));
  }
  uncertain(surface: Surface, frame: Frame, at: Point) {
    const last = this.latest;
    if (last && !last.verified && last.surface === surface && last.space === spaceOf(frame)) {
      const {before,region,within} = last.check;
      const sx = before.sourceWidth / frame.width, sy = before.sourceHeight / frame.height;
      const x = Math.floor((at[0]+0.5)*sx) - Math.floor(within[0]*sx);
      const y = Math.floor((at[1]+0.5)*sy) - Math.floor(within[1]*sy);
      if (x>=0 && x<before.width && y>=0 && y<before.height && region.mask[y*before.width+x]) return true;
    }
    return this.find('interrupted',surface,frame,at) >= 0;
  }
  record(kind: Issue['kind'], surface: Surface, frame: Frame, at: Point, verified: boolean) {
    const i = this.find(kind,surface,frame,at);
    if (verified && i >= 0) this.issues.splice(i,1);
    if (!verified && i < 0) this.issues.push({kind,surface,space:spaceOf(frame),at});
  }

  // A fresh frame after a separate decision can reveal late rendering.
  sent(step: Input) {
    // Selecting a tool or moving the pointer cannot settle an earlier click.
    if (this.latest?.verified) this.latest = undefined;
    this.gesture = undefined;
    if (step.kind === 'click' && step.effect === 'tool') this.rejected.delete('tool');
  }

  watch(surface: Surface, before: Frame, move: Drag | Point) {
    this.rejected.delete(Array.isArray(move) ? 'change' : 'drag');
    // Only the comparison grid and its coordinate system are needed.
    const {width,height,window,document,screen,grid} = before;
    this.gesture = {surface, space:spaceOf(before), before:{width,height,window,document,screen,grid}, move};
  }

  lostResult(surface: Surface, frame: Frame) {
    const last = this.gesture;
    if (!last) return;
    const same = last.surface === surface && last.space === spaceOf(frame);
    if (!Array.isArray(last.move)) {
      const evidence = dragEvidence(last.before,frame,last.move.path,last.move.effect);
      if (!same || (evidence.effect !== 'path' && evidence.effect !== 'endpoints')) return 'drag';
    } else if (!same || !frame.grid.columns || last.before.grid.columns !== frame.grid.columns || last.before.grid.rows !== frame.grid.rows ||
        !changedCells(last.before.grid,frame.grid,{at:last.move,reach:1},3)) return 'click';
  }
  trackFill(surface: Surface, frame: Frame, check: FillCheck, verified: boolean) {
    if (verified) this.rejected.delete('fill');
    this.record('fill',surface,frame,check.at,verified);
    this.latest = {surface,space:spaceOf(frame),check,verified};
  }

  get fillPending() { return !!this.latest && !this.latest.verified; }

  /** Only account for a transition once, even if the agent asks to inspect
   * several more frames. A different document cannot clear this issue. */
  updateFill(frame: Frame, verified: boolean) {
    const last = this.latest;
    if (!last || last.verified === verified) return 0;
    last.verified = verified;
    if (verified) {
      this.rejected.delete('fill');
      this.record('fill',last.surface,frame,last.check.at,true);
      return 1;
    }
    this.issues.push({kind:'fill',surface:last.surface,space:last.space,at:last.check.at});
    return -1;
  }
  async confirm(surface: Surface, frame: Frame, signal: AbortSignal): Promise<FillResult | undefined> {
    const last = this.latest;
    if (!last) return;
    if (last.surface !== surface || last.space !== spaceOf(frame)) return {result:'different view'};
    return inspectFill(last.check,frame,surface,signal);
  }

  private current(frame: Frame, surface: Surface) {
    const space = spaceOf(frame);
    if (surface !== this.surface || space !== this.space) {
      this.shapes = [];
      this.drawn = undefined;
      this.surface = surface;
      this.space = space;
    }
    return this.shapes;
  }

  async stroke(step: Drag, frame: Frame, surface: Surface, signal: AbortSignal, reread?: () => Promise<Frame | undefined>) {
    const shapes = this.current(frame,surface);
    // Only an actual corrective stroke can clear a previously failed boundary.
    // A screenshot becoming available during "done" cannot restore a discarded batch.
    for (const issue of [...this.issues]) {
      if (issue.kind !== 'boundary' || issue.surface !== surface || issue.space !== this.space) continue;
      const previous = shapes.find(shape => shape.at === issue.at);
      if (!previous || previous.path === step.path) continue;
      const [left,top,right,bottom] = previous.within;
      if (!step.path.some(([x,y]) => x >= left && x < right && y >= top && y < bottom)) continue;
      if (typeof await prepareFill(frame,surface,previous,signal) !== 'string') {
        this.record('boundary',surface,frame,previous.at,true);
      }
    }
    if (step.effect === 'stroke' || step.path.length > 2) {
      const [l,t,r,b] = this.drawn ?? [frame.width,frame.height,0,0];
      const xs = step.path.map(p=>p[0]), ys = step.path.map(p=>p[1]);
      this.drawn = [Math.min(l,...xs),Math.min(t,...ys),Math.max(r,...xs),Math.max(b,...ys)];
    }
    const box = outline(step,frame);
    if (!box) return;
    shapes.unshift({...box,path:step.path});
    if (shapes.length > 32) shapes.pop();
    let check = await prepareFill(frame,surface,box,signal);
    if (check === 'unavailable' && reread) {
      const next = await reread();
      if (next && sameSurface(frame,next)) check = await prepareFill(next,surface,box,signal);
    }
    this.record('boundary',surface,frame,box.at,typeof check !== 'string');
    return typeof check === 'string' ? check : 'closed';
  }

  async click(step: Click, frame: Frame, surface: Surface, signal: AbortSignal, fresh: () => Promise<Frame | undefined>) {
    // Legacy pixel actions may omit intent. An interior point in a recently
    // drawn loop gets the same protection as an explicitly bounded fill.
    if (step.hold.length || step.effect === 'tool' || step.effect === 'change' || step.localEdit) return;
    if (!step.within && !this.shapes.length && !this.drawn) return;
    const shapes = this.current(frame,surface);
    const loop = shapes.find(s => inside(s.path,step.at))?.within;
    let within = step.within ?? loop;
    if (loop && step.within) {
      // A loose model estimate must not hide a gap by including a larger
      // enclosing panel, page or canvas border in the search.
      within = [Math.max(loop[0],step.within[0]),Math.max(loop[1],step.within[1]),
        Math.min(loop[2],step.within[2]),Math.min(loop[3],step.within[3])];
    }
    // Multiple open strokes can form one region. When a subsequent unmarked
    // click is inside their extent, verify the actual connected component.
    if (!within && this.drawn) {
      const [l,t,r,b] = this.drawn, [x,y] = step.at;
      if (x>l && x<r && y>t && y<b) within = [Math.max(0,l-4),Math.max(0,t-4),Math.min(frame.width,r+5),Math.min(frame.height,b+5)];
    }
    if (!within) return;
    // Re-read the entire proposed component. A gap can open far away from
    // the click while planning, below both the grid and local-change thresholds.
    for (let read=0; read<2; read++) {
      const now = await fresh();
      signal.throwIfAborted();
      if (!now || !sameSurface(frame,now) || !frame.grid.columns) return 'unavailable';
      if (!now.grid.columns || (frame.controls && !now.controls)) continue;
      if (frame.controls?.title !== now.controls?.title || targetMoved(frame.grid,now.grid,step.at) ||
          regionChanged(frame.grid,now.grid,within)) return 'changed';
      const result = await prepareFill(now,surface,{at:step.at,within},signal);
      if (result !== 'unavailable') return result;
    }
    return 'unavailable';
  }
}

export async function inspectFill(check: FillCheck, frame: Frame, surface: Surface, signal: AbortSignal): Promise<FillResult> {
  const {before,region} = check;
  const after = await patch(frame, surface, check, signal, check.readbackTitle);
  if (typeof after === 'string') return {result:'unavailable',reason:after};
  if (after.sourceWidth !== before.sourceWidth || after.sourceHeight !== before.sourceHeight ||
      after.width !== before.width || after.height !== before.height || after.seed !== before.seed) {
    return {result:'unavailable',reason:'region changed'};
  }
  const color = after.pixels[after.seed]!;
  let changed=0, outside=0;
  for (let i=0; i<region.mask.length; i++) {
    if (near(before.pixels[i]!,after.pixels[i]!)) continue;
    if (!near(after.pixels[i]!,color)) continue;
    if (region.mask[i]) changed++;
    else outside++;
  }
  const result = outside ? 'leak' : near(color,before.pixels[before.seed]!) ? 'unchanged' :
    changed < region.count * 0.95 ? 'partial' : 'verified';
  return {result, changed, outside, expected:region.count};
}
