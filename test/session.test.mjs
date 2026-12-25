import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { Session } from '../dist/session.js';
import { encodePng } from '../dist/som.js';
import { pngGrid } from '../dist/view.js';
import { ConversationLedger } from '../dist/ledger.js';
import { InputLanguageError } from '../dist/language.js';
import { Driver, LiveWindow } from '../dist/cua.js';
import { controls, toggleAt } from '../dist/controls.js';
import { Changed, NeedsDesktop, Unsent } from '../dist/world.js';
import { complete, stream, told, withRouter } from './router.mjs';

/** A view whose content is a number. Every step increases it unless told otherwise. */
class Fake {
  constructor(kind = 'desktop', perform) {
    this.kind = kind;
    this.sent = [];
    this.opened = [];
    this.light = 0;
    this.closed = false;
    const grid = () => ({ columns: 10, rows: 10, light: new Uint8Array(100).fill(this.light) });
    const surface = {
      observe: async () => ({ width: 800, height: 600, data: 'AA==', mimeType: 'image/png', grid: grid() }),
      peek: async () => grid(),
      perform: async (step, signal) => {
        await perform?.(step, signal, this);
        this.sent.push(step);
        if (this.effect !== false) this.light += 20;
      },
    };
    this.views = new Map([[kind === 'desktop' ? 'screen1' : 'notepad', surface]]);
  }
  async open(app) { this.opened.push(app); this.light += 20; return this.views.keys().next().value; }
  async close() { this.closed = true; }
}

async function play(replies, world, { goal = 'task', during, options = {}, stage, talk, ledger, speaking, fastModel } = {}) {
  let session, result;
  const requests = [];
  await withRouter((res, n, data) => {
    requests.push(data);
    const reply = replies[Math.min(n, replies.length) - 1];
    if (typeof reply === 'function') return reply(res, session);
    return stream(res, reply);
  }, async env => {
    session = new Session({ model: async () => ({ url: env.SKYPILOT_BASE_URL + '/responses', model: 'fixture', apiKey: env.SKYPILOT_API_KEY, fastModel }),
      execute: true, instructions: '', maxTurns: 12, timeoutMs: 15000, ...options }, goal, { stage, talk, ledger, speaking });
    const pending = session.run(new AbortController().signal, async () => world);
    await during?.(session, requests);
    result = await pending;
  });
  return { result, requests, session };
}
const sent = world => world.sent.map(s => s.kind);

test('unchanged text and an uncertain Enter are inspected rather than blindly repeated',async()=>{
  for(const step of [{type:'cmd'},{key:'enter'}]){
    let attempted=0;
    const world=new Fake('window',()=>{
      attempted++;
      if(step.key)throw new NeedsDesktop('Missing receipt.');
    });
    world.effect=false;
    world.views.get('notepad').assist=async()=>assert.fail('No automatic transfer');
    const {result,requests}=await play([[step],[step,{key:'enter'}],[{ask:'Inspect'}]],world);
    assert.equal(result.kind,'blocked',result.reason);
    assert.equal(attempted,1);
    assert.match(told(requests[2]),/identical input is unconfirmed/);
  }
});

const pane = {role:'Pane', depth:2, actions:['scroll'], frame:{x:0,y:0,w:400,h:100}};
const toggle = {role:'Button', label:'Preview', enabled:true, depth:4, actions:['toggle'], selected:false,
  frame:{x:20,y:20,w:20,h:20}, element_token:'s12345678:3'};
function toolbar(elements) {
  return controls({pid:1,window_id:2,app_name:'Pad',window_title:'Sample',elements_complete:true,truncated:false,
    window_bounds:{x:0,y:0,width:800,height:600},snapshot_id:'s12345678',ui_tree_revision:8,elements},
    1,2,1,{width:800,height:600,grid:{columns:100}});
}

const fillProfile = [{type:'Taipei',at:{ref:'v1.1'}},{type:'Beitou',at:{ref:'v1.2'}},{click:{ref:'v1.3'}}];
const verified = {done:'Complete',proof:'Visible result'};

function profile(change = () => {}) {
  const world = new Fake('window'), view = world.views.get('notepad'), observe = view.observe;
  const fields = ['City','District'].map((label,i) => ({role:'Edit',label,enabled:true,is_password:false,
    frame:{x:10,y:100+i*60,w:120,h:32},actions:['set_value'],element_token:`s12345678:${i+1}`}));
  const boxes = Array.from({length:7},(_,i) => ({...toggle,role:'CheckBox',label:`Option ${i}`,
    frame:{...toggle.frame,x:20+i*70},element_token:`s12345678:${i+3}`}));
  const elements = [...fields,...boxes,{role:'Button',label:'Submit',enabled:true,frame:{x:10,y:240,w:80,h:30}}];
  let title = 'Profile', latest;
  const state = () => {
    const map = toolbar(elements);
    map.title = title;
    latest = map.items;
    return {window:2,width:800,height:600,controls:map};
  };
  view.observe = async () => ({...await observe(),...state()});
  view.readState = async () => state();
  view.perform = async (step,_signal,_learned,item) => {
    assert.ok(latest.includes(item),'input must use the fresh snapshot handle');
    const element = elements.find(e=>e.label===item.label);
    if (step.kind === 'type') element.value = step.text;
    else if (element.role === 'CheckBox') element.selected = !element.selected;
    world.sent.push(step);
    world.light += 20;
    title = change(elements,world.sent.length) ?? title;
  };
  return {world,view,elements};
}

test('one model request fills two independent refs and verifies both values and the checkbox',async () => {
  const {world} = profile();
  // Stop at the end of the first turn, before asking for the final answer.
  const {result,requests} = await play([fillProfile],world,{options:{maxTurns:1}});
  assert.equal(requests.length,1);
  assert.deepEqual(sent(world),['type','type','click']);
  assert.equal(result.metrics.dispatched,3);
  assert.equal(result.metrics.batchedRefs,2);
  assert.equal(result.metrics.verifiedFields,2);
  assert.equal(result.metrics.verifiedActions,1);
});

test('a truncated field cannot hide behind another successful edit and toggle',async()=>{
  const {world}=profile((elements,n)=>{
    if(n===2) elements[1].value='Bei';
  });
  const {result}=await play([fillProfile,[verified]],world);
  assert.equal(result.kind,'blocked');
  assert.equal(result.metrics.verifiedFields,1);
  assert.deepEqual(sent(world),['type','type','click']);
});

test('a changed, ambiguous or unreadable form stops before the second ref without a model error',async () => {
  for (const fault of ['title','tab','move','duplicate','occupied','password','missing','failed']) {
    const {world,view} = profile(items => {
      if (fault==='title') return 'Confirmation';
      if (fault==='tab') items.push({role:'TabItem',label:'Other',enabled:true,selected:true,actions:['select'],frame:{x:400,y:200,w:100,h:30}});
      if (fault==='move') items[1].frame.y++;
      if (fault==='duplicate') items.push({...items[1],frame:{...items[1].frame,x:300}});
      if (fault==='occupied') items[1].value = 'Autofilled';
      if (fault==='password') items[1].is_password = true;
    });
    if (fault==='missing') view.readState = async () => undefined;
    if (fault==='failed') view.readState = async () => { throw new NeedsDesktop('No state'); };
    const endings = [];
    const {result,requests} = await play([fillProfile,[{ask:'Inspect'}]],world,
      {options:{trace:(event,data)=>{ if(event==='turn') endings.push(data.ended); }}});
    assert.equal(result.metrics.dispatched,1,fault);
    assert.equal(result.metrics.batchedRefs,0);
    assert.deepEqual(endings,['layout changed','ask']);
    assert.match(told(requests[1]),/Remaining steps were not sent/);
    if (fault==='title') assert.match(told(requests[1]),/UI diff.*Profile.*Confirmation[\s\S]*title="Confirmation"/);
  }
});

test('submission, repeated refs and the seventh toggle wait for a new view; all delivered toggles get feedback',async () => {
  const submit = {click:{ref:'v1.10'}};
  const clicks = Array.from({length:7},(_,i)=>({click:{ref:`v1.${i+3}`}}));
  for (const [steps,count,checks] of [[[submit,...fillProfile],1,0],[[fillProfile[0],submit],1,0],
    [[clicks[0],clicks[0]],1,1],[[clicks[0],{key:'enter'}],1,1],[clicks,6,6]]) {
    const {world,view} = profile();
    const feedback = [];
    view.feedback = (item,changed) => feedback.push([item.label,changed]);
    const {result,requests} = await play([steps,[verified]],world);
    assert.equal(result.kind,'done',result.reason);
    assert.equal(result.metrics.dispatched,count);
    assert.equal(result.metrics.batchedRefs,count-1);
    assert.equal(result.metrics.verifiedActions,checks);
    assert.deepEqual(feedback,Array.from({length:checks},(_,i)=>[`Option ${i}`,true]));
    assert.match(told(requests[1]),/fresh frame/);
  }
});

test('only the settled done recheck uses the fast model, with the same turn available for fallback',async () => {
  const main = [{click:[20,30]},{done:'Provisional',proof:'Not yet settled'}];
  const success = [verified];
  for (const reply of [success,[{ask:'Not sure'}],[{click:[100,100]}],[verified,{key:'enter'}],
    [{done:'Missing proof'}],[{done:42}],res=>res.writeHead(404).end(),res=>res.writeHead(503).end()]) {
    const world = new Fake('window');
    const {result,requests,session} = await play([main,reply,[verified]],world,{fastModel:'lite',options:{maxTurns:2}});
    assert.equal(result.kind,'done',result.reason);
    assert.equal(result.answer,'Complete');
    assert.deepEqual(sent(world),['click']);
    assert.equal(result.metrics.fastModelCalls,1);
    assert.deepEqual(requests.map(r=>r.model),reply===success ? ['fixture','lite'] : ['fixture','lite','fixture']);
    assert.match(told(requests[1]),/Check the new image/);
    if (requests[2]) assert.deepEqual(requests[2].input,requests[1].input);
    assert.doesNotMatch(JSON.stringify(session.talk),/Not sure|Missing proof/);
  }
});

test('unknown fast models stay disabled for later checks and never change the main configuration',async () => {
  const action = [{click:[20,20]},verified];
  for (const status of [400,404]) {
    const {result,requests} = await play([action,res=>res.writeHead(status).end(),action,[verified]],new Fake('window'),{fastModel:'lite'});
    assert.equal(result.kind,'done');
    assert.deepEqual(requests.map(r=>r.model),['fixture','lite','fixture','fixture']);
    assert.equal(result.metrics.fastModelCalls,1);
  }
  for (const fastModel of ['', ' fixture ']) {
    const {result,requests} = await play([action,[verified]],new Fake('window'),{fastModel});
    assert.deepEqual(requests.map(r=>r.model),['fixture','fixture']);
    assert.equal(result.metrics.fastModelCalls,0);
  }
});

function visualWindow() {
  const world = new Fake('window'), view = world.views.get('notepad');
  const data = encodePng({width:800,height:600,channels:4,pixels:Buffer.alloc(800*600*4,255)});
  const frame = {width:800,height:600,window:2,controls:toolbar([pane,toggle]),data,mimeType:'image/png',grid:pngGrid(Buffer.from(data,'base64'))};
  view.observe = async () => frame;
  view.peek = async () => frame.grid;
  return {world,view,frame};
}
const picture = request => request.input.at(-1).content[1].image_url.split(',')[1];

// Scripted model with real PNG observations. The claimed success is deliberately
// identical even when the app ignores a gesture, repaints late or leaks a fill.
function canvasFrame({outline=false,gap=false,fill=false,leak=false,line=0,ends=false,shift=0}={}) {
  const width=160, height=112, pixels=Buffer.alloc(width*height*3,255);
  function dot(x,y,color=0) {
    const i=(y*width+x)*3;
    pixels.fill(color,i,i+3);
  }
  if (outline) {
    for (let x=30;x<=129;x++) {
      if (gap==='wide' ? x<72 || x>=88 : !gap || x!==80) dot(x,20);
      dot(x,90);
    }
    for (let y=20;y<=90;y++) { dot(30,y); dot(129,y); }
  }
  if (fill) for(let y=21;y<90;y++) for(let x=31;x<129;x++) dot(x,y,80);
  if (leak) for(let y=12;y<22;y++) dot(80,y,80);
  for(let x=16;x<16+line;x++) for(let y=54;y<57;y++) dot(x,y);
  for (const cx of (ends?[16,136]:[])) for(let y=49;y<62;y++) for(let x=cx-6;x<=cx+6;x++) dot(x,y);
  const data=encodePng({width,height,channels:3,pixels});
  return {width,height,window:21+shift,data,mimeType:'image/png',grid:pngGrid(Buffer.from(data,'base64'))};
}

async function visualTrial(initial, after, replies) {
  const world=new Fake('window'), view=world.views.get('notepad'), log=[];
  let reads=0, observed=initial;
  view.observe=async()=>observed=after(world.sent,++reads) ?? initial;
  view.peek=async()=>observed.grid;
  const {result}=await play([...replies,[verified]],world,{goal:'Complete the visible edit',options:{
    trace:(event,detail)=>log.push({event,...detail})
  }});
  return {result,log,inputs:sent(world)};
}

const bounded={click:[80,56],effect:'fill',within:[20,10,140,100]};
const boxPath=[[30,20],[129,20],[129,90],[30,90],[30,20]];

test('a one-pixel gap stops the fill and a confident completion, including legacy clicks inside a loop',async()=>{
  const broken=canvasFrame({outline:true,gap:true});
  const legacy=await visualTrial(canvasFrame(),sent=>sent.length?broken:undefined,
    [[{drag:boxPath}],[{click:bounded.click}]]);
  assert.deepEqual(legacy.inputs,['drag']);
  assert.equal(legacy.result.kind,'blocked');
  const fresh=await visualTrial(canvasFrame({outline:true}),(_steps,n)=>n>=2?broken:undefined,[[bounded]]);
  assert.deepEqual(fresh.inputs,[],'the boundary opened after the planner saw it');
  assert.equal(fresh.result.kind,'blocked');
  const open=await visualTrial(canvasFrame(),sent=>sent.length?broken:undefined,
    [[{drag:boxPath.slice(0,-1),effect:'stroke'}],[{click:bounded.click}]]);
  assert.deepEqual(open.inputs,['drag']);
  assert.equal(open.result.kind,'blocked');
});

test('invalid bounds cannot authorize a fill or completion, and corrected bounds can recover',async()=>{
  const initial=canvasFrame({outline:true}), painted=canvasFrame({outline:true,fill:true});
  for (const bad of [{...bounded,within:[80,56,999,999]},{click:bounded.click,effect:'fill'}]) {
    const failed=await visualTrial(initial,()=>undefined,[[bad]]);
    assert.deepEqual(failed.inputs,[]);
    assert.equal(failed.result.kind,'blocked');
    const corrected=await visualTrial(initial,sent=>sent.length?painted:undefined,[[bad],[bounded]]);
    assert.deepEqual(corrected.inputs,['click']);
    assert.equal(corrected.result.kind,'done',corrected.result.reason);
  }
});

test('a temporary loss of the original image gets one read-only retry and never revives a discarded batch',async()=>{
  const initial=canvasFrame(), closed=canvasFrame({outline:true});
  for (const missing of [1,2]) {
    const world=new Fake('window'), view=world.views.get('notepad');
    let reads=0;
    view.observe=async()=>world.sent.length?closed:initial;
    view.peek=async()=>(await view.observe()).grid;
    view.native=async()=>++reads<=missing ? undefined : closed.data;
    const {result}=await play([[{drag:boxPath}],[verified]],world);
    assert.deepEqual(sent(world),['drag']);
    assert.equal(result.kind,missing===1?'done':'blocked');
    assert.equal(reads,2);
  }
});

test('a corrective stroke can close the original gap after a fresh look',async()=>{
  const broken=canvasFrame({outline:true,gap:'wide'}), fixed=canvasFrame({outline:true});
  const {inputs,result}=await visualTrial(canvasFrame(),sent=>sent.length===1?broken:sent.length===2?fixed:undefined,
    [[{drag:boxPath,effect:'stroke'}],[{drag:[[72,20],[87,20]],effect:'stroke'}]]);
  assert.deepEqual(inputs,['drag','drag']);
  assert.equal(result.kind,'done',result.reason);
});

test('bounded changes need the right region, stable interior and unchanged exterior',async()=>{
  const before=canvasFrame({outline:true}), painted=canvasFrame({outline:true,fill:true});
  const spill=canvasFrame({outline:true,fill:true,leak:true});
  for (const scenario of ['good','late','spill','late spill','ignored','other window']) {
    let reads=0;
    const {result,inputs,log}=await visualTrial(before,sent=>{
      if(!sent.length)return;
      reads++;
      if(scenario==='ignored'||(scenario==='late'&&reads===1))return before;
      if(scenario==='spill'||(scenario==='late spill'&&reads>=3))return spill;
      if(scenario==='other window')return {...painted,window:22};
      return painted;
    },[[bounded,{click:[30,20]}]]);
    assert.deepEqual(inputs,['click'],scenario);
    assert.equal(result.kind,['good','late'].includes(scenario)?'done':'blocked',scenario);
    assert.doesNotMatch(JSON.stringify(log),/\[80,56\]|base64|Complete the visible edit/);
  }
});

test('a missing second fill read never replays the click, loses a good result or conceals a leak',async()=>{
  const before=canvasFrame({outline:true}), painted=canvasFrame({outline:true,fill:true});
  const spill=canvasFrame({outline:true,fill:true,leak:true});
  for(const fault of ['temporary','two missing','missing first','leak','wrong window','reverted','persistent','completion']) {
    const world=new Fake('window'), view=world.views.get('notepad'), events=[];
    let reads=0;
    view.observe=async()=>{
      if (!world.sent.length) return before;
      reads++;
      if(fault==='wrong window' && reads>=3) return {...painted,window:22};
      if(fault==='leak' && reads>=3) return spill;
      if(fault==='reverted' && reads>=3) return before;
      return painted;
    };
    view.peek=async()=>world.sent.length?painted.grid:before.grid;
    view.native=async frame=>{
      if(!world.sent.length)return before.data;
      if(fault==='persistent' && reads>=2)return;
      if(fault==='missing first')return reads===1?undefined:frame.data;
      if(fault==='completion')return reads===3?undefined:frame.data;
      if(reads===2 || (reads===3 && fault==='two missing'))return;
      return frame.data;
    };
    const {result}=await play([[bounded],[verified]],world,{options:{trace:(event,detail)=>events.push({event,...detail})}});
    assert.deepEqual(sent(world),['click'],fault);
    const success=['temporary','two missing','missing first','completion'].includes(fault);
    assert.equal(result.kind,success?'done':'blocked',fault);
    assert.equal(result.metrics.verifiedFills,Number(success),fault);
    if(fault==='temporary') assert.ok(events.some(e=>e.kind==='fill' && e.result==='unavailable'));
    if(fault==='leak') assert.ok(events.some(e=>e.kind==='fill' && e.result==='leak'));
    if(fault==='persistent') {
      const attempts=events.filter(e=>e.phase==='sample' && e.stage==='after');
      assert.equal(attempts.length,4,'Two samples plus at most two automatic read-only retries');
      assert.equal(reads,6,'Later completion claims each get just one fresh observation');
    }
  }
});

test('a missing confirmation goes back to the agent and can recover without a second fill',async()=>{
  const before=canvasFrame({outline:true}), painted=canvasFrame({outline:true,fill:true});
  const world=new Fake('window'), view=world.views.get('notepad');
  let missing=true, post=0;
  view.observe=async()=>world.sent.length?painted:before;
  view.peek=async()=>(await view.observe()).grid;
  view.native=async frame=>world.sent.length && ++post>1 && missing ? undefined : frame.data;
  const {result,requests}=await play([
    [bounded,{click:[30,20]}],
    [{click:[81,56],effect:'change'}], // Changing the intent and coordinate cannot bypass the pending fill.
    res=>{missing=false;return stream(res,[{wait:0}]);},
    [verified]
  ],world);
  assert.match(told(requests[1]),/already sent once.*original pixels/i);
  assert.match(told(requests[2]),/without repeating it/);
  assert.match(told(requests[3]),/previous fill is now visible/i);
  assert.equal(result.kind,'done',result.reason);
  assert.deepEqual(sent(world),['click']);
  assert.equal(result.metrics.verifiedFills,1);
  assert.equal(result.metrics.unconfirmedFills,0);
});

test('zoom can confirm a delayed fill before a different edit, without replaying a stale batch',async()=>{
  const before=canvasFrame({outline:true}), painted=canvasFrame({outline:true,fill:true});
  const world=new Fake('window'), view=world.views.get('notepad');
  let missing=true;
  view.observe=async()=>world.sent.length?painted:before;
  view.peek=async()=>(await view.observe()).grid;
  view.native=async frame=>world.sent.length && missing ? undefined : frame.data;
  const {result,requests}=await play([
    [bounded,{click:[30,20]}],
    res=>{missing=false;return stream(res,[{zoom:[15,8,145,105]}]);},
    [{wait:0}],
    [{click:[10,10],effect:'tool'}],
    [verified]
  ],world);
  assert.match(told(requests[2]),/previous fill is now visible/i);
  assert.equal(result.kind,'done',result.reason);
  assert.deepEqual(world.sent.map(s=>s.at),[bounded.click,[10,10]]);
  assert.equal(result.metrics.verifiedFills,1);
  assert.equal(result.metrics.unconfirmedFills,0);
});

test('a visible spill returns evidence and a new image to the agent, without automatically undoing it',async()=>{
  const before=canvasFrame({outline:true}), spill=canvasFrame({outline:true,fill:true,leak:true});
  const world=new Fake('window'), view=world.views.get('notepad');
  view.observe=async()=>world.sent.length?spill:before;
  view.peek=async()=>(await view.observe()).grid;
  const {result,requests}=await play([[bounded,{click:[30,20]}],[{ask:'Inspect the spill'}]],world);
  assert.equal(result.kind,'blocked');
  assert.equal(result.reason,'Inspect the spill');
  assert.match(told(requests[1]),/outside the intended boundary/);
  assert.equal(picture(requests[1]),spill.data);
  assert.deepEqual(sent(world),['click']);
});

test('a single toggle can be read back across a cropped border, but a moved target is not accepted',async()=>{
  for (const [width,dx,expected] of [[802,1,'done'],[800,1,'blocked'],[802,2,'blocked']]) {
    const world=new Fake('window'), view=world.views.get('notepad'), observe=view.observe;
    view.observe=async()=>{
      const clicked=!!world.sent.length;
      const controls=toolbar([pane,{...toggle,selected:clicked}]);
      if(clicked) { controls.width=width; controls.items[0].rect.x+=dx; }
      return {...await observe(),window:2,controls};
    };
    const {result}=await play([[{click:[30,30]}],[verified]],world);
    assert.deepEqual(sent(world),['click']);
    assert.equal(result.kind,expected,result.reason);
  }
});

test('a stroke must reach its destination, while a drop may move only its endpoints',async()=>{
  const before=canvasFrame(), path=[[16,55],[136,55]];
  for(const [effect,output,expected] of [
    ['stroke',{line:120},'done'],['stroke',{line:44},'blocked'],['stroke',{ends:true},'blocked'],
    ['drop',{ends:true},'done'],['drop',{line:35},'blocked']
  ]) {
    const view=canvasFrame(output);
    const {result,inputs}=await visualTrial(before,sent=>sent.length?view:undefined,[[{drag:path,effect}]]);
    assert.deepEqual(inputs,['drag']);
    assert.equal(result.kind,expected,effect+' '+JSON.stringify(output));
  }
});

test('a drop that snaps back or a temporary mark cannot pass the completion check',async()=>{
  const blank=canvasFrame(), painted=canvasFrame({ends:true});
  for (const step of [{drag:[[16,55],[136,55]],effect:'drop'},{click:[16,55],effect:'change'}]) {
    let reads=0;
    const {result,inputs}=await visualTrial(blank,sent=>sent.length && ++reads===1 ? painted : blank,[[step]]);
    assert.equal(result.kind,'blocked');
    assert.equal(inputs.length,1);
  }
});

test('a temporary disappearance at completion returns the new image and lets the agent recheck',async()=>{
  const blank=canvasFrame(), marked=canvasFrame({ends:true});
  for(const step of [{drag:[[16,55],[136,55]],effect:'drop'},{click:[16,55],effect:'change'}]){
    const world=new Fake('window'), view=world.views.get('notepad');
    let reads=0, current=blank;
    view.observe=async()=>current=world.sent.length && ++reads!==2 ? marked : blank;
    view.peek=async()=>current.grid;
    const {result,requests}=await play([[step],[verified],[{wait:0}],[verified]],world);
    assert.equal(result.kind,'done',result.reason);
    assert.match(told(requests[2]),/no longer confirmed/);
    assert.equal(picture(requests[2]),blank.data);
    assert.equal(world.sent.length,1);
  }
});

test('a fresh image separates pixel actions, including a tool change and an unmarked click',async()=>{
  const before=canvasFrame(), after=canvasFrame({outline:true});
  for (const first of [{click:[10,10]},{click:[10,10],effect:'tool'}]) {
    const {inputs}=await visualTrial(before,sent=>sent.length?after:undefined,
      [[first,{click:[80,50]}],[{ask:'Inspect the current tool'}]]);
    assert.deepEqual(inputs,['click']);
  }
});

test('an unrelated mark cannot verify an earlier incomplete stroke or failed local edit',async()=>{
  const before=canvasFrame(), short=canvasFrame({line:40}), extra=canvasFrame({line:40,outline:true});
  for(const failed of [{drag:[[16,55],[136,55]],effect:'stroke'},{click:[100,80],effect:'change'}]) {
    const {result}=await visualTrial(before,sent=>sent.length===1?short:sent.length===2?extra:undefined,
      [[failed],[{drag:boxPath,effect:'stroke'}]]);
    assert.equal(result.kind,'blocked');
  }
});

test('a click with a lost receipt cannot be repeated or reported as complete',async()=>{
  const world=new Fake('window'), events=[];
  let attempts=0;
  const surface=world.views.get('notepad');
  surface.preferFocus=()=>true;
  surface.assist=async()=>{ attempts++; throw new NeedsDesktop('missing receipt'); };
  const click={click:[60,50]};
  const {result}=await play([[click],[click],[verified]],world,{options:{trace:(event,detail)=>events.push({event,...detail})}});
  assert.equal(attempts,1);
  assert.equal(result.kind,'blocked');
  assert.equal(events.find(e=>e.event==='step').cause,'receipt missing');
});

test('a control that ignored its toggle cannot pass on a stable screenshot alone',async()=>{
  const world=new Fake('window');
  const view=world.views.get('notepad'), observe=view.observe;
  view.observe=async()=>({...await observe(),window:2,controls:toolbar([pane,toggle])});
  const {result}=await play([[{click:[30,30]}],[verified]],world);
  assert.equal(result.kind,'blocked');
  assert.deepEqual(sent(world),['click']);
});

test('zoom ends a turn without input, maps a crop click once and then restores the full view', async () => {
  const {world} = visualWindow();
  let beforeClick;
  const {result,requests} = await play([[{zoom:[100,100,300,260]},{click:[0,0]}],(res,session)=>{
    beforeClick = session.status().dispatched;
    return stream(res,[{click:[384,307]}]);
  },[{done:'checked',proof:'Visible'}]],world);
  assert.equal(result.kind,'done',result.reason);
  assert.equal(beforeClick,0);
  assert.deepEqual(world.sent,[{kind:'click',at:[200,180],hold:[]}]);
  assert.equal(result.metrics.dispatched,1);
  assert.equal(result.metrics.focusedFrames,1);
  assert.match(told(requests[1]),/Zoomed detail of \[100,100,300,260\]/);
  assert.doesNotMatch(told(requests[1]),/Numbered badges|v1\.1 Button/);
  assert.deepEqual(pngGrid(Buffer.from(picture(requests[1]),'base64')).size,{width:768,height:614});
  assert.equal(picture(requests[2]),picture(requests[0]));
});

test('a requested zoom is discarded when a different window replaces the view', async () => {
  const {world,view,frame} = visualWindow();
  const {result,requests} = await play([res => {
    view.observe = async () => ({...frame,window:3});
    return stream(res,[{zoom:[100,100,300,260]}]);
  },[{done:'checked',proof:'Visible'}]],world);
  assert.equal(result.kind,'done',result.reason);
  assert.equal(result.metrics.dispatched,0);
  assert.equal(result.metrics.focusedFrames,0);
  assert.match(told(requests[1]),/Zoom unavailable or view changed/);
  assert.equal(picture(requests[1]),picture(requests[0]));
});

test('an unchanged pixel click on a later turn offers detail without replaying the click', async () => {
  const {world,view} = visualWindow();
  view.assist = async () => assert.fail('No automatic pointer transfer');
  const {result,requests} = await play([[{wait:0}],[{click:[300,250]}],[{ask:'Inspect'}]],world);
  assert.deepEqual(sent(world),['click']);
  assert.equal(result.metrics.focusedFrames,1);
  assert.match(told(requests[2]),/Zoomed detail of \[140,90,460,410\]/);
  assert.match(told(requests[2]),/No local pixel change/);
});

test('numbered marks default on, can be disabled, and never affect the verification grid', async () => {
  for (const visualMarks of [undefined,true,false]) {
    const {world,frame} = visualWindow();
    const original = structuredClone(frame.grid), raw = frame.data;
    const {requests,result} = await play([[{done:'checked',proof:'Visible'}]],world,{options:{visualMarks}});
    assert.equal(result.kind,'done',result.reason);
    assert.deepEqual(frame.grid,original);
    assert.equal(frame.data,raw);
    assert.equal(picture(requests[0])===raw,visualMarks===false);
    assert.equal(told(requests[0]).includes('Numbered badges [1]..[1] on the image match v1.1..v1.1'),visualMarks!==false);
  }
});

test('a standalone follow-up verifies Preview locally, but a continuation still consults the model', async () => {
  const ledger = new ConversationLedger();
  const world = new Fake('window');
  const view = world.views.get('notepad'), observe = view.observe;
  view.observe = async () => ({...await observe(),window:2,controls:toolbar([{...toggle,selected:!!world.sent.length}])});
  await play([[{done:'找到 Preview',proof:'可見'}]],world,{ledger,goal:'有哪些開關？'});
  assert.ok(ledger.turns.length);
  const second = await play([[{click:[30,30]}],[{done:'已啟用',proof:'已勾選'}]],world,{ledger,goal:'啟用「Preview」'});
  assert.equal(second.result.kind,'done',second.result.reason);
  assert.deepEqual(sent(world),['click']);
  assert.equal(second.requests.length,0);
  assert.equal(second.result.metrics.localCompletions,1);
  for (const goal of ['再確認一次','繼續','Enable it again']) {
    const next = await play([[{done:'已確認',proof:'已勾選'}]],world,{ledger,goal});
    assert.equal(next.requests.length,1);
    assert.match(JSON.stringify(next.requests[0].input),/啟用「Preview」/);
  }
  assert.deepEqual(sent(world),['click']);
});

test('a quoted tab name on a follow-up is literal, but standing instructions still govern input', async () => {
  for (const instructions of ['', 'Do not switch tabs.']) {
    const world = new Fake('window');
    const view = world.views.get('notepad'), observe = view.observe;
    view.observe = async () => ({...await observe(),window:2,controls:toolbar(['Start','IT'].map((label,i) => ({
      role:'TabItem',label,enabled:true,actions:['select'],selected:i===world.sent.length,frame:{x:i*80,y:0,w:80,h:30},
    })))});
    const {result,requests} = await play([[{ask:'Stay on Start?'}]],world,{goal:'切換到「IT」分頁',
      talk:[{role:'assistant',text:'Start'}],options:{instructions}});
    assert.equal(requests.length,instructions ? 1 : 0);
    assert.deepEqual(sent(world),instructions ? [] : ['click']);
    assert.equal(result.metrics.localCompletions,instructions ? 0 : 1);
  }
});

test('post-action changes accompany the next image but not the durable conversation', async () => {
  const world = new Fake('window');
  const view = world.views.get('notepad'), observe = view.observe;
  view.observe = async () => ({...await observe(),controls:toolbar([{...toggle,selected:!!world.sent.length}])});
  const {requests,session} = await play([[{click:[30,30]}],[{done:'Checked',proof:'On'}]],world);
  assert.match(told(requests[1]),/verified: now selected[\s\S]*UI diff.*selected: "Preview"/);
  assert.doesNotMatch(JSON.stringify(session.talk),/UI diff/);
});

test('locate supplies the verified URL and the exact window image in one observation', async t => {
  const world = new Fake('window');
  const target = {pid:10,window_id:20};
  const url = 'https://example.org/dashboard?view=one&auth=PRIVATE';
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const calls = [];
  t.mock.method(Driver.prototype,'windows',async () => [{...target,app_name:'Browser',title:'Dashboard'}]);
  t.mock.method(Driver.prototype,'tools',async () => [{name:'get_window_state',annotations:{readOnlyHint:true},inputSchema:{type:'object'}}]);
  t.mock.method(Driver.prototype,'call',async (name,args) => {
    if (name === 'get_browser_state') return {structuredContent:{status:'ok',binding_quality:'exact',target_id:'one',tabs:[{tab_id:'1',active:true,url}]}};
    calls.push([name,args]);
    return {content:[{type:'image',mimeType:'image/png',data}],structuredContent:{...target,app_name:'Browser',window_title:'Dashboard',
      elements_complete:true,truncated:false,window_bounds:{x:0,y:0,width:800,height:600},elements:[toggle,{role:'Edit',value:'PRIVATE DRAFT'}]}};
  });
  const {requests,result} = await play([[{locate:url}],[{done:'Found',proof:'Dashboard'}]],world,{options:{computer:{}}});
  assert.equal(result.kind,'done',result.reason);
  assert.equal(requests.length,2);
  assert.deepEqual(calls,[['get_window_state',{...target,include_screenshot:true,tree_format:'elements',max_elements:100}]]);
  assert.equal(requests[1].input.at(-1).content[1].image_url,'data:image/png;base64,'+data);
  assert.ok(told(requests[1]).includes('https://example.org/dashboard?view=one'));
  assert.doesNotMatch(JSON.stringify(requests[1].input),/PRIVATE/);
  assert.match(told(requests[1]),/"verified":true/);
  assert.match(told(requests[1]),/Preview/);
  assert.match(requests[0].instructions,/get_window_state\(pid, window_id/);
  assert.doesNotMatch(requests[0].instructions,/press_key\(/);
});

test('only a centered plain toggle inside its own scroll pane is inferred, never a neighboring or covered action', () => {
  const map = toolbar([pane,toggle]);
  assert.equal(toggleAt(map,[29,31]).selectable,false);
  assert.equal(toggleAt(map,[21,30]),undefined);
  assert.doesNotMatch(JSON.stringify(map),/s12345678/);
  for (const elements of [[toggle,pane],[pane,{depth:2,role:'Group'},toggle],[{...pane,actions:['scroll','invoke']},toggle],
    [pane,toggle,{...toggle,frame:{x:31,y:24,w:30,h:30}}],[pane,{...toggle,selected:null}],
    [{...toggle,actions:['invoke']}],[{...toggle,actions:['select']}],[{...toggle,enabled:false}]]) {
    assert.equal(toggleAt(toolbar(elements),[31,30]),undefined);
  }
});

test('a delayed, unchanged or missing toggle readback cancels dependent input and never replays the click', async () => {
  for (const outcome of ['delayed','unchanged','missing','different window','lost receipt']) {
    const world = new Fake('window');
    const view = world.views.get('notepad');
    const observe = view.observe;
    let sent = 0, reads = 0, misses = 0, loans = 0;
    view.observe = async () => {
      if (sent) reads++;
      const selected = outcome === 'delayed' && reads >= 2;
      const window = sent && outcome === 'different window' ? 3 : 2;
      return {...await observe(),window,controls:toolbar(sent && outcome === 'missing' ? [] : [pane,{...toggle,selected}])};
    };
    view.perform = async (step,_signal,_learned,target) => {
      sent++;
      assert.equal(target.label,'Preview');
      assert.deepEqual(step.at,[29,30]);
      if (outcome === 'lost receipt') throw new NeedsDesktop('Missing receipt.');
    };
    view.unchangedToggle = () => misses++;
    view.assist = async () => { loans++; };
    const {result,requests} = await play([[{click:[29,30]},{key:'enter'}],[{ask:'Inspect'}]],world);
    assert.equal(result.kind,'blocked',result.reason);
    assert.equal(sent,1);
    assert.equal(loans,0);
    assert.equal(misses,Number(outcome==='unchanged'));
    assert.equal(requests.length,2);
    assert.match(told(requests[1]),outcome==='delayed'?/verified: now selected/:outcome==='unchanged'?/still unselected/:
      outcome==='lost receipt'?/Delivery uncertain/:/state unavailable/);
  }
});

test('a correction during final readback supersedes local completion without another click',async()=>{
  const world = new Fake('window');
  const view = world.views.get('notepad'), observe=view.observe;
  let session, reads=0;
  view.observe = async()=>({...await observe(),window:2,controls:toolbar([pane,toggle])});
  view.readState = async()=>{
    if (++reads===2) session.steer('改成只報告目前狀態，別再按');
    return {window:2,width:800,height:600,controls:toolbar([pane,{...toggle,selected:reads===1}])};
  };
  const {result,requests}=await play([[{done:'目前未啟用',proof:'讀回狀態'}]],world,
    {goal:'啟用「Preview」',during:s=>{session=s}});
  assert.equal(result.answer,'目前未啟用');
  assert.deepEqual(sent(world),['click']);
  assert.equal(result.metrics.localCompletions,0);
  assert.equal(requests.length,1);
  assert.match(JSON.stringify(requests[0].input),/改成只報告目前狀態/);
});

test('ineffective toggle routes do not change the input mode for another control, state or window', () => {
  const a = new LiveWindow({pid:1,window:2}), b = new LiveWindow({pid:1,window:3});
  const step = {kind:'click',at:[30,30],hold:[]};
  const item = overrides => toolbar([pane,{...toggle,...overrides}]).items[0];
  a.unchangedToggle(item());
  assert.equal(a.preferFocus(step,item()),false);
  a.unchangedToggle(item());
  assert.equal(a.preferFocus(step,item()),true);
  assert.equal(a.preferFocus(step,item({label:'Other'})),false);
  assert.equal(a.preferFocus(step,item({selected:true})),false);
  assert.equal(b.preferFocus(step,item()),false);
});

test('only a new decision on the unchanged area can request a guarded pixel edit', async () => {
  for (const [first,next,expected] of [[[60,60],[61,60],1],[[60,60],[110,60],0],[[30,30],[30,30],0]]) {
    const world = new Fake('window');
    world.effect = false;
    const view = world.views.get('notepad'), observe = view.observe;
    view.observe = async () => ({...await observe(),window:2,controls:toolbar([pane,{...toggle,actions:['invoke']}])});
    view.preferFocus = step => step.localEdit;
    const leases = [];
    view.assist = async (_signal,step,acquired) => { acquired(); leases.push(step.at); };
    const {result,requests} = await play([[{click:first}],[{click:next,localEdit:true}],[{ask:'Check'}]],world);
    assert.equal(result.kind,'blocked');
    assert.equal(world.sent.length,1);
    assert.equal(leases.length,expected);
    assert.equal(result.metrics.foregroundLoans,expected);
    assert.equal(told(requests[1]).includes('No local pixel change'),first[0]===60);
  }
});

test('foreground steps of one reply run in one go, in one hold, until the target changes', async () => {
  const world = new Fake('window');
  const view = world.views.get('notepad');
  const steps = [], log = [];
  view.preferFocus = () => true;
  view.assist = async (_signal, step, acquired) => {
    if (step.text === 'late') throw new Changed('Another window opened.');
    acquired(!steps.length);
    steps.push(step.text ?? step.chord.key);
    world.light += 20;
  };
  const { result, requests } = await play([
    [{ type: 'uptime' }, { key: 'enter' }, { type: 'whoami' }, { key: 'enter' }],
    [{ type: 'late' }, { key: 'enter' }],
    [{ done: 'ok', proof: 'both results' }],
  ], world, { options: { trace: (event, detail) => log.push({ event, ...detail }) } });
  assert.equal(result.kind, 'done', result.reason);
  assert.deepEqual(steps, ['uptime', 'enter', 'whoami', 'enter']);
  assert.equal(requests.length, 3);
  assert.equal(result.metrics.foregroundLoans, 1);
  assert.match(told(requests[2]), /Another window opened.*not sent/);
  assert.deepEqual(log.filter(e => e.event === 'turn').map(e => [e.inputs, e.ended]),
    [[4, 'reply complete'], [0, 'target changed'], [0, 'done']]);
  assert.doesNotMatch(JSON.stringify(log), /uptime|whoami|both results/, 'The log must not contain what was typed or seen.');
});

test('a past response does not hide later missed clicks on the same window', () => {
  const click = { kind: 'click', at: [30, 30], hold: [] };
  const mute = new LiveWindow({ pid: 1, window: 2 });
  mute.reacted([click], false);
  assert.equal(mute.preferFocus(click), false, 'One click may simply have done nothing.');
  mute.reacted([click], false);
  assert.equal(mute.preferFocus(click), true);
  const normal = new LiveWindow({ pid: 1, window: 3 });
  normal.reacted([click], true);
  normal.reacted([click], false);
  assert.equal(normal.preferFocus(click), false);
  normal.reacted([click], false);
  assert.equal(normal.preferFocus(click), true);
});

test('asking for a schema preserves the selected window, coordinates and visual action route', async t => {
  const world = new Fake('window');
  world.views.get('notepad').target = {pid:10,window_id:20};
  t.mock.method(Driver.prototype,'tools',async () => [{name:'click',inputSchema:{type:'object'}}]);
  const {result,requests,session} = await play([
    [{describe:'click'}],[{click:[20,30]}],[{done:'clicked',proof:'checked'}],
  ],world,{options:{computer:{}}});
  assert.equal(result.kind,'done');
  assert.deepEqual(sent(world),['click']);
  assert.match(told(requests[0]), /tracked window: use visual actions directly/);
  assert.match(told(requests[1]), /View: notepad.*\n[\s\S]*inputSchema/);
  assert.doesNotMatch(told(requests[2]),/inputSchema/);
  assert.doesNotMatch(JSON.stringify(session.talk),/inputSchema/);
});

test('window, overview, @cua and message field share one system prefix and cache key', async t => {
  const world = new Fake('window');
  const view = world.views.get('notepad');
  world.views.set('screen1', { ...view, primaryDisplay: true, observe: async () => ({
    ...await view.observe(), screen: { x: 0, y: 0, width: 800, height: 600 },
  }) });
  world.views.set('chat', { ...view, observe: async () => ({ ...await view.observe(), controls: {
    app: 'Chat', title: 'Inbox', width: 800, height: 600, texts: [],
    items: [{ ref: 'v1.1', role: 'Edit', label: 'Message', rect: { x: 10, y: 10, width: 60, height: 30 } }],
  } }) });
  t.mock.method(Driver.prototype, 'tools', async () => [{ name: 'click', inputSchema: { type: 'object' } }]);
  const ledger = new ConversationLedger();
  const { requests, result } = await play([
    [{ switch: 'screen1' }], [{ describe: 'click' }], [{ switch: 'chat' }], [{ done: 'Checked', proof: 'Inbox' }],
  ], world, { ledger, goal: 'Check Message', options: { computer: {}, instructions: 'Stay concise.' } });
  assert.equal(result.kind, 'done', result.reason);
  assert.equal(requests.length, 4);
  assert.match(requests[0].instructions, /Stay concise/);
  for (const request of requests) {
    assert.equal(request.instructions, requests[0].instructions);
    assert.equal(request.prompt_cache_key, ledger.id);
  }
  assert.match(told(requests[0]), /visual window/);
  assert.match(told(requests[1]), /read-only screen overview/);
  assert.match(told(requests[2]), /@cua: use native tools/);
  assert.match(told(requests[3]), /message field visible/);
  assert.deepEqual(ledger.anchoredWindow, { app: 'Chat', title: 'Inbox' });
});

test('a local keyboard refusal blocks an entire command without a retry or Enter', async () => {
  for (const action of [{ terminal:'uptime' }, { type:'uptime' }]) {
    const blocked = async () => { throw new InputLanguageError('請在本機切換為英文鍵盤。'); };
    const world = new Fake('window', blocked);
    world.views.get('notepad').terminal = blocked;
    const { result, requests } = await play([[action, { key:'enter' }]], world, { goal:'在 RDP 終端查 uptime' });
    assert.equal(result.kind, 'blocked');
    assert.match(result.reason, /本機/);
    assert.equal(requests.length, 1);
    assert.deepEqual(sent(world), []);
  }
});

test('a terminal that cannot be read is asked once, then ordinary input takes over', async () => {
  const world = new Fake('window');
  let reads = 0;
  world.views.get('notepad').terminal = async () => { reads++; throw new Unsent('Could not verify an empty terminal prompt.'); };
  const { result, requests } = await play([[{ terminal: 'uptime' }], [{ terminal: 'uptime' }], [{ type: 'uptime' }, { key: 'enter' }], [{ done: 'ok', proof: 'p' }]],
    world, { goal: '在終端查 uptime' });
  assert.equal(result.kind, 'done', result.reason);
  assert.equal(reads, 1);
  assert.match(requests[0].instructions, /Optional shortcut: \{"terminal"/);
  assert.equal(requests[1].instructions, requests[0].instructions);
  assert.match(told(requests[0]), /terminal shortcut enabled/);
  assert.doesNotMatch(told(requests[1]), /terminal shortcut enabled/);
  for (const request of requests.slice(0, 2)) assert.match(request.instructions, /guest indicator.*ENG.*connection change or user takeover/);
  assert.deepEqual(sent(world), ['type', 'key']);
});

test('a missing display gets one more read, not another input or an endless monitor loop', async () => {
  const world = new Fake('window');
  const screen = world.views.get('notepad');
  world.views.clear();
  for (const [i,name] of ['screen1','screen2'].entries()) world.views.set(name,{
    ...screen,primaryDisplay:i===0,observe:async()=>({...await screen.observe(),screen:{x:i*800,y:0,width:800,height:600}}),
  });
  const {result,requests} = await play([[{ask:'我看不到視窗資料。'}]],world,{goal:'查看兩台螢幕的視窗'});
  assert.equal(result.kind,'blocked');
  assert.equal(result.metrics.recoveredViews,1);
  assert.equal(requests.length,2);
  assert.match(told(requests[0]), /View: screen1/);
  assert.match(told(requests[1]), /View: screen2/);
  assert.deepEqual(world.sent,[]);
  const question = await play([[{ask:'使用哪個帳號？'}]],world,{goal:'查看兩台螢幕的視窗'});
  assert.equal(question.requests.length,1);
});

test('steps run while the model is still writing, and done needs a later look', async () => {
  const world = new Fake();
  let early;
  const { result, requests } = await play([
    res => stream(res, [{ click: [5, 5] }, { type: 'hi' }, { done: 'typed', proof: 'guess' }], async i => {
      if (i === 1) {
        await delay(150);
        early = world.sent.length;
      }
    }),
    [{ done: 'typed', proof: 'hi is visible' }],
  ], world);
  assert.equal(early, 1, 'The first click must not wait for the rest of the reply.');
  assert.deepEqual(sent(world), ['click', 'type']);
  assert.equal(result.kind, 'done');
  assert.equal(result.evidence, 'hi is visible');
  assert.equal(result.metrics.dispatched, 2);
  assert.match(told(requests[1]), /Check the new image/);
  assert.equal(world.closed, true);
});

test('a correction refreshes the view during the shared WebSocket handshake and sends only the new request', async t => {
  const original = process.env.SKYPILOT_TRANSPORT;
  delete process.env.SKYPILOT_TRANSPORT;
  t.after(() => { if (original !== undefined) process.env.SKYPILOT_TRANSPORT = original; });
  const world = new Fake();
  const surface = world.views.get('screen1');
  const observe = surface.observe;
  const refreshed = Promise.withResolvers();
  let corrected = false, probes = 0;
  surface.observe = async () => {
    const frame = await observe();
    if (!corrected) return frame;
    refreshed.resolve();
    return { ...frame, data: 'AQ==' };
  };
  const requests = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient(_info, accept) {
    if (++probes === 1) {
      corrected = true;
      session.steer('check the revised view');
    }
    // The upgrade can only finish after the corrected turn starts observing.
    refreshed.promise.then(() => accept(true));
  } });
  t.after(() => server.close());
  server.on('connection', socket => socket.on('message', data => {
    requests.push(JSON.parse(data));
    socket.send(JSON.stringify({ type: 'response.completed', response: complete([{ done: 'ok', proof: 'p' }]) }));
  }));
  await once(server, 'listening');
  const model = async () => ({ url: 'http://127.0.0.1:' + server.address().port + '/responses', model: 'fixture', apiKey: 'fixture' });
  const session = new Session({ model, execute: true, instructions: '', maxTurns: 3, timeoutMs: 4000 }, 'check the view');
  const result = await session.run(new AbortController().signal, async () => world);
  assert.equal(result.kind, 'done', result.reason);
  assert.equal(probes, 1);
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests[0].input), /check the revised view/);
  assert.equal(requests[0].input.at(-1).content.at(-1).image_url, 'data:image/png;base64,AQ==');
});

test('a correction while the model writes replaces the rest of the plan', async () => {
  const world = new Fake();
  const { result, requests } = await play([
    res => stream(res, [{ click: [5, 5] }, { type: 'wrong' }], async () => await delay(800)),
    [{ type: 'right' }],
    [{ done: 'ok', proof: 'p' }],
  ], world, { during: async session => {
    while (!world.sent.length) await delay(10);
    session.steer('write right instead');
  } });
  assert.equal(result.kind, 'done');
  assert.deepEqual(world.sent.map(s => s.text ?? s.kind), ['click', 'right']);
  assert.match(told(requests[1]), /write right instead/);
});

test('long investigations keep the goal, later corrections and early findings after the history rolls over', async () => {
  const goal = '查遠端服務為什麼失敗，回報原因和證據。';
  const correction = '改查測試機，不要重啟。';
  const finding = '測試機 09:12 回傳 503。';
  const { result, requests } = await play([
    (_res, session) => { session.steer(correction); },
    [{ say: finding }, { key: 'pagedown' }],
    ...Array.from({ length: 125 }, () => [{ key: 'pagedown' }]),
    [{ done: '上游服務未啟動。', proof: finding }],
  ], new Fake(), { goal, options: { maxTurns: undefined, timeoutMs: undefined } });
  assert.equal(result.kind, 'done');
  assert.equal(result.metrics.dispatched, 126);
  for (const request of requests.slice(2)) {
    const context = request.input.map(m => m.content[0].text).join('\n');
    assert.ok(context.includes(goal), 'original goal missing');
    assert.ok(context.lastIndexOf(correction) > context.lastIndexOf(goal), 'latest correction missing or overridden by the original goal');
    assert.ok(context.includes(finding), 'early evidence missing');
  }
  assert.equal(result.evidence, finding);
});

test('a follow-up remembers verified findings and the final answer after raw steps roll off', async () => {
  const ledger = new ConversationLedger();
  const { result } = await play([[{ say: 'Found blue' }, { done: 'Finished', proof: 'blue tab' }]],
    new Fake(), { goal: 'Inspect tabs', ledger });
  assert.equal(result.kind, 'done');
  for (let n = 0; n < 80; n++) ledger.recordTurn(n % 2 ? 'user' : 'assistant', 'step ' + n);
  assert.doesNotMatch(JSON.stringify(ledger.turns), /Found blue|Finished/);
  const { requests } = await play([[{ done: 'blue' }]], new Fake(), { goal: 'Which color?', ledger });
  const history = requests[0].input.map(m => m.content[0].text).join('\n');
  for (const text of ['Inspect tabs', 'Found blue', 'Finished', 'blue tab', 'Which color?']) assert.ok(history.includes(text));
  assert.equal(requests[0].prompt_cache_key, ledger.id);
});

test('task budgets are opt-in and do not replace manual cancellation', async () => {
  const steps = [[{ key:'pagedown' }], [{ key:'pagedown' }], [{ done:'ok' }]];
  const limited = await play(steps, new Fake(), {options:{maxTurns:2,timeoutMs:undefined}});
  assert.equal(limited.result.kind,'blocked');
  assert.match(limited.result.reason,/Turn budget/);
  assert.equal(limited.requests.length,2);
  const timed = await play([[{wait:2000}]],new Fake(),{options:{maxTurns:undefined,timeoutMs:100}});
  assert.equal(timed.result.kind,'stopped');
  assert.match(timed.result.reason,/Time budget/);
});

test('stop ends a running step at once and nothing follows', async () => {
  const world = new Fake('desktop', async (_step, signal) => { await delay(10000, undefined, { signal }); });
  const started = performance.now();
  const { result } = await play([[{ click: [5, 5] }, { click: [6, 6] }]], world, { options:{maxTurns:undefined,timeoutMs:undefined}, during: async session => {
    await delay(300);
    session.stop();
  } });
  assert.equal(result.kind, 'stopped');
  assert.deepEqual(sent(world), []);
  assert.ok(performance.now() - started < 3000);
});

test('a changed screen cancels the remaining steps and asks again with a new image', async () => {
  let first = true;
  const world = new Fake('desktop', async () => {
    if (first) {
      first = false;
      throw new Changed('The screen changed at the target.');
    }
  });
  const { result, requests } = await play([[{ click: [5, 5] }, { type: 'x' }], [{ click: [9, 9] }], [{ done: 'ok' }]], world);
  assert.equal(result.kind, 'done');
  assert.deepEqual(world.sent.map(s => s.at), [[9, 9]]);
  assert.match(told(requests[1]), /changed at the target.*not sent/);
});

test('invalid steps get feedback and another try, but not forever', async () => {
  const world = new Fake();
  const { result, requests } = await play([[{ click: [5000, 5] }], [{ fly: true }], [{ done: 'ok' }]], world);
  assert.equal(result.kind, 'done');
  assert.match(told(requests[1]), /outside the 800×600/);
  const broken = await play([[{ fly: true }]], new Fake());
  assert.equal(broken.result.kind, 'failed');
  assert.equal(broken.requests.length, 4);
});

test('a refused background step never gets replayed on the visible desktop', async () => {
  const world = new Fake('window', () => { throw new NeedsDesktop('The app refuses background input.'); });
  const { result, requests } = await play([[{ click: [50, 20] }, { key: 'enter' }], [{ done: 'not actually done' }]], world);
  assert.equal(result.kind, 'blocked');
  assert.match(result.reason, /foreground/i);
  assert.equal(result.metrics.dispatched, 0);
  assert.equal(requests.length, 1);
  assert.equal(world.closed, true);
});

test('an unresponsive background window stops without touching the real desktop', async () => {
  const world = new Fake('window');
  world.effect = false;
  const { result } = await play([[{ click: [5, 5] }]], world);
  assert.equal(result.kind, 'blocked');
  assert.match(result.reason, /foreground/i);
  assert.equal(result.metrics.dispatched, 2);
});

test('input without any visible effect ends as blocked instead of looping', async () => {
  const world = new Fake();
  world.effect = false;
  const { result, requests } = await play([[{ click: [5, 5] }]], world);
  assert.equal(result.kind, 'blocked');
  assert.match(told(requests[1]), /looks the same as before/);
  assert.equal(world.sent.length, 4);
});

test('questions are answered on the screen without input', async () => {
  const shown = [];
  const world = new Fake();
  const { result } = await play([[{ circle: [10, 10, 60, 40], label: 'here' }, { say: 'Turn it on here.' }, { done: 'Shown.' }]], world,
    { stage: { phase() {}, show: step => shown.push(step.kind), async review() {} } });
  assert.equal(result.kind, 'done');
  assert.deepEqual(shown, ['circle', 'say']);
  assert.deepEqual(sent(world), []);
});

test('a review pause comes before the step it announces, and stopping there prevents it', async () => {
  const world = new Fake();
  const { result } = await play([[{ review: 'Sending to Amy' }, { click: [5, 5] }]], world,
    { stage: { phase() {}, show() {}, review: async (_text, signal) => { await delay(10000, undefined, { signal }); } },
      during: async session => { while (session.status().phase !== 'reviewing') await delay(10); session.stop(); } });
  assert.equal(result.kind, 'stopped');
  assert.deepEqual(sent(world), []);
});

test('speech: the named app opens early, everything else waits for the whole sentence', async () => {
  const world = new Fake();
  const { result, requests } = await play([
    [{ open: 'Paint' }, { click: [1, 1] }],
    [{ click: [7, 7] }],
    [{ done: 'ok' }],
  ], world, { goal: '打開小畫家', speaking: true, during: async session => {
    while (!world.opened.length) await delay(10);
    await delay(200);
    assert.deepEqual(sent(world), []);
    session.hear('打開小畫家畫一隻貓', true);
  } });
  assert.equal(result.kind, 'done');
  assert.deepEqual(world.opened, ['Paint']);
  assert.deepEqual(world.sent.map(s => s.at), [[7, 7]]);
  assert.match(told(requests[1]), /complete request:\]\n打開小畫家畫一隻貓/);
});

test('a follow-up still knows what was said before', async () => {
  const talk = [];
  await play([[{ say: 'The switch is here.' }, { done: 'Shown.' }]], new Fake(), { goal: 'Where is dark mode?', talk });
  const { requests } = await play([[{ done: 'ok' }]], new Fake(), { goal: 'Turn it on for me', talk });
  const text = JSON.stringify(requests[0].input);
  assert.match(text, /Where is dark mode\?/);
  assert.match(text, /The switch is here/);
  assert.match(told(requests[0]), /Turn it on for me/);
});

test('planning only returns the steps and sends nothing', async () => {
  const world = new Fake();
  const { result } = await play([[{ click: [5, 5] }, { type: 'x' }]], world, { options: { execute: false } });
  assert.equal(result.kind, 'planned');
  assert.deepEqual(result.actions.map(a => a.kind), ['click', 'type']);
  assert.deepEqual(sent(world), []);
});

test('a page that finishes loading while the model thinks is looked at again before anything is sent', async () => {
  const world = new Fake();
  const { result, requests } = await play([
    async res => { await delay(900); if (!res.destroyed) await stream(res, [{ click: [1, 1] }]).catch(() => {}); },
    [{ done: 'loaded', proof: 'p' }],
  ], world, { during: async () => { await delay(150); world.light = 90; } });
  assert.equal(result.kind, 'done');
  assert.equal(result.answer, 'loaded');
  assert.deepEqual(sent(world), [], 'A step planned on the old picture must not run.');
  assert.equal(requests.length, 2);
  assert.equal(result.metrics.turns, 1);
  assert.ok(result.metrics.elapsedMs < 850, 'The old answer is not awaited.');
});

test('a moving panel can cancel one stale plan but not a verified answer from a stable region', async () => {
  const world = new Fake('window');
  const view = world.views.get('notepad');
  const pixels = new Uint8Array(100);
  pixels[0] = 200;
  view.peek = async () => ({columns:10, rows:10, light:pixels.slice()});
  view.observe = async () => ({width:80,height:80,data:'AA==',mimeType:'image/png',grid:await view.peek()});
  const repaint = reply => async res => {
    pixels.fill(pixels[99]+50, 60);
    await delay(450);
    if (!res.destroyed) await stream(res, [reply]);
  };
  const {result,requests} = await play([
    repaint({click:[12,60]}), repaint({done:'Verified',proof:'upper left',evidenceArea:[0,0,32,24]}),
    [{ask:'unnecessary retry'}],
  ], world);
  assert.equal(result.answer, 'Verified');
  assert.equal(requests.length,2);
  assert.equal(result.metrics.cancelledRequests,1);
  assert.deepEqual(world.sent,[]);
});

test('a change inside the evidence area rejects an answer even below the whole-image threshold', async () => {
  const world = new Fake('window');
  const view = world.views.get('notepad');
  const frame = view.observe;
  let reads = 0;
  view.observe = async () => {
    const next = await frame();
    next.grid.light[0] = ++reads === 1 ? 100 : 200;
    return next;
  };
  const {result, requests} = await play([
    [{done:'stale',proof:'upper left',evidenceArea:[0,0,24,24]}],
    [{done:'new',proof:'upper left',evidenceArea:[0,0,24,24]}],
  ],world);
  assert.equal(result.answer,'new');
  assert.equal(requests.length,2);
});

test('a view that never rests does not keep the model from answering', async () => {
  const world = new Fake();
  const film = setInterval(() => { world.light = (world.light + 40) % 240; }, 60);
  const { result, requests } = await play([res => delay(500).then(() => stream(res, [{ done: 'ok', proof: 'p' }]))], world);
  clearInterval(film);
  assert.equal(result.kind, 'done');
  assert.ok(requests.length <= 5, String(requests.length));
});

test('after acting, the model is told that its steps were sent', async () => {
  const world = new Fake();
  const { requests } = await play([[{ click: [5, 5] }, { type: 'hi' }], [{ done: 'ok', proof: 'p' }]], world);
  assert.match(told(requests[1]), /Sent: 2 steps, and the view changed.*do not send them again/);
});

test('a question written together with steps waits until the model has seen their effect', async () => {
  const world = new Fake();
  const { result, requests } = await play([[{ click: [5, 5] }, { ask: 'Did it work?' }], [{ done: 'It worked', proof: 'p' }]], world);
  assert.equal(result.kind, 'done');
  assert.equal(requests.length, 2);
  const { result: stuck } = await play([[{ ask: 'Which one?' }]], new Fake());
  assert.equal(stuck.kind, 'blocked');
  assert.equal(stuck.reason, 'Which one?');
});

test('a missing background image blocks even when a previous step has already run', async () => {
  for (const lostAt of [1, 2]) {
    const world = new Fake('window');
    const surface = world.views.get('notepad');
    const { observe } = surface;
    let looks = 0;
    surface.observe = async () => { if (++looks >= lostAt) throw new NeedsDesktop('The window cannot be seen in the background.'); return observe(); };
    const { result } = await play([[{ click: [5, 5] }], [{ done: 'x' }]], world);
    assert.equal(result.kind, 'blocked');
    assert.match(result.reason, /cannot be seen.*foreground/i);
    assert.equal(result.metrics.dispatched, lostAt - 1);
    assert.equal(world.closed, true);
  }
});
