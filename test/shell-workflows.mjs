// Opt-in Windows acceptance. A new shell, no profile, a throwaway directory
// and an independent file oracle. --live requires Electron and a configured model.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Driver } from '../dist/cua.js';
import { Apps, WindowWorld } from '../dist/targets.js';
import { Session } from '../dist/session.js';
import { desktopReachable, device, processElevation } from '../dist/win32.js';
import { stream, withRouter } from './router.mjs';

const mode = process.argv[2];
const live = mode === '--live';
const wt = mode === '--wt' || live;
const cmd = mode === '--cmd';
const title = 'SkyTrial-' + crypto.randomUUID();
const dir = await mkdtemp(join(tmpdir(),'Sky shell '));
const mark = join(dir,'shell.pid');
const driver = new Driver(), list = driver.windows.bind(driver);
const signal = AbortSignal.timeout(160000);
const system = join(process.env.SystemRoot,'System32');
const shell = cmd ? 'cmd' : wt ? 'windowsterminal' : 'powershell';
const powershell = join(system,'WindowsPowerShell/v1.0/powershell.exe');
const shots = [];
let child, row, out, electron;
const exact = w => row && w.pid === row.pid && w.window_id === row.window_id && w.title === title;
const get = async file => (await readFile(join(dir,file),'utf8')).replace(/^\uFEFF/,'').trim();
const total = Math.floor(Math.random()*500)+110;
const query = "(Import-Csv .\\sales.csv | Where-Object { $_.zone -eq 'East' } | Measure-Object amount -Sum).Sum";
const commands = [
  "$data = Import-Csv -LiteralPath '.\\sales.csv'; $data | Where-Object { $_.zone -eq 'East' } | Sort-Object { [int]$_.amount } -Descending | ConvertTo-Json | Set-Content -Encoding utf8 -LiteralPath '.\\sorted.json'",
  "Set-Location -LiteralPath '.\\資料 [Q4]'; '行 1', '行 2' | Set-Content -Encoding utf8 -LiteralPath '報表 試算.txt'",
  "try { Get-Content -LiteralPath 'absent.txt' -ErrorAction Stop } catch { 'RECOVERED' | Set-Content -Encoding ascii -LiteralPath 'status.txt' }; Set-Location ..",
  "Start-Sleep -Milliseconds 850; Add-Content -Encoding ascii -LiteralPath '.\\once.txt' -Value 'submitted'",
];
const script = cmd ? [
  {terminal:'set "LAB=Blue"'},
  {terminal:'findstr /B East sales.csv > east.txt && echo %LAB%>>east.txt'},
  {type:'for /f "tokens=2 delims=," %i in (east.txt) do @echo %i>>numbers.txt\n'},
  {type:'if exist numbers.txt (echo ok>status.txt) else (echo missing>status.txt)\n'},
] : [
  ...commands.map(terminal=>({terminal})),
  {type:"$label = Read-Host 'Label'\n"},
  {type:'AlphaX'}, {key:'backspace'}, {type:'7\n'},
  {type:"$a = 5\n$b = 8\n($a * $b).ToString() + ':' + $label | Set-Content -Encoding ascii result.txt\n"},
  {terminal:"Get-Content -LiteralPath '.\\result.txt'"},
];

async function launch() {
  assert.ok(desktopReachable() && processElevation(process.pid) === false && device.idle() > 1200);
  const old = new Set((await list(signal)).map(w=>w.window_id));
  await mkdir(join(dir,'資料 [Q4]'));
  await writeFile(join(dir,'sales.csv'),'zone,amount\r\nEast,41\r\nWest,7777\r\nEast,'+(total-41)+'\r\n');
  const setup = [
    "Set-Location -LiteralPath '" + dir.replaceAll("'","''") + "'",
    "$Host.UI.RawUI.WindowTitle='" + title + "'",
    "Remove-Module PSReadLine -ErrorAction SilentlyContinue",
    "function global:prompt { 'Lab> ' }",
    "[IO.File]::WriteAllText('" + mark.replaceAll("'","''") + "',[string]$PID)",
    "Clear-Host", "Write-Host 'Local isolated sales data. PowerShell ready.'",
  ].join('\n');
  const args = [powershell,'-NoLogo','-NoProfile','-NoExit','-EncodedCommand',Buffer.from(setup,'utf16le').toString('base64')];
  if (wt) {
    execFileSync('wt.exe',['-w','new','new-tab','--title',title,'--suppressApplicationTitle','-d',dir,...args],
      {cwd:dir,stdio:'ignore',windowsHide:false});
  } else {
    child = spawn(join(system,'conhost.exe'),cmd ? [join(system,'cmd.exe'),'/q','/d','/k','title',title] : args,
      {cwd:dir,env:{...process.env,PROMPT:'Lab$G$S'},detached:true,windowsHide:false,stdio:'pipe'});
  }
  for(let i=0;i<60&&!row;i++){
    await delay(150);
    row=(await list(signal)).find(w=>!old.has(w.window_id) && w.title===title &&
      w.app_name.toLowerCase()===shell+'.exe' && (cmd || existsSync(mark)));
  }
  assert.ok(row && processElevation(row.pid)===false,'No new ordinary console');
  await delay(500);
  driver.windows=async (...args)=>(await list(...args)).filter(exact);
}

async function run(model) {
  const goal=live ? '在目前的測試 PowerShell 執行一次這條唯讀命令，從結果讀出 East 總計。只回答數字，不要操作其他視窗。\n'+query :
    'Process a local test dataset in the selected terminal';
  const job=new Session({model:async()=>model,execute:true,instructions:'',maxTurns:16,timeoutMs:125000},goal);
  const result=await job.run(signal,async inner=>{
    const world=await WindowWorld.forApps(new Apps(driver),goal,[{app:shell,title}],{launch:false,auto:true},inner);
    const surface=world.views.values().next().value;
    const observe=surface.observe.bind(surface);
    surface.observe=async(...args)=>{
      const f=await observe(...args);
      assert.equal(f.window,row.window_id);
      assert.equal((await driver.windows(signal)).length,1);
      const file=shots.length+'.png';
      await writeFile(join(out,file),Buffer.from(f.data,'base64'));
      shots.push(file);
      return f;
    };
    if(live){
      // A guard on the opt-in test only, so the sole real command is read-only.
      let started=false, draft=false;
      surface.navigation=surface.fill=surface.native=undefined;
      const shortcut=surface.terminal.bind(surface);
      surface.terminal=(q,...args)=>{
        assert.ok(!started && q.terminal===query);
        started=true;
        return shortcut(q,...args);
      };
      for(const method of ['perform','assist']){
        const action=surface[method].bind(surface);
        surface[method]=async(...args)=>{
          const step=args[method==='perform'?0:1];
          if(step?.kind==='type' && !started && !step.at && [query,query+'\n'].includes(step.text)){
            started=true; draft=step.text===query;
          } else if(step?.kind==='key' && draft && step.chord.key==='enter' && !step.chord.hold.length && !step.following)draft=false;
          else if(step)throw Error('Unexpected test action');
          const frame=await action(...args);
          if(frame)assert.equal(frame.window,row.window_id);
          return frame;
        };
      }
    }
    return world;
  });
  console.log(mode,result.kind,result.reason??'',result.metrics.terminalReady,result.metrics.terminalSubmissions,result.metrics.elapsedMs);
  const feedback = job.talk.filter(m => m.role === 'user' && m.text.startsWith('[')).map(m=>m.text);
  await writeFile(join(out,'result.json'),JSON.stringify({mode,model:model.model,pid:row.pid,hwnd:row.window_id,shots,total,result,feedback},null,2));
  assert.equal(result.kind,'done',result.reason);
  if(live) {
    assert.equal(result.answer.trim(),String(total));
    assert.ok(result.metrics.terminalSubmissions === 1 ||
      (!result.metrics.terminalSubmissions && [1,2].includes(result.metrics.dispatched)));
  } else if(cmd){
    assert.deepEqual((await get('east.txt')).split(/\r?\n/),['East,41','East,'+(total-41),'Blue']);
    assert.deepEqual((await get('numbers.txt')).split(/\r?\n/),['41',String(total-41)]);
    assert.equal(await get('status.txt'),'ok');
    assert.equal(result.metrics.terminalReady,2);
  } else {
    assert.deepEqual(JSON.parse(await get('sorted.json')).map(r=>+r.amount),[total-41,41]);
    assert.equal((await get('資料 [Q4]/報表 試算.txt')).replaceAll('\r',''),'行 1\n行 2');
    assert.equal(await get('資料 [Q4]/status.txt'),'RECOVERED');
    assert.equal(await get('once.txt'),'submitted');
    assert.equal(await get('result.txt'),'40:Alpha7');
    assert.equal(result.metrics.terminalReady,5,feedback.at(-1));
  }
  await writeFile(join(out,'verified.json'),JSON.stringify({verified:true,mode,total,checks:live?['sum read from screen']:cmd?
    ['findstr','redirect','for /f','conditional']:['CSV','sort','JSON','Unicode','literal path','try/catch','one append','Read-Host','Backspace','multiline']},null,2));
}

async function main() {
  assert.ok(['--cmd','--ps','--wt','--live'].includes(mode));
  let model;
  if(live) {
    electron=(await import('electron')).app;
    electron.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
    await electron.whenReady();
    const {desktopModel}=await import('../dist/app/provider.js');
    const {loadPreferences}=await import('../dist/preferences.js');
    model=await desktopModel(loadPreferences(),'Configure a model');
  }
  const root='e2e-report/window-reuse';
  await mkdir(root,{recursive:true});
  out=await mkdtemp(join(root,'shell-'+mode.slice(2)+'-'));
  console.log(out);
  await launch();
  if(live)await run(model);
  else await withRouter((res,n)=>stream(res,[script[n-1]??{done:'fixture',proof:'See independent checks'}]),
    env=>run({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY}));
}

main().catch(e => {console.error(e.message);process.exitCode=1;}).finally(async () => {
  try {
    if(child && child.exitCode===null)child.kill();
    if(wt && existsSync(mark) && row && (await list(AbortSignal.timeout(4000))).some(exact)){
      // Close the tagged window only. Terminal can host unrelated tabs or
      // windows under one PID, and a terminated shell may leave its tab open.
      const {default:koffi}=await import('koffi');
      const close=koffi.load('user32.dll').func('bool __stdcall PostMessageW(intptr_t hwnd,uint32 msg,uintptr_t wp,intptr_t lp)');
      if((await list(AbortSignal.timeout(4000))).some(exact)) close(row.window_id,16,0,0);
    }
    for (let n=0;n<15 && row && (await list(AbortSignal.timeout(4000))).some(exact);n++) await delay(200);
    if(row)assert.ok(!(await list(AbortSignal.timeout(5000))).some(exact),'Test window remained open');
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  } catch(e) {
    console.error('Test cleanup failed:',e.message);
    process.exitCode=1;
  } finally {await driver.close();electron?.exit(process.exitCode || 0);}
});
