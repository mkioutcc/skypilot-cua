import test from 'node:test';
import assert from 'node:assert/strict';
import { AddressBar, AddressBlocked, opensTab } from '../dist/address.js';
import { parseStep } from '../dist/contract.js';
import { Changed } from '../dist/world.js';

const url = 'https://example.org/fbx?fbx=snake_arcade';
const frame = {window:10, width:900, height:600, controls:{items:[
  {role:'Edit', addressBar:true, rect:{x:100,y:40,width:500,height:25}},
  {role:'Edit', rect:{x:100,y:140,width:500,height:25}},
]}};
const step = raw => parseStep(raw,frame);

function browser() {
  const bar = new AddressBar(frame.window);
  const events = [];
  const hand = {checkKeyboard() {}, async key(chord) { events.push(chord.key); }, async type(text) { events.push(text); }};
  const send = async (raw, values, check = () => {}) => {
    const entry = bar.entry(step(raw), frame);
    assert.ok(entry);
    await bar.write(entry, hand, check, AbortSignal.timeout(3000), async () => values.shift());
  };
  return {bar, events, send};
}

test('only a new launch may supply the requested tab; a draft arriving before input is protected', async () => {
  const tab = {role:'TabItem',label:'新分頁',selected:true};
  const plus = {role:'Button',label:'新分頁',rect:{x:250,y:0,width:32,height:32}};
  const empty = {...frame, controls:{blankTab:true,items:[...frame.controls.items, tab, plus]}};
  const launched = new AddressBar(frame.window, true);
  assert.equal(new AddressBar(frame.window).freshTab(empty), false);
  assert.equal(launched.freshTab(frame), false);
  assert.equal(launched.freshTab(empty), true);
  assert.ok(opensTab(step({key:'ctrl+t'}),empty));
  assert.ok(opensTab(step({click:[265,16]}),empty));
  assert.ok(!opensTab(step({click:[300,150]}),empty));
  const events = [];
  const hand = {checkKeyboard() {}, async key(chord) { events.push(chord.key); }, async type(text) { events.push(text); }};
  const entry = launched.entry(step({type:url+'\n'}), empty);
  await assert.rejects(launched.write(entry,hand,()=>{},AbortSignal.timeout(1000),async ()=>'user draft'), AddressBlocked);
  assert.deepEqual(events,['l']);
});

test('check the entire address before Enter, even when only a prefix is initially visible', async () => {
  const {bar, events, send} = browser();
  bar.sent(step({key:'ctrl+t'}), frame);
  await send({type:url+'\n'}, ['', url.slice(0,-1), url]);
  bar.sent(step({key:'ctrl+l'}), frame);
  await assert.rejects(send({type:url+'\n',at:[200,50]}, [url]), AddressBlocked);
  assert.deepEqual(events, ['l',url,'enter']);
});

test('a separate Enter rechecks the same draft and never types it twice', async () => {
  for (const next of [url, url.slice(0,-1), undefined]) {
    const {events,send} = browser();
    await send({type:url,at:[200,50]}, ['',url]);
    assert.deepEqual(events, ['l',url]);
    const submit = send({key:'enter'}, [next]);
    if (next === url) await submit;
    else await assert.rejects(submit, AddressBlocked);
    assert.deepEqual(events, next === url ? ['l',url,'enter'] : ['l',url]);
  }
});

test('loss of focus or a truncated address stops without submitting or retrying', async () => {
  for (const loseFocus of [true,false]) {
    const {bar,events,send} = browser();
    bar.sent(step({key:'ctrl+l'}),frame);
    await assert.rejects(send({type:url+'\n'}, ['',...Array(6).fill(url.slice(0,-1))], () => {
      if (loseFocus && events.includes(url)) throw new Changed('lost focus');
    }), AddressBlocked);
    assert.deepEqual(events, ['l',url]);
  }
});

test('ordinary links in a form, other windows and game keys are not address actions', () => {
  const {bar} = browser();
  assert.equal(bar.entry(step({type:url}),frame), undefined);
  bar.sent(step({key:'ctrl+t'}),frame);
  assert.equal(bar.entry(step({type:url,at:[220,150]}),frame), undefined);
  assert.equal(bar.entry(step({type:url}),{...frame,window:11}), undefined);
  assert.equal(bar.entry(step({key:'right'}),frame), undefined);
  bar.sent(step({click:[220,150]}),frame);
  assert.equal(bar.entry(step({type:url+'\n'}),frame), undefined);
});
