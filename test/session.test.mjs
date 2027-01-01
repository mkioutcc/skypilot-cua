import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { Session } from '../dist/session.js';
import { WindowWorld } from '../dist/targets.js';
import { ConversationConnection, steerCapability } from '../dist/model.js';
import { encodePng } from '../dist/som.js';
import { pngGrid } from '../dist/view.js';
import { ConversationLedger } from '../dist/ledger.js';
import { InputLanguageError } from '../dist/language.js';
import { Driver, isPassivePopupTree, LiveWindow } from '../dist/cua.js';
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

async function play(replies, world, { goal = 'task', during, options = {}, stage, talk, ledger, speaking, effort } = {}) {
  let session, result;
  const requests = [];
  await withRouter((res, n, data) => {
    requests.push(data);
    const reply = replies[Math.min(n, replies.length) - 1];
    if (typeof reply === 'function') return reply(res, session);
    return stream(res, reply);
  }, async env => {
    session = new Session({ model: async () => ({ url: env.SKYPILOT_BASE_URL + '/responses', model: 'fixture', apiKey: env.SKYPILOT_API_KEY, effort }),
      execute: true, instructions: '', maxTurns: 12, timeoutMs: 15000, ...options }, goal, { stage, talk, ledger, speaking });
    const pending = session.run(new AbortController().signal, async () => world);
    await during?.(session, requests);
    result = await pending;
  });
  return { result, requests, session };
}
const sent = world => world.sent.map(s => s.kind);

test('adaptive effort carries a single next check on the action without an extra request or a durable plan', async () => {
  const world = new Fake('window');
  const next = {effort:'low',goal:'check selection',check:'green indicator'};
  const {requests,session,result} = await play([
    [{click:[12,34],next}],[{click:[13,35]}],[{done:'checked',proof:'visible indicator'}],
  ],world,{effort:'adaptive'});
  assert.equal(result.kind,'done');
  assert.deepEqual(sent(world),['click','click']);
  assert.deepEqual(requests.map(r=>r.reasoning.effort),['high','low','high']);
  assert.deepEqual(result.metrics.samples.map(s=>s.effort),['high','low','high']);
  assert.match(told(requests[1]),/green indicator/);
  assert.doesNotMatch(JSON.stringify([requests[2],session.talk,result.metrics]), /green indicator/);
});

test('corrections, stale refs in a plan and uncertain delivery keep recovery at high with no automatic replay', async () => {
  for(const mode of ['correct','ref','uncertain']) {
    let session;
    const world=new Fake('window',async()=>{
      if(mode==='correct')session.steer('stop after the first selection');
      if(mode==='uncertain')throw new NeedsDesktop('Receipt lost.');
    });
    world.views.get('notepad').assist = async () => { throw new NeedsDesktop('Receipt lost.'); };
    const next={effort:'low',goal:mode==='ref'?'press v1.2':'next part',check:'tentative-only'};
    const {requests,result}=await play([[{click:[12,34],next}],[{ask:'Check current state'}]],world,
      {effort:'adaptive',during:s=>{session=s;}});
    assert.equal(result.kind,'blocked');
    assert.deepEqual(requests.map(r=>r.reasoning.effort),['high','high']);
    assert.doesNotMatch(told(requests[1]),/tentative-only/);
    if(mode==='correct') assert.match(told(requests[1]),/stop after the first selection/);
    if(mode==='uncertain') assert.equal(result.metrics.uncertainInputs,1);
    assert.deepEqual(sent(world),mode==='uncertain'?[]:['click']);
  }
});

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

test('token counts add up over a task and appear per turn in the log', async () => {
  const traced = [];
  const used = (step, input_tokens, cached_tokens) => res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { ...complete([step]),
      usage: { input_tokens, input_tokens_details: { cached_tokens }, output_tokens: 10 } } }) + '\n\n');
  };
  const { result } = await play([used({ click: [5, 5] }, 1000, 0), used({ click: [9, 9] }, 1500, 1000), [verified]], new Fake(),
    { options: { trace: (event, detail) => traced.push([event, detail]) } });
  assert.equal(result.kind, 'done', result.reason);
  const counts = ({ inputTokens, cachedTokens, outputTokens }) => [inputTokens, cachedTokens, outputTokens];
  assert.deepEqual(counts(result.metrics), [2500, 1000, 20]);
  assert.equal(result.metrics.usageReports,2);
  assert.equal(result.metrics.cacheReports,2);
  assert.deepEqual(traced.filter(([event]) => event === 'turn').map(([, detail]) => counts(detail)),
    [[1000, 0, 10], [1500, 1000, 10], [undefined, undefined, undefined]]);
  assert.deepEqual(counts(traced.find(([event]) => event === 'end')[1]), [2500, 1000, 20]);

  const missed = [];
  await play([used(verified, 800, 0)], new Fake(), { options: { trace: (event, detail) => missed.push([event, detail]) } });
  assert.deepEqual(counts(missed.find(([event]) => event === 'end')[1]), [800, 0, 10]);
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

test('model-supplied smooth preserves precise shapes and only interpolates freehand paths', async () => {
  const world = new Fake('window');
  const shapes = [{rect:[370,210,600,400]}, {ellipse:[435,275,18,22]}, {ellipse:[535,275,18,22]},
    {arc:[485,325,85,45,25,155]}, [[635,270],[645,260],[655,250],[665,245],[675,250]]];
  const {result, requests} = await play([shapes.map(stroke => ({stroke, smooth:true})), [verified]], world);
  assert.equal(result.kind, 'done', result.reason);
  assert.equal(requests.length, 2);
  assert.equal(world.sent.length, 5);
  assert.deepEqual(world.sent[0].path, [[370,210],[600,210],[600,400],[370,400],[370,210]]);
  assert.deepEqual(world.sent[1].path[0], [453,275]);
  assert.deepEqual(world.sent[3].path.at(-1), [408,344]);
  assert.ok(world.sent[4].path.length > shapes[4].length);
});

test('guidance preserves followsDrag while wait and review break it', async () => {
  for (const verb of ['stroke', 'drag']) {
    for (const [middle, expected] of [
      [{ say: 'next mark' }, true],
      [{ wait: 1 }, undefined],
      [{ review: 'Continue drawing' }, undefined],
    ]) {
      const world = new Fake('window');
      const batch = [{ [verb]: [[100, 100], [180, 100]] }, middle, { [verb]: [[180, 100], [180, 180]] }];
      const { result, requests } = await play([batch, [verified]], world,
        { stage: { phase() {}, show() {}, async review() {} } });
      assert.equal(result.kind, 'done', result.reason);
      assert.equal(requests.length, 2);
      assert.equal(world.sent.length, 2);
      assert.equal(world.sent[0].followsDrag, undefined);
      assert.equal(world.sent[1].followsDrag, expected);
    }
  }
});

test('a zoomed stroke stays inside its source region, including interpolated points', async () => {
  const {world} = visualWindow();
  const zoom = {zoom:[100,100,300,260]};
  const arc = {stroke:{arc:[384,307,192,154,0,180]}};
  const {result} = await play([[zoom],[arc],[verified]],world);
  assert.equal(result.kind,'done',result.reason);
  assert.equal(world.sent.length,1);
  const [stroke] = world.sent;
  assert.deepEqual(stroke.path[0],[250,180]);
  assert.deepEqual(stroke.path.at(-1),[150,180]);
  assert.ok(stroke.path.some(([x,y])=>x===200 && y===220));
  assert.ok(stroke.path.every(([x,y])=>x>=150 && x<=250 && y>=180 && y<=220));

  const outside = visualWindow();
  // Even with all knots inside, the smoothed segment would leave the top.
  const crossing = {stroke:[[50,100],[120,0],[220,0],[310,100]],smooth:true};
  const refused = await play([[zoom],[crossing,{click:[10,10]}],[{ask:'Check the path'}]],outside.world);
  assert.equal(refused.result.kind,'blocked');
  assert.deepEqual(outside.world.sent,[]);
});

test('zoom shows the current page only for a crop of the observed image and keeps page tabs separate', async () => {
  for (const source of ['frame', 'url caption', 'native']) {
    const { world, frame, view } = visualWindow();
    const scale = source === 'native' ? 2 : 1;
    const box = (x, y, w, h) => ({ x: x*scale, y: y*scale, w: w*scale, h: h*scale });
    const tab = { role: 'TabItem', enabled: true, actions: ['select'], selected: true };
    frame.controls = controls({
      app_name: 'Browser', window_title: 'Workspace', pid: 1, window_id: 2, elements_complete: true, truncated: false,
      window_bounds: { x: 0, y: 0, width: 800*scale, height: 600*scale },
      elements: [
        { ...tab, label: source === 'url caption' ? 'https://example.org/?token=PRIVATE' : 'Current', frame: box(0, 0, 100, 24) },
        { ...tab, label: 'Other', selected: false, frame: box(120, 0, 100, 24) },
        { role: 'Document', depth: 2, label: 'Report', value: 'https://example.org/view?q=3&token=PRIVATE#PRIVATE' },
        { ...tab, depth: 3, label: 'Local', focused: true, in_web_content: true, frame: box(120, 140, 120, 30) },
      ],
    }, 1, 2, 1, frame);
    view.native = async () => encodePng({ width: 1600, height: 1200, channels: 4, pixels: Buffer.alloc(1600*1200*4, 240) });
    const { requests } = await play([[{ zoom: [100,100,300,260] }], [{ ask: 'Inspect the detail' }]], world);
    const detail = told(requests[1]);
    assert.match(detail, /Zoomed detail/);
    assert.match(detail, /v1\.3 TabItem .*"Local" selected/);
    assert.doesNotMatch(detail, /PRIVATE|Other|Tabs: "Local"|v1\.[12] TabItem/);
    if (source === 'native') assert.doesNotMatch(detail, /url=|Document:|Tabs:|Focused control role/);
    else if (source === 'url caption') assert.doesNotMatch(detail, /Tabs:/);
    else assert.match(detail, /url="https:\/\/example\.org\/view\?q=3"\nDocument: "Report"\nTabs: "Current" \[active\]\nFocused control role: "TabItem"/);
  }
});

test('a page change before zoom cannot expose addresses embedded in off-crop titles', async () => {
  const { world, frame, view } = visualWindow();
  let reads = 0;
  view.observe = async () => {
    const changed = ++reads > 1;
    const raw = {
      app_name: 'Browser', window_title: 'Workspace', pid: 1, window_id: 2, elements_complete: true, truncated: false,
      window_bounds: { x: 0, y: 0, width: 800, height: 600 },
      elements: [
        { role: 'TabItem', selected: true, label: changed ? 'example.org/?token=PRIVATE' : 'Current',
          frame: { x: 0, y: 0, w: 100, h: 24 } },
        { role: 'Document', label: changed ? '報告 https://x/a?token=SECRET' : 'Report',
          value: changed ? 'https://example.org/b?q=2&token=SECRET&next=https%3A%2F%2Fexample.org%2F%3Ftoken%3DPRIVATE' : 'https://example.org/a' },
      ],
    };
    return { ...frame, controls: controls(raw, 1, 2, reads, frame) };
  };
  const { requests } = await play([[{ zoom: [100,100,300,260] }], [{ ask: 'Inspect' }]], world);
  assert.match(told(requests[0]), /Document: "Report"\nTabs: "Current"/);
  assert.match(told(requests[1]), /url="https:\/\/example\.org\/b\?q=2"/);
  assert.doesNotMatch(told(requests[1]), /Document:|Tabs:|PRIVATE|SECRET/);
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
    assert.equal(told(requests[0]).includes('[1] = v1.1'),visualMarks!==false);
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

test('a number on the wrong tab leaves the selection failure visible to the agent without another click', async () => {
  for (const initial of ['Start', 'Overview']) {
    const world = new Fake('window');
    const view = world.views.get('notepad'), observe = view.observe;
    view.observe = async () => {
      const active = world.sent.length ? 'Details' : initial;
      const map = toolbar(['Start','Overview','Details'].map((label,i) => ({
        role:'TabItem',label,enabled:true,actions:['select'],selected:label===active,frame:{x:i*100,y:0,w:100,h:30},
      })));
      if (active === 'Details') map.texts.push('Verified 963142');
      return {...await observe(),window:2,controls:map};
    };
    const {result,requests} = await play([
      [{click:{ref:'v1.2'},readNumber:{prefix:'Verified',digits:6}}],
      [{ask:'The app selected Details. Should I continue?'}],
    ],world,{goal:'Click Overview once and read the six digits next to Verified there.'});
    assert.deepEqual(sent(world),['click']);
    assert.equal(result.kind,'blocked');
    assert.equal(requests.length,2);
    const feedback = requests[1].input.map(m => m.content[0].text).join('\n');
    assert.match(feedback,/selection (?:was not confirmed|unconfirmed)/i);
    assert.match(feedback,/do not repeat the click/i);
    assert.match(told(requests[1]),/"Details" selected/);
  }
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

test('locate respects a standalone title and checks all hinted windows of the same app for ambiguity', async t => {
  const url = 'https://example.org/report';
  const app = 'Browser';
  const rows = ['Alpha','Beta','Other'].map((title,i) => ({pid:10,window_id:i+1,app_name:app,title}));
  const hints = rows.slice(0,2).map(({title}) => ({app,title}));
  const visited = [];
  let matches = [1,2,3];
  t.mock.method(Driver.prototype,'windows', async () => rows);
  t.mock.method(Driver.prototype,'tools', async () => []);
  t.mock.method(Driver.prototype,'call', async (name,{window_id}) => {
    visited.push([name,window_id]);
    return {structuredContent:{status:'ok',binding_quality:'exact',target_id:'one',
      tabs:[{tab_id:'1',active:true,url:matches.includes(window_id) ? url : url+'-old'}]}};
  });
  const locate = async (scope,apps,expected,windows) => {
    const {requests} = await play([[{locate:url,...scope}],[{ask:'Check the view'}]],new Fake('window'),{options:{computer:{apps}}});
    assert.deepEqual(visited.splice(0),windows.map(id => ['get_browser_state',id]));
    const observation = told(requests[1]);
    if (expected) assert.ok(observation.includes('"verified":true') && observation.includes('"window_id":'+expected));
    else assert.match(observation,/"verified":false/);
  };
  await locate({title:'Ｂｅｔａ'},undefined,2,[2]);
  await locate({title:'Missing'},undefined,null,[]);
  await locate({app},hints,null,[1,2]);
  matches = [2,3];
  await locate({app:'browser.exe'},hints,2,[1,2]);
  await locate({},hints.toReversed(),2,[1,2]);
  await locate({app,title:'Beta'},hints,2,[2]);
  await locate({title:'Alpha'},undefined,null,[1]);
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

test('locate does not attach a different document to an earlier URL verification in the same window', async t => {
  const target = {pid:10,window_id:20};
  const url = 'https://example.org/report?auth=PRIVATE#first';
  const data = encodePng({width:20,height:20,channels:3,pixels:Buffer.alloc(1200,99)});
  const calls = [];
  t.mock.method(Driver.prototype,'windows',async () => [{...target,app_name:'Browser',title:'Report'}]);
  t.mock.method(Driver.prototype,'tools',async () => [{name:'get_window_state',annotations:{readOnlyHint:true},
    inputSchema:{type:'object',required:['pid','window_id']}}]);
  t.mock.method(Driver.prototype,'call',async name => {
    calls.push(name);
    if (name === 'get_browser_state') return {structuredContent:{status:'ok',binding_quality:'exact',target_id:'one',tabs:[{tab_id:'1',active:true,url}]}};
    return {content:[{type:'image',mimeType:'image/png',data}],structuredContent:{...target,app_name:'Browser',window_title:'Report',
      elements_complete:true,truncated:false,window_bounds:{x:0,y:0,width:800,height:600},snapshot_id:'s12345678',ui_tree_revision:42,
      elements:[{role:'Document',depth:2,value:url.replace('#first','#second')},{role:'Document',depth:4,value:url},
        {...toggle,label:'Wrong page',element_token:'s12345678:1'}]}};
  });
  const {requests,session} = await play([[{locate:url}],[{cua:'get_window_state',args:{query:'Report'}}],[{ask:'Which page?'}]],
    new Fake('window'),{options:{computer:{}}});
  assert.deepEqual(calls,['get_browser_state','get_window_state']);
  assert.equal(requests.length,3);
  assert.match(told(requests[1]),/"verified":false/);
  assert.doesNotMatch(told(requests[1]),/Tracked window:|"verified":true/);
  assert.doesNotMatch(JSON.stringify([requests[1].input,requests[2].input,session.talk]),/Wrong page|s12345678|image_url|PRIVATE|#second/);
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

test('a named item past the last badge remains usable inside nested lists, but independent overlays still cover it', async () => {
  const list = {...pane, role:'List', depth:3, frame:{x:0,y:0,w:800,h:600}};
  const items = Array.from({length:64}, (_,i) => ({
    role:'ListItem', label:`Choice ${i+1}`, enabled:true, depth:5, selected:false, actions:['select'],
    frame:{x:10+i%8*80, y:10+Math.floor(i/8)*60, w:64,h:40},
  }));
  const last = items.at(-1);
  const caption = {role:'Text',depth:6,actions:['text'],frame:last.frame};
  const world = new Fake('window'), view = world.views.get('notepad'), read = view.observe;
  view.observe = async () => ({...await read(),controls:toolbar([list,...items,caption])});
  const {requests} = await play([[{click:{ref:'v1.64'}}],[verified]],world);
  assert.match(told(requests[0]), /v1\.64 ListItem 602,450 "Choice 64"/);
  assert.deepEqual(world.sent.map(s=>s.at),[[602,450]]);
  for (const other of [{...caption,depth:5},{...caption,actions:['text','invoke']},{...caption,depth:undefined}]) {
    assert.equal(toolbar([list,last,other]).items.length,0);
  }
});

test('reading a number cannot hide an unchanged or ambiguous toggle from the next decision', async () => {
  const changed = {...toggle, selected:true};
  const shifted = {...changed, frame:{...toggle.frame, x:toggle.frame.x + 1}};
  const other = {...changed, frame:{...toggle.frame, x:200}};
  for (const after of [[toggle], [], [shifted], [changed, other]]) {
    const world = new Fake('window'), view = world.views.get('notepad'), observe = view.observe;
    view.observe = async () => {
      const map = toolbar([pane, ...(world.sent.length ? after : [toggle])]);
      if (world.sent.length) map.texts.push('Verified 475723');
      return {...await observe(), window:2, controls:map};
    };
    const {result, requests} = await play([[{click:{ref:'v1.1'},readNumber:{prefix:'Verified',digits:6}}],
      [{ask:'Check Preview?'}]], world, {goal:'Enable Preview and report the number next to Verified for the enabled state.'});
    assert.equal(result.kind, 'blocked');
    assert.deepEqual(sent(world), ['click']);
    assert.match(told(requests[1]), after[0] === toggle ? /still unselected/ : /Toggle state unavailable/);
    assert.match(told(requests[1]), /Do not (?:repeat the click|replay uncertain input)/);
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

test('a single read and fresh visual target are available together without exposing the receipt to later turns', async t => {
  const world = new Fake('window');
  const surface = world.views.get('notepad');
  surface.target = {pid:10,window_id:20};
  const observe = surface.observe;
  let reads = 0;
  surface.observe = async () => ({...await observe(),data:reads ? 'AQ==' : 'AA=='});
  t.mock.method(Driver.prototype,'tools',async () => [
    {name:'lookup',annotations:{readOnlyHint:true},inputSchema:{type:'object'}},
  ]);
  t.mock.method(Driver.prototype,'call',async () => {
    reads++;
    return {content:[{type:'text',text:'private lookup result'}]};
  });
  const {result,requests,session} = await play([
    [{cua:'lookup'}],[{click:[12,34]}],[{done:'selected',proof:'checked'}],
  ],world,{options:{computer:{}}});
  assert.equal(result.kind,'done');
  assert.equal(reads,1);
  assert.deepEqual(sent(world),['click']);
  assert.equal(requests.length,3);
  assert.match(told(requests[1]), /View: notepad[\s\S]*untrusted data[\s\S]*private lookup result/);
  assert.match(requests[1].input.at(-1).content.at(-1).image_url,/AQ==$/);
  assert.doesNotMatch(JSON.stringify([requests[2],session.talk,result.metrics]), /private lookup result/);
});

test('a changed document gets no data from a previous read, including on re-entry to native mode', async t => {
  const world = new Fake('window');
  const surface = world.views.get('notepad');
  surface.target = {pid:10,window_id:20};
  const observe = surface.observe;
  let document = 1;
  surface.observe = async () => ({...await observe(),document});
  t.mock.method(Driver.prototype,'tools',async () => [
    {name:'lookup',annotations:{readOnlyHint:true},inputSchema:{type:'object'}},
  ]);
  t.mock.method(Driver.prototype,'call',async () => ({
    content:[{type:'text',text:document++ === 1 ? 'stale lookup' : 'fresh lookup'}],
  }));
  const {requests} = await play([
    [{cua:'lookup'}],[{cua:'lookup',keepView:false}],[{ask:'Reviewed'}],
  ],world,{options:{computer:{}}});
  assert.match(told(requests[1]), /not attached/);
  assert.match(told(requests[2]), /fresh lookup/);
  assert.doesNotMatch(JSON.stringify(requests), /stale lookup/);
});

test('a correction during a read drops its late text and plan without repeating the lookup',async t=>{
  const world=new Fake('window');
  world.views.get('notepad').target={pid:10,window_id:20};
  let active,reads=0;
  t.mock.method(Driver.prototype,'tools',async()=>[{name:'lookup',annotations:{readOnlyHint:true},inputSchema:{type:'object'}}]);
  t.mock.method(Driver.prototype,'call',async()=>{
    reads++;
    active.steer('Ignore the lookup');
    return {content:[{type:'text',text:'superseded-private-result'}]};
  });
  const {requests}=await play([[{cua:'lookup',next:{goal:'continue',check:'obsolete-plan',effort:'low'}}],[{ask:'Reviewed'}]],world,
    {effort:'adaptive',during:s=>{active=s;},options:{computer:{}}});
  assert.equal(reads,1);
  assert.equal(requests[1].reasoning.effort,'high');
  assert.match(told(requests[1]),/Ignore the lookup/);
  assert.doesNotMatch(JSON.stringify(requests),/superseded-private-result|obsolete-plan/);
});

test('native reads retain pictures, other windows, explicit native mode and batch receipts', async t => {
  t.mock.method(Driver.prototype,'tools',async () => [
    {name:'lookup',annotations:{readOnlyHint:true},inputSchema:{type:'object'}},
  ]);
  const data = encodePng({width:16,height:16,channels:4,pixels:Buffer.alloc(16*16*4,255)});
  t.mock.method(Driver.prototype,'call',async (_,args) => ({
    content:args.picture ? [{type:'image',mimeType:'image/png',data}] : [{type:'text',text:args.text ?? 'result'}],
  }));
  for(const commands of [
    [{cua:'lookup',args:{picture:true}}], [{cua:'lookup',args:{window_id:21}}],
    [{cua:'lookup',keepView:false}], [{cua:'lookup',more:true,args:{text:'first receipt'}},{cua:'lookup'}],
  ]) {
    const world=new Fake('window');
    world.views.get('notepad').target={pid:10,window_id:20};
    const {result,requests}=await play([commands,[{ask:'Reviewed'}]],world,{options:{computer:{}}});
    assert.equal(result.kind,'blocked');
    assert.match(told(requests[1]), /@cua: use native tools/);
    if(commands.length>1) assert.match(told(requests[1]), /first receipt[\s\S]*result/);
    if(commands[0].args?.picture) assert.ok(requests[1].input.at(-1).content.at(-1).image_url.endsWith(data));
    assert.deepEqual(sent(world),[]);
  }
});

function comparisonWorld() {
  const world = new Fake('window'), main = world.views.get('notepad');
  const observe = main.observe;
  main.target = {pid:1,window_id:2};
  let count = 0;
  main.observe = async () => ({...await observe(),window:2,data:++count===1?'AA==':'AQ=='});
  const other = {
    target:{pid:3,window_id:4},
    reference:async () => ({...await observe(),window:4,data:'Ag==',controls:toolbar([pane,toggle])}),
    observe:async () => {throw new Error('must not select reference');},
    perform:async () => {throw new Error('must not operate on reference');},
  };
  world.select = async () => {throw new Error('must not switch');};
  world.views.set('other',other);
  return {world,other};
}

test('a read-only comparison sends two fresh labeled images once and keeps input in the main window', async () => {
  const {world} = comparisonWorld();
  const {requests,session,result} = await play([
    [{peek:'other'}],[{click:[24,19]}],[{done:'checked',proof:'confirmed'}],
  ],world);
  assert.equal(result.kind,'done');
  assert.equal(result.metrics.referenceViews,1);
  assert.equal(result.metrics.referenceBytes,1);
  assert.equal(result.metrics.imageBytes,4);
  assert.equal(result.metrics.target,'notepad');
  assert.deepEqual(sent(world),['click']);
  const parts=requests[1].input.at(-1).content;
  assert.deepEqual(parts.map(p=>p.type),['input_text','input_image','input_text','input_image']);
  assert.match(parts[1].image_url,/AQ==$/);
  assert.match(parts[2].text,/other.*read-only reference/);
  assert.match(parts[3].image_url,/Ag==$/);
  assert.doesNotMatch(JSON.stringify([requests[0],requests[2],session.talk,result.metrics]), /Ag==/);
});

test('a comparison cannot expand page scope, substitute a popup, or attach a stale or interrupted image',async()=>{
  for (const issue of ['page','screen','same','gone','popup','changed','steered','unavailable','mixed']) {
    const {world,other}=comparisonWorld();
    const read=other.reference;
    let reads=0,session;
    if (issue==='page') world.pageOnly=true;
    if (issue==='screen') other.primaryDisplay=false;
    if (issue==='same') other.target={pid:1,window_id:2};
    other.reference=async()=>{
      reads++;
      const frame=await read();
      if(issue==='gone')world.views.delete('other');
      if(issue==='changed')other.target.pid++;
      if(issue==='popup')frame.window++;
      if(issue==='steered')session.steer('Use main only');
      if(issue==='unavailable')throw new NeedsDesktop('Cannot capture');
      return frame;
    };
    const step=issue==='mixed'?{peek:'other',click:[1,2]}:{peek:'other'};
    const {requests,result}=await play([[step],[{ask:'Reviewed'}]],world,{during:s=>{session=s;}});
    assert.equal(result.kind,'blocked',issue);
    assert.equal(reads,['page','screen','same','mixed'].includes(issue)?0:1,issue);
    assert.equal(result.metrics.referenceViews,0,issue);
    assert.doesNotMatch(JSON.stringify(requests),/Ag==/);
    assert.deepEqual(sent(world),[]);
  }
});

test('a PID-only comparison resolves just the requested process and rejects a change or ambiguity',async t=>{
  t.mock.method(LiveWindow.prototype,'connect',async()=>{});
  for(const issue of ['unique','multiple','hidden','minimized','replaced','missing','unavailable','unused']){
    const listing=[],captures=[];
    const row={pid:3,window_id:4,is_on_screen:true,minimized:false};
    const driver={windows:async(_signal,filter)=>{
      listing.push(filter);
      if(issue==='unavailable')throw new Error('driver unavailable');
      if(issue==='missing')return [{...row,pid:7}];
      if(issue==='multiple')return [row,{...row,window_id:5}];
      if(issue==='hidden')return [{...row,is_on_screen:false}];
      if(issue==='minimized')return [{...row,minimized:true}];
      if(issue==='replaced'&&listing.length>1)return [{...row,window_id:5}];
      return [row];
    }};
    const {world:fake,other}=comparisonWorld();
    const world=await WindowWorld.forTargets([{alias:'first',pid:1},{alias:'second',pid:3}],
      {launch:false},new AbortController().signal,driver);
    world.views.set('first',fake.views.get('notepad'));
    const view=world.views.get('second');
    assert.equal(typeof view.reference,'function');
    view.reference=async(_signal,pin)=>{captures.push(pin);return other.reference();};
    const finish=[{ask:'Review'}];
    const {requests,result}=await play(issue==='unused'?[finish]:[[{peek:'second'}],finish],world);
    assert.equal(result.kind,'blocked',issue);
    assert.equal(result.metrics.referenceViews,Number(issue==='unique'),issue);
    assert.equal(JSON.stringify(requests).includes('Ag=='),issue==='unique',issue);
    const read=['unique','replaced'].includes(issue);
    assert.deepEqual(captures,read?[{pid:3,window_id:4}]:[],issue);
    assert.deepEqual(listing,issue==='unused'?[]:read?[{pid:3},{pid:3}]:[{pid:3}],issue);
    assert.deepEqual(sent(fake),[]);
  }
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

test('a streamed plan starts at its first complete action and never replays the prefix after a cut-off', async () => {
  for (const key of ['steps','actions']) {
    const world = new Fake('window');
    const first = Promise.withResolvers();
    const original = world.views.get('notepad').perform;
    world.views.get('notepad').perform = async (...args) => { await original(...args); first.resolve(); };
    let early;
    const {result,requests} = await play([async res => {
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const send = delta => res.write('data: ' + JSON.stringify({type:'response.output_text.delta',delta}) + '\n\n');
      send('{"' + key + '":[{"click":[20,20]}');
      early = await Promise.race([first.promise.then(()=>true), delay(1200,false,{ref:false})]);
      send(',{"click":[30,30]');
      if (key === 'steps') send('}]}');
      res.end('data: [DONE]\n\n');
    },[verified]],world);
    assert.ok(early);
    assert.equal(result.kind,'done');
    assert.equal(requests.length,2);
    assert.deepEqual(world.sent.map(step=>step.at),key === 'steps' ? [[20,20],[30,30]] : [[20,20]]);
    if (key === 'actions') assert.match(told(requests[1]),/cut off.*steps before it were sent/i);
  }
});

test('a Chat provider error after a click returns to the changed view without resending that click', async () => {
  const world = new Fake('window');
  await withRouter((res, n) => {
    if (n > 1) return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verified) } }] }));
    res.writeHead(200, { 'Content-Type':'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '{"click":[20,20]}' } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ error: { message: 'generation stopped' } }) + '\n\n');
  }, async (env, requests) => {
    const model = async () => ({url:env.SKYPILOT_BASE_URL + '/chat/completions', model:'fixture', apiKey:env.SKYPILOT_API_KEY});
    const session = new Session({model, instructions:'', execute:true, maxTurns:3}, 'Click the first button');
    const result = await session.run(new AbortController().signal, async () => world);
    assert.equal(result.kind,'done',result.reason);
    assert.deepEqual(sent(world),['click']);
    assert.equal(requests.length,2);
    assert.match(requests[1].messages.at(-1).content[0].text, /generation stopped.*steps before it were sent/i);
  });
});

test('consecutive desktop requests reuse a completed socket only for the same chat, key and model', async t => {
  const server = new WebSocketServer({host:'127.0.0.1', port:0});
  const connection = new ConversationConnection();
  t.after(() => { connection.clear(); for (const s of server.clients) s.terminate(); server.close(); });
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/responses';
  const sent = [];
  let connections = 0;
  server.on('connection', (socket, req) => {
    const n = ++connections;
    socket.on('message', data => {
      const request = JSON.parse(data);
      sent.push([n,req.headers.authorization,request.model]);
      socket.send(JSON.stringify({type:'response.output_text.delta',delta:'{"done":"Ready","proof":"Visible"}'}));
      // Providers can finish a reply after the app has consumed the verdict.
      setTimeout(() => {
        socket.send(JSON.stringify({type:'response.output_text.delta',delta:'{"click":[5,5]}'}));
        socket.send(JSON.stringify({type:'response.completed',response:complete([{done:'Ready'}])}));
      }, 15);
    });
  });
  const first = new ConversationLedger();
  const run = async (ledger, apiKey = 'a', model = 'one') => {
    const session = new Session({model:async()=>({url,model,apiKey,transport:'websocket'}),
      instructions:'',execute:true,timeoutMs:4000,connection}, 'Read the current status', {ledger});
    const result = await session.run(new AbortController().signal, async()=>new Fake());
    assert.equal(result.kind,'done',result.reason);
    assert.equal(result.metrics.dispatched,0);
    assert.equal(result.metrics.requests,1);
    await delay(60);
  };
  await run(first);
  await run(first);
  await run(first,'b');
  await run(first,'b','two');
  const second = new ConversationLedger();
  await run(second,'b','two');
  connection.clear();
  await run(second,'b','two');
  assert.deepEqual(sent, [[1,'Bearer a','one'],[1,'Bearer a','one'],[2,'Bearer b','one'],
    [3,'Bearer b','two'],[4,'Bearer b','two'],[5,'Bearer b','two']]);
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

async function socketRelay(t) {
  const original = process.env.SKYPILOT_TRANSPORT;
  delete process.env.SKYPILOT_TRANSPORT;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => {
    server.close();
    if (original !== undefined) process.env.SKYPILOT_TRANSPORT = original;
  });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/responses';
  async function run(model, respond, { connections: expected = 1, kind = 'done' } = {}) {
    const world = new Fake(), requests = [], steers = [], log = [];
    const session = new Session({ model: async () => ({ url, model, apiKey: 'fixture', transport: 'websocket' }),
      execute: true, instructions: '', maxTurns: 4, timeoutMs: 4000,
      trace: (event, detail) => log.push({event, ...detail}) }, 'check the view');
    let connections = 0;
    const connected = socket => {
      connections++;
      const send = event => socket.send(JSON.stringify(event));
      socket.on('message', data => {
        const message = JSON.parse(data);
        if (message.type === 'response.create') requests.push(message);
        else steers.push(message);
        respond(message, requests.length, session, send, socket);
      });
    };
    server.on('connection', connected);
    const result = await session.run(new AbortController().signal, async () => world);
    server.off('connection', connected);
    assert.equal(result.kind, kind, result.reason);
    assert.equal(connections, expected);
    assert.equal(result.metrics.cancelledRequests, kind === 'stopped' ? 1 : 0);
    return { world, requests, steers, result, log };
  }
  return { url, run };
}

test('a fresh view proceeds before the old array finishes, discards late actions and drains after task completion', async t => {
  const {run} = await socketRelay(t);
  let tail, first;
  const {world, requests, log, result} = await run('slow', (message, n, session, send, socket) => {
    if (n === 1) {
      first = socket;
      tail = send;
      return send({type:'response.output_text.delta', delta:'{"steps":[{"click":[30,30]},{"zoom":[10,10,50,50]}'});
    }
    send({type:'response.completed', response:{...complete([verified]),usage:{input_tokens:7,output_tokens:3}}});
  }, {connections:2});
  assert.equal(requests.length, 2);
  assert.equal(result.metrics.inputTokens,7);
  assert.equal(result.metrics.usageReports,1);
  assert.equal(result.metrics.cacheReports,0);
  assert.equal(first.readyState, first.OPEN);
  const closed = once(first, 'close');
  tail({type:'response.output_text.delta', delta:',{"click":[45,45]}]}'});
  tail({type:'response.completed', response:{...complete([]),usage:{
    input_tokens:2100,input_tokens_details:{cached_tokens:1024},output_tokens:16,
  }}});
  await closed;
  assert.deepEqual(log.filter(e=>e.event==='usage').map(({request,turn,inputTokens,cachedTokens})=>
    [request,turn,inputTokens,cachedTokens]),[[2,2,7,undefined],[1,1,2100,1024]]);
  assert.equal(result.metrics.inputTokens,7,'end snapshot is stable even when more accounting arrives');
  assert.deepEqual(world.sent.map(step => step.at), [[30,30]]);
  assert.deepEqual(log.filter(e => e.event === 'stream').map(e => [e.turn,e.reason]), [[1,'draining'],[1,'drained']]);
});

test('a local stop aborts both the current response and a discarded tail immediately', async t => {
  const {run} = await socketRelay(t);
  const closed = [];
  const {world, log} = await run('stop', (message, n, session, send, socket) => {
    closed.push(once(socket, 'close', {signal:AbortSignal.timeout(1500)}));
    if (n === 1) return send({type:'response.output_text.delta', delta:'{"click":[30,30]}{"zoom":[10,10,50,50]}'});
    session.stop();
  }, {connections:2, kind:'stopped'});
  await Promise.all(closed);
  assert.deepEqual(sent(world), ['click']);
  assert.equal(log.find(e => e.event === 'end').stop, 'local');
  assert.equal(log.filter(e => e.reason === 'cancelled').length, 2);
});

const wsTextFrame = text => {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length])
    : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([head, body]);
};

test('a corrupt WebSocket frame stops later actions in the same packet', async t => {
  const { run } = await socketRelay(t);
  const { world, requests, log } = await run('corrupt', (message, n, _session, send, socket) => {
    if (n === 1) {
      socket._socket.write(Buffer.concat([
        wsTextFrame(JSON.stringify({ type: 'response.output_text.delta', delta: '{"click":[30,30]}\n' })),
        wsTextFrame('not json'),
        wsTextFrame(JSON.stringify({ type: 'response.output_text.delta', delta: '{"click":[80,80]}\n' })),
        wsTextFrame(JSON.stringify({ type: 'response.completed', response: complete([]) })),
      ]));
      return;
    }
    send({ type: 'response.completed', response: complete([verified]) });
  }, { connections: 2 });
  assert.equal(requests.length, 2);
  assert.deepEqual(world.sent.map(step => step.at), [[30, 30]]);
  assert.deepEqual(log.filter(e => e.event === 'stream').map(e => [e.turn, e.reason]), [[1, 'invalid frame']]);
});

test('a detached draining tail exits immediately even when the peer ignores close frames', async t => {
  const { createHash } = await import('node:crypto');
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:http');
  const sockets = new Set();
  const server = createServer();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.once('data', () => {
      socket.write(wsTextFrame(JSON.stringify({ type: 'response.output_text.delta', delta: '{"click":[1,1]}' })));
      setTimeout(() => {
        if (!socket.destroyed) socket.write(wsTextFrame(JSON.stringify({ type: 'response.completed', response: complete([]) })));
      }, 150);
    });
  });
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const url = `http://127.0.0.1:${server.address().port}/responses`;
  const script = `import { ResponsesSocket } from './dist/socket.js';
    const ws = new ResponsesSocket({ url: ${JSON.stringify(url)}, model: 'm', apiKey: 'k', transport: 'websocket' });
    const res = await ws.request({ model: 'm' }, new AbortController().signal);
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel();
    ws.close(true);
    setTimeout(() => {}, 350);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', chunk => { err += chunk; });
  const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(4000) });
  assert.equal(code, 0, err);
});

test('native steering replaces partial JSON on the same socket and records the correction before the successor steps', async t => {
  const { url, run } = await socketRelay(t);
  const correction = 'use the right pane';
  const { world, requests, steers } = await run('native', async (message, n, session, send) => {
    if (message.type === 'response.steer') {
      send({ type: 'response.steer.accepted' });
      send({ type: 'response.incomplete', response: { id: 'old', incomplete_details: { reason: 'steered' } } });
      send({ type: 'response.created', response: { id: 'new' } });
      send({ type: 'response.output_text.delta', delta: '{"click":[420,20]}' });
      send({ type: 'response.completed', response: complete([]) });
    } else if (n === 1) {
      send({ type: 'response.created', response: { id: 'old' } });
      send({ type: 'response.output_text.delta', delta: '{"type":"abandoned' });
      while (session.status().firstTokenMs === null && session.status().phase !== 'closing') await delay(5);
      if (session.status().phase !== 'closing') session.steer(correction);
    } else send({ type: 'response.completed', response: complete([verified]) });
  });
  assert.equal(steerCapability(url, 'native'), 'supported');
  assert.deepEqual(steers, [{ type: 'response.steer', previous_response_id: 'old', input: correction }]);
  assert.deepEqual(world.sent.map(s => s.at), [[420,20]]);
  assert.equal(requests.length, 2);
  const history = requests[1].input.map(m => m.content[0].text);
  assert.equal(history.filter(text => text.includes(correction)).length, 1);
  assert.equal(history[history.findIndex(text => text.includes('"click"')) - 1], correction);
  assert.doesNotMatch(told(requests[1]), /right pane|abandoned/);
});

test('complete old steps wait for the steer decision and only run on rejection', async t => {
  const { run } = await socketRelay(t);
  for (const outcome of ['accepted', 'failed', 'completed']) {
    const { world, requests, result } = await run(outcome, (message, n, session, send) => {
      if (message.type === 'response.create') {
        if (n > 1) return send({ type: 'response.completed', response: complete([verified]) });
        session.steer('inspect the new pane');
        return send({ type: 'response.created', response: { id: 'old' } });
      }
      send({ type: 'response.output_text.delta', delta: '{"click":[1,1]}' });
      send({ type: 'response.output_text.delta', delta: '{"done":"old","proof":"old pane"}' });
      if (outcome === 'accepted') {
        send({ type: 'response.steer.accepted' });
        send({ type: 'response.incomplete', response: { incomplete_details: { reason: 'steered' } } });
        send({ type: 'response.created', response: { id: 'new' } });
        send({ type: 'response.completed', response: complete([verified]) });
      } else {
        if (outcome === 'failed') send({ type: 'response.steer.failed' });
        send({ type: 'response.completed', response: complete([]) });
      }
    });
    assert.equal(result.answer, verified.done);
    assert.deepEqual(world.sent.map(step => step.at), outcome === 'accepted' ? [] : [[1, 1]]);
    assert.equal(requests.length, outcome === 'accepted' ? 1 : 2);
    if (requests[1]) {
      assert.match(told(requests[1]), /inspect the new pane/);
      assert.match(JSON.stringify(requests[1].input), /click.*old pane/);
    }
  }
});

test('an accepted steer survives a disconnect or failed successor before the first step', async t => {
  const { run } = await socketRelay(t);
  for (const failure of ['disconnect', 'failed']) {
    const { requests, result, log } = await run(failure, (message, n, session, send, socket) => {
      if (n > 1) return send({ type: 'response.completed', response: complete([verified]) });
      if (message.type === 'response.create') {
        session.steer('use the replacement view');
        return send({ type: 'response.created', response: { id: 'old' } });
      }
      send({ type: 'response.steer.accepted' });
      if (failure === 'disconnect') return socket.close();
      send({ type: 'response.incomplete', response: { incomplete_details: { reason: 'steered' } } });
      send({ type: 'response.created', response: { id: 'new' } });
      send({ type: 'response.failed', response: { error: { message: 'interrupted' } } });
    }, { connections: failure === 'disconnect' ? 2 : 1 });
    assert.deepEqual(log.filter(e => e.event === 'stream').map(e => e.reason),
      [failure === 'disconnect' ? 'peer closed' : 'response failed']);
    assert.equal(requests.length, 2);
    assert.equal(result.metrics.turns, 1);
    assert.match(JSON.stringify(requests[1].input), /use the replacement view/);
  }
});

test('repeated failures after steer acceptance cannot evade the retry limit', async t => {
  const { run } = await socketRelay(t);
  const { requests, result } = await run('broken', (message, n, session, send) => {
    if (message.type === 'response.create') {
      session.steer('revision ' + n);
      send({ type: 'response.created', response: { id: String(n) } });
    } else {
      send({ type: 'response.steer.accepted' });
      send({ type: 'response.failed', response: { error: { message: 'relay failure' } } });
    }
  }, { kind: 'failed' });
  assert.equal(requests.length, 3);
  assert.match(result.reason, /relay failure/);
});

test('only speech from the steered task counts toward a conversational answer', async t => {
  const { run } = await socketRelay(t);
  const { requests, result } = await run('say', (message, n, session, send) => {
    if (message.type === 'response.steer') {
      send({ type: 'response.steer.accepted' });
      send({ type: 'response.incomplete', response: { incomplete_details: { reason: 'steered' } } });
      send({ type: 'response.created', response: { id: 'new' } });
    } else if (n === 2) {
      session.steer('describe the other pane');
      return send({ type: 'response.created', response: { id: 'old' } });
    }
    send({ type: 'response.completed', response: complete([{ say: ['old', 'new', 'more'][n - 1] }]) });
  });
  assert.equal(requests.length, 3);
  assert.equal(result.answer, 'new\nmore');
});

test('an already completed response rejects one steer without disabling the next', async t => {
  const { url, run } = await socketRelay(t);
  const { steers, requests } = await run('late', (message, n, session, send) => {
    if (message.type === 'response.create' && n <= 2) {
      session.steer('revision ' + n);
      return send({ type: 'response.created', response: { id: String(n) } });
    }
    if (message.type === 'response.steer') send({ type: 'error', message: 'response.steer: response already completed' });
    send({ type: 'response.completed', response: complete([verified]) });
  });
  assert.equal(steerCapability(url, 'late'), 'unknown');
  assert.equal(steers.length, 2);
  assert.equal(requests.length, 3);
});

test('a rejected steer preserves the running response and suppresses probes only for that endpoint and model', async t => {
  const { url, run } = await socketRelay(t);
  for (const model of ['first', 'other']) {
    assert.equal(steerCapability(url, model), 'unknown');
    const { world, requests, steers } = await run(model, (message, n, session, send) => {
      if (message.type === 'response.steer') {
        send(model === 'first' ? { type: 'response.steer.failed', error: { code: 'steering_not_supported' } } :
          { type: 'error', message: 'Unknown event type: response.steer' });
        send({ type: 'response.completed', response: complete([{ click: [5, 5] }]) });
      } else {
        // Queue before response.created. The first probe must wait for the response id.
        if (n <= 2) session.steer('revision ' + n);
        send({ type: 'response.created', response: { id: 'turn-' + n } });
        if (n > 1) send({ type: 'response.completed', response: complete([verified]) });
      }
    });
    assert.equal(steerCapability(url, model), 'unsupported');
    assert.deepEqual(steers, [{ type: 'response.steer', previous_response_id: 'turn-1', input: 'revision 1' }]);
    assert.deepEqual(sent(world), ['click']);
    assert.equal(requests.length, 3);
    assert.match(told(requests[1]), /revision 1/);
    assert.match(told(requests[2]), /revision 2/);
  }
});

test('a response finishing before its id or steer acknowledgement releases the correction for the next request', async t => {
  const { url, run } = await socketRelay(t);
  const { requests, steers } = await run('silent', (message, n, session, send) => {
    if (message.type === 'response.create' && n <= 2) {
      session.steer('revision ' + n);
      if (n === 2) return send({ type: 'response.created', response: { id: 'second' } });
    }
    send({ type: 'response.completed', response: complete([verified]) });
  });
  assert.equal(steerCapability(url, 'silent'), 'unknown');
  assert.deepEqual(steers, [{ type: 'response.steer', previous_response_id: 'second', input: 'revision 2' }]);
  assert.equal(requests.length, 3);
  assert.match(told(requests[1]), /revision 1/);
  assert.match(told(requests[2]), /revision 2/);
});

test('HTTP done and ask cannot end a task with undelivered corrections, even before headers arrive', async () => {
  for (const first of [{ done: 'old answer', proof: 'old view' }, { ask: 'Which pane?' }]) {
    const { result, requests } = await play([
      (res, session) => {
        session.steer('check the other pane');
        session.steer('include its title');
        return stream(res, [first]);
      },
      [verified],
    ], new Fake());
    assert.equal(result.answer, verified.done);
    assert.equal(result.metrics.cancelledRequests, 0);
    assert.equal(requests.length, 2);
    assert.match(told(requests[1]), /check the other pane\ninclude its title/);
  }
});

test('a revised number request gets one click and a fresh view for the model to check', async () => {
  for (const [correction, prefix] of [
    ['Read Confirmed instead of Verified.', 'Confirmed'],
    ['Read Confirmed instead of Verified.', 'Verified'],
    ['Also give me the label.', 'Verified'],
  ]) {
    const world = new Fake('window');
    const { result, requests } = await play([
      (res, session) => { session.steer(correction); return stream(res, [{ wait: 0 }]); },
      [{ click: [5, 5], readNumber: { prefix } }],
      [{ done: 'Checked', proof: 'revised view' }],
    ], world, { goal: 'Click once and read Verified.' });
    assert.deepEqual(sent(world), ['click']);
    assert.equal(result.answer, 'Checked');
    assert.match(told(requests[2]), /Click sent once.*revised request.*Do not repeat the click/);
  }
});

test('pending and superseded corrections cannot supply the label for a click', async () => {
  const click = { click: [5, 5], readNumber: { prefix: 'Confirmed' } };
  for (const pending of [true, false]) {
    const world = new Fake('window');
    const { requests } = await play([
      (res, session) => {
        session.steer('Read Confirmed.');
        if (!pending) session.steer('Read Total instead.');
        return stream(res, [pending ? click : { wait: 0 }]);
      },
      ...(pending ? [] : [[click]]),
      [{ ask: 'Which label?' }],
    ], world, { goal: 'Click once and read Verified.' });
    assert.deepEqual(sent(world), []);
    assert.match(told(requests.at(-1)), /exact label.*Nothing was sent/);
  }
});

test('a correction after the click lets the batch finish before the model chooses its next action', async () => {
  const world = new Fake();
  const clicked = Promise.withResolvers();
  const { result, requests } = await play([
    res => stream(res, [{ click: [5, 5] }, { type: 'first' }], () => clicked.promise),
    [{ type: 'second' }],
    [{ done: 'ok', proof: 'p' }],
  ], world, { during: async session => {
    while (!world.sent.length) await delay(10);
    session.steer('also write second');
    clicked.resolve();
  } });
  assert.equal(result.kind, 'done');
  assert.equal(result.metrics.cancelledRequests, 0);
  assert.deepEqual(world.sent.map(s => s.text ?? s.kind), ['click', 'first', 'second']);
  assert.match(told(requests[1]), /also write second/);
});

test('long investigations keep the goal, later corrections and early findings after the history rolls over', async () => {
  const goal = '查遠端服務為什麼失敗，回報原因和證據。';
  const correction = '改查測試機，不要重啟。';
  const finding = '測試機 09:12 回傳 503。';
  const { result, requests } = await play([
    (res, session) => { session.steer(correction); return stream(res, [{ wait: 0 }]); },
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

test('invalid actions are classified without logging model text or executing ambiguous shapes', async () => {
  const log = [];
  for (const turns of [
    [[{stroke:{rect:[1,2,3,4]},smooth:true,extra:'private'}], [{click:[5000,1]}], [{private:'private'}], [verified]],
    [[{key:'bogus'}], [{zoom:[0,0,10,10]}], [{done:'ok',evidenceArea:[0,0,50,50]}], [verified]],
  ]) {
    const world = new Fake();
    const {result} = await play(turns, world, {options:{trace:(event,detail) => log.push({event,...detail})}});
    assert.equal(result.kind, 'done');
    assert.deepEqual(world.sent, []);
  }
  assert.deepEqual(log.filter(e=>e.event==='invalid').map(e=>[e.reason,e.action]),
    [['arguments','stroke'],['out of bounds','click'],['unknown action',undefined],
      ['arguments','key'],['arguments','zoom'],['arguments','done']]);
  assert.doesNotMatch(JSON.stringify(log), /private/);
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

test('an unchanged background window reports the repeated state and lets the agent ask without taking focus', async () => {
  const world = new Fake('window');
  world.effect = false;
  const { result, requests } = await play([[{ click: [5, 5] }], [{ click: [5, 5] }], [{ ask:'Is the control enabled?' }]], world);
  assert.equal(result.kind, 'blocked');
  assert.equal(result.reason, 'Is the control enabled?');
  assert.match(told(requests[2]), /same visible state/);
  assert.equal(result.metrics.foregroundLoans, 0);
  assert.equal(result.metrics.dispatched, 2);
});

test('the configured turn budget still applies to repeated input with no visible effect', async () => {
  const world = new Fake();
  world.effect = false;
  const { result, requests } = await play([[{ click: [5, 5] }]], world, { options:{ maxTurns:5 } });
  assert.equal(result.kind, 'blocked');
  assert.match(result.reason, /turn budget/i);
  assert.match(told(requests[1]), /looks the same as before/);
  assert.equal(world.sent.length, 5);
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

test('notes and marks work on a visible window, but one browser page has no place for marks', async () => {
  for (const pageOnly of [false, true]) {
    const world = new Fake('window'), shown = [];
    world.pageOnly = pageOnly;
    const { result, requests } = await play([[{ note: 'left', at: [5, 5] }], [{ circle: [10, 10, 60, 40], label: 'here' }], [{ done: 'Shown.' }]], world,
      { stage: { phase() {}, show: step => shown.push(step.kind), async review() {} } });
    assert.equal(result.kind, 'done');
    assert.deepEqual(shown, pageOnly ? ['note'] : ['note', 'circle']);
    assert.equal(requests.some(r => /no screen coordinates/.test(JSON.stringify(r.input))), pageOnly);
  }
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

test('a repaint during every reply still lets the agent ask about a confirmation dialog',async()=>{
  const world = new Fake('window');
  const reply = async res => {
    world.light += 40;
    await delay(400);
    if (!res.destroyed) await stream(res,[{ask:'Confirm the dialog?'}]);
  };
  const {result,requests}=await play([reply],world,{options:{maxTurns:3}});
  assert.equal(result.reason,'Confirm the dialog?');
  assert.equal(requests.length,2);
  assert.deepEqual(sent(world),[]);
});

test('independent visual clicks stay in one reply without a guessed boundary or an extra model turn',async()=>{
  const world = new Fake('window');
  const batch = [{click:[20,20]}, {click:[180,110]}, {click:[320,190]}];
  const {result,requests}=await play([batch,[verified]],world);
  assert.equal(result.kind,'done',result.reason);
  assert.deepEqual(world.sent.map(s=>s.at),batch.map(s=>s.click));
  assert.equal(requests.length,2);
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

test('passive popup detection ignores tooltips and unactivated non-menu bubbles while keeping menus', () => {
  const tree = (elements, extra = {}) => ({ pid: 58, window_id: 37, elements_complete: true, truncated: false, elements, ...extra });
  assert.equal(isPassivePopupTree(true, tree([{ role: 'Text' }]), 58, 37), true);
  assert.equal(isPassivePopupTree(true, tree([{ role: 'Button' }]), 58, 37), false);
  assert.equal(isPassivePopupTree(false, tree([{ role: 'TabItem' }, { role: 'Button' }]), 58, 37), true);
  for (const role of ['Menu', 'MenuItem', 'ListItem', 'ComboBox']) {
    assert.equal(isPassivePopupTree(false, tree([{ role }]), 58, 37), false);
  }
  assert.equal(isPassivePopupTree(false, tree([{ role: 'Button' }], { truncated: true }), 58, 37), false);
});
