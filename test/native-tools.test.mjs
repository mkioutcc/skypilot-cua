import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { withMcp } from './client.mjs';
import { Session } from '../dist/session.js';
import { stream, told, withRouter } from './router.mjs';
import { Driver } from '../dist/cua.js';
import { Computer } from '../dist/computer.js';
import { reserveInput } from '../dist/control.js';

const env = { SKYPILOT_HEADLESS:'1', SKYPILOT_CHANNEL:'native-test-'+process.pid };
const windows = {skip:process.platform!=='win32',timeout:30000};

const windowTools = [
  ['list_windows',true,[]],['get_window_state',true,['pid','window_id']],['verify_state',true,['pid','window_id','expect']],
  ['invoke_menu',false,['pid','window_id','path']],['type_text',false,['text']],['press_key',false,['key']],['run_steps',false,['steps']],
].map(([name,readOnlyHint,required])=>({name,annotations:{readOnlyHint},inputSchema:{type:'object',required}}));

test('missing arguments use the tracked window only for matching reads; bad calls never reach the driver', async()=>{
  const signal=AbortSignal.timeout(2000), calls=[];
  const target={pid:10,window_id:40};
  const computer=new Computer({},{
    tools:async()=>windowTools,
    call:async(name,args)=>{calls.push([name,args]);return {content:[],structuredContent:{...target,ok:true}};},
  });
  await computer.start(signal);
  const run=(cua,args={})=>computer.execute({cua,args},signal,signal);
  await assert.rejects(run('get_window_state'),/requires pid, window_id/);
  await run('list_windows');
  await assert.rejects(run('get_window_state'),/Change strategy/);
  computer.track(target);
  await run('get_window_state',{query:'test'});
  await run('get_window_state',{...target,session:'one',include_screenshot:false});
  await run('verify_state',{pid:10,expect:'ready'});
  assert.deepEqual(calls.at(-1),['verify_state',{...target,session:'one',expect:'ready'}]);
  await assert.rejects(run('invoke_menu',{path:'File'}),/requires pid, window_id/);
  await assert.rejects(run('get_window_state',{pid:12}),/requires window_id/);
  await assert.rejects(run('get_window_state',{window_id:41}),/requires pid/);
  await assert.rejects(run('get_window_state',{session:'other'}),/requires pid/);
  await assert.rejects(run('run_steps'),/requires steps/);
  assert.equal(calls.length,4);
  assert.deepEqual(calls[1],['get_window_state',{...target,query:'test'}]);
});

test('an uncertain key or partial batch cancels the tail, and an unrelated read does not authorize a replay', async()=>{
  const signal=AbortSignal.timeout(2500), calls=[];
  const target={pid:10,window_id:40};
  for(const [cua,args,receipt] of [
    ['press_key',{key:'enter'},{ok:true,effect:'unverifiable'}],
    ['run_steps',{steps:[{type_text:{text:'x'}},{press_key:{key:'enter'}}]},{status:'refused',executed:1}],
    ['run_steps',{steps:[{tool:'type_text',args:{text:'x'}}]},{ok:true,executed:1,steps:[{effect:'suspected_noop'}]}],
  ]){
    const computer=new Computer({},{
      tools:async()=>windowTools,
      call:async(name,args)=>{calls.push(name);return {content:[],structuredContent:name===cua?receipt:{pid:args.pid,window_id:args.window_id,ok:true}};},
    });
    await computer.start(signal);
    const action={cua,args:{...args,...target},more:true};
    const run=step=>computer.execute(step,signal,signal);
    assert.deepEqual(await run(action),{dispatched:true,uncertain:true,more:false});
    await run({cua:'get_window_state',args:{...target,window_id:41}});
    assert.equal(computer.observed,false);
    await assert.rejects(run(action),/unconfirmed/);
    const fresh=await run({cua:'get_window_state',args:target,more:true});
    assert.equal(fresh.more,false);
    assert.equal(computer.observed,true);
  }
  assert.equal(calls.length,9);
});

test('uncertain typing re-observes the exact window once without a second model decision or submission',async t=>{
  const target={pid:31,window_id:84,session:'isolated'};
  const calls=[];
  const run=agent(t,async(name,args)=>{
    calls.push([name,args]);
    return {content:[],structuredContent:name==='get_window_state' ? {...target,marker:calls.length} : {status:'ok',effect:'unverifiable'}};
  },windowTools);
  await withRouter((res,n)=>stream(res,n===1?[{cua:'get_window_state',args:target}]:
    n===2?[{cua:'type_text',args:{...target,text:'cmd'},more:true},{cua:'press_key',args:{...target,key:'enter'}}]:
      [{ask:'Inspect the draft'}]),async(env,requests)=>{
    const result=await run(env);
    assert.equal(result.kind,'blocked');
    assert.equal(result.metrics.uncertainInputs,1);
    assert.equal(result.metrics.dispatched,1);
    assert.deepEqual(calls.map(c=>c[0]),['get_window_state','type_text','get_window_state']);
    assert.deepEqual(calls[2][1],{...target,include_screenshot:true,tree_format:'elements',max_elements:100});
    assert.equal(requests.length,3);
    assert.match(told(requests[2]),/Delivery uncertain[\s\S]*"marker":3/);
  });
});

test('a native batch delivers independent clicks together in the requested order',async()=>{
  const signal=AbortSignal.timeout(3000), calls=[];
  const steps=[{click:{x:120,y:45}},{click:{x:52,y:90}}];
  const computer=new Computer({},{
    tools:async()=>windowTools,
    call:async(name,args)=>{calls.push([name,args.steps]);return {content:[],structuredContent:{ok:true,executed:2}};}
  });
  await computer.start(signal);
  await computer.execute({cua:'run_steps',args:{pid:12,window_id:34,steps}},signal,signal);
  assert.deepEqual(calls,[['run_steps',steps]]);
});

test('native click receipts need a post-action observation, including clicks inside a batch',async()=>{
  const signal=AbortSignal.timeout(2000), calls=[];
  let reply={ok:true,executed:1};
  const computer=new Computer({},{
    tools:async()=>[...windowTools,{name:'click'}],
    call:async name=>{calls.push(name);return {content:[],structuredContent:reply};},
  });
  await computer.start(signal);
  const batch={cua:'run_steps',args:{steps:[{tool:'click',args:{}}]}};
  for(const step of [{cua:'click',args:{}},batch]) {
    assert.equal((await computer.execute(step,signal,signal)).dispatched,true);
    assert.equal(computer.observed,false);
    assert.match(computer.observation,/Click receipt only/);
  }
  await assert.rejects(computer.execute(batch,signal,signal),/before repeating/);
  assert.deepEqual(calls,['click','run_steps']);
  reply={pid:10,window_id:40};
  await computer.execute({cua:'get_window_state',args:reply},signal,signal);
  reply={ok:true,executed:1,observation:{ok:true,state:{tree_diff:'selected'}}};
  await computer.execute(batch,signal,signal);
  assert.equal(computer.observed,true);
  assert.deepEqual(calls,['click','run_steps','get_window_state','run_steps']);
});

test('advertised JPEG observation format is used on read-only checks, and window hover stays background', async()=>{
  const signal=AbortSignal.timeout(2000), calls=[];
  const target={pid:10,window_id:40};
  const tools=[
    {name:'list_windows',annotations:{readOnlyHint:true},inputSchema:{type:'object',required:[]}},
    {name:'get_window_state',annotations:{readOnlyHint:true},inputSchema:{type:'object',required:['pid','window_id'],properties:{screenshot_format:{type:'string'}}}},
    {name:'hover',annotations:{readOnlyHint:false},inputSchema:{type:'object',required:['x','y'],properties:{delivery_mode:{type:'string'}}}},
  ];
  const lease={prefers:()=>false,admit:async()=>false,uncertain(){},sent(){}};
  const computer=new Computer({lease},{
    tools:async()=>tools,
    windows:async()=>[{...target,minimized:false,is_on_screen:true,app_name:'app.exe',title:'Demo'}],
    call:async(name,args)=>{
      calls.push([name,args]);
      if (name==='hover') return {content:[],structuredContent:{delivery:{mode:'not_applicable'},effect:'unverifiable'}};
      return {content:[],structuredContent:{...target,ok:true}};
    },
  });
  await computer.start(signal);
  await computer.execute({cua:'get_window_state',args:target},signal,signal);
  await computer.execute({cua:'hover',args:{...target,x:12,y:24}},signal,signal);
  assert.equal(calls[1][1].delivery_mode,undefined);
  await computer.checkInput(signal);
  assert.equal(calls[2][1].screenshot_format,'jpeg');
  assert.equal(calls[2][1].screenshot_quality,85);
  assert.equal(await computer.recover(signal),true);
  assert.equal(calls[3][1].screenshot_format,'jpeg');
});

test('recovery checks both window identifiers, respects refusals and never repeats an input', async () => {
  const target = {pid:123,window_id:456};
  const signal = AbortSignal.timeout(4000);
  const calls = [];
  let available = target, refused = false;
  const driver = {
    tools:async()=>['get_window_state','list_windows','click','run_steps'].map(name=>({name,annotations:{readOnlyHint:!['click','run_steps'].includes(name)}})),
    windows:async()=>[available],
    call:async(name,args)=>{
      calls.push([name,args]);
      return {content:[], structuredContent:refused ? {status:'refused'} : {...target,ok:true}};
    },
  };
  const activity = [];
  const computer = new Computer({}, driver, { activity: name => returned => activity.push([name, returned]) });
  const run = (cua,args)=>computer.execute({cua,args},signal,signal);
  await computer.start(signal);
  await run('get_window_state',{...target,session:'work'});
  await run('click',{...target,x:7,y:5});
  await run('list_windows',{pid:target.pid});
  await computer.execute({describe:'click'},signal,signal);
  assert.match(computer.observation,/Tracked window: pid=123, window_id=456/);
  for (available of [{...target,pid:321},{...target,window_id:654},{...target,minimized:true}]) {
    assert.equal(await computer.recover(signal),false);
  }
  assert.equal(calls.length,3);
  available = target;
  assert.equal(await computer.recover(signal),true);
  assert.equal(calls.at(-1)[1].session,'work');
  assert.equal(calls.at(-1)[1].include_screenshot,true);
  assert.deepEqual(calls.map(([name])=>name),['get_window_state','click','list_windows','get_window_state']);
  refused=true;
  await run('get_window_state',target);
  assert.equal(await computer.recover(signal),false);
  assert.equal(calls.length,5);
  await run('unadvertised-private-text', {});
  await run('run_steps', {steps:[{tool:'click',args:{text:'private'}},{click:{}},{tool:'private'}]});
  assert.deepEqual(activity, [
    ['get_window_state',true],['click',true],['list_windows',true],['describe · click',true],
    ['get_window_state',true],['get_window_state',false],['unknown',false],
    ['run_steps · click → click',false],
  ]);
});

test('only task controls are published, regardless of the internal driver capabilities', async () => {
  for (const args of [[],['--plan'],['--background'],['--pid',String(process.pid),'--execute']]) {
    await withMcp(args,env,async client => {
      const tools = (await client.listTools()).tools;
      assert.deepEqual(tools.map(t=>t.name).sort(), ['desktop_run','desktop_status','desktop_steer','desktop_stop']);
      assert.deepEqual(Object.keys(tools.find(t=>t.name==='desktop_run').inputSchema.properties).sort(),['apps','foreground','goal']);
    });
  }
});

test('another controller cannot interrupt an active computer-use session', async () => {
  const previous = process.env.SKYPILOT_CHANNEL;
  process.env.SKYPILOT_CHANNEL = env.SKYPILOT_CHANNEL;
  const release = await reserveInput();
  try {
    await withMcp([],env,async (_,call) => {
      const blocked = await call('desktop_run',{goal:'inspect'});
      assert.equal(blocked.isError,true);
      assert.match(blocked.structuredContent.reason,/busy/i);
    });
  } finally {
    release();
    if (previous === undefined) delete process.env.SKYPILOT_CHANNEL;
    else process.env.SKYPILOT_CHANNEL = previous;
  }
});

function agent(t, call, tools) {
  t.mock.method(Driver.prototype, 'tools', async () => tools ?? [
    {name:'new_action',inputSchema:{type:'object'}},
    {name:'new_observation',inputSchema:{type:'object'},annotations:{readOnlyHint:true}},
  ]);
  t.mock.method(Driver.prototype, 'call', call);
  return async (env, during, options = {}) => {
    const session = new Session({computer:{},execute:true,instructions:'',maxTurns:6,timeoutMs:8000,
      model:async()=>({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:'fixture-only'}),...options}, 'Read the test result');
    const pending = session.run(new AbortController().signal, async()=>({kind:'window',views:new Map(),close:async()=>{}}));
    await during?.(session);
    return pending;
  };
}

test('WebSocket dispatches an advertised action before response.completed; a refusal cancels the tail', async t=>{
  const server = new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>server.close());
  const previous = process.env.SKYPILOT_TRANSPORT;
  process.env.SKYPILOT_TRANSPORT='websocket';
  t.after(()=>{if (previous===undefined) delete process.env.SKYPILOT_TRANSPORT; else process.env.SKYPILOT_TRANSPORT=previous;});
  const requests=[], sent=[];
  let complete=false;
  const run=agent(t,async (name,args)=>{
    sent.push({name,args,complete});
    return {content:[],structuredContent:{status:'refused',refusal:{code:'unsupported_target'}}};
  });
  server.on('connection',socket=>socket.on('message',raw=>{
    requests.push(JSON.parse(raw.toString()));
    const delta = value => socket.send(JSON.stringify({type:'response.output_text.delta',delta:value}));
    if (requests.length===1) {
      delta('{"cua":"new_action","more":true,"args":{"nested":{"text":"}');
      delta('"}}}\n{"cua":"new_action"}');
      return;
    }
    complete=true;
    delta('{"ask":"Target refused"}');
    socket.send(JSON.stringify({type:'response.completed'}));
  }));
  const result = await run({SKYPILOT_BASE_URL:'http://127.0.0.1:'+server.address().port});
  assert.equal(result.kind,'blocked',result.reason);
  assert.deepEqual(sent,[{name:'new_action',args:{nested:{text:'}'}},complete:false}]);
  assert.match(told(requests[1]),/unsupported_target/);
});

test('independent calls from the same stream run in order and return their receipts together', async t=>{
  const calls=[];
  const run=agent(t,async name=>{
    calls.push(name);
    return {content:[],structuredContent:{ok:true,marker:'result-'+calls.length}};
  });
  await withRouter((res,n)=>n===1 ? stream(res,[{cua:'new_action',more:true},{cua:'new_observation'}]) :
    stream(res,[{done:'Checked',proof:'result-2'}]),async (env,requests)=>{
    const result=await run(env);
    assert.equal(result.kind,'done');
    assert.deepEqual(calls,['new_action','new_observation']);
    assert.equal(requests.length,2);
    assert.match(told(requests[1]),/result-1[\s\S]+result-2/);
  });
});

test('a truncated next action preserves the first receipt and cannot replay its input', async t=>{
  let calls=0;
  const run=agent(t,async()=>{calls++;return {content:[],structuredContent:{ok:true,marker:'already sent'}};});
  await withRouter((res,n)=>{
    if (n>1) return stream(res,[{ask:'Check the result'}]);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const delta='{"cua":"new_action","more":true}\n{"cua":"new';
    res.end('data: '+JSON.stringify({type:'response.output_text.delta',delta})+'\n\n');
  },async (env,requests)=>{
    const result=await run(env);
    assert.equal(result.kind,'blocked');
    assert.equal(calls,1);
    assert.match(told(requests[1]),/already sent/);
    assert.doesNotMatch(told(requests[1]),/Nothing was sent/);
  });
});

test('lost action receipt is terminal even during a correction; never send a second time', async t=>{
  const started=Promise.withResolvers(), finish=Promise.withResolvers();
  let calls=0;
  const run=agent(t,async()=>{calls++;started.resolve();await finish.promise;throw Error('disconnected');});
  await withRouter(res=>stream(res,[{cua:'new_action'}]),async env=>{
    const result=await run(env,async session=>{
      await started.promise;
      session.steer('Check first');
      finish.resolve();
    });
    assert.equal(result.kind,'failed');
    assert.match(result.reason,/lost the action receipt/);
    assert.equal(calls,1);
  });
});

test('steer preserves an in-flight observation and stop immediately aborts the next driver call', async t=>{
  const first=Promise.withResolvers(), finish=Promise.withResolvers(), second=Promise.withResolvers();
  let calls=0;
  const run=agent(t,async (_name,_args,signal)=>{
    if (++calls===1) {
      first.resolve(signal);
      await finish.promise;
      signal.throwIfAborted();
      return {content:[],structuredContent:{ok:true,marker:'first observation'}};
    }
    second.resolve(signal);
    await once(signal,'abort');
    signal.throwIfAborted();
  });
  await withRouter(res=>stream(res,[{cua:'new_observation'}]),async (env,requests)=>{
    const result=await run(env,async session=>{
      const observing=await first.promise;
      session.steer('Observe again');
      finish.resolve();
      assert.equal(observing.aborted,false);
      const next=await second.promise;
      session.stop();
      assert.equal(next.aborted,true);
    });
    assert.equal(result.kind,'stopped');
    assert.match(told(requests[1]),/first observation/);
    assert.match(told(requests[1]),/Observe again/);
    assert.equal(calls,2);
  });
});

// Leave the first HTTP response open until the model receives Cua's receipt.
// Waiting for the end of the body before dispatch would deadlock this exchange.
test('a split tool streams before completion, shares refs, and only the report goes to the caller',windows,async()=>{
  const driver = new Driver();
  const names = await driver.tools(AbortSignal.timeout(6000)).then(tools=>tools.map(t=>t.name)).finally(()=>driver.close());
  const session = 'test-stream-'+process.pid;
  let opened = false, early = false;
  const received = Promise.withResolvers();
  await withRouter(async (res,n,request)=>{
    if (n===1) {
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const delta = part => res.write('data: '+JSON.stringify({type:'response.output_text.delta',delta:part})+'\n\n');
      const line=JSON.stringify({cua:'start_session',args:{session}});
      delta(line.slice(0,-1));
      await delay(80);
      opened = true;
      delta('}');
      await Promise.race([received.promise,delay(5000,undefined,{ref:false})]);
      opened = false;
      res.end('data: '+JSON.stringify({type:'response.completed',response:{status:'completed'}})+'\n\n');
      return;
    }
    if (n===2) {
      early = opened && told(request).includes(session);
      received.resolve();
      return stream(res,[{describe:'get_session'}]);
    }
    if (n===3) return stream(res,[{cua:'get_session',args:{session}}]);
    if (n===4) return stream(res,[{cua:'end_session',args:{session}},{cua:'not_sent'}]);
    return stream(res,[{done:'Verified',proof:'Native session created, inspected and closed.'}]);
  },async (settings,requests)=>{
    await withMcp([],{...settings,...env},async (_,call)=>{
      const result=(await call('desktop_run',{goal:'Inspect a disposable Cua session'})).structuredContent;
      assert.equal(result.kind,'done',result.reason);
      assert.equal(result.answer,'Verified');
      assert.ok(early,'Tool did not execute until after the stream finished');
      assert.equal(requests.length,5);
      assert.ok(requests.every(r=>r.stream));
      for (const name of names) assert.ok(requests[0].instructions.includes(name),name);
      assert.match(told(requests[2]),/inputSchema/);
      assert.match(told(requests[3]),/"tool":"get_session","isError":false/);
      assert.equal(result.metrics.cuaCalls,3);
      assert.ok(!JSON.stringify(result).includes(session));
    });
  });
});
