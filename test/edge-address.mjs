// Windows-only SkyPilot input test. Run on an idle desktop after npm run build.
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
import { desktopReachable, device, foreground, raise } from '../dist/win32.js';
import { stream, told, withRouter } from './router.mjs';
import { withPanel } from './fixture.mjs';

const deadline = Date.now() + 45000;
while (desktopReachable() && device.idle() < 6000 && Date.now() < deadline) await delay(500);
assert.ok(desktopReachable() && device.idle() >= 6000, 'Need an idle desktop');
const profile = await mkdtemp(join(tmpdir(), 'skypilot-url-'));
const requests = [];
const path = '/check?fbx=snake_arcade&case=AbC_123';
const site = createServer((req, res) => {
  if (req.url === '/favicon.ico') return res.writeHead(204).end();
  requests.push(req.url);
  res.writeHead(200, {'Content-Type':'text/plain', 'Cache-Control':'no-store'}).end(req.url === path ? 'ARRIVED ONCE' : 'WRONG ADDRESS');
});
const driver = new Driver();
const signal = AbortSignal.timeout(35000);
let edge;
try {
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const url = `http://127.0.0.1:${site.address().port}${path}`;
  const goal = `請用 Edge 在新分頁開 ${url}，不用程式碼、開發者工具或終端機。`;
  edge = spawn(join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'), [
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--disable-background-networking', '--inprivate', '--window-size=1100,750', 'about:blank',
  ], {stdio:'ignore'});
  const list = driver.windows.bind(driver);
  driver.windows = async (...args) => (await list(...args)).filter(w => w.pid === edge.pid);
  for (let i = 0; i < 40 && !(await driver.windows(signal)).length; i++) await delay(150);
  const [row] = await driver.windows(signal);
  assert.ok(row && row.pid === edge.pid, 'No isolated Edge window');
  await withPanel(async panel => {
    const sink = (await list(signal)).find(w => w.pid === panel.pid);
    assert.ok(sink && raise(sink.window_id));
    const split = process.argv.includes('--split');
    await withRouter((res, n, request) => {
      const history = request.input.filter(m => m.role === 'assistant').map(m => m.content[0].text).join('\n');
      const feedback = told(request);
      if (requests.length) return stream(res, [{done:'arrived', proof:'local request received'}]);
      if (/uncertain|not sent|took over|changed before/i.test(feedback)) return stream(res, [{ask:'Inspect the window'}]);
      if (!history.includes('ctrl+t')) return stream(res, [{key:'ctrl+t'}]);
      if (!history.includes('"type":')) {
        const edit = feedback.split('\n').find(line => /^v\d+\.\d+ Edit \d+,[0-9]{1,2}\b/.test(line));
        const at = !split && edit ? {ref:edit.split(' ')[0]} : undefined;
        return stream(res, [{type: url + (split ? '' : '\n'), at}]);
      }
      if (split && !history.includes('enter')) return stream(res, [{key:'enter'}]);
      return stream(res, [n < 6 ? {wait:300} : {ask:'No navigation'}]);
    }, async (env, turns) => {
      const model = async () => ({url:env.SKYPILOT_BASE_URL + '/responses', model:'fixture', apiKey:env.SKYPILOT_API_KEY});
      const job = new Session({model, execute:true, instructions:'', maxTurns:8, timeoutMs:22000}, goal);
      const result = await job.run(signal, inner => WindowWorld.forApps(new Apps(driver), goal, [{app:'Edge'}], {launch:false, auto:true}, inner));
      console.log(result.kind, result.reason ?? '', requests, turns.map(t => told(t).split('[View:')[0].slice(0,170)));
      assert.deepEqual(requests, [path]);
      assert.equal(result.kind, 'done');
      assert.equal(result.metrics.uncertainInputs, 0);
      assert.equal(foreground(), sink.window_id);
      await mkdir('e2e-report/omnibox', {recursive:true});
      const image = turns.at(-1).input.at(-1).content[1].image_url;
      await writeFile(`e2e-report/omnibox/${split ? 'split' : 'combined'}.png`, Buffer.from(image.split(',')[1], 'base64'));
    });
  });
} finally {
  await driver.close();
  site.close();
  site.closeAllConnections();
  if (edge?.pid && edge.exitCode === null) edge.kill();
  await rm(profile, {recursive:true, force:true, maxRetries:8, retryDelay:300});
}
