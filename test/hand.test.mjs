import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { doubleEscape, Hand } from '../dist/hand.js';
import { Lease } from '../dist/lease.js';
import { dispatch } from '../dist/desktop.js';
import { Changed, Taken } from '../dist/world.js';
import { Computer } from '../dist/computer.js';
import { groupKeys } from '../dist/contract.js';

/** Records input. The user can grab the pointer or press keys at any time. */
function machine() {
  const m = { at: [100, 100], log: [], touchedAt: -1e9, down: new Set(), keyDown: false, front: 1 };
  const touch = () => { m.touchedAt = performance.now(); };
  m.grab = to => { m.at = to; touch(); };
  m.press = () => { m.keyDown = true; touch(); };
  m.noise = touch;
  m.device = {
    cursor: () => m.at, move: to => { m.at = to; m.log.push(['move', ...to]); touch(); },
    button: (button, down) => { down ? m.down.add(button) : m.down.delete(button); m.log.push([button, down]); touch(); },
    wheel: (amount, horizontal) => { m.log.push(['wheel', amount, horizontal]); touch(); },
    key: (name, down) => { down ? m.down.add(name) : m.down.delete(name); m.log.push([name, down]); touch(); },
    text: text => { m.log.push(['text', text]); touch(); },
    idle: () => performance.now() - m.touchedAt, escapeDown: () => false,
    pressed: () => { const any = m.keyDown; m.keyDown = false; return any; }, focus: () => m.front,
  };
  return m;
}
const signal = () => AbortSignal.timeout(8000);

test('adjacent selections share a lease but submission, typing and window switching split it', () => {
  const select = {keys:['ctrl+home','shift+end']};
  const home = {key:'home'};
  for (const boundary of [{key:'enter'}, {type:'x'}, {key:'alt+tab'}, {key:'ctrl+v'}]) {
    assert.deepEqual([...groupKeys([home,select,boundary,home])],
      [{keys:['home',...select.keys]},boundary,home]);
  }
  assert.deepEqual([...groupKeys([select,select,select,home])],[{keys:Array(3).fill(select.keys).flat()},home]);
});

function native(m) {
  const sent = [], modes = [], pauses = [];
  const hand = new Hand(m.device, (active, taken) => pauses.push({active, taken}));
  const computer = new Computer({ yieldInput: hand.yield.bind(hand) }, {
    tools: async () => ['click', 'hover', 'browser_cdp', 'run_steps', 'type_text', 'get_window_state', 'custom'].map(name =>
      ({name, annotations: {readOnlyHint: name === 'get_window_state'}})),
    call: async (name, args) => {
      sent.push([name, args]);
      return {content:[], structuredContent:{ok:true}};
    },
  }, {foreground: (active, keyboard) => modes.push(active ? keyboard ? 'keyboard' : 'pointer' : 'background')});
  return { computer, sent, modes, pauses, run: (cua, args, turn = signal()) => computer.execute({cua,args},signal(),turn) };
}

test('CUA background batches run during mouse movement and typing in another window', async () => {
  const m = machine();
  const {computer, run, sent, pauses, modes} = native(m);
  await computer.start(signal());
  m.grab([112,100]);
  const moving = setInterval(() => m.grab([m.at[0]+12,100]), 10);
  try {
    const batch = {delivery_mode:'background',foreground_fallback:false,steps:[{tool:'click',args:{x:15,y:10}}]};
    await run('run_steps',batch,AbortSignal.timeout(400));
    await run('browser_cdp',{target_id:'t1',tab_id:'tab1',method:'Runtime.evaluate',delivery_mode:'background'},AbortSignal.timeout(400));
    m.press();
    await run('click',{pid:20,window_id:2,x:1,y:2},AbortSignal.timeout(400));
    await run('hover',{pid:20,window_id:2,x:10,y:20,delivery_mode:'background'},AbortSignal.timeout(400));
    await run('run_steps',{...batch,window_id:2,steps:[{hover:{x:5,y:5}},{click:{name:'OK'}},{tool:'type_text',text:'x'}]},AbortSignal.timeout(400));
    await run('get_window_state',{window_id:1});
    assert.equal(sent.length,6);
    assert.deepEqual(pauses,[]);
    assert.ok(modes.every(mode=>mode==='background'));
  } finally { clearInterval(moving); }
});

test('an ignored PTT press resets Windows idle time without pausing a foreground hold', async () => {
  const m = machine(), states = [], pauses = [];
  const hand = new Hand(m.device, paused => pauses.push(paused));
  const lease = new Lease(hand, { foreground: m.device.focus, pid: () => 42, visible: () => true }, { attended: true, show: state => states.push(state) });
  const access = { window: m.front, pid: 42, channel: 'keyboard' };
  await lease.admit(signal(), access);
  lease.sent();
  await delay(80);
  // A standalone PTT key counts as recent input, but device.pressed() filters it out.
  m.noise();
  assert.equal(hand.touched, true);
  await lease.admit(AbortSignal.timeout(500), access);
  lease.sent();
  assert.deepEqual(states, ['holding', 'holding']);
  assert.deepEqual(pauses, []);
});

test('a foreground keyboard lease ignores motion but never types over the user', async () => {
  const m = machine();
  const {computer, run, sent, pauses, modes} = native(m);
  await computer.start(signal());
  await delay(80);
  m.grab([112,100]);
  const moving = setInterval(() => m.grab([m.at[0]+12,100]), 10);
  try {
    await run('type_text',{window_id:1,delivery_mode:'foreground',text:'x'},AbortSignal.timeout(400));
    assert.deepEqual(modes,['keyboard','background']);
    m.press();
    await assert.rejects(run('run_steps',{window_id:1,steps:[{click:{name:'OK'}}]},AbortSignal.timeout(150)), {name:'AbortError'});
    assert.equal(sent.length,1);
    assert.deepEqual(pauses,[{active:true,taken:true},{active:false,taken:true}]);
  } finally { clearInterval(moving); }
});

test('CUA rechecks explicit foreground targets after motion; uncertain input stays unsent', async () => {
  const m = machine();
  m.device.owns = (window, pid) => window === 2 && pid === 20;
  const {computer, run, sent, pauses, modes} = native(m);
  await computer.start(signal());
  await delay(80);
  const move = () => { m.grab([10,10]); setTimeout(() => m.grab([22,10]), 15); };
  const target = {pid:20, window_id:2, delivery_mode:'foreground', element_token:'s:1'};
  move();
  await run('click',target);
  assert.deepEqual(sent,[['click',target]]);
  assert.deepEqual(modes,['pointer','background']);
  assert.deepEqual(pauses,[{active:true,taken:false},{active:false,taken:false}]);
  move();
  await assert.rejects(run('click',{...target,pid:21}),/target window changed/);
  for (const [tool,args] of [
    ['run_steps',{steps:[{click:{delivery_mode:'foreground'}}]}],
    ['run_steps',{foreground_fallback:true,steps:[{tool:'click',x:1,y:1}]}],
    ['run_steps',{steps:[{tool:'click',args:{target:{kind:'desktop'}}}]}],
    ['click',{scope:'desktop',x:12,y:10}],
    ['hover',{scope:'desktop',x:12,y:10}],
    ['browser_cdp',{target_id:'t1',tab_id:'tab1',method:'Page.navigate',delivery_mode:'foreground'}],
    ['custom',{}],
  ]) {
    move();
    await assert.rejects(run(tool,args,AbortSignal.timeout(220)), {name:'AbortError'});
  }
  assert.equal(sent.length,1);
});

test('a curve is one press through every point, then one release', async () => {
  const m = machine();
  const hand = new Hand(m.device);
  hand.pace = 'fast';
  await hand.drag([[10, 10], [40, 60], [90, 20]], signal());
  const buttons = m.log.filter(e => e[0] === 'left').map(e => e[1]);
  assert.deepEqual(buttons, [true, false]);
  const drawn = m.log.slice(m.log.findIndex(e => e[0] === 'left')).filter(e => e[0] === 'move').map(e => e.slice(1).join());
  assert.ok(drawn.includes('40,60') && drawn.at(-1) === '90,20');
});

test('a covered click never presses, while focus loss during a stroke releases a partial input',async()=>{
  const m = machine(), hand = new Hand(m.device);
  hand.pace = 'fast';
  const send = (step,guard) => hand.scoped(1,()=>dispatch(hand,step,p=>p,signal(),false,guard));
  let checked = false;
  await assert.rejects(send({kind:'click',at:[160,150],hold:[]},()=>{
    checked = true;
    assert.deepEqual(m.at,[160,150]);
    throw new Changed('Covered','target covered');
  }),e=>e.reason==='target covered' && e.delivery==='not sent');
  assert.ok(checked);
  assert.deepEqual(m.log.filter(e=>e[0]==='left'),[]);
  const move = m.device.move;
  m.device.move = p => { move(p); if (m.down.has('left')) m.front=2; };
  await assert.rejects(send({kind:'drag',path:[[160,150],[600,400]],hold:[]}),e=>
    e instanceof Taken && e.reason==='focus lost' && e.delivery==='possibly partial');
  assert.deepEqual(m.log.filter(e=>e[0]==='left').map(e=>e[1]),[true,false]);
  assert.equal(m.down.size,0);
  assert.notDeepEqual(m.at,[600,400]);
});

test('when the user moves the mouse mid-stroke, the button is released and the stroke ends', async () => {
  const m = machine();
  const hand = new Hand(m.device);
  const stroke = hand.drag([[10, 10], [900, 900]], signal());
  await delay(350);
  m.grab([500, 20]);
  await assert.rejects(stroke, /user took the pointer/);
  assert.equal(m.down.size, 0);
  assert.deepEqual(m.at, [500, 20], 'The pointer must stay where the user put it.');
});

test('stopping releases held keys and buttons', async () => {
  const m = machine();
  const hand = new Hand(m.device);
  const stop = new AbortController();
  const stroke = hand.drag([[10, 10], [1900, 1000]], stop.signal, ['shift']);
  await delay(300);
  assert.ok(m.down.has('left') && m.down.has('shift'));
  stop.abort();
  await assert.rejects(stroke);
  assert.equal(m.down.size, 0);
});

test('waits for the user to finish, and own input never looks like the user', async () => {
  const m = machine();
  const states = [];
  const hand = new Hand(m.device, paused => states.push(paused));
  hand.pace = 'fast';
  await hand.click([200, 200], signal());
  assert.equal(await hand.yield(signal()), false);
  await delay(120);
  m.press();
  const begin = performance.now();
  const typing = setInterval(m.press, 100);
  setTimeout(() => clearInterval(typing), 500);
  assert.equal(await hand.yield(signal()), true);
  assert.ok(performance.now() - begin > 1200, 'It resumed while the user was still typing.');
  assert.deepEqual(states, [true, false]);
});

test('text keeps emoji whole, and new lines and tabs are real keys', async () => {
  const m = machine();
  const hand = new Hand(m.device);
  await hand.type('你好😀\n結束\t!', signal());
  const text = m.log.map(([kind, value]) => kind === 'text' ? value : value ? `<${kind}>` : '').join('');
  assert.equal(text, '你好😀<enter>結束<tab>!');
  assert.ok(m.log.every(([kind, value]) => kind !== 'text' || value.isWellFormed()));
});

test('shortcuts press modifiers around the key', async () => {
  const m = machine();
  await new Hand(m.device).key({ hold: ['ctrl', 'shift'], key: 's' }, signal());
  assert.deepEqual(m.log, [['ctrl', true], ['shift', true], ['s', true], ['s', false], ['shift', false], ['ctrl', false]]);
});

test('Esc twice within a second stops once; a held, slow or own Esc does not', () => {
  const presses = (...events) => {
    let stops = 0;
    const notice = doubleEscape(() => stops++);
    for (const [at, down, own = false] of events) notice(down, own, at);
    return stops;
  };
  assert.equal(presses([0, true], [60, false], [400, true]), 1);
  assert.equal(presses([0, true], [20, true], [900, true], [950, false]), 0, 'held down');
  assert.equal(presses([0, true], [60, false], [1300, true]), 0, 'too slow');
  assert.equal(presses([0, true, true], [60, false], [300, true, true], [360, false]), 0, 'pressed by SkyPilot');
  assert.equal(presses([0, true], [60, false], [300, true], [360, false], [600, true]), 1, 'a third press is not another stop');
});

test('a mouse moved earlier, or a noisy sensor, does not hold anything up', async () => {
  const m = machine();
  const states = [];
  const hand = new Hand(m.device, paused => states.push(paused));
  hand.pace = 'fast';
  await hand.click([200, 200], signal());
  await delay(80);
  m.grab([700, 90]);
  await delay(950);
  assert.equal(await hand.yield(signal()), false, 'The user stopped long ago.');
  await hand.type('dir', signal());
  await hand.key({ hold: [], key: 'enter' }, signal());
  assert.deepEqual(m.log.slice(-3), [['text', 'dir'], ['enter', true], ['enter', false]]);
  await delay(80);
  const noise = setInterval(() => { m.at = [m.at[0] + (Math.random() < 0.5 ? 1 : -1), m.at[1]]; m.noise(); }, 15);
  const begin = performance.now();
  assert.equal(await hand.yield(signal()), false);
  clearInterval(noise);
  assert.ok(performance.now() - begin < 400);
  assert.deepEqual(states, []);
});

test('moving the mouse does not break off typing, another window in front does', async () => {
  const m = machine();
  const hand = new Hand(m.device);
  const moving = setInterval(() => m.grab([m.at[0] + 40, 300]), 20);
  await hand.type('appcmd list app > list.txt\n', signal());
  clearInterval(moving);
  assert.equal(m.log.filter(e => e[0] === 'text').map(e => e[1]).join(''), 'appcmd list app > list.txt');
  assert.deepEqual(m.log.at(-1), ['enter', false], 'Enter must follow the command.');
  const typing = hand.type('x'.repeat(400), signal());
  await delay(120);
  m.front = 2;
  await assert.rejects(typing, /Another window took the keyboard/);
});

test('a pointer that arrives late is not mistaken for the user', async () => {
  const m = machine();
  const { move } = m.device;
  m.device.move = to => { setTimeout(() => move(to), 70); };
  const hand = new Hand(m.device);
  await hand.drag([[10, 10], [300, 200], [500, 40]], signal());
  await delay(90);
  assert.deepEqual(m.at, [500, 40]);
});

test('input that Windows discards is reported as such, not as the user', async () => {
  const m = machine();
  Object.assign(m.device, { move() {}, key() {}, text() {} });
  const hand = new Hand(m.device);
  await assert.rejects(hand.click([600, 400], signal()), /administrator window/);
  await assert.rejects(hand.type('dir', signal()), /administrator window/);
  await assert.rejects(hand.key({ hold: [], key: 'enter' }, signal()), /administrator window/);
});
