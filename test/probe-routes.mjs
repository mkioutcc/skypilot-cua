import { appendFile, readdir, writeFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPanel } from './fixture.mjs';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { invoke, withMcp } from './client.mjs';
import { complete, stream, told, withRouter } from './router.mjs';

const why = join(tmpdir(), 'sky-why-' + process.pid + '.log');
process.env.SKY_WHY = why;
const dump = async (t, label) => { console.log('WHY== ' + label); for (const l of (await readFile(why,'utf8').catch(()=>'')).trim().split('\n')) console.log('WHY ' + l); };
const windows = { skip: process.platform !== 'win32', timeout: 60000 };
const done = { done: 'checked', proof: 'visible result' };
const ref = (req, name) => {
  const line = told(req).split('\n').find(line => line.includes('"' + name + '"') && line.startsWith('v'));
  return { ref: line?.split(' ')[0] ?? 'v0.0' };
};

async function run(t, layout, goal, answer, check) {
  const home = await mkdtemp(join(tmpdir(), 'sky-ui-'));
  t.after(() => rm(home, {recursive:true,force:true}));
  await withPanel(async panel => {
    await withRouter((res,n,req) => stream(res, [answer(n,req,panel)]), async (env,requests) => {
      const proc = await invoke(['run','--app','SkyPilotFixture','--max-turns','5',goal], {...env, SKYPILOT_HOME:home});
      await check(JSON.parse(proc.output),panel.events.slice(1),requests);
    });
  },layout);
}

for (let round = 0; round < 15; round++) {
test('an explicit destination from a different request can use the learned graph, not after it is cleared', windows, async t => {
  await rm(why,{force:true}); t.after(() => dump(t, t.name.slice(0,30)));
  const home = await mkdtemp(join(tmpdir(),'sky-graph-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const env = { SKYPILOT_HOME:home };
  assert.equal((await invoke(['memory','on'],env)).code,0);
  await writeFile(join(home,'settings.json'), JSON.stringify({log:true}));
  for (const phase of ['learn','navigate','cleared']) {
    if (phase==='cleared') assert.equal((await invoke(['memory','clear'],env)).code,0);
    await withPanel(async ({events})=>{
      const initial = phase==='learn' ? {flow:[{select:'Overview'},{select:'Details'}]} : {navigate:'Details'};
      await withRouter((res,n)=>stream(res,[n===1 ? initial : phase==='cleared' ? {ask:'No route'} : done]),async (model,requests)=>{
        const goal = phase==='learn' ? 'Go to Overview then Details' : 'Follow the saved route to Details';
        const proc = await invoke(['run','--app','SkyPilotFixture',goal],{...model,...env});
        const result = JSON.parse(proc.output);
        if (phase==='navigate' && result.metrics.reusedSteps !== 2) for (const f of await readdir(join(home,'logs'))) for (const l of (await readFile(join(home,'logs',f),'utf8')).trim().split('\n').slice(-9)) console.log('WHY1 ' + l);
        assert.equal(result.kind,phase==='cleared'?'blocked':'done',proc.output);
        assert.equal(requests.length,2);
        assert.deepEqual(events.slice(1),phase==='cleared'?[]:['tab Overview','tab Details'],proc.output);
        assert.equal(result.metrics.reusedSteps, phase==='navigate'?2:0);
      });
    },phase==='learn'?'normal':'moved');
  }
});

test('a learned route survives a missing control read and reports an unconfirmed destination to the agent', windows, async t => {
  await rm(why,{force:true}); t.after(() => dump(t, t.name.slice(0,30)));
  const home = await mkdtemp(join(tmpdir(),'sky-route-'));
  const previous = process.env.SKYPILOT_HOME;
  process.env.SKYPILOT_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.SKYPILOT_HOME;
    else process.env.SKYPILOT_HOME = previous;
    await rm(home,{recursive:true,force:true});
  });
  assert.equal((await invoke(['memory','on'])).code,0);
  const { Session } = await import('../dist/session.js');
  const { Driver } = await import('../dist/cua.js');
  const { Apps, WindowWorld } = await import('../dist/targets.js');

  // Relearn after clearing. Repeat the original request for the offline case to
  // exercise automatic reuse as well as explicit, model-requested navigation.
  for (const mode of ['learn','transient','partial','finish','clear','learn','offline']) {
    const learn = mode === 'learn';
    const blocked = mode === 'clear' || mode === 'offline';
    const goal = learn || mode === 'offline' ? 'Go to Overview then Details' : 'Follow the saved route to Details';
    const initial = learn ? {flow:[{select:'Overview'},{select:'Details'}]} : {navigate:'Details'};
    await withPanel(async ({events}) => withRouter((res,n,request) => {
      if (told(request).includes('did not confirm its destination')) {
        return stream(res,[{ask:'The destination is unconfirmed. Which tab should I use?'}]);
      }
      return stream(res,[n === 1 && mode !== 'offline' ? initial : done]);
    }, async env => {
      // Keep the real window, driver and input path. Interrupt a read after
      // observing the first tab, or during the final confirmation of Details.
      const tab = mode === 'finish' ? 'Details' : 'Overview';
      let observed = false, missed = false, cleared;
      class IntermittentDriver extends Driver {
        async call(name, ...args) {
          const reply = await super.call(name,...args);
          if (!learn && name === 'get_window_state' && reply.structuredContent?.elements?.some(
            item => item.role === 'TabItem' && item.label === tab && item.selected)) {
            if (observed && (!missed || mode === 'offline')) {
              missed = true;
              if (mode === 'partial') {
                const tree = reply.structuredContent;
                return {...reply,structuredContent:{...tree,elements_complete:false,elements:tree.elements.slice(0,2)}};
              }
              if (mode === 'clear') cleared = await invoke(['memory','clear']);
              throw new Error('Accessibility read timed out');
            }
            observed = true;
          }
          return reply;
        }
      }
      const driver = new IntermittentDriver();
      try {
        const model = async () => ({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
        const steps=[]; const job = new Session({trace:(event,detail)=>{ if (event !== 'stream') steps.push(event+' '+JSON.stringify(detail)); },model,execute:true,instructions:'',maxTurns:5,timeoutMs:15000},goal);
        const result = await job.run(AbortSignal.timeout(20000),signal => WindowWorld.forApps(new Apps(driver),goal,
          [{app:'SkyPilotFixture'}],{launch:false,auto:false},signal));
        await appendFile(why, 'END mode='+mode+' missed='+missed+' kind='+result.kind+' '+JSON.stringify(events)+'\n');
        if (!learn && !missed) { console.log('WHY2 mode='+mode+' observed='+observed+' events='+JSON.stringify(events)); for (const s of steps) console.log('WHY2 '+s); }
        if (!learn) assert.ok(missed, 'The test must interrupt a real control read');
        if (mode === 'clear') assert.equal(cleared?.code,0);
        if (blocked) assert.equal(result.reason,'The destination is unconfirmed. Which tab should I use?');
        assert.deepEqual(events.slice(1),blocked ? ['tab Overview'] : ['tab Overview','tab Details'],mode);
        assert.equal(result.kind,blocked ? 'blocked' : 'done',JSON.stringify(result));
      } finally { await driver.close(); }
    }),learn ? 'normal' : 'moved');
  }
});

}
