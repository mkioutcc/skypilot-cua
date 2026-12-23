// Cold-start Chrome with a disposable profile. All screenshots and actions stay local.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Driver } from '../dist/cua.js';
import { Session } from '../dist/session.js';
import { Apps, WindowWorld } from '../dist/targets.js';
import { desktopReachable, device } from '../dist/win32.js';
import { stream, told, withRouter } from './router.mjs';

const deadline = Date.now() + 30000;
while (desktopReachable() && device.idle() < 4000 && Date.now() < deadline) await delay(400);
assert.ok(desktopReachable() && device.idle() >= 4000, 'Need an idle desktop');
const profile = await mkdtemp(join(tmpdir(), 'skypilot-chrome-'));
const hits = [];
const path = '/check?fbx=snake_arcade&case=AbC_123';
const site = createServer((req, res) => {
  if (req.url === '/favicon.ico') return res.writeHead(204).end();
  hits.push(req.url);
  res.writeHead(200, {'Content-Type':'text/plain', 'Cache-Control':'no-store'}).end('Verified cold start');
});
const driver = new Driver();
const signal = AbortSignal.timeout(40000);
const list = driver.windows.bind(driver);
const call = driver.call.bind(driver);
let chrome;
driver.windows = async (...args) => chrome ? (await list(...args)).filter(w => w.pid === chrome.pid) : [];
driver.call = async (tool, ...args) => {
  if (tool !== 'launch_app') return call(tool, ...args);
  assert.equal(chrome, undefined, 'Do not launch another browser');
  chrome = spawn(join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'), [
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--window-size=1100,750',
  ], {stdio:'ignore'});
  return {structuredContent:{pid:chrome.pid}};
};
try {
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const url = `http://127.0.0.1:${site.address().port}${path}`;
  const goal = `在瀏覽器開一個新分頁，前往 ${url}，不要動其他分頁。`;
  let view, disconnected = false;
  const tabs = async () => {
    const t = (await driver.call('get_window_state', {pid:chrome.pid,window_id:view.options.window,tree_format:'elements',include_screenshot:false,max_elements:250,timeout_ms:900},signal)).structuredContent;
    const items = t.elements.filter(e=>e.role==='TabItem');
    assert.ok(t.elements_complete && !t.truncated);
    return items.length;
  };
  await withRouter((res, n, request) => {
    const history = request.input.filter(m=>m.role==='assistant').map(m=>m.content[0].text).join('\n');
    if (!history.includes('"open"')) return stream(res, [{open:'Chrome'}]);
    if (hits.length) return stream(res, [{done:'arrived',proof:'Verified cold start'}]);
    if (/uncertain|took over|changed before/i.test(told(request))) return stream(res,[{ask:'Interrupted'}]);
    if (!history.includes('ctrl+t')) {
      if (!view.freshTab) return stream(res, [{ask:'No verified startup tab'}]);
      return stream(res, [{key:'ctrl+t'}]);
    }
    if (!history.includes('"type":')) return stream(res, [{type:url+'\n'}]);
    return stream(res, [n < 7 ? {wait:300} : {ask:'No navigation'}]);
  }, async (env, turns) => {
    const model = async () => ({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
    const job = new Session({model,execute:true,instructions:'',maxTurns:9,timeoutMs:30000},goal);
    const result = await job.run(signal,async inner=>{
      const world = await WindowWorld.forApps(new Apps(driver),goal,[],{launch:true,auto:true},inner);
      const blank = {columns:1,rows:1,light:Uint8Array.of(0)};
      world.views.set('screen1',{observe:async()=>({width:8,height:8,grid:blank,data:'AA==',mimeType:'image/png',screen:{x:0,y:0,width:8,height:8}}),peek:async()=>blank});
      const open = world.open.bind(world);
      world.open = async (...args) => {
        const alias = await open(...args);
        view = world.views.get(alias);
        assert.equal(view.options.pid,chrome.pid);
        const assist = view.assist;
        view.assist = async (sg,step) => {
          const frame = await assist(sg,step);
          if (step?.kind==='type' && process.argv.includes('--disconnect')) {
            disconnected = true;
            await view.client.close();
          }
          return frame;
        };
        return alias;
      };
      return world;
    });
    console.log(result.kind, result.reason ?? '', hits, 'inputs',result.metrics.dispatched, 'loans',result.metrics.foregroundLoans,
      'UIA',view?.seen?.controls?.blankTab, 'launched',view?.options.launched, 'feedback',turns.map(t=>told(t).split('[View:')[0].slice(0,130)));
    assert.ok(turns.some(t=>told(t).includes('one empty new tab')), 'Expected a fresh tab observation');
    assert.equal(result.kind,'done');
    assert.deepEqual(hits,[path]);
    assert.equal(await tabs(),1,'A fresh launch should not add a second tab');
    assert.equal(result.metrics.dispatched,2,'Only open and type, no Ctrl+T');
    assert.equal(disconnected,process.argv.includes('--disconnect'));
    await mkdir('e2e-report/omnibox',{recursive:true});
    const image = turns.at(-1).input.at(-1).content[1].image_url;
    await writeFile('e2e-report/omnibox/chrome.png',Buffer.from(image.split(',')[1],'base64'));
  });
} finally {
  await driver.close();
  site.close();
  site.closeAllConnections();
  if (chrome?.pid && chrome.exitCode === null) chrome.kill();
  await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:300});
}
