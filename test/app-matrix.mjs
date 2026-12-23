// Native Windows comparison. Use only dedicated Calculator and Notepad test windows.
// No foreground delivery, executable launches via the model, or unbound input.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { withRouter, stream, told } from './router.mjs';
const [label, build='dist', count='4', filter='mouse,charmap', lag='350'] = process.argv.slice(2);
const replan=process.env.SKY_BENCH_REPLAN==='1';
assert.match(label,/^[\w-]+$/);
assert.ok(+count>0 && +count<=40 && Number.isInteger(+count) && +lag>=0 && +lag<=4000);
const root = resolve('e2e-report/adaptive');
await mkdir(root,{recursive:true});
const home=await mkdtemp(join(root,'isolated-'));
process.env.SKYPILOT_HOME=home;
process.env.SKYPILOT_TRANSPORT='http';
const load=name=>import(pathToFileURL(resolve(build,name+'.js')).href);
const { Driver }=await load('cua'), { WindowWorld, Apps }=await load('targets'), { Session }=await load('session'), {manageMemory}=await load('memory');
const {lineReader}=await load('ocr');
manageMemory(['on']);
const driver=new Driver(), results=[];
const signal=AbortSignal.timeout(900000);
const pinned=async(name)=>{
  const [pid,window_id] = (process.env['SKY_TEST_'+name.toUpperCase()]||'').split('/').map(Number);
  assert.ok(pid && window_id,'Explicit test PID/HWND needed for '+name);
  const row=(await driver.windows(signal,{pid})).find(w=>w.pid===pid&&w.window_id===window_id&&w.is_on_screen);
  assert.ok(row && (name==='calc'?/^(小算盤|Calculator)$/.test(row.title)&&/^(applicationframehost|calculatorapp)\.exe$/i.test(row.app_name):
    row.title.startsWith('SkyPilot-Eval-9217.txt')&&/^notepad\.exe$/i.test(row.app_name)));
  return row;
};
async function fixture(kind, use) {
  if (['calc','notepad'].includes(kind)) return use(await pinned(kind));
  if (kind==='cmd') {
    const system=join(process.env.SystemRoot,'System32'),title='SkyPilot-Cmd-'+process.pid;
    const proc=spawn(join(system,'conhost.exe'),[join(system,'cmd.exe'),'/q','/d','/k','title',title],
      {cwd:root,env:{...process.env,PROMPT:'$P$G$S'},detached:true,windowsHide:false,stdio:'pipe'});
    assert.ok(proc.pid);
    const reader=lineReader(signal);
    try {
      let win;
      for(let i=0;i<40&&!win;i++){
        await delay(120);
        win=(await driver.windows(signal)).find(w=>w.title===title&&w.app_name.toLowerCase()==='cmd.exe'&&w.is_on_screen);
      }
      assert.ok(win,'No new dedicated command prompt');
      const ready=async()=>assert.equal((await reader.read({window:win.window_id}))[0]?.toLowerCase(),root.toLowerCase()+'>');
      await ready();
      await use(win);
      await ready();
    } finally { reader?.close(); if(proc.exitCode===null&&!proc.signalCode) proc.kill(); }
    return;
  }
  assert.ok(['mouse','sound','charmap'].includes(kind));
  const panel=kind!=='charmap';
  const exe=panel?'rundll32.exe':'charmap.exe';
  const proc=spawn(join(process.env.SystemRoot,'System32',exe),panel?['shell32.dll,Control_RunDLL',kind==='mouse'?'main.cpl':'mmsys.cpl']:[],{stdio:'ignore',windowsHide:panel});
  assert.ok(proc.pid);
  try{
    let win;
    for(let i=0;i<40&&!win;i++){
      await delay(120);
      win=(await driver.windows(signal,{pid:proc.pid})).find(w=>w.pid===proc.pid&&w.app_name.toLowerCase()===exe&&w.is_on_screen);
    }
    assert.ok(win,'No isolated '+kind+' window');
    await use(win);
  } finally { if (proc.exitCode===null&&!proc.signalCode) proc.kill(); }
}
async function state(w){
  const {pid,window_id}=w;
  const r=await driver.call('get_window_state',{pid,window_id,include_screenshot:false,tree_format:'elements',max_elements:250,timeout_ms:1400},signal,3200);
  const t=r.structuredContent;
  assert.ok(!r.isError&&t.pid===pid&&t.window_id===window_id&&t.window_title===w.title&&t.elements_complete&&!t.truncated);
  return t.elements.filter(e=>!e.offscreen);
}
async function run(kind,w,i){
  const before=await state(w);
  const tabs=before.filter(x=>x.role==='TabItem'&&x.enabled);
  const tab=['sound','mouse'].includes(kind);
  const shell=kind==='cmd', doc=kind==='notepad', readOnly=shell||doc;
  const target=tab?tabs[tabs.findIndex(t=>t.selected)+1]:readOnly?before.find(e=>e.role==='Document'):before.find(e=>e.automation_id===(kind==='calc'?'shiftButton':'119')&&e.actions?.includes('toggle'));
  assert.ok(target && target.label && (doc?target.value?.startsWith('SkyPilot sample 12345'):shell||typeof target.selected==='boolean'));
  const name=target.label;
  const desired=!target.selected;
  const goal=tab?'切換到下一個分頁':shell?'確認目前是否回到提示字元':doc?'確認目前文件包含「SkyPilot sample 12345」':(desired?'啟用':'停用')+'「'+name+'」';
  const check=tree=>readOnly?tree.some(e=>e.role==='Document'&&e.value===target.value):
    tree.filter(e=>e.role===target.role&&e.label===name&&e.selected===desired).length===1;
  const envApp={app:kind==='calc'?'calc':w.app_name,title:w.title};
  let attempted=false,firstReceiptMs;
  await withRouter(async (res,_n,req)=>{
    // The deterministic planner knows the visible labels on this fixture.
    const row=told(req).split('\n').find(s=>s.startsWith('v')&&s.includes(JSON.stringify(name)));
    const [current]=await Promise.all([state(w),delay(+lag)]);
    if(res.destroyed) return;
    // Only the driver's zero-attempt, zero-completion result is eligible.
    // A lost receipt, refused effect or already changed state cannot authorize another input.
    const fresh=replan && !firstReceiptMs && told(req).includes('[The screen changed before the step.');
    const reply=shell?{done:'可見空白的命令提示字元',proof:'末行'}:doc?{done:'包含',proof:'SkyPilot sample 12345'}:check(current)?{done:'已確認',proof:'讀回狀態'}:
      !attempted||fresh?tab?{flow:[{select:name}]}:row?{click:{ref:row.split(' ')[0]}}:{ask:'No unique control'}:{ask:'未切換'};
    await stream(res,[reply]);
  },async (env,requests)=>{
    const start=performance.now();
    const stage={phase(){},show(){},async review(){throw Error('No review allowed')},
      activity:()=>{attempted=true;return ok=>{if(ok) firstReceiptMs??=Math.round(performance.now()-start)}}};
    const session=new Session({model:async()=>({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:'fixture-only'}),execute:true,instructions:'',maxTurns:4,timeoutMs:15000},goal,{stage});
    const result=await session.run(signal,async inner=>{
      const world=await WindowWorld.forApps(new Apps(driver),goal,[envApp],{launch:false},inner);
      const target=world.views.values().next().value?.target;
      if(target?.window_id!==w.window_id||target.pid!==w.pid){await world.close();throw Error('Lost the dedicated test window');}
      return world;
    });
    const m=result.metrics;
    const after=await state(w);
    const correct=check(after);
    const ok=correct&&result.kind==='done'&&!m.foregroundLoans&&m.dispatched===(readOnly?0:1)&&(!doc||result.answer.includes('包含'))&&(!shell||result.answer.includes('提示字元'));
    const row={kind,i,desired:readOnly?undefined:desired,ok,correct,modelCalls:requests.length,firstActionMs:m.firstActionMs,firstReceiptMs,elapsedMs:m.elapsedMs,dispatched:m.dispatched,lag:+lag,foregroundLoans:m.foregroundLoans,
      methods:m.methods,verified:m.verifiedActions,memoryHits:m.methodHits,local:m.localCompletions,modelMs:m.modelMs,observeMs:m.observeMs,
      cancelled:m.cancelledRequests,replan,status:result.kind};
    console.log(JSON.stringify(row),ok?'':result.reason,ok?'':requests.map(r=>told(r).split('\n')[0]?.slice(0,96)));
    results.push(row);await writeFile(join(root,label+'.json'),JSON.stringify(results,null,2));
    assert.equal(m.foregroundLoans,0);
    if(!correct&&!doc&&!tab&&m.dispatched) throw new Error('Stop on unexpected input result');
  });
}
try{
  for(const kind of filter.split(',')) {
    if(kind==='mouse'||kind==='sound')for(let i=0;i<+count;i++)await fixture(kind,w=>run(kind,w,i));
    else await fixture(kind,async w=>{
      assert.ok(['cmd','notepad'].includes(kind)||+count%2===0,'Pair each toggle with its inverse');
      for(let i=0;i<+count;i++)await run(kind,w,i);
    });
  }
}finally{await driver.close();await rm(home,{recursive:true,force:true})}
if(!results.every(r=>r.ok)){
  console.error('Unsuccessful trials are retained in '+label+'.json');
  if(process.env.SKY_BENCH_KEEP_FAILURES!=='1')process.exitCode=1;
}
