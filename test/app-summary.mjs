// Aggregate complete blocks, never drop failures from the denominator.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const [tag,ego,faults]=process.argv.slice(2);
const root='e2e-report/adaptive';
const files=await readdir(root);
const read=async file=>JSON.parse(await readFile(join(root,file),'utf8'));
const load=async side=>{
  const names=files.filter(f=>f.startsWith(tag+'-'+side+'-') && f.endsWith('.json'));
  assert.ok(names.length,'No '+side+' runs');
  return (await Promise.all(names.sort().map(read))).flat();
};
const latency = list=>{
  const a=list.filter(Number.isFinite).sort((a,b)=>a-b);
  if(!a.length)return;
  const n=a.length;
  return {p50:(a[Math.floor((n-1)/2)]+a[Math.floor(n/2)])/2,p95:a[Math.ceil(n*.95)-1]};
};
const total=(rows,field)=>rows.reduce((sum,r)=>sum+Number(r[field]??0),0);
function summary(rows) {
  const done=rows.filter(r=>r.ok);
  return {n:rows.length,ok:done.length,blocked:rows.filter(r=>r.status==='blocked').length,
    unconfirmed:rows.filter(r=>r.dispatched && !r.ok).length,repeated:rows.filter(r=>r.dispatched>1).length,
    foregroundLoans:total(rows,'foregroundLoans'),modelCalls:total(rows,'modelCalls'),memoryHits:total(rows,'memoryHits'),
    firstAction:latency(done.map(r=>r.firstActionMs)),firstReceipt:latency(done.map(r=>r.firstReceiptMs)),
    completed:latency(done.map(r=>r.elapsedMs)),all:latency(rows.map(r=>r.elapsedMs))};
}
function compare(a,b) {
  const kinds=[...new Set([...a,...b].map(r=>r.kind))];
  const out={};
  for(const kind of [...kinds,'all']){
    const group=rows=>summary(kind==='all'?rows:rows.filter(r=>r.kind===kind));
    const before=group(a),after=group(b);
    assert.equal(before.n,after.n);
    const improvement=before.completed && after.completed ? +(100*(1-after.completed.p50/before.completed.p50)).toFixed(1):undefined;
    out[kind]={before,after,improvement};
    console.log(kind,before.ok+'/'+before.n,after.ok+'/'+after.n,
      'p50',before.completed?.p50,after.completed?.p50,'p95',before.completed?.p95,after.completed?.p95,
      'first',before.firstAction?.p50,after.firstAction?.p50,'receipt',before.firstReceipt?.p50,after.firstReceipt?.p50,
      'calls',before.modelCalls,after.modelCalls,'%',improvement);
  }
  return out;
}
const old=await load('old'), current=await load('new');
assert.ok(old.every(r=>r.lag===current[0].lag)&&current.every(r=>r.lag===old[0].lag));
const result={tag,lag:old[0].lag,native:compare(old,current)};
if(ego){
  const rows=await read(ego+'.json');
  result.ego=compare(rows.filter(r=>r.mode==='planner'),rows.filter(r=>r.mode==='local'));
}
if(faults){
  result.faults={};
  for(const side of ['old','new']){
    const rows=await read(faults+'-'+side+'.json');
    const data={n:rows.length,guarded:total(rows,'guarded'),falseSuccess:total(rows,'falseSuccess'),
      unsafeChange:total(rows,'unsafeChange'),submission:rows.filter(r=>r.events.includes('submitted')).length};
    result.faults[side]=data;
    console.log('fault',side,data);
  }
}
await writeFile(join(root,tag+'-summary.json'),JSON.stringify(result,null,2));
