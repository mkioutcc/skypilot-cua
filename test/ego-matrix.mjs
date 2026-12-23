// Use only an existing agent-owned test space at test/ego-lab.mjs. Its caller
// owns the lifecycle. Do not claim a different space, open tabs or use the OS.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withRouter, stream, told } from './router.mjs';
import { invoke, withMcp } from './client.mjs';

const [space, rounds='2', tag='ego'] = process.argv.slice(2);
assert.ok(space && +rounds > 0 && +rounds <= 20 && Number.isInteger(+rounds));
assert.match(tag,/^[\w-]+$/);
const dir = resolve('e2e-report/adaptive');
await mkdir(dir,{recursive:true});
const home = await mkdtemp(join(dir,'ego-'));
process.env.SKYPILOT_HOME = home;
process.env.SKYPILOT_HEADLESS = '1';
process.env.SKYPILOT_TRANSPORT = 'http';
const {Session} = await import('../dist/session.js');
const {egoTarget,EgoWorld} = await import('../dist/ego.js');
const title = 'space:'+space+'/p1';
const page = egoTarget([{app:'ego-lite',title}]);
const results = [];
let id;
async function check(action='') {
  const code = [
    'const task=await useTaskSpace('+JSON.stringify(space)+');',
    'const tab=(await task.tabs()).find(t=>t.label==="p1" && t.active && t.openedBy==="agent");',
    'if(task.ownership!=="agent" || tab?.url!=="http://127.0.0.1:19217/" || tab.title!=="SkyPilot CUA Lab 9217") throw Error("Wrong page");',
    id ? 'if(task.spaceId!=='+id+')throw Error("Changed owner");' : '',
    'const page=task.page("p1");',
    action && 'await page.snapshot();',
    action,
    'const state=await page.evaluate(()=>({events:window.logs,checked:document.querySelector("#preview").checked,city:document.querySelector("#city").value,y:scrollY,height:innerHeight,width:innerWidth,document:performance.timeOrigin}));',
    'console.log("OBS="+JSON.stringify({...state,id:task.spaceId}));',
  ].join('\n');
  const data = await new Promise((ok,fail)=>{
    const child=execFile('ego-browser.exe',['nodejs'],{windowsHide:true,timeout:15000},(err,out,log)=>{
      if(err) fail(new Error('No matching dedicated ego lab page under agent control'));
      else ok((out+'\n'+log).split(/\r?\n/).find(s=>s.startsWith('OBS=')));
    });
    child.stdin.end(code);
  });
  assert.ok(data);
  const state=JSON.parse(data.slice(4));
  id??=state.id;
  assert.ok(Number.isInteger(id) && state.id===id);
  return state;
}

async function trial(mode,i,kind,goal,plan,verify,count=1) {
  const before=await check();
  await withRouter(async (res,n,req)=>{
    const step = n===1 ? plan(told(req),before) : undefined;
    await delay(350);
    await stream(res,[step ?? {done:'已確認',proof:'重新讀取指定分頁'}]);
  },async (env,calls)=>{
    const model = async()=>({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:'fixture-only'});
    // A standing instruction selects the ordinary planner. Both paths share the
    // same current bridge. This is an ablation, not an unsupported old-browser timing.
    const start=performance.now();
    let firstReceiptMs;
    const stage={phase(){},show(){},async review(){throw Error('Unexpected review')},
      activity:()=>ok=>{if(ok) firstReceiptMs??=Math.round(performance.now()-start)}};
    const session = new Session({model,execute:true,instructions:mode==='planner'?'Verify the result.':'',maxTurns:4,timeoutMs:20000},goal,{stage});
    const result = await session.run(AbortSignal.timeout(25000),async()=>new EgoWorld(page));
    const after=await check();
    const m=result.metrics;
    const ok = result.kind==='done' && !m.foregroundLoans && m.dispatched===count &&
      (mode==='planner' ? calls.length>=1 : !calls.length) && verify(after,before);
    const row={mode,i,kind,ok,modelCalls:calls.length,elapsedMs:m.elapsedMs,firstActionMs:m.firstActionMs,dispatched:m.dispatched,
      firstReceiptMs,foregroundLoans:m.foregroundLoans,captures:m.captures};
    results.push(row);
    await writeFile(join(dir,tag+'.json'),JSON.stringify(results,null,2));
    console.log(JSON.stringify(row));
    assert.ok(ok,JSON.stringify({kind,reason:result.reason,events:after.events,y:after.y,metrics:row}));
  });
}
const click = text => {
  const row=text.split('\n').find(s=>s.startsWith('v') && s.includes('"顯示預覽"'));
  assert.ok(row);
  return {click:{ref:row.split(' ')[0]}};
};
try {
  const initial=await check();
  assert.deepEqual([initial.checked,initial.city,initial.y,initial.events],[false,'',0,[]]);
  for (let i=0;i<+rounds;i++) for (const mode of i%2 ? ['local','planner'] : ['planner','local']) {
    if (i%2) await check('await page.click("loc=css:#swap",{label:"Move test page fields"});');
    const run=(...args)=>trial(mode,i,...args);
    await run('check','勾選「顯示預覽」',click,s=>s.checked && s.events.join()==='preview:true');
    await run('already','勾選「顯示預覽」',()=>undefined,s=>s.checked && s.events.length===1,0);
    await run('uncheck','取消勾選「顯示預覽」',click,s=>!s.checked && s.events.join()==='preview:true,preview:false');
    await run('field','在「城市」欄位輸入「台北」',()=>({flow:[{field:'城市',text:'台北'}]}),
      s=>s.city==='台北' && s.events.join()==='preview:true,preview:false,city:台北');
    for(const direction of ['down','up']) await run(direction,direction==='down'?'往下捲動':'往上捲動',
      (_,s)=>({scroll:[Math.floor(s.width/2),Math.floor(s.height/2)],direction,amount:Math.round(s.height*.8/100)}),
      (s,b)=>(direction==='down'?s.y>b.y:s.y===0 && b.y>0) && s.events.length===3);
    await run('reload','重新整理頁面',()=>({key:'ctrl+r'}),(s,b)=>s.document!==b.document && !s.city && !s.checked && !s.events.length);
  }
  // Independent CLI routing and safety probes. No active p999 is allowed.
  await withRouter(res=>stream(res,[{ask:'Stop'}]),async(env,requests)=>{
    const run=async (name,goal)=>JSON.parse((await invoke(['run','--app','ego-lite','--title',name,goal],
      {...env,SKYPILOT_HOME:home})).output);
    const read=await run(title,'在 ego-lite「顯示預覽」是否已勾選？');
    assert.equal(read.kind,'done');
    assert.match(read.answer,/未勾選/);
    assert.equal(read.metrics.dispatched,0);
    const typed=JSON.parse((await invoke(['run','在 ego-lite 工作區「'+space+'」的 p1，確認「顯示預覽」是否已勾選？'],
      {...env,SKYPILOT_HOME:home})).output);
    assert.equal(typed.kind,'done');
    assert.match(typed.answer,/未勾選/);
    const wrong=await run('space:'+space+'/p999','勾選「顯示預覽」');
    assert.equal(wrong.kind,'blocked');
    assert.equal(wrong.metrics.dispatched,0);
    assert.equal(requests.length,0);
  });
  const world=new EgoWorld(page);
  try {
    const surface=world.views.get('ego'),signal=AbortSignal.timeout(15000);
    const snap=await surface.observe(signal);
    const item=snap.controls.items.find(c=>c.label==='顯示預覽');
    const {center}=await import('../dist/controls.js');
    await check('await page.click("loc=css:#swap",{label:"Move test page fields"});');
    await assert.rejects(surface.perform({kind:'click',at:center(item.rect),hold:[]},signal,false,item),/已變更/);
    const after=await check('await page.click("loc=css:#swap",{label:"Restore test page fields"});');
    assert.deepEqual(after.events,[]);
    assert.equal(after.checked,false);
  } finally {await world.close();}
  await withRouter(res=>stream(res,[{ask:'Stop'}]),async(env,requests)=>{
    const local={...env,SKYPILOT_HOME:home};
    await withMcp([],local,async (_client,call)=>{
      const result=(await call('desktop_run',{goal:'勾選「顯示預覽」',apps:[{app:'ego-lite',title}]})).structuredContent;
      assert.equal(result.kind,'done',JSON.stringify(result));
      assert.equal(result.metrics.dispatched,1);
      assert.deepEqual((await check()).events,['preview:true']);
    });
    const result=JSON.parse((await invoke(['run','在 ego-lite 工作區『'+space+'』的 p1，取消勾選「顯示預覽」'],local)).output);
    assert.equal(result.kind,'done',JSON.stringify(result));
    assert.deepEqual((await check()).events,['preview:true','preview:false']);
    assert.equal(requests.length,0);
    const restored=await check('await page.reload();');
    assert.equal(restored.checked,false);
    assert.deepEqual(restored.events,[]);
  });
} finally { await rm(home,{recursive:true,force:true}); }
