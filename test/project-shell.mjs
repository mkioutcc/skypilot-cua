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
import { withRouter, stream } from './router.mjs';

assert.equal(process.platform, 'win32');
const home = await mkdtemp(join(tmpdir(), 'Sky project 測試 '));
const driver = new Driver();
const goal = '幫我看一下專案裡的上傳資料夾，找出處理上傳的程式碼';
const title = /^SkyPilot-[0-9a-f-]{36}$/;
const list = driver.windows.bind(driver);
const excluded = new Set((await list(AbortSignal.timeout(6000))).map(w => w.window_id));
// Hide existing windows, but use the real launch, binding and delivery code.
let trial;
driver.windows = async (...args) => {
  const windows = (await list(...args)).filter(w => !excluded.has(w.window_id) && title.test(w.title) && w.app_name.toLowerCase()==='powershell.exe');
  assert.ok(windows.length <= 1);
  trial ??= windows[0];
  return windows;
};
try {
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
  await withRouter((res,n) => stream(res,[commands[n-1] ? { terminal:commands[n-1] } : {done:'checked',proof:'See console'}]),async env => {
    const model=async()=>({url:env.SKYPILOT_BASE_URL+'/responses',apiKey:env.SKYPILOT_API_KEY,model:'fixture'});
    const session = new Session({model,execute:true,instructions:'',maxTurns:6,timeoutMs:60000},goal);
    const requested = namedApps(goal,[]);
    assert.deepEqual(requested,[{app:'powershell'}]);
    const result = await session.run(new AbortController().signal, signal =>
      WindowWorld.forApps(new Apps(driver),goal,requested,{launch:true,auto:true},signal));
    assert.equal(result.kind,'done',result.reason);
    assert.equal(result.metrics.terminalReady,3);
    assert.equal(result.metrics.terminalSubmissions,3);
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
    await writeFile('e2e-report/project-shell.json',JSON.stringify(result.metrics,null,2));
    console.log('Verified automatic launch, path change, upload listing and source search.');
  });
} finally {
  if (trial && (await list(AbortSignal.timeout(4000))).some(w => w.pid===trial.pid && w.window_id===trial.window_id && w.title===trial.title)) process.kill(trial.pid);
  await driver.close();
  await rm(home,{recursive:true,force:true,maxRetries:4});
}
