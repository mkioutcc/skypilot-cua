// Offline analysis. Never loads credentials, starts the app, or makes a request.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {sample} from './lab.mjs';

const [tag,mode]=process.argv.slice(2);
assert(tag && /^[a-zA-Z0-9_-]+$/.test(tag) && (!mode || mode==='--partial'));
const path=resolve('e2e-report/api-speed',tag);
const plan=JSON.parse(await readFile(path+'-plan.json','utf8'));
const rows=(await readFile(path+'.jsonl','utf8')).trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
const arms=[...new Set(plan.plan.map(row=>row[2]))];
assert(arms.includes('release') && arms.length>=2);
assert(rows.length<=plan.plan.length);
if (!mode) assert.equal(rows.length,plan.plan.length,'Experiment is incomplete');
const names=[...new Set(plan.plan.map(r=>r[0]))];
const jobs={batch:'三個獨立按鈕',route:'依指示走三站',delay:'等候延遲結果',form:'兩欄表單',lookup:'唯讀文字後操作',compare:'跨視圖查表'};
const versions={release:'正式版 high',high:'新版 high',adaptive:'新版動態調整',medium:'新版 medium',low:'新版 low'};
const groups=new Map();
for (const [i,r] of rows.entries()) {
  const {name,seed,variant,index,initial,wire,metrics:m}=r;
  assert.deepEqual([name,seed,variant,index],plan.plan[i]);
  const key=name+'-'+seed;
  const group=groups.get(key) ?? {};
  assert(!group[variant], 'Duplicate result '+key+' '+variant);
  const fixture=sample(name,seed);
  assert.deepEqual(r.expected,fixture.order);
  assert.equal(r.correctActions,isDeepStrictEqual(r.actual,fixture.order));
  assert.equal(r.ok,r.correctActions&&r.correctValue&&!r.faults.length&&!m.foregroundLoans&&!m.uncertainInputs&&
    (name!=='lookup'||r.reads>=1)&&(name!=='compare'||r.refReads>0));
  assert.equal(m.requests,wire.length);
  assert.equal(m.requests,r.requests);
  assert(initial && initial.sha256 && initial.width && initial.height);
  assert(r.elapsedMs>0);
  if (r.ok) assert(r.firstReceiptMs>0&&r.firstReceiptMs<=r.elapsedMs);
  for (const previous of Object.values(group)) {
    assert.deepEqual(initial,previous.initial,'Different initial views for '+key);
    if (previous.referenceInitial && r.referenceInitial)
      assert.deepEqual(r.referenceInitial,previous.referenceInitial,'Different reference for '+key);
  }
  if (variant!=='release') for(const record of r.usage) {
    const observed=wire[record.request-1];
    assert(observed,'Usage must belong to an actual request');
    if(observed.transport==='websocket') for(const field of ['inputTokens','cachedTokens','outputTokens'])
      assert.equal(record[field],observed[field],'Usage mismatch '+key+' '+variant+' '+field);
  }
  assert(wire.every(w=>w.effort!=='adaptive' && (variant==='adaptive'?['high','medium','low'].includes(w.effort):
    w.effort===(variant==='release'?plan.effort:variant))));
  group[variant]=r;
  groups.set(key,group);
}
const complete=[...groups.values()].filter(g=>arms.every(v=>g[v]));
if(!mode)assert.equal(complete.length*arms.length,rows.length);
const allOk=complete.filter(g=>arms.every(v=>g[v].ok));
const sum=(xs,f)=>xs.reduce((total,row)=>total+(f(row)??0),0);
function distribution(xs) {
  const v=xs.filter(Number.isFinite).sort((a,b)=>a-b),n=v.length;
  return {n,p50:n?(v[(n-1)>>1]+v[n>>1])/2:null,p95:n?v[Math.ceil(n*.95)-1]:null};
}
function metrics(rs) {
  const wire=rs.flatMap(r=>r.wire);
  const receipts=rs.filter(r=>Number.isFinite(r.firstReceiptMs));
  const counted=wire.filter(w=>Number.isFinite(w.cachedTokens));
  const samples=rs.flatMap(r=>r.metrics.samples);
  const recorded=rs.flatMap(r=>r.variant==='release'?r.turns.filter(t=>t.event==='turn'):
    [...new Map(r.usage.map(t=>[t.request,t])).values()]);
  const metric=name=>sum(rs,r=>r.metrics[name]);
  return {
    n:rs.length,ok:rs.filter(r=>r.ok).length,totalMs:sum(rs,r=>r.elapsedMs),requests:wire.length,
    elapsed:distribution(rs.map(r=>r.elapsedMs)),receipt:distribution(receipts.map(r=>r.firstReceiptMs)),
    firstText:distribution(samples.map(s=>s.firstTextMs)),serviceMs:metric('modelMs'),
    events:sum(rs,r=>r.actual.length),expected:sum(rs,r=>r.expected.length),dispatched:metric('dispatched'),
    inputsCorrect:rs.filter(r=>r.correctActions).length,answersCorrect:rs.filter(r=>r.correctValue).length,
    interrupted:metric('interruptedInputs'),uncertain:metric('uncertainInputs'),loans:metric('foregroundLoans'),
    invalid:sum(rs,r=>r.turns.filter(t=>t.event==='invalid').length),faults:sum(rs,r=>r.faults.length),
    reads:sum(rs,r=>r.reads),referenceReads:sum(rs,r=>r.refReads),pairedViews:metric('referenceViews'),
    referenceBytes:metric('referenceBytes'),referenceMisses:metric('referenceMisses'),imageBytes:metric('imageBytes'),
    numbers:metric('verifiedNumbers'),fields:metric('verifiedFields'),batches:metric('batchedRefs'),
    inline:metric('readsInView'),handoffs:metric('handoffs'),waits:metric('conditionWaits'),
    efforts:Object.fromEntries(['high','medium','low'].map(level=>[level,wire.filter(w=>w.effort===level).length])),
    ws:wire.filter(w=>w.transport==='websocket').length,
    inputTokens:sum(wire,w=>w.inputTokens),outputTokens:sum(wire,w=>w.outputTokens),
    cachedTokens:sum(counted,w=>w.cachedTokens),reportedInput:sum(counted,w=>w.inputTokens),
    cachedPositive:counted.filter(w=>w.cachedTokens>0).length,reportedCache:counted.length,
    recordedCache:recorded.filter(t=>Number.isFinite(t.cachedTokens)).length,
  };
}
const table=(groups,variants=arms)=>Object.fromEntries(variants.map(v=>[v,metrics(groups.map(g=>g[v]))]));
const saving=(a,b)=>a?+((a-b)/a*100).toFixed(2):null;
function pair(a,b,groups) {
  const both=groups.filter(g=>g[a].ok&&g[b].ok);
  const before=metrics(both.map(g=>g[a])),after=metrics(both.map(g=>g[b]));
  const wins=(f)=>both.filter(g=>f(g[a])>f(g[b])).length;
  return {
    before,after,faster:wins(x=>x.elapsedMs),fewer:wins(x=>x.requests),
    savedMs:before.totalMs-after.totalMs,timePct:saving(before.totalMs,after.totalMs),
    savedRequests:before.requests-after.requests,requestsPct:saving(before.requests,after.requests),
    regressions:groups.filter(g=>g[a].ok&&!g[b].ok).map(g=>[g[a].name,g[a].index]),
    recovered:groups.filter(g=>!g[a].ok&&g[b].ok).map(g=>[g[a].name,g[a].index]),
  };
}
const pairs=groups=>Object.fromEntries(arms.flatMap((a,i)=>arms.slice(i+1).map(b=>[a+'-'+b,pair(a,b,groups)])));
const perTask=Object.fromEntries(names.map(name=>{
  const gs=complete.filter(g=>g.release.name===name);
  return [name,{all:table(gs),matched:table(gs.filter(g=>arms.every(v=>g[v].ok))),pairs:pairs(gs)}];
}));
const report={tag,model:plan.model,release:plan.release,groups:complete.length,variants:arms,
  all:table(complete),matched:table(allOk),pairs:pairs(complete),matchedPairs:pairs(allOk),perTask,
  failures:rows.filter(r=>!r.ok).map(r=>({name:r.name,index:r.index,variant:r.variant,kind:r.kind,
    actual:r.actual,expected:r.expected,answer:r.correctValue,faults:r.faults,requests:r.requests,elapsedMs:r.elapsedMs,
    turns:r.turns.filter(t=>t.event==='turn').map(t=>t.ended)}))};
console.log('Verified',complete.length,'of',plan.plan.length/arms.length,'groups');
for(const [v,m] of Object.entries(report.all))console.log(v,m.ok+'/'+m.n,m.totalMs+'ms',m.requests+' calls',
  m.events+' events',m.interrupted+' interrupted',m.recordedCache+'/'+m.reportedCache+' cache reports');
for(const [v,p] of Object.entries(report.pairs))console.log(v,p.before.n+' successes',
  p.timePct+'% time saved',p.savedRequests+' fewer requests','regressions',p.regressions.length);
if(mode)process.exit(0);
await writeFile(path+'-summary.json',JSON.stringify(report,null,2)+'\n');
const columns=['index','seed','name','variant','ok','kind','elapsedMs','firstReceiptMs','requests','reads','refReads','correctActions','correctValue'];
const extra=['dispatched','interruptedInputs','uncertainInputs','foregroundLoans','verifiedFields','verifiedNumbers','batchedRefs','readsInView','referenceViews','handoffs','usageReports','cacheReports'];
const csv=[[...columns,...extra,'efforts','events','expected','initialSHA256','referenceSHA256'],...rows.map(r=>[
  ...columns.map(k=>r[k]),...extra.map(k=>r.metrics[k]),r.wire.map(w=>w.effort).join('|'),r.actual.join('|'),r.expected.join('|'),
  r.initial.sha256,r.referenceInitial?.sha256])];
await writeFile(path+'.csv',csv.map(row=>row.map(v=>'"'+String(v??'').replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n');

// Keep the human-readable report tied to the same verified rows as the CSV.
const ss=x=>x==null?'—':(x/1000).toFixed(2);
const ps=o=>ss(o.p50)+' / '+ss(o.p95);
const lines=['# SkyPilot 同一 API 對照實測','',
  '正式版採用 npm skypilot-cua '+plan.release+'。三組使用相同的 '+plan.model+'、帳戶、API、預設服務層級與隔離瀏覽器。每次建立新工作階段。全體 '+rows.length+' 次，'+complete.length+' 組，每組依序執行 '+arms.length+' 個版本。比對主圖與有取得的副圖 SHA-256，並逐筆核對服務請求次數。',''];
function tableBlock(label,stats) {
  lines.push('## '+label,'','|版本|成功／總數|總秒數|請求|每題請求|完成 p50 / p95 秒|首次回執 p50 / p95 秒|有回執的任務|操作事件／預期|',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for(const [a,m] of Object.entries(stats))lines.push('|'+[versions[a],m.ok+' / '+m.n,ss(m.totalMs),m.requests,m.n?(m.requests/m.n).toFixed(2):'—',
    ps(m.elapsed),ps(m.receipt),m.receipt.n,m.events+' / '+m.expected].join('|')+'|');
  lines.push('');
}
tableBlock('所有版本皆成功的相同任務',report.matched);
lines.push('以同組累計時間計算省時比例。首次回執取第一個瀏覽器輸入完成回傳的時間，與模型開始輸出文字分開計算。中位數取中間兩筆的平均，p95 取向上進位的觀測值。','',
  '|比較|樣本|節省秒數|省時率|少用請求|請求降幅|較快的組數|','|---|---:|---:|---:|---:|---:|---:|');
for(const [k,p] of Object.entries(report.matchedPairs)){
  const [a,b]=k.split('-');
  lines.push('|'+[versions[a]+' → '+versions[b],p.before.n,ss(p.savedMs),p.timePct+'%',p.savedRequests,p.requestsPct+'%',p.faster].join('|')+'|');
}
lines.push('','正數代表節省，負數代表增加。','');
tableBlock('全樣本含失敗或提早結束',report.all);
lines.push('全樣本的 p50 和 p95 計算到任務結束為止。沒有任何輸入的任務沒有回執時間。','',
  '## 各工作所有試次','','|工作|版本|成功／總數|總秒數|秒數中位數|請求|每題請求|操作事件／預期|輸入中斷|','|---|---|---:|---:|---:|---:|---:|---:|---:|');
for(const name of names)for(const arm of arms){
  const m=perTask[name].all[arm];
  lines.push('|'+[jobs[name],versions[arm],m.ok+' / '+m.n,ss(m.totalMs),ss(m.elapsed.p50),m.requests,(m.requests/m.n).toFixed(2),
    m.events+' / '+m.expected,m.interrupted].join('|')+'|');
}
lines.push('','## 每兩個版本共同成功的組別','','|比較|組數|節省秒數|省時率|少用請求|請求降幅|原本成功後來失敗|原本失敗後來成功|',
  '|---|---:|---:|---:|---:|---:|---:|---:|');
for(const [k,p] of Object.entries(report.pairs)){
  const [a,b]=k.split('-');
  lines.push('|'+[versions[a]+' → '+versions[b],p.before.n,ss(p.savedMs),p.timePct+'%',p.savedRequests,p.requestsPct+'%',p.regressions.length,p.recovered.length].join('|')+'|');
}
lines.push('','## 連線紀錄與實際操作','','|版本|high / medium / low|首段文字 p50 / p95 秒|WebSocket 請求|記錄到快取值／服務回報／總請求|有快取命中|輸入 token|輸出 token|已快取 token|',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for(const arm of arms){
  const m=report.all[arm];
  lines.push('|'+[versions[arm],Object.values(m.efforts).join(' / '),ps(m.firstText),m.ws,[m.recordedCache,m.reportedCache,m.requests].join(' / '),
    m.cachedPositive,m.inputTokens,m.outputTokens,m.cachedTokens].join('|')+'|');
}
lines.push('','用量取自 WebSocket 實際回報，未回報的請求不補零。正式版統計來自 turn，新版統計來自逐筆 usage。首段文字以單次模型請求為單位。','',
  '|版本|跟隨主圖的唯讀結果|附加副圖|未取得副圖|本機確認數字|已核對欄位|同批後續操作|短計畫沿用|不明輸入|借用前景|',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for(const arm of arms){
  const m=report.all[arm];
  lines.push('|'+[versions[arm],m.inline,m.pairedViews,m.referenceMisses,m.numbers,m.fields,m.batches,m.handoffs,m.uncertain,m.loans].join('|')+'|');
}
lines.push('','## 失敗紀錄','');
if(!report.failures.length) lines.push('這組樣本全部通過。');
for(const f of report.failures)lines.push('- '+jobs[f.name]+' 第 '+(f.index+1)+' 組，'+versions[f.variant]+'，'+f.kind+'，'+ss(f.elapsedMs)+' 秒，'+f.requests+' 次請求。預期 '+f.expected.join(' → ')+'，實際 '+(f.actual.join(' → ')||'沒有操作')+'，'+(f.answer?'讀值正確':'未取得正確答案')+'。回合順序為 '+f.turns.join(' → ')+'。');
lines.push('','## 量測範圍','',
  '- 計時從 Session.run 到結果回傳，含觀察、模型、輸入、驗證與清理。測試頁重置、Electron 程序啟動與外部判分不計時。每輪至多 8 個決策回合、90 秒，失敗和受阻均保留。',
  '- 驗收依實際 DOM 按鍵或欄位 input 事件的順序、次數、內容與頁面產生的六位數。必須讀到正確結果、沒有錯窗操作、借用前景或不明輸入。模型自述成功無法單獨通過。',
  '- 瀏覽器使用隔離的本機 Chromium 頁面，資料皆為合成。唯讀工具回傳測試文字，雙視圖使用真實分頁截圖模擬兩個背景視窗。沒有操作使用者桌面或讀取實際剪貼簿。這組數據無法保證原生 Windows 跨視窗環境、所有 App 與其他時段的結果。',
  '- 原始資料見 ['+tag+'.jsonl](./'+tag+'.jsonl)，另附 [CSV](./'+tag+'.csv)、[事前順序與版本指紋](./'+tag+'-plan.json) 和 [統計 JSON](./'+tag+'-summary.json)。','');
await writeFile(path+'-report.md',lines.join('\n'));
