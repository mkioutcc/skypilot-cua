// Windows E2E. Use Electron and --live only to send this disposable panel to the configured model.
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { withPanel } from './fixture.mjs';
import { withRouter, stream, told } from './router.mjs';

const args = process.argv.slice(process.argv.findIndex(a => a.endsWith('alignment.mjs')) + 1);
const { values } = parseArgs({ args, options: {
  live: { type: 'boolean' }, conversation: { type:'boolean' }, pointer: { type: 'boolean' }, versions: { type: 'string', default: 'working' },
  runs: { type: 'string', default: '3' }, tasks: { type: 'string', default: 'order,delayed,toggle' },
  label: { type: 'string', default: 'comparison' },
} });
const dir = 'e2e-report/buadive';
const paths = { baseline: '../' + dir + '/baseline/dist/', working: '../dist/' };
const goals = {
  order: '依序各點一次 Coral、Amber、Blue 三個按鈕，回報上方最後顯示的三個英文字母。只回覆字母。',
  delayed: '點一下 MINT，等 Verified 出現，讀出後面的六位數字。只回覆數字，不要再次點擊。',
  stroke: 'Draw six separate horizontal lines on the blank pad, then check the result.',
  toggle: '勾選「Preview」',
  mint: '點一下 MINT，只回覆新顯示的 Verified 六位數字，請勿重複點擊。',
};
const rows = [];
const lines = Array.from({length:6}, (_,i) => ({ drag: [[100,135+i*30],[425,135+i*30]] }));
const done = answer => ({ done: answer, proof: 'Read back on the disposable panel.' });
const target = (request, name) => {
  const ref = told(request).split('\n').find(line => /^v\d+\.\d+ Button /.test(line) && line.includes('"' + name + '"'))?.split(' ')[0];
  if (!ref) throw new Error('Missing button ' + name);
  return { click: { ref } };
};
function plan(task, events, request) {
  if (task === 'order') {
    const next = ['Coral','Amber','Blue'].slice(events.filter(e => e.startsWith('press ')).length);
    return next.length ? next.map(name => target(request,name)) : [done('CAB')];
  }
  if (task === 'stroke') {
    const count = events.filter(e => e === 'up').length;
    if (count && !events.includes('ink '+count)) return [{ask:'Incomplete drawing.'}];
    if (count === lines.length) return [done('drawn')];
    const remaining = lines.slice(count);
    return request.instructions.includes('{"stroke"') ? remaining.map(({drag}) => ({stroke:drag})) : remaining;
  }
  if (task === 'toggle') return [{ ask: 'Unexpected model request for a literal toggle.' }];
  const hit = events.find(e => e.startsWith('click MINT '));
  if (!hit) return [target(request,'MINT'), ...(task === 'delayed' && request.instructions.includes('"waitFor"') ?
    [{waitFor:'Verified',timeout:3000}] : [])];
  return task === 'delayed' && !events.includes('finished') ? [{wait:250}] : [done(hit.split(' ')[2])];
}
function valid(task, result, events) {
  if (result.kind !== 'done' || (!values.pointer && (result.metrics.foregroundLoans || events.includes('activated')))) return false;
  const log = events.slice(1).filter(e=>e!=='activated').join(',');
  if (task === 'stroke') return log === lines.map((_,i)=>'down,up,ink '+(i+1)).join(',');
  if (task === 'toggle') return log === 'preview True';
  if (task === 'order') return log === 'press Coral,press Amber,press Blue' && result.answer === 'CAB';
  return /^\d{6}$/.test(result.answer) && log === 'click MINT ' + result.answer + (task === 'delayed' ? ',finished' : '');
}
async function trial(task, {Session, LiveWindow, driver, version, model, ledger, connection}) {
  await withPanel(async ({pid,events,times}) => {
    async function run(config) {
      const trace = [];
      const start = performance.now();
      const session = new Session({model:async()=>config,instructions:'',execute:true,maxTurns:7,timeoutMs:45000,connection,
        trace:(event, data)=>trace.push({event, at:Math.round(performance.now()-start), ...data})}, goals[task], {ledger});
      const result = await session.run(new AbortController().signal,async signal=>{
        const row = (await driver.windows(signal,{pid})).find(w => w.pid===pid && w.app_name==='SkyPilotFixture.exe');
        if (!row) throw new Error('No fixture window');
        const view = new LiveWindow({pid,window:row.window_id,driver,auto:values.pointer});
        await view.connect(signal);
        view.navigation = undefined;
        const send = view.perform.bind(view);
        let sent = 0;
        const limit = task === 'stroke' ? 6 : task === 'order' ? 3 : 1;
        view.perform = (step,...args) => {
          if (step.kind !== (task === 'stroke' ? 'drag' : 'click') || step.hold.length || ++sent > limit)
            throw new Error('Outside trial bounds');
          return send(step,...args);
        };
        return {kind:'window',views:new Map([['panel',view]]),open(){throw new Error('Only the test panel is allowed');},close:()=>view.close()};
      });
      const passed = valid(task,result,events);
      const timesMs = times.slice(1).map(t=>Math.round(t-start));
      const {elapsedMs,requests,dispatched,captures,modelMs} = result.metrics;
      console.log(version,task,passed?'PASS':result.kind,elapsedMs,requests,dispatched,captures,modelMs,timesMs.join(' '));
      rows.push({version,task,passed,events,timesMs,kind:result.kind,metrics:result.metrics,trace});
      await writeFile(dir+'/'+values.label+'.json',JSON.stringify(rows,null,2));
    }
    if (model) return run(model);
    await withRouter(async (res,n,request)=>{
      const steps = plan(task,events,request);
      await sleep(350);
      await stream(res,steps,()=>sleep(25));
    }, env=>run({model:'fixture',url:env.SKYPILOT_BASE_URL+'/responses',apiKey:env.SKYPILOT_API_KEY,transport:'http'}));
  },task==='mint'?'':task==='stroke'?'ink':task);
}
let app;
async function main() {
  const version = values.versions;
  const runs = Number(values.runs);
  const tasks = values.tasks.split(',');
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('Use a positive number of runs.');
  if (!tasks.every(task => Object.hasOwn(goals, task))) throw new Error('Unknown task.');
  // Native type names are process-global. Load only one build per process.
  if (!Object.hasOwn(paths, version)) throw new Error('Choose baseline or working.');
  if (!/^[\w-]+$/.test(values.label)) throw new Error('Invalid label');
  if (values.pointer && (values.live || values.tasks !== 'stroke')) throw new Error('Pointer tests require the fixed stroke plan alone.');
  if (values.live && tasks.includes('stroke')) throw new Error('Strokes require the fixed local plan.');
  await mkdir(dir,{recursive:true});
  let model, ledger, connection;
  if (process.versions.electron) {
    ({app} = await import('electron'));
    app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
    await app.whenReady();
  }
  if (values.live) {
    if (!app) throw new Error('Run --live with Electron.');
    const {desktopModel} = await import('../dist/app/provider.js');
    const {loadPreferences} = await import('../dist/preferences.js');
    model = await desktopModel(loadPreferences(),'Set a desktop model first.');
    console.log('Live model',model.model,model.effort);
  }
  const { Session } = await import(paths[version] + 'session.js');
  const { Driver, LiveWindow } = await import(paths[version] + 'cua.js');
  if (values.conversation) {
    const { ConversationLedger } = await import(paths[version]+'ledger.js');
    const { ConversationConnection } = await import(paths[version]+'model.js');
    ledger = new ConversationLedger();
    if (ConversationConnection) connection = new ConversationConnection();
  }
  const driver = new Driver();
  try {
    for (let n = 0; n < runs; n++) {
      for (const task of tasks) await trial(task, {Session, LiveWindow, driver, version, model, ledger, connection});
    }
  } finally {
    connection?.clear();
    await driver.close();
  }
  return rows.every(r => r.passed) ? 0 : 1;
}
main().catch(e=>{ console.error(e.message); return 1; }).then(code=>{ if(app) app.exit(code); else process.exitCode=code; });
