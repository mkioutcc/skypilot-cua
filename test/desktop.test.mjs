import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopWorld, screenFor } from '../dist/desktop.js';
import { Session } from '../dist/session.js';
import { pathCells, targetMoved } from '../dist/view.js';
import { stream, withRouter } from './router.mjs';

/** A desktop whose windows are numbers. */
function desk({ front = 1, admin = [] } = {}) {
  const d = { front, light: 0, sent: [], raised: [], touched: false };
  const grid = () => ({ columns: 100, rows: 75, light: d.pixels?.slice() ?? new Uint8Array(7500).fill(d.light) });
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

test('adjacent clicks survive their own repaint without carrying permission to a different target, window or turn', async () => {
  for (const change of ['adjacent','target','layout','focus','first','wait']) {
    const d = desk();
    const repaint = () => {
      d.pixels = new Uint8Array(7500);
      for (let y=9;y<=15;y++) d.pixels.fill(200,y*100+9,y*100+12);
      if (change==='target') d.pixels[12*100+12] = 200;
      if (change==='layout') d.pixels.fill(200,3000);
    };
    d.effect = repaint;
    d.hand.yield = async () => { if (change==='focus' && d.sent.length) d.front=2; };
    const second = {click:[100,100],followsPixelClick:true}; // a model cannot opt in
    await withRouter((res,n) => {
      if (n>1) return stream(res,[{ask:'Inspect'}]);
      if (change==='first') { repaint(); return stream(res,[second]); }
      return stream(res,[{click:[84,100]},...(change==='wait'?[{wait:1}]:[]),second]);
    },async env => {
      const session = new Session({model:async()=>({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY}),
        execute:true,instructions:'',maxTurns:3,timeoutMs:5000},'Select adjacent tiles');
      const result = await session.run(signal,async()=>d.world);
      assert.equal(result.metrics.interruptedInputs,change==='adjacent'?0:1,change);
      assert.deepEqual(d.sent.map(([,p])=>p),change==='first'?[]:change==='adjacent'?[[84,100],[100,100]]:[[84,100]],change);
    });
  }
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

test('own stroke ink allows overlapping strokes while menus and ordinary drags stay blocked', () => {
  const blank = (columns = 100, rows = 75) => ({ columns, rows, light: new Uint8Array(columns * rows).fill(255) });
  const paint = (grid, cells) => { for (const i of cells) grid.light[i] = 40; };
  const fillBox = (grid, left, top, right, bottom) => {
    for (let y = top; y <= bottom; y++) grid.light.fill(40, y * grid.columns + left, y * grid.columns + right + 1);
  };
  const seen = blank();
  const base = blank();
  fillBox(base, 0, 0, 99, 3); // title bar changed on foreground activation
  const prior = [[110, 160], [160, 160], [110, 172], [160, 172], [110, 184], [160, 184]];
  const drawn = { base, ink: pathCells(seen, prior, 1) };
  const stroke = { kind: 'drag', stroke: true, path: [[135, 172], [260, 172]], hold: [] };
  const drag = { kind: 'drag', path: [[135, 172], [260, 172]], hold: [] };

  const withSwatch = blank();
  fillBox(withSwatch, 0, 0, 99, 3);
  paint(withSwatch, pathCells(seen, prior));
  fillBox(withSwatch, 2, 6, 4, 8);
  assert.equal(targetMoved(seen, withSwatch, [135, 172], stroke, drawn), false);
  assert.equal(targetMoved(seen, withSwatch, [135, 172], drag, drawn), true);

  const menuElsewhere = blank();
  fillBox(menuElsewhere, 0, 0, 99, 3);
  paint(menuElsewhere, pathCells(seen, prior));
  fillBox(menuElsewhere, 34, 18, 46, 30);
  assert.equal(targetMoved(seen, menuElsewhere, [300, 180], stroke, drawn), true);

  const menuOverStroke = blank();
  fillBox(menuOverStroke, 0, 0, 99, 3);
  fillBox(menuOverStroke, 10, 14, 30, 34);
  assert.equal(targetMoved(seen, menuOverStroke, [135, 172], stroke, drawn), true);

  const wideSeen = blank(160, 100);
  const wideDrawn = { base: blank(160, 100), ink: pathCells(wideSeen, prior, 1) };
  const smallMenuOverStroke = blank(160, 100);
  fillBox(smallMenuOverStroke, 12, 16, 31, 35); // 160x160 menu (<2% of 1280x800) covering dense stroke
  assert.equal(targetMoved(wideSeen, smallMenuOverStroke, [135, 172], stroke, wideDrawn), true);
});

test('an administrator window in front gives way to a normal one that is clicked, and is itself explained', async () => {
  const d = desk({ front: 1, admin: [1] });
  await d.view.observe(signal);
  await d.view.perform({ kind: 'click', at: [600, 300], hold: [] }, signal);
  assert.deepEqual(d.raised, [2]);
  assert.equal(d.sent.length, 1);
  await assert.rejects(d.view.perform({ kind: 'click', at: [100, 300], hold: [] }, signal), /runs as administrator/);
});
