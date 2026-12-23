import test from 'node:test';
import assert from 'node:assert/strict';
import { Apps } from '../dist/targets.js';
import { controls } from '../dist/controls.js';
import { findPage } from '../dist/page.js';

const signal = new AbortController().signal;
const url = 'https://agentarium.geosense.tw/tools';
const row = (id, name = 'custom.exe') => ({pid:id+100,window_id:id,app_name:name,title:'Tools',minimized:false,is_on_screen:true});
const tree = (w, address) => ({...w,window_title:w.title,elements_complete:true,truncated:false,window_bounds:{x:0,y:0,width:800,height:600},elements:[
  {role:'TabItem',label:'Tools',actions:['select'],selected:true,enabled:true,frame:{x:0,y:0,w:200,h:30}},
  {role:'Edit',automation_id:'unknown-id',label:'Location',actions:['set_value','text'],is_password:false,enabled:true,frame:{x:120,y:40,w:500,h:26}},
  {role:'Document',automation_id:'unfamiliar-provider',value:address,frame:{x:0,y:80,w:800,h:520}},
  {role:'Edit',label:'Address',actions:['set_value','text'],enabled:true,is_password:false,frame:{x:100,y:180,w:500,h:25}},
]});
const refusal = {status:'refused',refusal:{code:'browser_route_unavailable'}};
const probe = (rows, state = () => refusal) => ({
  windows:async()=>rows.map(([w])=>w),
  call:async (tool, args) => {
    const [w, address] = rows.find(([w])=>w.window_id===args.window_id && w.pid===args.pid);
    if (tool === 'get_browser_state') return {structuredContent:state(w)};
    assert.equal(tool,'get_window_state');
    assert.equal(args.include_screenshot,false);
    return {structuredContent:tree(w, address)};
  },
});

test('an unknown browser with no native route can be found by document URL, not window title', async () => {
  const w = row(2);
  const driver = probe([[row(1),url+'-old'], [w,url], [row(3),url+'?other=1']]);
  assert.equal(await findPage(driver,await driver.windows(),url,signal),w);
  const map = controls(tree(w,url),w.pid,w.window_id,1,{width:800,height:600,grid:{columns:100}});
  assert.ok(map.items.find(e=>e.label==='Location').addressBar);
  assert.ok(!map.items.find(e=>e.label==='Address').addressBar);
  assert.ok(!JSON.stringify(map).includes(url));
});

test('partial trees identify the toolbar but never expose page controls or values as writable refs', () => {
  const w = row(7);
  const partial = {...tree(w,url), elements_complete:false, truncated:true};
  partial.elements = partial.elements.filter(e=>e.role!=='TabItem');
  partial.elements[0].value = 'PRIVATE DRAFT';
  const map = controls(partial,w.pid,w.window_id,1,{width:800,height:600,grid:{columns:100}});
  assert.deepEqual(map.items.map(c=>c.label),['Location']);
  assert.ok(map.items[0].addressBar);
  assert.equal(map.blankTab,undefined);
  assert.ok(!JSON.stringify(map).includes('PRIVATE DRAFT'));
});

test('native exact binding works without a renderer document; ignore inactive and heuristic matches',async()=>{
  const w = row(5);
  for (const [quality,active,ok] of [['exact',true,true],['heuristic',true,false],['exact',false,false]]) {
    const driver = probe([[w,undefined]],()=>({status:'ok',binding_quality:quality,target_id:'one',tabs:[{url,active,tab_id:'tab'}]}));
    const found = findPage(driver,[w],url,signal);
    if (ok) assert.equal(await found,w); else await assert.rejects(found,/existing page|tab/i);
  }
});

test('no launch or substitution on ambiguous, wrong, missing, or login-redirected existing pages', async()=>{
  for (const urls of [[],[url,url],[url+'/other'],['https://agentarium.geosense.tw.evil.example/tools'],['https://agentarium.geosense.tw/login'],[url+'#a']]) {
    const driver = probe(urls.map((v,i)=>[row(i+1),v]));
    await assert.rejects(new Apps(driver).page(url, undefined, signal),/existing page|tab/i);
  }
});
