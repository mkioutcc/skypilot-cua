// Opt-in, real Windows Paint. Run with Electron, e.g. test/paint.mjs --strokes.
// Only --live calls the configured model, with the tagged test window alone.
import { app, nativeImage } from 'electron';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { Driver } from '../dist/cua.js';
import { Apps, WindowWorld } from '../dist/targets.js';
import { Session } from '../dist/session.js';
import { Hand } from '../dist/hand.js';
import { desktopModel } from '../dist/app/provider.js';
import { loadPreferences } from '../dist/preferences.js';
import { belongsTo, captureRect, desktopReachable, device, ownedBy, processElevation } from '../dist/win32.js';
import { stream, withRouter } from './router.mjs';

app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
const mode = process.argv[2];
const live = mode === '--live';
const tag = 'SkyPaint-' + crypto.randomUUID().slice(0, 10);
const goal = mode === '--shapes' ? '畫一個笑臉，加上方框和一條曲線' : '打開小畫家畫一隻貓';
const driver = new Driver();
const list = driver.windows.bind(driver);
const paints = async () => (await list(AbortSignal.timeout(5000))).filter(w => /^mspaint\.exe$/i.test(w.app_name));
let row, dir, canvas, strokes;
const owns = w => w.pid === row?.pid && w.window_id === row?.window_id && w.title.includes(tag);
const shots = [], actions = [];
const timings = {};
function measure(object, method) {
  const original = object[method];
  object[method] = async function(...args) {
    const start = performance.now();
    try { return await original.apply(this,args); }
    finally { (timings[method] ??= []).push(Math.round(performance.now()-start)); }
  };
}

// Independent test oracle. Locate the white test PNG in the first screenshot,
// even on a portrait display or with a different DPI/window size.
function locate(pixels, width, height) {
  let best, start = 0;
  for (let y = 0; y < height; y++) {
    const i = (width * y + Math.floor(width / 2)) * 4;
    if (pixels.readUInt32LE(i) !== 0xffffffff) start = y + 1;
    else if (y - start > (best?.height ?? 0)) best = { y:start, height:y - start + 1 };
  }
  assert.ok(best && best.height > 100, 'No blank test image at center');
  const line = width * Math.floor(best.y + best.height / 2);
  let x = Math.floor(width / 2), end = x;
  while (x && pixels.readUInt32LE((line + x - 1) * 4) === 0xffffffff) x--;
  while (end < width && pixels.readUInt32LE((line + end) * 4) === 0xffffffff) end++;
  assert.ok(Math.abs((end - x) / best.height - 820 / 520) < 0.05, 'Unexpected white area');
  return { x, width:end - x, ...best };
}

function paths({x,y,width,height}) {
  const point = ([u,v]) => [Math.round(x + width*u/100), Math.round(y + height*v/100)];
  if (mode === '--shapes') {
    // Reference points are independent of the curve sampler. The mouth must
    // run below its diameter, the two eye arcs above their diameters.
    const [cx,cy] = point([50,50]);
    const r = Math.floor(height * .32), h = Math.round(r / 2), q = Math.round(r / 4);
    const face = (shape, points) => ({ action:{stroke:shape,smooth:true}, marks:points.map(([dx,dy])=>[cx+dx,cy+dy]) });
    const tail = [[81,37],[88,46],[81,58],[88,65]].map(point);
    return [
      face({rect:[cx-2*r,cy-r-12,cx+2*r,cy+r+12]}, [[-2*r,0],[2*r,0],[0,-r-12],[0,r+12]]),
      face({ellipse:[cx,cy,r,r]}, [[0,-r],[r,0],[0,r],[-r,0]]),
      ...[-1,1].map(s => face({arc:[cx+s*h,cy-q,q,q,180,360]}, [[s*h-q,-q],[s*h,-2*q],[s*h+q,-q]])),
      face({arc:[cx,cy+q,h,q,0,180]}, [[h,q],[0,2*q],[-h,q]]),
      {action:{stroke:tail,smooth:true},marks:tail},
    ];
  }
  return [
    [[24,52],[27,40],[29,34],[28,15],[42,25],[50,24],[58,25],[72,15],[71,34],[73,40],[76,52],[75,62],[69,72],[58,78],[50,79],[42,78],[31,72],[25,62],[24,52]],
    [[34,47],[37,51],[41,51],[44,47]], [[56,47],[59,51],[63,51],[66,47]],
  ].map(path => ({action:{stroke:path.map(point)}, marks:path.map(point)}));
}

async function record(frame) {
  assert.ok(ownedBy(frame.window, row.window_id, row.pid));
  const file = shots.length + '.png';
  const image = nativeImage.createFromBuffer(Buffer.from(frame.data, 'base64'));
  const {width,height} = image.getSize();
  const shot = {file,width,height,window:frame.window};
  await writeFile(join(dir,file),image.toPNG());
  if (frame.window !== row.window_id) {
    const {default:koffi} = await import('koffi');
    const getStyle = koffi.load('user32.dll').func('uint32 __stdcall GetWindowLongW(intptr_t hwnd,int index)');
    shot.style = getStyle(frame.window,-16).toString(16);
    shot.extendedStyle = getStyle(frame.window,-20).toString(16);
    const state = await driver.call('get_window_state', {pid:row.pid,window_id:frame.window,include_screenshot:false,
      tree_format:'elements',max_elements:12},AbortSignal.timeout(3000));
    shot.popup = state.structuredContent?.elements?.map(e=>e.role);
    const meta=state.structuredContent;
    console.log('owned popup',shot.popup,shot.style,shot.extendedStyle,JSON.stringify([meta?.elements_complete,meta?.truncated,meta?.elements?.map(e=>e.actions),meta?.window_id,meta?.pid]));
  }
  if (frame.window === row.window_id) {
    const pixels = image.toBitmap();
    canvas ??= locate(pixels,width,height);
    strokes ??= paths(canvas);
    const {x,y,width:w,height:h} = canvas;
    assert.ok(x+w < width && y+h < height);
    let ink = 0;
    for (let v=y+3; v<y+h-3; v++) for (let u=x+3; u<x+w-3; u++) {
      const i = (v*width+u)*4;
      if (Math.min(pixels[i],pixels[i+1],pixels[i+2]) < 200) ink++;
    }
    shot.ink = ink;
    // Inspect the finished canvas, even when all strokes share a frame.
    if (!live) shot.marks = strokes.map(({marks})=>marks.every(([cx,cy])=>{
      for (let j=cy-6;j<=cy+6;j++) for(let i=cx-6;i<=cx+6;i++) {
        const offset=(j*width+i)*4;
        if (Math.min(pixels[offset],pixels[offset+1],pixels[offset+2])<200) return true;
      }
      return false;
    }));
  }
  shots.push(shot);
  console.log('frame',file,width,height,'ink',shot.ink);
}

async function run(model) {
  const session = new Session({model:async()=>model,execute:true,instructions:'',maxTurns:14,timeoutMs:180000},goal);
  const result = await session.run(AbortSignal.timeout(190000), async signal => {
    const world = await WindowWorld.forApps(new Apps(driver), goal, [{app:'Paint',title:tag}], {launch:false,auto:true}, signal);
    const view = world.views.values().next().value;
    for (const method of ['yield','drag','glide']) measure(Hand.prototype,method);
    for (const method of ['capture','observe','assist']) measure(view,method);
    view.terminal = view.navigation = view.fill = undefined;
    const observe = view.observe.bind(view);
    view.observe = async (...args) => {
      const frame = await observe(...args);
      assert.ok((await paints()).some(owns));
      await record(frame);
      return frame;
    };
    for (const method of ['perform','assist']) {
      const deliver = view[method].bind(view);
      view[method] = async (...args) => {
        const step = args[method==='perform'?0:1];
        assert.ok((await paints()).some(owns));
        if (step) {
          // Limits only for this live test. Never type, save, open other files
          // or send system shortcuts, including in a proposed multi-key step.
          assert.ok(!step.hold?.length && (['drag','click','hover'].includes(step.kind) &&
            (view.seen.window !== row.window_id || (step.at ?? step.path[0])[1] > 36) ||
            step.kind==='key' && !step.following && !step.chord.hold.length && ['escape','b','p'].includes(step.chord.key)));
          actions.push({method,step});
        }
        return deliver(...args);
      };
    }
    return world;
  });
  const evidence = {mode,model:model.model,pid:row.pid,hwnd:row.window_id,physical:captureRect(row.window_id),canvas,shots,actions,timings,result};
  await writeFile(join(dir,'summary.json'),JSON.stringify(evidence,null,2));
  console.log(result.kind,result.reason ?? result.answer,result.metrics.requests,'requests');
  console.log('ms',JSON.stringify(timings));
  const final = shots.findLast(f=>f.window===row.window_id);
  assert.ok(shots[0].ink < 16 && final && final.file !== '0.png');
  if (mode === '--miss') {
    assert.equal(result.kind,'blocked');
    assert.equal(actions.length,1);
    assert.ok(final.ink < 16);
  } else {
    assert.equal(shots.at(-1).window,row.window_id);
    assert.equal(result.kind,'done',result.reason);
    assert.ok(final.ink > 250,'The picture is still blank');
    if (!live) {
      assert.equal(result.metrics.requests,2,'One drawing batch followed by a visual check');
      assert.equal(actions.length,strokes.length + (mode==='--recover'?1:0));
      assert.deepEqual(final.marks,strokes.map(()=>true),'Every expected stroke must be visible');
    }
  }
}

async function main() {
  assert.ok(['--live','--strokes','--shapes','--miss','--recover'].includes(mode));
  assert.equal(processElevation(process.pid),false);
  assert.ok(desktopReachable() && device.idle()>1200, 'Desktop busy');
  assert.equal((await paints()).length,0,'Existing Paint window, skipping');
  const root = resolve('e2e-report/window-reuse');
  await mkdir(root,{recursive:true});
  dir = await mkdtemp(join(root, mode.slice(2)+'-'));
  console.log(dir);
  const file = join(dir,tag+'.png');
  await writeFile(file,nativeImage.createFromBitmap(Buffer.alloc(820*520*4,255),{width:820,height:520}).toPNG());
  const child = spawn('mspaint.exe',[file],{stdio:'ignore'});
  child.on('error', e => console.error(e.message));
  for (let i=0; i<50 && !row; i++) {
    await delay(200);
    row = (await paints()).find(w=>w.title.includes(tag));
  }
  assert.ok(row && belongsTo(row.window_id,row.pid) && !processElevation(row.pid));
  await delay(800);
  driver.windows = async (...args) => (await list(...args)).filter(owns);
  if (live) await run(await desktopModel(loadPreferences(),'No configured model'));
  else await withRouter((res,n) => {
    if (n===1 && (mode==='--miss' || mode==='--recover')) {
      const {x,y,width} = canvas;
      assert.ok(y>130);
      const miss = {stroke:[[x+25,y-28],[x+width-25,y-28],[x+width-40,y-12]]};
      return stream(res,mode==='--miss'?[miss]:[miss,...strokes.map(s=>s.action)]);
    }
    if (n===1) return stream(res,strokes.map(s=>s.action));
    return stream(res,[shots.at(-1).marks?.every(Boolean) ? {done:'Drawn',proof:'All paths visible'} : {ask:'Check the pad.'}]);
  }, env=>run({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY}));
}

app.whenReady().then(main).catch(e => { console.error(e.message); process.exitCode=1; }).finally(async () => {
  try {
    if (row) {
      const remaining = (await paints()).filter(w=>w.pid===row.pid);
      if (remaining.some(owns) && remaining.every(w=>ownedBy(w.window_id,row.window_id,row.pid))) process.kill(row.pid);
      await delay(450);
      assert.ok(!(await paints()).some(owns),'Test window remained open');
    }
  } finally { await driver.close(); app.exit(process.exitCode || 0); }
});
