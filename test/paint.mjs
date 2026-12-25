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
import { stream, told, withRouter } from './router.mjs';

app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
const mode = process.argv[2];
const live = mode === '--live';
const pinhole = mode === '--pinhole';
const delayed = mode === '--readback';
const agentReview = mode === '--fill-agent';
const nextRegion = mode === '--fill-next';
const slowTree = mode === '--fill-tree';
const pair = mode === '--fill-pair' || mode === '--fill-uia' || agentReview || nextRegion || slowTree;
const filling = mode === '--fill' || mode === '--gap' || pinhole || pair;
const tag = 'SkyPaint-' + crypto.randomUUID().slice(0, 10);
const goal = pair ? '將兩個封閉區域都填黑' : '打開小畫家畫一隻貓' + (filling ? '，在輪廓內填色' : '');
const driver = new Driver();
const list = driver.windows.bind(driver);
const paints = async () => (await list(AbortSignal.timeout(5000))).filter(w => /^mspaint\.exe$/i.test(w.app_name));
let row, dir, canvas, strokes;
const owns = w => w.pid === row?.pid && w.window_id === row?.window_id && w.title.includes(tag);
const shots = [], actions = [], events = [];
let tools, box, seed, initialPixels, resumed = false, interruptTree = false;
// Two independent areas of 20,800 and 3,888 pixels in the disposable image.
const regions = [[48,45,209,176],[252,78,325,133]];
const project = (x,y)=>[Math.round(canvas.x+canvas.width*x/820),Math.round(canvas.y+canvas.height*y/520)];
const fills = () => regions.map(([l,t,r,b])=>({click:project((l+r)/2,(t+b)/2),effect:'fill',
  within:[...project(l-12,t-12),...project(r+12,b+12)]}));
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
  return [
    [[24,52],[27,40],[29,34],[28,15],[42,25],[50,24],[58,25],[72,15],[71,34],[73,40],[76,52],[75,62],[69,72],[58,78],[50,79],[42,78],[31,72],[25,62],[24,52]],
    [[34,47],[37,51],[41,51],[44,47]], [[56,47],[59,51],[63,51],[66,47]],
  ].map(path => ({drag:path.map(point)}));
}

// Locate the current test window's own palette and bucket, including when
// the normal model view omits the optional UIA control list.
async function palette(frame) {
  const state = await driver.call('get_window_state', {pid:row.pid,window_id:row.window_id,include_screenshot:false,
    tree_format:'elements',max_elements:250},AbortSignal.timeout(5000));
  const {elements,window_bounds:area,window_id,pid}=state.structuredContent;
  assert.ok(pid===row.pid && window_id===row.window_id && area);
  const candidates=elements.filter(e=>e.enabled && !e.offscreen && e.frame && e.label && e.actions?.length);
  const button=pattern=>{
    const matches=candidates.filter(e=>pattern.test(e.label));
    assert.equal(matches.length,1,'Check available controls: '+candidates.map(e=>e.label).join(', '));
    const {x,y,w,h}=matches[0].frame;
    const point=[Math.floor((x+w/2-area.x)*frame.width/area.width), Math.floor((y+h/2-area.y)*frame.height/area.height)];
    assert.ok(point[1] > 36 && point[1] < canvas.y && point[0]>0 && point[0]<frame.width);
    return {click:point,effect:'tool'};
  };
  return [button(/^(?:填滿|填入色彩|填滿色彩|填色|fill|fill with color)$/i),button(/^(?:橙色|橘色|orange)$/i)];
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
    if (filling && !tools) {
      tools=await palette(frame);
      const path=strokes[0].drag, xs=path.map(p=>p[0]), ys=path.map(p=>p[1]);
      box=[Math.min(...xs)-10,Math.min(...ys)-10,Math.max(...xs)+10,Math.max(...ys)+10];
      seed=[Math.floor(canvas.x+canvas.width/2),Math.floor(canvas.y+canvas.height*0.6)];
      if (pinhole) {
        const at=(u,v)=>[Math.round(canvas.x+canvas.width*u/820),Math.round(canvas.y+canvas.height*v/520)];
        box=[...at(40,30),...at(350,235)];
        seed=at(190,130);
      }
    }
    const {x,y,width:w,height:h} = canvas;
    assert.ok(x+w < width && y+h < height);
    let ink = 0, colored = 0, outside = 0;
    const boxes = pair ? regions.map(([l,t,r,b])=>[...project(l,t),...project(r,b)]) : [];
    if (pair) initialPixels ??= pixels;
    for (let v=y+3; v<y+h-3; v++) for (let u=x+3; u<x+w-3; u++) {
      const i = (v*width+u)*4;
      if (Math.min(pixels[i],pixels[i+1],pixels[i+2]) < 200) {
        ink++;
        if (pair && initialPixels[i]>=200 && !boxes.some(([l,t,r,b])=>u>=l-2 && u<=r+2 && v>=t-2 && v<=b+2)) outside++;
      }
      if (box && pixels[i+2]-pixels[i]>80) {
        colored++;
        if (u<box[0] || u>box[2] || v<box[1] || v>box[3]) outside++;
      }
    }
    shot.ink = ink;
    if (pair) {
      shot.black = fills().map(({click:[u,v]})=>pixels.readUInt32LE((v*width+u)*4)===0xff000000);
      const [tx,ty]=tools[0].click;
      const tool=frame.controls?.items.find(({rect:r})=>tx>=r.x&&tx<r.x+r.width&&ty>=r.y&&ty<r.y+r.height);
      shot.tool = {width:frame.controls?.width,height:frame.controls?.height,role:tool?.role,selected:tool?.selected,
        toggle:tool?.toggle,center:tool&&[Math.floor(tool.rect.x+tool.rect.width/2),Math.floor(tool.rect.y+tool.rect.height/2)]};
    }
    if (filling) Object.assign(shot,{colored,outside});
  }
  shots.push(shot);
  console.log('frame',file,width,height,'ink',shot.ink);
}

async function run(model) {
  const session = new Session({model:async()=>model,execute:true,instructions:'',maxTurns:14,timeoutMs:180000,
    trace:(event,detail)=>events.push({event,...detail})},goal);
  const result = await session.run(AbortSignal.timeout(190000), async signal => {
    const world = await WindowWorld.forApps(new Apps(driver), goal, [{app:'Paint',title:tag}], {launch:false,auto:true}, signal);
    const view = world.views.values().next().value;
    for (const method of ['yield','drag','glide']) measure(Hand.prototype,method);
    for (const method of ['capture','observe','assist']) measure(view,method);
    view.terminal = view.navigation = view.fill = undefined;
    if (pair) {
      const call = driver.call.bind(driver);
      driver.call = async (name,args,...rest) => {
        const result = await call(name,args,...rest);
        if (name==='get_window_state' && args.window_id===row.window_id && args.timeout_ms) {
          let state=result.structuredContent;
          if (interruptTree && state?.elements?.length) {
            interruptTree=false;
            state={...state,elements_complete:false,truncated:true,elements:state.elements.slice(0,2)};
            events.push({event:'tree interrupted'});
          }
          events.push({event:'tree',budget:args.timeout_ms,complete:state?.elements_complete,
            truncated:state?.truncated,count:state?.elements?.length,error:!!result.isError});
          return {...result,structuredContent:state};
        }
        return result;
      };
    }
    const native = view.native.bind(view);
    let withheld = false, firstReads = 0, secondReads = 0;
    view.native = async (frame,signal,...args) => {
      const data = await native(frame,signal,...args);
      events.push({event:'original',controls:!!frame.controls,frameWidth:frame.width,controlWidth:frame.controls?.width,
        originalWidth:data ? nativeImage.createFromBuffer(Buffer.from(data,'base64')).getSize().width : 0});
      const prolonged = !resumed && ((agentReview && secondReads>=2) ||
        (nextRegion && actions.some(a=>a.step.effect==='fill')));
      if (data && (prolonged || (!withheld && (delayed || (mode==='--fill-pair' && secondReads===2))))) {
        withheld = true;
        events.push({event:'original withheld'});
        return;
      }
      return data;
    };
    const observe = view.observe.bind(view);
    view.observe = async (...args) => {
      const frame = await observe(...args);
      assert.ok((await paints()).some(owns));
      const filled = pair && actions.filter(a=>a.step.effect==='fill').length;
      if (nextRegion && filled===1 && ++firstReads===3) {
        frame.controls=undefined;
        events.push({event:'controls withheld'});
      }
      if (filled===2) {
        secondReads++;
        if (mode==='--fill-uia' && secondReads===2) {
          frame.controls=undefined;
          events.push({event:'controls withheld'});
        }
      }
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
  const evidence = {mode,model:model.model,pid:row.pid,hwnd:row.window_id,physical:captureRect(row.window_id),canvas,shots,actions,events,timings,result};
  await writeFile(join(dir,'summary.json'),JSON.stringify(evidence,null,2));
  console.log(result.kind,result.reason ?? result.answer,result.metrics.requests,'requests');
  console.log('ms',JSON.stringify(timings));
  const final = shots.findLast(f=>f.window===row.window_id);
  assert.ok((pinhole || pair ? shots[0].ink>100 : shots[0].ink < 16) && final && final.file !== '0.png');
  if (pair) {
    assert.deepEqual(shots[0].black,[false,false]);
    assert.deepEqual(final.black,[true,true]);
    assert.equal(final.outside,0);
    assert.equal(actions.filter(a=>a.step.effect==='fill').length,2);
    if (slowTree) {
      const i=events.findIndex(e=>e.event==='tree interrupted');
      assert.ok(i>=0);
      const reads=events.slice(i+1).filter(e=>e.event==='tree');
      assert.equal(reads[0].complete,false);
      assert.ok(reads[1].budget>reads[0].budget && reads[1].complete);
    } else assert.ok(events.some(e=>e.event===(mode==='--fill-uia'?'controls withheld':'original withheld')));
    assert.equal(result.kind,'done',result.reason);
    assert.equal(result.metrics.verifiedFills,2);
    assert.equal(result.metrics.unconfirmedFills,0);
    if (agentReview || nextRegion) {
      assert.ok(resumed);
      assert.ok(events.some(e=>e.kind==='fill' && e.phase==='after' && e.result==='unavailable'));
      assert.ok(events.some(e=>e.kind==='fill' && e.phase==='recheck' && e.result==='verified'));
    }
    const results=events.filter(e=>e.kind==='fill' && (e.phase==='after' || e.phase==='recheck') && e.result==='verified');
    assert.deepEqual(results.map(e=>e.outside),[0,0]);
  } else if (filling) {
    assert.equal(final.outside,0);
    assert.ok(events.some(e=>e.event==='verification' && e.kind==='fill' && e.phase==='before'));
    if (mode==='--gap' || pinhole) {
      assert.equal(result.kind,'blocked');
      assert.equal(result.metrics.refusedFills,1);
      assert.ok(events.some(e=>e.kind==='fill' && e.phase==='before' && e.result==='open'));
      assert.equal(actions.length,pinhole ? 2 : 3);
      assert.equal(final.colored,0);
    } else {
      assert.equal(result.kind,'done',result.reason);
      assert.equal(result.metrics.verifiedFills,1);
      assert.equal(actions.length,6);
      assert.ok(final.colored>canvas.width*canvas.height*0.1,'Missing interior fill');
    }
  } else if (mode === '--miss') {
    assert.equal(result.kind,'blocked');
    assert.equal(actions.length,1);
    assert.equal(result.metrics.dispatched,1);
    assert.ok(events.some(e=>e.kind==='drag' && e.event==='verification' && e.effect==='unchanged'));
    assert.ok(final.ink < 16);
  } else {
    assert.equal(shots.at(-1).window,row.window_id);
    assert.equal(result.kind,'done',result.reason);
    assert.ok(final.ink > 250,'The picture is still blank');
    if (!live) {
      assert.equal(result.metrics.dragsWithLocalChange,3);
      assert.equal(result.metrics.unconfirmedDrags,Number(mode==='--recover'));
      assert.equal(actions.length,mode==='--recover'?4:3);
      if (delayed) assert.ok(events.some(e=>e.event==='original withheld'),'Needs a window larger than the preview');
      const changes = shots.filter((s,i) => i && s.ink > shots[i-1].ink + 20);
      assert.equal(changes.length,3,'Expected three distinct marks');
    }
  }
}

async function main() {
  assert.ok(pair || ['--live','--strokes','--miss','--recover','--fill','--gap','--pinhole','--readback'].includes(mode));
  assert.equal(processElevation(process.pid),false);
  assert.ok(desktopReachable() && device.idle()>1200, 'Desktop busy');
  const existing=await paints();
  if (!pair) assert.equal(existing.length,0,'Existing Paint window, skipping');
  const root = resolve('e2e-report/window-reuse');
  await mkdir(root,{recursive:true});
  dir = await mkdtemp(join(root, mode.slice(2)+'-'));
  console.log(dir);
  const file = join(dir,tag+'.png');
  const bitmap=Buffer.alloc(820*520*4,255);
  if (pair) for (const [l,t,r,b] of regions) {
    const black=(x,y)=>bitmap.writeUInt32LE(0xff000000,(y*820+x)*4);
    for(let x=l;x<=r;x++){black(x,t);black(x,b);}
    for(let y=t;y<=b;y++){black(l,y);black(r,y);}
  }
  if (pinhole) {
    // One missing pixel in a one-pixel border. Keep the centrelines clear
    // so the independent blank-document locator still measures the canvas.
    const black=(x,y)=>bitmap.writeUInt32LE(0xff000000,(y*820+x)*4);
    for (let x=60;x<=330;x++) { if (x!==191) black(x,50); black(x,215); }
    for (let y=50;y<=215;y++) { black(60,y); black(330,y); }
  }
  await writeFile(file,nativeImage.createFromBitmap(bitmap,{width:820,height:520}).toPNG());
  const child = spawn('mspaint.exe',[file],{stdio:'ignore'});
  child.on('error', e => console.error(e.message));
  for (let i=0; i<50 && !row; i++) {
    await delay(200);
    row = (await paints()).find(w=>w.title.includes(tag) &&
      !existing.some(old=>old.pid===w.pid || old.window_id===w.window_id));
  }
  assert.ok(row && belongsTo(row.window_id,row.pid) && !processElevation(row.pid));
  await delay(800);
  driver.windows = async (...args) => (await list(...args)).filter(owns);
  if (live) await run(await desktopModel(loadPreferences(),'No configured model'));
  else await withRouter((res,n,request) => {
    if (pair) {
      if (n===1) return stream(res,[tools[0]]);
      if (n===2 && slowTree) interruptTree=true;
      if (n===3 && nextRegion && /already sent once.*original pixels/i.test(told(request))) {
        resumed=true;
        events.push({event:'agent resumed'});
      }
      if (n===2 || n===3) return stream(res,[fills()[n-2]]);
      if (n===4 && agentReview && /already sent once.*original pixels/i.test(told(request))) {
        resumed=true;
        events.push({event:'agent resumed'});
        return stream(res,[{wait:0}]);
      }
      return stream(res,[{done:'Filled both',proof:'Both interiors are black.'}]);
    }
    if (filling) {
      if (pinhole) n++;
      if (n===1) return stream(res,mode==='--gap' ? [{drag:strokes[0].drag.slice(0,-1),effect:'stroke'}] :
        strokes.map(s=>({...s,effect:'stroke'})));
      if (n===2) return stream(res,tools); // The second tool must wait for the next observation.
      if (n===3) return stream(res,[tools[1]]);
      if (n===4) return stream(res,[{click:seed,effect:'fill',within:box}]);
      return stream(res,[{done:'fixture claim',proof:'fixture claim'}]);
    }
    if (n===1 && mode!=='--strokes' && !delayed) {
      const {x,y,width} = canvas;
      assert.ok(y>130);
      const miss = {drag:[[x+25,y-28],[x+width-25,y-28],[x+width-40,y-12]]};
      return stream(res,[miss,...strokes]);
    }
    if (n===1 || (mode==='--recover' && n===2 && /No visible change along/.test(told(request)))) return stream(res,strokes);
    return stream(res,[{done:'fixture claim',proof:'fixture claim'}]);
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
