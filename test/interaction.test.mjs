import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPanel } from './fixture.mjs';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { invoke, withMcp } from './client.mjs';
import { stream, told, withRouter } from './router.mjs';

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

test('opt-in WebSocket reuses a connection across two real frames and HTTP-only servers still work', windows, async t => {
  const home = await mkdtemp(join(tmpdir(),'sky-socket-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const env = { SKYPILOT_TRANSPORT:'websocket', SKYPILOT_HOME:home, SKYPILOT_HEADLESS:'1',
    SKYPILOT_CHANNEL:'ws-'+process.pid, SKYPILOT_MODEL:'fixture', SKYPILOT_API_KEY:'fixture-only' };
  const server = new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>server.close());
  let connections=0, frames=0;
  await withPanel(async ({events,mint})=>{
    server.on('connection',(socket,req)=>{
      connections++;
      assert.equal(req.headers.authorization,'Bearer fixture-only');
      socket.on('message',raw=>{
        const body=JSON.parse(raw.toString());
        assert.equal(body.type,'response.create');
        assert.equal(body.store,false);
        assert.equal(body.stream,undefined);
        assert.equal(body.input.flatMap(m=>m.content).filter(p=>p.type==='input_image').length,1);
        const step=++frames===1 ? {click:[mint+130,250]} : done;
        socket.send(JSON.stringify({type:'response.output_text.delta',delta:JSON.stringify(step)}));
        socket.send(JSON.stringify({type:'response.completed'}));
      });
    });
    const proc=await invoke(['run','--app','SkyPilotFixture','Click MINT'],{...env,SKYPILOT_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1'});
    assert.equal(proc.code,0,proc.output);
    assert.equal(events.length,2);
    assert.match(events[1],/^click MINT /);
    assert.equal(frames,2);
    assert.equal(connections,1);
    await withRouter(res=>stream(res,[done]),async (http,requests)=>{
      const fallback=await invoke(['run','--app','SkyPilotFixture','Check the result'],{...env,...http});
      assert.equal(fallback.code,0,fallback.output);
      assert.equal(requests.length,1);
      assert.equal(events.length,2);
    });
  });
});

test('two cursor chords borrow focus once; no further input goes to that window', windows, async t => {
  await run(t,'','Select the first line',n=>n===1?{keys:['ctrl+home','shift+end']}:done, (r, events)=>{
    assert.equal(r.kind,'done',JSON.stringify(r));
    assert.equal(r.metrics.foregroundLoans,1);
    assert.deepEqual(events.filter(e=>e!=='activated'),['move Home','move End']);
  });
});

test('only a whole, unambiguous tab instruction gets a local first action', windows, async t=>{
  for (const [layout, goal, direct] of [
    ['moved','切換到「Details」分頁。',true], ['normal','Switch to the "Details" tab.',true],
    ['normal','只說明怎麼切換到「Details」分頁。',false], ['duplicate','Select "Overview" tab',false],
  ]) await run(t,layout,goal,()=>done,(r,events,requests)=>{
    assert.equal(r.kind,'done');
    assert.equal(requests.length,1);
    assert.deepEqual(events,direct?['tab Details']:[]);
    assert.equal(r.metrics.directSteps,Number(direct));
  });
});

test('a new conditional flow selects reordered tabs without intermediate calls, but stops on a failed condition', windows, async t => {
  for (const layout of ['normal','moved','duplicate','refuse']) {
    const valid = layout==='normal' || layout==='moved';
    await run(t,layout,'Visit Overview and Details',n=>n===1?{flow:[{select:'Overview'},{select:'Details'}]}:valid?done:{ask:'Check selection'},(r,events,requests)=>{
      assert.equal(r.kind, valid?'done':'blocked',JSON.stringify(r));
      assert.deepEqual(events,valid?['tab Overview','tab Details']:layout==='duplicate'?[]:['refused']);
      assert.equal(requests.length,2);
      assert.equal(r.metrics.foregroundLoans,0);
    });
  }
});

test('a flow fills only a named field with a literal from this request, never a hidden submission', windows, async t => {
  for (const text of ['Hsinchu', 'Taichung', 'other', 'Hsinchu\n']) {
    const valid = text === 'Hsinchu' || text === 'Taichung';
    const goal = 'Choose Overview and fill City with ' + (valid ? text : 'Hsinchu');
    await run(t,'form',goal,n=>n===1? {flow:[{select:'Overview'},{field:'City',text}]} : valid ? done : {ask:'Not sent'}, (r,events,requests)=>{
      assert.equal(r.kind,valid?'done':'blocked',JSON.stringify(r));
      if (valid) {
        assert.equal(events[0],'tab Overview');
        assert.equal(events.at(-1),'city '+text,JSON.stringify({events,reply:requests.map(told)}));
        assert.equal(r.metrics.flowSteps,2);
      } else assert.deepEqual(events,[]);
    });
  }
});

test('a stale ref and a contradictory label never click the wrong button; near miss on the correct button is centered', windows, async t => {
  await run(t,'','Click MINT', (n,req,{mint})=>{
    if (n===1) return {click:{ref:'v999.1'}};
    if (n===2) return {click:[380-mint+130,245],target:'MINT',role:'Button'};
    if (n===3) return {click:[mint-2,245],target:'MINT',role:'Button'};
    return done;
  }, (r,events,requests)=>{
    assert.equal(r.kind,'done');
    assert.equal(r.metrics.grounded,1);
    assert.equal(events.length,1);
    assert.match(events[0],/^click MINT /);
    assert.doesNotMatch(JSON.stringify(requests.map(told)),/PLUM|disposable test panel/);
  });
});

test('a misleading accessible label cannot override the number visible in the image', windows, async t=>{
  await run(t,'conflict','Click MINT and read Verified',(n,req,{events})=>n===1?
    {click:ref(req,'MINT'),readNumber:{prefix:'Verified',digits:6}}:
    {done:events[1]?.split(' ')[2] ?? 'missing',proof:'read result'}, (r,events,requests)=>{
      assert.equal(r.kind,'done',JSON.stringify(r));
      assert.equal(requests.length,2);
      assert.notEqual(r.answer,'000000');
      assert.deepEqual(events,['click MINT '+r.answer]);
      assert.equal(r.metrics.verifiedNumbers,0);
      assert.ok(r.metrics.readbackMs>0);
    });
});

test('an impossible numeric postcondition falls back to a new screenshot, without repeating the click', windows, async t=>{
  await run(t,'','Click MINT and read Verified', (n,req,{events})=>n===1?
    {click:ref(req,'MINT'),readNumber:{prefix:'Verified',digits:9}}:
    {done:events[1]?.split(' ')[2] ?? 'missing',proof:'read result'}, (r,events,requests)=>{
      assert.equal(r.kind,'done',JSON.stringify(r));
      assert.equal(requests.length,2);
      assert.deepEqual(events,['click MINT '+r.answer]);
      assert.equal(r.metrics.verifiedNumbers,0);
    });
});

test('an explicit destination from a different request can use the learned graph, not after it is cleared', windows, async t => {
  const home = await mkdtemp(join(tmpdir(),'sky-graph-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const env = { SKYPILOT_HOME:home };
  assert.equal((await invoke(['memory','on'],env)).code,0);
  for (const phase of ['learn','navigate','cleared']) {
    if (phase==='cleared') assert.equal((await invoke(['memory','clear'],env)).code,0);
    await withPanel(async ({events})=>{
      const initial = phase==='learn' ? {flow:[{select:'Overview'},{select:'Details'}]} : {navigate:'Details'};
      await withRouter((res,n)=>stream(res,[n===1 ? initial : phase==='cleared' ? {ask:'No route'} : done]),async (model,requests)=>{
        const goal = phase==='learn' ? 'Go to Overview then Details' : 'Follow the saved route to Details';
        const proc = await invoke(['run','--app','SkyPilotFixture',goal],{...model,...env});
        const result = JSON.parse(proc.output);
        assert.equal(result.kind,phase==='cleared'?'blocked':'done',proc.output);
        assert.equal(requests.length,2);
        assert.equal(result.metrics.reusedSteps, phase==='navigate'?2:0);
        assert.deepEqual(events.slice(1),phase==='cleared'?[]:['tab Overview','tab Details']);
      });
    },phase==='learn'?'normal':'moved');
  }
});

test('steering between two local steps drops the remaining flow', windows, async t=>{
  const home = await mkdtemp(join(tmpdir(),'sky-correction-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  await withPanel(async ({events})=>{
    await withRouter((res,n)=>stream(res,[n===1?{flow:[{select:'Overview'},{select:'Details'}]}:done]),async env=>{
      await withMcp([],{...env,SKYPILOT_HOME:home},async (_client,call)=>{
        const pending = call('desktop_run',{apps:[{app:'SkyPilotFixture'}],goal:'Visit Overview and Details'});
        const end = Date.now()+5000;
        while (!events.includes('tab Overview') && Date.now()<end) await new Promise(r=>setTimeout(r,5));
        await call('desktop_steer',{correction:'Stop at Overview'});
        const {structuredContent:result} = await pending;
        assert.equal(result.kind,'done',JSON.stringify(result));
        assert.deepEqual(events.slice(1),['tab Overview']);
      });
    });
  },'normal');
});
