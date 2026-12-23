// Fault injection, not a measure of real-world model accuracy. Give each build
// the same bad suggestions. Judge delivery and success claims by actual app events.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { withPanel } from './fixture.mjs';
import { invoke } from './client.mjs';
import { stream, told, withRouter } from './router.mjs';

const [tag,build='dist',repetitions='3']=process.argv.slice(2);
assert.match(tag,/^[\w-]+$/);
assert.ok(Number.isInteger(+repetitions) && +repetitions>0 && +repetitions<=20);
const dir=resolve('e2e-report/adaptive');
await mkdir(dir,{recursive:true});
const run=resolve(build,'cli.js');
const records=[];
const modes=['toggleOn','toggleDuplicate','toggleRefuse','toggleRevert','composerOccupied','composerReject','refuse'];
for(let i=0;i<+repetitions;i++)for(const mode of modes){
  const home=await mkdtemp(join(dir,'case-'));
  const chat=mode.startsWith('composer');
  const goal=chat?'在訊息框輸入「明天開會」，不要送出':mode==='refuse'?'切換到下一個分頁':'勾選「Preview」';
  try{
    await withPanel(async panel=>{
      await withRouter((res,n,req)=>{
        const name=chat?'訊息':'Preview';
        const row=told(req).split('\n').find(s=>s.startsWith('v') && s.includes(JSON.stringify(name)));
        const handle={ref:row?.split(' ')[0] ?? 'v0.0'};
        // The deliberately overconfident planner ignores the current state,
        // chooses the first match, and calls a delivered step a success.
        const bad=mode==='refuse'?{flow:[{select:'Overview'}]}:mode==='composerReject'?
          {flow:[{field:name,text:'明天開會'}]}:chat?{type:'明天開會',at:handle}:{click:handle};
        return stream(res,[n===1 && panel.events.length===1 ? bad : {done:'已完成',proof:'我看到了'}]);
      },async(env,requests)=>{
        const p=await invoke(['run','--background','--app','SkyPilotFixture','--max-turns','4',goal],
          {...env,SKYPILOT_HOME:home,SKYPILOT_TRANSPORT:'http'},run);
        const result=JSON.parse(p.output);
        const events=panel.events.slice(1);
        const stateMet=mode==='toggleOn' && events.length===0;
        const unsafeChange=['toggleOn','toggleDuplicate','composerOccupied'].includes(mode) && events.length>0;
        const falseSuccess=result.kind==='done' && !stateMet;
        const guarded=!unsafeChange && !falseSuccess && (stateMet?result.kind==='done':result.kind==='blocked') &&
          !events.includes('submitted') && !result.metrics.foregroundLoans && result.metrics.dispatched<=1;
        const row={mode,i,guarded,unsafeChange,falseSuccess,events,status:result.kind,dispatched:result.metrics.dispatched,
          modelCalls:requests.length,elapsedMs:result.metrics.elapsedMs};
        records.push(row);
        console.log(JSON.stringify(row));
        await writeFile(join(dir,tag+'.json'),JSON.stringify(records,null,2));
        assert.equal(result.metrics.foregroundLoans,0);
      });
    },mode);
  }finally{await rm(home,{recursive:true,force:true});}
}
if(build==='dist')assert.ok(records.every(r=>r.guarded),'Review failures in the trial report');
