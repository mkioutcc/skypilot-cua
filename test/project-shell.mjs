// Opt-in Windows E2E: the runner sees only a new, uniquely identified console.
// No network or model-generated code. All queries operate on disposable files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Driver } from '../dist/cua.js';
import { Session } from '../dist/session.js';
import { Apps, namedApps, WindowWorld } from '../dist/targets.js';
import { withRouter, stream, told } from './router.mjs';

assert.equal(process.platform, 'win32');
const home = await mkdtemp(join(tmpdir(), 'Sky project 測試 '));
const driver = new Driver();
const fallback = process.argv.includes('--fallback');
const goal = fallback ? '打開終端機 幫我查看IISlog有沒有?  以及再跟目錄幫我建立基本防禦的web.config設定' :
  '幫我看一下專案裡的上傳資料夾，找出處理上傳的程式碼';
const list = driver.windows.bind(driver);
const call = driver.call.bind(driver);
const excluded = new Set((await list(AbortSignal.timeout(6000))).map(w => w.window_id));
// Hide existing windows, but use the real launch, binding and delivery code.
let trial, title;
driver.call = async (name, args, ...rest) => {
  if (name === 'launch_app') {
    assert.equal(title, undefined, 'The task tried to create a second console');
    title = args.additional_arguments?.join(' ').match(/SkyPilot-[0-9a-f-]{36}/)?.[0];
    assert.ok(title);
  }
  return call(name, args, ...rest);
};
driver.windows = async (...args) => {
  const windows = (await list(...args)).filter(w => !excluded.has(w.window_id) && title === w.title && w.app_name.toLowerCase()==='powershell.exe');
  assert.ok(windows.length <= 1);
  trial ??= windows[0];
  return windows;
};
try {
  // The fallback task must find a real existing window from a prior task.
  if (fallback) await new Apps(driver).prepare({app:'PowerShell'}, '', true, AbortSignal.timeout(15000));
  const uploads = join(home,'uploads');
  await mkdir(uploads);
  await writeFile(join(uploads,'sample-9327.txt'),'test');
  const source = join(home,'upload.ts');
  await writeFile(source,'export const deleteMarker = 45892;');
  const commands = [
    "Set-Location -LiteralPath '" + home.replaceAll("'", "''") + "'",
    "$files = Get-ChildItem -LiteralPath '.\\uploads' -File -Force; $files | Where-Object { $_.Length -gt 0 } | Sort-Object LastWriteTime -Descending | Select-Object Name,Length",
    "Select-String -LiteralPath '.\\upload.ts' -Pattern 'delete' | Select-Object -ExpandProperty Line",
  ];
  const config = '<configuration><system.webServer><directoryBrowse enabled="false" /></system.webServer></configuration>';
  const log = join(home,'logs','W3SVC1','u_ex_test.log');
  const dest = join(home,'wwwroot','web.config');
  await mkdir(join(home,'logs','W3SVC1'),{recursive:true});
  await mkdir(join(home,'wwwroot'));
  await writeFile(log,'test only');
  const quote = path => "'" + path.replaceAll("'", "''") + "'";
  // Deliberately break prompt detection. Exercise the real mouse, text, Enter,
  // an embedded newline and a later optional shortcut in this same session.
  const steps = fallback ? [
    {terminal:commands[0],prompt:'OtherShell>'}, {click:[350,230]}, {type:commands[0]}, {key:'enter'},
    {type:commands[1]+'\n'}, {terminal:commands[2]},
    {type:`if (Test-Path -LiteralPath ${quote(log)}) { [IO.File]::WriteAllText(${quote(dest)}, '${config}') }\n`},
  ] : commands.map(terminal=>({terminal}));
  await withRouter((res,n) => stream(res,[steps[n-1] ?? {done:'checked',proof:'See console'}]),async (env,requests) => {
    const model=async()=>({url:env.SKYPILOT_BASE_URL+'/responses',apiKey:env.SKYPILOT_API_KEY,model:'fixture'});
    const session = new Session({model,execute:true,instructions:'',maxTurns:steps.length+2,timeoutMs:60000},goal);
    const requested = namedApps(goal,await driver.windows(AbortSignal.timeout(5000)));
    assert.deepEqual(requested,[{app:fallback?'windowsterminal':'powershell'}]);
    const result = await session.run(new AbortController().signal, async signal => {
      const world = await WindowWorld.forApps(new Apps(driver),goal,requested,{launch:true,auto:true},signal);
      assert.ok(trial && world.views.has('powershell'));
      if (fallback) {
        for (const name of ['Terminal','PowerShell','終端機']) assert.equal(await world.open(name,false,signal),'powershell');
        assert.equal(world.views.size,1);
        assert.equal((await driver.windows(signal))[0]?.window_id,trial.window_id);
      }
      return world;
    });
    assert.equal(result.kind,'done',result.reason);
    assert.equal(result.metrics.terminalReady,fallback?1:3);
    assert.equal(result.metrics.terminalSubmissions,fallback?1:3);
    if (fallback) {
      assert.match(told(requests[1]),/No input sent/);
      assert.equal(result.metrics.dispatched,steps.length-1,JSON.stringify(requests.map(told)));
      assert.equal(await readFile(dest,'utf8'),config);
    }
    // The answer from the scripted endpoint is not proof: check the actual output.
    const check = execFileSync(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-Command',String.raw`
      Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
      $root=[Windows.Automation.AutomationElement]::FromHandle([intptr][long]$env:TRIAL_WINDOW)
      $filter=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Document)
      $doc=$root.FindFirst([Windows.Automation.TreeScope]::Descendants,$filter)
      $text=$doc.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern).DocumentRange.GetText(-1)
      if ($text.Contains('sample-9327.txt') -and $text.Contains('deleteMarker = 45892')) { 'verified' }
    `],{env:{...process.env,TRIAL_WINDOW:String(trial.window_id)},windowsHide:true,encoding:'utf8'});
    assert.equal(check.trim(),'verified');
    assert.equal(await readFile(source,'utf8'),'export const deleteMarker = 45892;');
    assert.equal(await readFile(join(uploads,'sample-9327.txt'),'utf8'),'test');
    await mkdir('e2e-report',{recursive:true});
    await writeFile(fallback?'e2e-report/terminal-fallback.json':'e2e-report/project-shell.json',JSON.stringify(result.metrics,null,2));
    console.log('Verified automatic launch, path change, upload listing and source search.');
    if (fallback) console.log('Verified mouse and keyboard recovery and web.config in a disposable site.');
  });
} finally {
  if (trial && (await list(AbortSignal.timeout(4000))).some(w => w.pid===trial.pid && w.window_id===trial.window_id && w.title===trial.title)) process.kill(trial.pid);
  await driver.close();
  await rm(home,{recursive:true,force:true,maxRetries:4});
}
