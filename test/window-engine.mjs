// Real WinForms input and real driver observations. The local Responses
// fixture decides what to do next from the feedback, never the engine.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withPanel } from './fixture.mjs';
import { stream, told, withRouter } from './router.mjs';
import { Driver } from '../dist/cua.js';
import { Session } from '../dist/session.js';
import { AgentError } from '../dist/contract.js';
import { Apps, WindowWorld } from '../dist/targets.js';
import { desktopReachable, device, processElevation, wake } from '../dist/win32.js';
import { minimize } from './screen.mjs';

assert.ok(desktopReachable() && device.idle() > 1200 && processElevation(process.pid) === false, 'Need an idle normal desktop');
const root = 'e2e-report/window-reuse';
await mkdir(root,{recursive:true});
const dir = await mkdtemp(join(root,'pads-'));
console.log(dir);
const driver = new Driver();
const list = driver.windows.bind(driver);
const call = driver.call.bind(driver);
const ids = new Set();
const rows = [], views = [], messages = [];
const signal = AbortSignal.timeout(80000);
const app = 'SkyPilotFixture';
const name = pad => 'Disposable pad ' + pad.pid;
driver.windows = async (...args) => (await list(...args)).filter(w => ids.has(w.pid) && w.title === name(w));
driver.call = (tool,...args) => {
  assert.notEqual(tool,'launch_app','An existing window should be selected');
  return call(tool,...args);
};
async function count(expected) {
  const windows = (await driver.windows(signal)).map(w=>({pid:w.pid,hwnd:w.window_id,minimized:w.minimized}));
  rows.push(windows);
  assert.equal(windows.length,expected);
}
try {
  await withPanel(async a => {
    ids.add(a.pid);
    const apps = new Apps(driver);
    const options = {goal:'',launch:true,fresh:false};
    const first = await apps.show(app,options,signal);
    assert.equal(first.pid,a.pid);
    await count(1);
    await withPanel(async b => {
      ids.add(b.pid);
      const second = await apps.show(app,{...options,title:name(b),existing:true,elevated:false},signal);
      assert.equal(second.pid,b.pid);
      await count(2);
      const minimized = minimize(b.pid);
      assert.ok(minimized());
      const world = await WindowWorld.forApps(apps,'',[{app}],{launch:true,auto:true,wake},signal);
      try {
        assert.equal(minimized(),false);
        const alias = await world.open(app,false,signal);
        assert.equal((await world.views.get(alias).observe(signal)).window,second.window_id);
        await assert.rejects(world.open(app,false,signal,{elevated:true}),/privileges/);
        await assert.rejects(world.open(app,false,signal,{title:'unknown'}),/No open window/);
        await assert.rejects(world.open(app,false,signal,{title:'Disposable pad'}),/Several windows/);
        const other = await world.open(app,false,signal,{title:name(a)});
        assert.notEqual(other,alias);
        await world.select(alias,signal);
        assert.equal(await world.open(app+'.exe',false,signal),alias);
        assert.equal(world.views.size,2);
        await count(2);
      } finally { await world.close(); }
    },'stroke');
    assert.equal((await apps.show(app,options,signal)).pid,a.pid);
    await count(1);
    const path = [[80,250],[160,155],[240,270],[320,155],[400,270],[480,155],[560,250]];
    let changedStrategy = false;
    await withRouter((res,n,request) => {
      const feedback = told(request);
      messages.push(feedback.split('[View:')[0]);
      if (changedStrategy) return stream(res,[{done:'Drawn',proof:'zigzag visible'}]);
      if (feedback.includes('Change strategy')) {
        changedStrategy = true;
        return stream(res,[{drag:path}]);
      }
      return stream(res,[n <= 6 ? {click:[90,69]} : {ask:'Loop not detected'}]);
    }, async env => {
      const model = async () => ({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
      const session = new Session({model,execute:true,instructions:'',maxTurns:10,timeoutMs:40000},'Draw a zigzag');
      const result = await session.run(signal,async inner => {
        const world = await WindowWorld.forApps(new Apps(driver),'',[{app,title:name(a)}],{launch:false,auto:true},inner);
        const surface = world.views.values().next().value;
        const observe = surface.observe.bind(surface);
        surface.observe = async (...args) => {
          const f = await observe(...args);
          assert.equal(f.window,first.window_id);
          const file = views.length+'.png';
          await writeFile(join(dir,file),Buffer.from(f.data,'base64'));
          views.push(file);
          return f;
        };
        return world;
      });
      const events = a.events.filter(e => ['down','up','toggle'].includes(e));
      console.log(result.kind,result.reason ?? '',events);
      await writeFile(join(dir,'session.json'),JSON.stringify({result,views,events,messages},null,2));
      assert.equal(result.kind,'done',result.reason);
      assert.deepEqual(events,['toggle','toggle','toggle','toggle','down','up']);
      assert.equal(result.metrics.dragsWithLocalChange,1);
      assert.equal(result.metrics.strategyChanges,1);
    });
    // Discard one real click receipt in transit. The app still received the
    // click, so both a fallback and the rest of the streamed batch are unsafe.
    const previous = a.events.length;
    await withRouter((res,n)=>stream(res,n===1?[{click:[90,69]},{click:[90,69]}]:[{ask:'Inspect'}]), async (env,requests)=>{
      const model = async () => ({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
      const session = new Session({model,execute:true,instructions:'',maxTurns:3,timeoutMs:15000},'Change options once');
      const result = await session.run(signal, async inner=>{
        const world = await WindowWorld.forApps(new Apps(driver),'',[{app,title:name(a)}],{launch:false,auto:true},inner);
        const surface = world.views.values().next().value;
        const invoke = surface.client.callTool.bind(surface.client);
        surface.client.callTool = async (request,...rest) => {
          const reply = await invoke(request,...rest);
          if(request.arguments?.actions)reply._meta['ai.cua/live'].missing_receipt = true;
          return reply;
        };
        return world;
      });
      const events = a.events.slice(previous);
      assert.equal(result.kind,'blocked');
      assert.equal(result.metrics.foregroundLoans,0);
      assert.equal(result.metrics.uncertainInputs,1);
      assert.match(told(requests[1]),/Delivery uncertain/);
      assert.deepEqual(events,['toggle']);
      const images=requests.map(r=>r.input.at(-1).content[1].image_url);
      assert.notEqual(images[0],images[1]);
      await writeFile(join(dir,'missing-receipt.json'),JSON.stringify({result,events},null,2));
      console.log('Receipt withheld after delivery',events);
    });
    const countBefore = a.events.length;
    await withRouter(res=>stream(res,[{drag:path}]),async env=>{
      const model = async () => ({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
      const session = new Session({model,execute:true,instructions:'',maxTurns:2,timeoutMs:10000},'Background zigzag');
      const result = await session.run(signal,inner=>WindowWorld.forApps(new Apps(driver),'',[{app,title:name(a)}],
        {launch:false,auto:false},inner));
      assert.equal(result.kind,'blocked');
      assert.equal(result.metrics.foregroundLoans,0);
      assert.equal(result.metrics.dispatched,0);
      assert.deepEqual(a.events.slice(countBefore),[]);
      await writeFile(join(dir,'background-only.json'),JSON.stringify({result,events:[]},null,2));
      console.log('Strict background: no split strokes, no activation');
    });
    // This other application draws lines but has no flood fill. A real click
    // and a stable image must not accidentally verify the requested edit.
    const start = a.events.length, trace = [];
    await withRouter((res,n)=>stream(res,n===1 ?
      [{drag:[[120,295],[250,295],[250,338],[120,338],[120,295]],effect:'stroke'}] : n===2 ?
      [{click:[180,316],effect:'fill',within:[108,283,262,350]},{click:[90,69]}] :
      n===3 ? [{wait:0}] : [{done:'Filled',proof:'Fixture claims the interior changed'}]),async (env,requests)=>{
      const model = async () => ({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
      const session = new Session({model,execute:true,instructions:'',maxTurns:5,timeoutMs:20000,
        trace:(event,detail)=>trace.push({event,...detail})},'Draw and fill a rectangle');
      const result = await session.run(signal,async inner=>{
        const world=await WindowWorld.forApps(new Apps(driver),'',[{app,title:name(a)}],{launch:false,auto:true},inner);
        const surface=world.views.values().next().value;
        const observe=surface.observe.bind(surface);
        let i=0;
        surface.observe=async (...args)=>{
          const frame=await observe(...args);
          assert.equal(frame.window,first.window_id);
          await writeFile(join(dir,`box-${i++}.png`),Buffer.from(frame.data,'base64'));
          return frame;
        };
        return world;
      });
      const events=a.events.slice(start).filter(e=>['down','up','toggle'].includes(e));
      await writeFile(join(dir,'unapplied-fill.json'),JSON.stringify({result,events,trace},null,2));
      assert.deepEqual(events,['down','up','down','up']);
      assert.equal(result.kind,'blocked');
      assert.equal(result.metrics.unconfirmedFills,1);
      assert.match(told(requests[2]),/already sent once.*unchanged/i);
      assert.ok(trace.some(e=>e.kind==='fill'&&e.phase==='recheck'&&e.result==='unchanged'));
      assert.ok(trace.some(e=>e.kind==='fill'&&e.phase==='after'&&e.result==='unchanged'));
      console.log('Unapplied fill rejected, no repeated click or tail',events);
    });
  },'stroke');
  await count(0);
  await writeFile(join(dir,'windows.json'),JSON.stringify(rows,null,2));
  console.log('Window counts',rows.map(r=>r.length));
  await withPanel(async pad=>{
    ids.add(pad.pid);
    const trace=[];
    await withRouter((res,n)=>stream(res,n===1 ?
      [{drag:[[60,240],[580,240]],effect:'stroke'},{drag:[[60,280],[580,280]],effect:'stroke'}] :
      [{ask:'Inspect the interrupted drawing'}]),async env=>{
      const model=async()=>({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
      const session=new Session({model,execute:true,instructions:'',maxTurns:4,timeoutMs:16000,
        trace:(event,detail)=>trace.push({event,...detail})},'Draw two horizontal lines');
      const result=await session.run(signal,inner=>WindowWorld.forApps(new Apps(driver),'',[{app,title:name(pad)}],
        {launch:false,auto:true},inner));
      const events=pad.events.filter(e=>['down','up','dialog active'].includes(e));
      await writeFile(join(dir,'focus-loss.json'),JSON.stringify({result,events,trace},null,2));
      assert.equal(result.kind,'blocked');
      assert.equal(events.filter(e=>e==='down').length,1);
      assert.ok(events.includes('dialog active'));
      assert.equal(result.metrics.unconfirmedDrags,1);
      const inputs=trace.filter(e=>e.event==='step');
      assert.equal(inputs.length,1);
      assert.equal(inputs[0].cause,'focus lost');
      assert.equal(inputs[0].delivery,'possibly partial');
      assert.equal(inputs[0].returned,false);
      assert.ok(!device.held?.(),'Button must be released after the interruption');
      console.log('Real focus loss stopped a partial drag and cancelled its tail',events);
    });
  },'strokeFocus');
  await withPanel(async panel=>{
    driver.windows = async (...args) => (await list(...args)).filter(w=>w.pid===panel.pid);
    driver.call = async (tool,...args) => {
      assert.notEqual(tool,'launch_app');
      const reply = await call(tool,...args);
      if(tool==='set_value')throw new AgentError('Simulated loss of the field receipt after delivery.');
      return reply;
    };
    const goal='Choose Overview and fill City with Hsinchu';
    await withRouter((res,n,request)=>{
      const step = n===1 ? {flow:[{select:'Overview'},{field:'City',text:'Hsinchu'}]} :
        n===2 && /Delivery uncertain/.test(told(request)) ? {key:'ctrl+shift+f8'} : {ask:'Inspect'};
      return stream(res,[step]);
    },async (env,requests)=>{
      const model = async () => ({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
      const job = new Session({model,execute:true,instructions:'',maxTurns:6,timeoutMs:16000},goal);
      const result = await job.run(signal,inner=>WindowWorld.forApps(new Apps(driver),goal,[{app}],{launch:false,auto:true},inner));
      const events = panel.events.slice(1).filter(e=>e!=='activated');
      console.log('Field receipt withheld after delivery',events);
      await writeFile(join(dir,'field-receipt.json'),JSON.stringify({events,result},null,2));
      assert.equal(result.kind,'blocked',result.reason);
      assert.equal(result.metrics.uncertainInputs,1);
      assert.deepEqual(events,['tab Overview','city Hsinchu','shortcut']);
      await writeFile(join(dir,'field-readback.png'),Buffer.from(requests[1].input.at(-1).content[1].image_url.split(',')[1],'base64'));
    });
  },'form');
} finally { await driver.close(); }
