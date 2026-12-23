// Windows-only: two local tabs and a real Cua connection. --live uses the configured model.
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp,rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Driver } from '../dist/cua.js';
import { withMcp } from './client.mjs';
import { withRouter,stream } from './router.mjs';
import { desktopReachable,device } from '../dist/win32.js';

const until = Date.now()+30000;
while (desktopReachable() && device.idle()<3000 && Date.now()<until) await delay(500);
assert.ok(desktopReachable() && device.idle()>=3000,'Need an idle desktop');
const profile = await mkdtemp(join(tmpdir(),'skypilot-existing-'));
const hits = [];
const codes = new Map();
const site = createServer((req,res)=>{
  if(req.url==='/favicon.ico') return res.writeHead(204).end();
  hits.push(req.url);
  const code = String(randomInt(100000,1000000));
  codes.set(req.url,code);
  res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store'}).end('Existing page '+req.url+'   Catalog number: '+code);
});
const inspector = new Driver();
let chrome;
try {
  site.listen(0,'127.0.0.1');
  await once(site,'listening');
  const origin = `http://127.0.0.1:${site.address().port}`;
  const urls = ['/tools?case=X','/tools-old'].map(path=>origin+path);
  chrome = spawn(join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'), [
    '--user-data-dir='+profile,'--no-first-run','--no-default-browser-check','--disable-sync','--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--window-size=1100,750',...urls,
  ],{stdio:'ignore'});
  for(let i=0;i<70 && hits.length<2;i++) await delay(150);
  assert.deepEqual(hits.toSorted(),['/tools-old','/tools?case=X']);
  const read = async (name, args) => {
    const result = await inspector.call(name, args, AbortSignal.timeout(4000));
    assert.ok(!result.isError);
    return result.structuredContent;
  };
  const rows = async () => (await read('list_windows',{pid:chrome.pid})).windows.filter(w=>w.pid===chrome.pid && w.title.includes('127.0.0.1'));
  const [w] = await rows();
  assert.ok(w && w.pid===chrome.pid,'Missing isolated browser');
  const target = {pid:w.pid,window_id:w.window_id};
  const active = async () => {
    const state = await read('get_window_state',{...target,include_screenshot:false,tree_format:'elements',query:'RootWebArea|TabItem'});
    assert.equal(state.pid,chrome.pid);
    assert.equal(state.window_id,w.window_id);
    assert.equal(state.elements.filter(e=>e.role==='TabItem').length,2);
    return state.elements.find(e=>e.automation_id==='RootWebArea')?.value;
  };
  let first = await active();
  for (let i=0; !first && i<3; i++) { await delay(250); first=await active(); }
  assert.ok(urls.includes(first));
  const other = urls.find(u=>u!==first);
  const hint = {app:'Chrome',title:'127.0.0.1:'+site.address().port};
  // The outer caller supplies only an outcome. The streaming model chooses
  // the tools and switches both ways, even after it found the starting page.
  if (process.argv.includes('--live')) {
    const installed = process.argv.includes('--installed');
    const native = process.argv.includes('--native');
    const settings = installed ? {} : {SKYPILOT_HEADLESS:'1', SKYPILOT_CHANNEL:'live-'+process.pid};
    await withMcp(['--timeout','120','--max-turns','12'],settings,async (_,call)=>{
      const goal = '在 Chrome 這個測試視窗中，我已開啟 '+other+'，請找出該頁的 Catalog number，只回報六位數字。只操作這個測試視窗，不要開新分頁或重新載入。';
      const scope = native ? '測試視窗 PID '+target.pid+'，window_id '+target.window_id+'。使用 Cua 的視窗無障礙資訊核對文件，僅限這個視窗，不列出其他視窗。' : '';
      let result = (await call('desktop_run',{goal:scope+goal, apps:native && !installed ? undefined : [hint]})).structuredContent;
      for (let i=0; i<8 && result.kind==='running'; i++) {
        const update = (await call('desktop_status',{wait:true})).structuredContent;
        result = update.last ?? update;
      }
      const {turns,cuaCalls,dispatched,captures} = result.metrics ?? {};
      console.log(result.kind,{turns,cuaCalls,dispatched,captures},result.reason?.slice(0,160));
      assert.equal(result.kind,'done');
      assert.ok(result.answer.includes(codes.get(other.slice(origin.length))),'Wrong catalog number');
      if (native) assert.ok(cuaCalls>0,'Expected the model to request a native observation');
      assert.equal(await active(),other);
      assert.equal(hits.length,2);
      console.log('Live model verified the randomized number from the other tab.');
    });
  } else await withRouter((res,n)=>{
    const actions = [
      {locate:other, ...hint},
      {cua:'get_window_state',args:{...target,include_screenshot:true,tree_format:'elements',query:'RootWebArea'}},
      {locate:first, ...hint},
      {locate:origin+'/not-present', ...hint},
      {cua:'get_window_state',args:{...target,include_screenshot:false,tree_format:'elements',query:'RootWebArea'}},
      {done:'Observed both pages',proof:'The two original document addresses were visible.'},
    ];
    return stream(res,[actions[n-1] ?? {ask:'Unexpected extra turn'}]);
  },async (env,requests)=>{
    await withMcp([],env,async (_,call)=>{
      const result = (await call('desktop_run',{goal:'Find '+other+' in the existing browser, inspect it, then return to '+first, apps:[hint]})).structuredContent;
      console.log(result.kind,result.reason ?? '',hits);
      assert.equal(result.kind,'done');
      assert.equal(result.metrics.foregroundLoans,0);
      assert.equal(result.metrics.cuaCalls,2);
      const observed = i => requests[i].input.at(-1).content[0].text;
      assert.ok(observed(1).includes('"verified":true') && observed(1).includes(other));
      assert.ok(requests[2].input.at(-1).content.some(c=>c.type==='input_image'));
      assert.ok(observed(3).includes('"url":"'+first+'"'));
      assert.ok(observed(4).includes('"verified":false'));
      assert.equal(await active(),first);
      assert.equal((await rows()).length,1);
      assert.equal(hits.length,2,'Never reload or navigate during lookup');
      console.log('Two original tabs, exact selection, image readback, return, no extra requests.');
    });
  });
} finally {
  await inspector.close();
  site.close(); site.closeAllConnections();
  if(chrome?.pid && chrome.exitCode===null) chrome.kill();
  await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:300});
}
