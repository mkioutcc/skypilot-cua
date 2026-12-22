// Windows-only live acceptance workload. Never attach to an existing terminal.
// The only local command permitted is cmd's built-in 'ver' in a disposable console.
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { Driver, LiveWindow } from '../dist/cua.js';
import { Session } from '../dist/session.js';
import { withMcp } from './client.mjs';
import { stream, told, withRouter } from './router.mjs';

export async function withRemote(mode, work) {
  const folder = await mkdtemp(join(tmpdir(),'sky-rdp-'));
  const child = spawn(resolve('node_modules/electron/dist/electron.exe'), ['test/remote.mjs', mode, folder], {
    windowsHide: false, stdio: ['ignore','pipe','inherit','ipc'],
  });
  const reader = createInterface({ input: child.stdout });
  const next = async () => (await once(reader, 'line', { signal: AbortSignal.timeout(8000) }))[0];
  try {
    let ready;
    do { ready = await next(); } while (!ready.startsWith('ready '));
    assert.equal(Number(ready.split(' ')[1]), child.pid);
    const check = async () => { const result = next(); child.send('check'); return JSON.parse(await result); };
    await work({ pid: child.pid, window: Number(ready.split(' ')[2]), check });
  } finally {
    if (child.connected) child.send('stop');
    if (child.exitCode === null) await once(child, 'close', {signal:AbortSignal.timeout(3000)}).catch(() => child.kill());
    await rm(folder,{recursive:true,force:true,maxRetries:4});
  }
}

async function withConsole(driver, work) {
  const name = 'SkyPilot-Trial-' + crypto.randomUUID();
  const system = join(process.env.SystemRoot, 'System32');
  const proc = spawn(join(system,'conhost.exe'), [join(system,'cmd.exe'),'/d','/q','/k','title',name], {
    cwd: system, detached: true, windowsHide: false, stdio: 'pipe', env:{ ...process.env, PROMPT:'Trial$G$S' },
  });
  try {
    for (let i=0; i<24; i++) {
      await delay(150);
      const row = (await driver.windows(AbortSignal.timeout(3000))).find(w => w.title===name && w.app_name==='cmd.exe');
      if (row && proc.exitCode===null) {
        await work({ pid:row.pid, window:row.window_id });
        // Separate oracle: verify actual command output, not the simulated model reply.
        const proof = execFileSync(join(system,'WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile','-NonInteractive','-Command',String.raw`
          Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
          $w=[Windows.Automation.AutomationElement]::FromHandle([intptr][long]$env:TEST_WINDOW)
          $c=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Document)
          $d=$w.FindFirst([Windows.Automation.TreeScope]::Descendants,$c)
          $s=$d.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern).DocumentRange.GetText(-1)
          if ($s -match 'Microsoft Windows' -and $s -match '[0-9]+\.[0-9]+\.[0-9]+' -and [regex]::Matches($s,'Trial> ver').Count -eq 1) { 'verified' }
        `], {windowsHide:true, encoding:'utf8',env:{...process.env,TEST_WINDOW:String(row.window_id)}});
        assert.equal(proof.trim(),'verified');
        return;
      }
    }
    throw Error('No dedicated console found.');
  } finally { if (proc.exitCode===null) proc.kill(); }
}

export async function trial(mode, liveModel) {
  const d = new Driver();
  const native = mode === 'native';
  const query = native ? {terminal:'ver',prompt:'Trial>'} : {terminal:'uptime',prompt:'ops@demo:~$'};
  if (mode==='area') query.area=[0,0,900,390];
  if (mode==='syntax') query.terminal='rm x'; // Inert text in the offline guest only.
  const goal = native ? 'Check the terminal OS version with ver.' : mode==='direct' ? '在終端「ops@demo:~$」唯讀執行「uptime」並回報結果。' :
    mode==='observe' ? '只看畫面，不要執行命令。查看網頁 RDP 終端。' : '在已連線的網頁 RDP 終端唯讀執行 uptime，確認運作了幾天，只回答天數。';
  const driver = new AbortController();
  let result;
  const run = async ({pid, window, check}) => {
    const view = new LiveWindow({pid, window, driver:d, auto:mode!=='background', input:native?'native':'physical'});
    view.navigation = undefined;
    const command = view.terminal?.bind(view);
    if (command) view.terminal = (q,...args) => {
      assert.equal(q.terminal,query.terminal, 'only the fixture scenario is allowed');
      if (q.prompt) assert.equal(q.prompt,query.prompt);
      return command(q,...args);
    };
    if (liveModel) {
      // Test isolation: only the disposable, offline canvas receives input.
      const assist = view.assist.bind(view);
      view.assist = async (signal,step) => {
        if (step) assert.ok((step.kind==='type' && /^uptime\n?$/.test(step.text)) ||
          (step.kind==='key' && step.chord.key==='enter' && !step.chord.hold.length && !step.following) ||
          (step.kind==='click' && step.at[1]>50 && !step.hold.length));
        return assist(signal,step);
      };
    }
    const session = async model => {
      const task = new Session({ model: async()=>model, instructions:'', execute:true, maxTurns:5, timeoutMs:30000 }, goal);
      return task.run(driver.signal, async signal => {
        await view.connect(signal);
        return {kind:'window',views:new Map([['trial',view]]),open(){throw Error('No other windows')},close:()=>view.close()};
      });
    };
    if (mode === 'mcp' || mode === 'mcp-keys') {
      const home = await mkdtemp(join(tmpdir(),'sky-terminal-mcp-'));
      try {
        await withRouter((res,n) => stream(res,[n===1 ? mode==='mcp' ? query : {type:'uptime\n'} : {done:'42',proof:'42 days'}]), async env => {
          await withMcp([], { ...env,SKYPILOT_HOME:home }, async (_client,call) => {
            const reply = await call('desktop_run',{goal,apps:[{app:'electron',title:'Isolated RDP console '+pid}]});
            result = reply.structuredContent;
          });
        });
      } finally { await rm(home,{recursive:true,force:true}); }
    } else if (liveModel) {
      assert.ok(mode==='normal' || mode==='direct');
      result = await session(liveModel);
    } else await withRouter(async (res,n,request) => {
      // The offline guest only paints text. If OCR cannot confirm the echoed
      // draft, a new decision may submit it without typing the command again.
      if (mode==='syntax' && n===2 && told(request).includes('Enter was not pressed')) {
        const state=await check();
        if (state.draft===query.terminal && !state.commands.length) return stream(res,[{key:'enter'}]);
      }
      // After a missed check the model, not the shortcut, chooses what to do.
      const answer = mode==='observe' ? {done:'Connected to demo',proof:'Visible banner'} :
        mode==='invalid' && n===1 ? {...query,area:[0,0,1,1]} :
        n===1 || (n===2 && ['duplicate','invalid'].includes(mode)) ? query :
        ['lost','occupied','busy','background','switched'].includes(mode) ? {ask:'Check the current session'} : {done:'42',proof:'test evidence'};
      stream(res,[answer]);
    }, async env => {
      result = await session({ url:env.SKYPILOT_BASE_URL+'/responses', model:'fixture', apiKey:env.SKYPILOT_API_KEY });
    });
    const state = await check?.();
    console.log(mode, result.kind, result.metrics.terminalReadback, result.metrics.elapsedMs, result.metrics.requests, state?.commands.length);
    const count = mode==='duplicate' ? 2 : ['normal','busy','native','direct','area','invalid','syntax','mcp','mcp-keys'].includes(mode) ? 1 : 0;
    const done = mode==='observe' || (count>0 && mode!=='busy');
    assert.equal(result.kind, done?'done':'blocked', result.reason);
    if (!liveModel && !done) assert.equal(result.reason,'Check the current session');
    if (mode==='syntax' || mode==='mcp-keys') assert.equal(result.metrics.dispatched,1,JSON.stringify(state));
    else if (!liveModel) {
      assert.equal(result.metrics.terminalSubmissions,count,JSON.stringify(state));
      assert.equal(result.metrics.terminalReady,done?count:0);
      if (done && count) assert.equal(result.metrics.terminalReadback,native?'uia':'ocr');
    }
    if (state) {
      assert.deepEqual(state.commands,Array(count).fill(query.terminal));
      assert.equal(state.draft,mode==='lost'?'upime':mode==='occupied'?'pending':mode==='switched'?'uptime':'');
      if (mode!=='syntax' && mode!=='mcp-keys') assert.equal(state.running,mode==='busy');
    }
    if (liveModel) assert.match(result.answer,/42/);
  };
  try { if (native) await withConsole(d,run); else await withRemote(mode,run); }
  finally { await d.close(); }
  return {mode, ...result.metrics};
}

if (import.meta.main) {
  const modes = process.argv.length>2 ? process.argv.slice(2) : ['native','normal','area','direct','invalid','lost','occupied','duplicate','busy','background','observe','switched','syntax','mcp','mcp-keys'];
  const rows=[];
  await mkdir('e2e-report',{recursive:true});
  for (const mode of modes) {
    rows.push(await trial(mode));
    await writeFile('e2e-report/terminal.json',JSON.stringify(rows,null,2));
  }
}
