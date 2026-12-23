import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopWorld, screenFor } from '../dist/desktop.js';

/** A desktop whose windows are numbers. */
function desk({ front = 1, admin = [] } = {}) {
  const d = { front, light: 0, sent: [], raised: [], touched: false };
  const grid = () => ({ columns: 100, rows: 75, light: new Uint8Array(7500).fill(d.light) });
  d.hand = { get touched() { return d.touched; }, own() {}, yield: async () => { d.touched = d.busy ?? d.touched; return Boolean(d.busy); } };
  for (const name of ['click', 'type', 'key', 'drag', 'scroll', 'hover']) d.hand[name] = async (...args) => { d.sent.push([name, args[0]]); d.effect?.(); };
  const area = { x: 0, y: 0, width: 800, height: 600 };
  d.world = new DesktopWorld({
    hand: d.hand, apps: {},
    eye: { screens: () => [{ name: 'screen1', area }], shoot: async () => ({ width: 800, height: 600, data: '', mimeType: 'image/jpeg', grid: grid(), screen: area }), grid: async () => grid() },
    shell: { reachable: () => true, foreground: () => d.front, windowAt: ([x]) => x < 400 ? 1 : 2, refusesInput: w => admin.includes(w), area: () => area, raise: w => { d.raised.push(w); d.front = w; return true; }, shield: work => work(), external: async () => {} },
  }, '');
  d.view = d.world.views.get('screen1');
  return d;
}
const signal = new AbortController().signal;
const type = { kind: 'type', text: 'dir' };
const enter = { kind: 'key', chord: { hold: [], key: 'enter' } };

function dual(goal = '') {
  const left = {name:'screen2',primary:false,area:{x:-800,y:-100,width:800,height:600}};
  const right = {name:'screen1',primary:true,area:{x:0,y:0,width:800,height:600}};
  const d = desk();
  const windows = new Map([[1,right.area],[2,left.area],[3,left.area]]);
  const grid = {columns:10,rows:10,light:new Uint8Array(100)};
  const world = new DesktopWorld({
    apps:{},hand:d.hand,
    eye:{screens:()=>[right,left],grid:async()=>grid,shoot:async s=>({...s.area,screen:s.area,grid,data:'AA==',mimeType:'image/jpeg'})},
    shell:{foreground:()=>d.front, reachable:()=>true, area:w=>windows.get(w),
      identify:w=>windows.has(w)?{pid:10,window_id:w}:undefined,owned:(w,parent)=>w===3 && parent===1,
      windowAt:()=>1,refusesInput:()=>false,shield:work=>work()},
  },goal);
  return {d,world,windows,left,right};
}

test('moving a tracked window invalidates the old coordinates, not the window identity', async () => {
  const {d,world,windows,left,right}=dual();
  const first=world.views.get('screen1');
  await first.observe(signal);
  windows.set(1,left.area);
  await assert.rejects(first.perform({kind:'click',at:[50,50],hold:[]},signal),/another screen/);
  assert.equal(world.follow('screen1'),'screen2');
  const second=world.views.get('screen2');
  await second.observe(signal);
  await second.perform({kind:'click',at:[50,50],hold:[]},signal);
  assert.deepEqual(d.sent,[['click',[-750,-50]]]);
  windows.set(1,right.area);
  d.front=2;
  assert.equal(world.follow('screen2'),'screen1');
  await first.observe(signal);
  await assert.rejects(first.perform(type,signal),/keyboard focus/);
  d.front=3;
  assert.equal(world.follow('screen1'),'screen2');
  assert.equal(world.target.window_id,3);
  d.front=1;
  assert.equal(world.follow('screen2'),'screen1');
  windows.delete(1);
  assert.throws(()=>world.follow('screen1'),/closed/);
  assert.equal(d.sent.length,1);
});

test('explicit display selection wins over focus; overlap works across negative origins and gaps', async () => {
  const {world,left,right}=dual('查看副螢幕');
  assert.equal(world.views.keys().next().value,'screen2');
  assert.equal(world.follow('screen2'),'screen2');
  assert.equal(screenFor([left,right],{x:-210,y:50,width:300,height:100}),left);
  assert.equal(screenFor([left,right],{x:-100,y:-400,width:600,height:450}),right);
  assert.equal(screenFor([left,right],{x:-2000,y:0,width:50,height:50}),undefined);
  const view=world.views.get('screen2');
  await view.observe(signal);
  await assert.rejects(view.perform(enter,signal),/keyboard focus/);
});

test('a user who moved the mouse or confirmed a prompt does not cancel the command', async () => {
  const d = desk();
  await d.view.observe(signal);
  d.touched = true;
  await d.view.perform(type, signal);
  d.busy = true;
  await d.view.perform(enter, signal);
  assert.deepEqual(d.sent.map(s => s[0]), ['type', 'key']);
});

test('keys never go to a window the user switched to, but follow a window the steps opened', async () => {
  const d = desk();
  await d.view.observe(signal);
  d.effect = () => { d.front = 3; };
  await d.view.perform({ kind: 'key', chord: { hold: ['ctrl'], key: 'n' } }, signal);
  await d.view.perform(type, signal);
  assert.equal(d.sent.length, 2);
  d.touched = true;
  d.front = 7;
  await assert.rejects(d.view.perform(enter, signal), /switched to another window/);
  assert.equal(d.sent.length, 2);
});

test('an administrator window in front gives way to a normal one that is clicked, and is itself explained', async () => {
  const d = desk({ front: 1, admin: [1] });
  await d.view.observe(signal);
  await d.view.perform({ kind: 'click', at: [600, 300], hold: [] }, signal);
  assert.deepEqual(d.raised, [2]);
  assert.equal(d.sent.length, 1);
  await assert.rejects(d.view.perform({ kind: 'click', at: [100, 300], hold: [] }, signal), /runs as administrator/);
});
