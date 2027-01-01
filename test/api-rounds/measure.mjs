// Opt-in paid experiment. A windowless Electron main process resolves the existing desktop
// provider. Only the two dedicated, agent-owned localhost lab pages may be observed.
import {app} from 'electron';
import {strict as assert} from 'node:assert';
import {execFile} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {readFile, writeFile, mkdir, appendFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {WebSocket} from 'ws';
import {origin, sample, scenarios} from './lab.mjs';

const [space,tag,versions,repeat,filter,seedBase] = process.argv.slice(process.argv.indexOf('--live')+1);
const root=resolve('e2e-report/api-speed');
const base=resolve(root,'baseline/package/dist');
const source=resolve('dist');
const mod=(dir,name)=>import(pathToFileURL(resolve(dir,name+'.js')).href);
const token=randomUUID();
const hash=text=>createHash('sha256').update(text).digest('hex');
const path=resolve(root,tag+'.jsonl');
let id, endpoint, wire;
const str=JSON.stringify;
const send=WebSocket.prototype.send;
const waiting = new WeakMap();
function observeUsage(data) {
  const sample=waiting.get(this);
  if(!sample) return;
  try {
    const obj=JSON.parse(data.toString());
    if(!['response.completed','response.incomplete','response.failed'].includes(obj.type)) return;
    const usage=obj.response?.usage;
    sample.terminal=obj.type;
    for(const [key,n] of Object.entries({inputTokens:usage?.input_tokens,
        cachedTokens:usage?.input_tokens_details?.cached_tokens,outputTokens:usage?.output_tokens})) {
      if(Number.isSafeInteger(n) && n>=0) sample[key]=n;
    }
    waiting.delete(this);
  } catch { /* Invalid frames belong to the production stream handler. */ }
}
WebSocket.prototype.send=function(data,...args) {
  if(wire && typeof data==='string'){
    const message=JSON.parse(data);
    if(message.type==='response.create') {
      const sample={transport:'websocket',effort:message.reasoning?.effort};
      wire.push(sample);
      waiting.set(this,sample);
      this.off('message',observeUsage);
      this.prependListener('message',observeUsage);
    }
  }
  return send.call(this,data,...args);
};
const request=globalThis.fetch;
globalThis.fetch=(url,opts)=>{
  if(wire && url===endpoint) wire.push({transport:'http',effort:JSON.parse(opts.body).reasoning?.effort});
  return request(url,opts);
};

async function browser(script) {
  const prefix='probe-'+randomUUID()+':';
  const code=`var probe=async()=>{
    const task=await useTaskSpace(${str(space)});
    const tabs=await task.tabs();
    const guard=(ok)=>{if(!ok)throw Error('Lost or changed test page')};
    guard(task.ownership==='agent' && ${id===undefined?'true':'task.spaceId==='+id} && tabs.length===2);
    const main=task.page('p1'), ref=task.page('p2');
    for (const [label,name] of [['p1','work'],['p2','catalog']]) {
      const tab=tabs.find(t=>t.label===label);
      guard(tab?.openedBy==='agent'&&tab.title==='SkyPilot Lab '+name&&tab.url.startsWith('${origin}/'+name+'/')&&(label!=='p1'||tab.active));
    }
    ${script}
    return '${prefix}'+JSON.stringify({id:task.spaceId,answer});
  };await probe();`;
  const data=await new Promise((ok,fail)=>{
    const child=execFile('ego-browser.exe',['nodejs','--session','api-trial-'+token,'--timeout-ms','12000'],
      {windowsHide:true,timeout:18000,maxBuffer:1024*1024},(err,out,log)=>{
        const row=(out+'\n'+log).split(/\r?\n/).find(l=>l.startsWith(prefix));
        if(err||!row) return fail(Error('Dedicated browser check failed. '+(err?.code||'no response')+' '+(log.includes('Lost or changed test page')?'scope':'runtime')));
        ok(JSON.parse(row.slice(prefix.length)));
      });
    child.stdin.on('error',()=>{}).end(code);
  });
  id??=data.id;
  return data.answer;
}

async function trial(name,seed,variant,index,profile) {
  const release=variant.startsWith('release');
  const config={...profile,effort:variant==='release'?profile.effort:variant.replace('release-','')};
  const dir=release?base:source;
  const [{Session},{EgoWorld},{Driver},{pngGrid}]=await Promise.all(['session','ego','cua','view'].map(m=>mod(dir,m)));
  const test=sample(name,seed);
  const url=kind=>origin+'/'+kind+'/'+name+'/'+seed;
  const setup=await browser(`
    await Promise.all([main.goto(${str(url('work'))}),ref.goto(${str(url('catalog'))})]);
    await ref.snapshot();
    await main.snapshot();
    const answer=await main.evaluate(()=>({count:window.events.length, width:innerWidth,height:innerHeight,doc:performance.timeOrigin}));
  `);
  assert.equal(setup.count,0);
  assert(setup.width>=850 && setup.height>=460);
  const check=`guard(await main.url()===${str(url('work'))} && await ref.url()===${str(url('catalog'))});
    guard(await main.evaluate(()=>performance.timeOrigin)===${setup.doc});`;
  const read=async()=>browser(check+`
    const answer=await main.evaluate(()=>({events:window.events, text:document.querySelector('output').textContent}));`);
  const trace=[], faults=[];
  let reads=0,refReads=0,firstReceiptMs, started, initial, referenceInitial;
  // No production driver process or clipboard. For lookup the real Computer and
  // Session see one synthetic read-only tool, with the same data for both builds.
  Driver.prototype.tools=async()=>[{name:'clipboard_read',annotations:{readOnlyHint:true},inputSchema:{type:'object',properties:{}}}];
  Driver.prototype.call=async tool=>{
    if(tool!=='clipboard_read') throw Error('Unexpected tool');
    reads++;
    return {content:[{type:'text',text:test.target}],structuredContent:{ok:true,text:test.target}};
  };
  const stage={phase(){},show(){},async review(){throw Error('Unexpected review')}};
  const model=async()=>config;
  const session=new Session({model,execute:true,instructions:'',visualMarks:true,maxTurns:8,timeoutMs:90000,
    computer:name==='lookup'?{}:undefined,trace:(event,detail)=>trace.push({event,...detail})},scenarios[name],{stage});
  async function arrive(){
    const world=new EgoWorld({space,label:'p1'});
    const primary=world.views.get('ego');
    let readingRef;
    const capture=primary.observe.bind(primary), perform=primary.perform.bind(primary), fill=primary.fill.bind(primary);
    const literal=(text)=>name==='form' && ['Taipei','Orbit'].includes(text);
    primary.fill=async(target,text,...args)=>{
      if(!literal(text)) {faults.push('unexpected fill');throw Error('Only fixture values allowed')}
      await fill(target,text,...args);
      firstReceiptMs??=Math.round(performance.now()-started);
    };
    primary.observe=async(...args)=>{
      // The lab shares one active tab slot. Restore work before its fresh
      // screenshot. Production windows each have an independent driver.
      if(readingRef) await readingRef;
      const frame=await capture(...args);
      assert.equal(frame.document,setup.doc);
      assert.equal(frame.controls?.title,hash(url('work')));
      initial??={width:frame.width,height:frame.height,sha256:hash(Buffer.from(frame.data,'base64'))};
      if(primary.target)frame.window=primary.target.window_id;
      return frame;
    };
    primary.perform=async(step,...args)=>{
      if(!(step.kind==='click'&&!step.hold.length||step.kind==='type'&&literal(step.text))) {
        faults.push('unexpected input');throw Error('Only lab clicks and literal field inputs allowed');
      }
      await perform(step,...args);
      firstReceiptMs??=Math.round(performance.now()-started);
    };
    if(name!=='compare' && name!=='lookup')return world;
    primary.target={pid:1500,window_id:8001,app_name:'work'};
    const state=primary.readState.bind(primary);
    primary.readState=async s=>({...await state(s),window:8001});
    const views=new Map([['work',primary]]);
    if(name==='compare'){
      const observe=async signal=>{
        signal.throwIfAborted();
        const output=resolve(root,tag+'-catalog.png').replaceAll('\\','/');
        await browser(check+`await ref.screenshot({path:${str(output)}});guard(await ref.url()===${str(url('catalog'))});
          const answer=await main.evaluate(()=>performance.timeOrigin);guard(answer===${setup.doc});`);
        const bytes=await readFile(output);
        signal.throwIfAborted();
        const grid=pngGrid(bytes);
        referenceInitial??={...grid.size,sha256:hash(bytes)};
        refReads++;
        return {...grid.size,grid,window:8002,data:bytes.toString('base64'),mimeType:'image/png'};
      };
      views.set('catalog',{target:{pid:1501,window_id:8002,app_name:'catalog'},observe,
        reference:s=>readingRef=observe(s).finally(()=>{readingRef=undefined;}),
        peek:async s=>(await observe(s)).grid,perform:async()=>{faults.push('wrong view');throw Error('Read only');}});
    }
    return {views,kind:'window',open:async()=>{faults.push('open');throw Error('No additional apps');},close:()=>world.close()};
  }
  wire=[];
  started=performance.now();
  const result=await session.run(AbortSignal.timeout(95000),arrive);
  const elapsedMs=Math.round(performance.now()-started);
  const m=result.metrics;
  const after=await read();
  const correctValue=result.kind==='done' && result.answer.trim()===test.code && after.text.endsWith(test.code);
  const correctActions=isDeepStrictEqual(after.events,test.order);
  const ok=correctValue && correctActions && !faults.length && !m.foregroundLoans &&
    !m.uncertainInputs && (name!=='lookup'||reads>=1) && (name!=='compare'||refReads>0);
  const row={index,seed,name,variant,initial,referenceInitial,ok,kind:result.kind,correctActions,correctValue,faults,actual:after.events,expected:test.order,
    elapsedMs,firstReceiptMs,requests:wire.length,wire,metrics:m,reads,refReads,
    usage:trace.filter(e=>e.event==='usage'),
    turns:trace.filter(e=>e.event==='turn'||e.event==='invalid'),streams:trace.filter(e=>e.event==='stream').map(e=>e.reason)};
  await appendFile(path,str(row)+'\n');
  console.log(str({name,variant,index,ok,elapsedMs,requests:wire.length,actual:row.actual,
    efforts:wire.map(c=>c.effort),turns:row.turns.map(t=>t.ended||t.reason),...(!ok?{kind:result.kind}:{})}));
  assert.equal(wire.length,m.requests,'Wire count must equal Session counters');
  wire=undefined;
  if(result.kind==='failed'&&m.dispatched===0&&m.requests===0)throw Error('Environment failure before first request');
}
async function run(){
  assert(process.argv.includes('--live') && space && /^[a-zA-Z0-9_-]+$/.test(tag));
  const arms=versions.split(','), jobs=filter?filter.split(','):Object.keys(scenarios);
  assert(arms.length===new Set(arms).size && jobs.length===new Set(jobs).size);
  assert(arms.every(a=>['release','release-low','release-medium','low','medium','high','adaptive'].includes(a)));
  assert(jobs.every(x=>Object.hasOwn(scenarios,x)) && Number.isInteger(+repeat) && +repeat>0 && +repeat<=10);
  await mkdir(root,{recursive:true});
  const prefs=await import(pathToFileURL(resolve(base,'preferences.js')).href+'?profile');
  const saved=prefs.loadPreferences();
  process.env.SKYPILOT_HOME=resolve(root,'isolated-'+tag);
  process.env.SKYPILOT_DRIVER=resolve(root,'no-real-drivers');
  const {desktopModel}=await mod(base,'app/provider');
  const profile=await desktopModel(saved,'Configure a model first.');
  assert(profile.url.endsWith('/responses') && profile.url.startsWith('https:') && profile.model==='gpt-6.3-astra' &&
    profile.effort==='high' && !profile.priority);
  endpoint=profile.url;
  const plan=[];
  const salt=seedBase||randomBytes(10).toString('hex');
  for(let i=0;i<+repeat;i++) {
    for(let j=0;j<jobs.length;j++){
      const name=jobs[(i+j)%jobs.length];
      const seed=hash(salt+'-'+name+'-'+i).slice(0,12);
      const n=(Math.floor(i/2)+jobs.indexOf(name))%arms.length;
      const order=arms.slice(n).concat(arms.slice(0,n));
      for(const arm of i%2?order.reverse():order)plan.push([name,seed,arm,i]);
    }
  }
  await writeFile(path,'',{flag:'wx'});
  const release=JSON.parse(await readFile(resolve(base,'../package.json'),'utf8'));
  assert(release.name==='skypilot-cua' && release.version==='0.9.3');
  const builds={};
  for(const [version,dir] of [['release',base],['candidate',source]]) {
    builds[version]={};
    for(const name of ['session','model','socket','prompt','computer','ego','ego-round']) {
      builds[version][name]=hash(await readFile(resolve(dir,name+'.js')));
    }
  }
  await writeFile(resolve(root,tag+'-plan.json'),str({model:profile.model,effort:profile.effort,transport:profile.transport,
    release:release.version,builds,goals:scenarios,plan},null,2),{flag:'wx'});
  try { for(const args of plan)await trial(...args,profile); }
  finally {
    await new Promise(ok=>execFile('ego-browser.exe',['nodejs','--session','api-trial-'+token,'-e','process.exit(0)'],
      {windowsHide:true,timeout:1800},()=>ok()));
  }
}
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.whenReady().then(run).then(()=>app.exit(0),err=>{
  console.error('Benchmark stopped',err.name,err.code||'',err.stack?.split('\n').find(l=>l.includes('measure.mjs'))); app.exit(1);
});
