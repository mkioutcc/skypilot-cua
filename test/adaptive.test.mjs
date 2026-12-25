import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPanel } from './fixture.mjs';
import { invoke } from './client.mjs';
import { stream, told, withRouter } from './router.mjs';

const windows = {skip:process.platform !== 'win32',timeout:60000};
const ask = { ask:'Inspect the control' };
async function isolated(t) {
  const home = await mkdtemp(join(tmpdir(),'skypilot-methods-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const env = {SKYPILOT_HOME:home,SKYPILOT_HEADLESS:'1'};
  const memory = async (...args) => JSON.parse((await invoke(['memory',...args],env)).output);
  const run = async (mode, goal, fallback = ask, extra = []) => {
    let trial;
    await withPanel(async panel => withRouter((res,n,req) =>
      stream(res,typeof fallback === 'function' ? fallback(n,req) : [fallback]),async (vars,requests) => {
      const result = await invoke(['run','--background','--app','SkyPilotFixture','--max-turns','3',...extra,goal],{...vars,...env});
      const r = JSON.parse(result.output);
      assert.equal(r.metrics.foregroundLoans,0);
      trial = {...r,events:panel.events.slice(1),requests:requests.length};
    }),mode);
    return trial;
  };
  return {home,run,memory};
}

test('a follow-up reuses a verified route on moved tabs, but not for a continuation',windows,async t => {
  const {home,run,memory} = await isolated(t);
  await memory('on');
  // The session reads SKYPILOT_HOME at module load. Keep this test away from the user's memory.
  const previous = process.env.SKYPILOT_HOME;
  process.env.SKYPILOT_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.SKYPILOT_HOME;
    else process.env.SKYPILOT_HOME = previous;
  });
  const {Session} = await import('../dist/session.js');
  const {Driver} = await import('../dist/cua.js');
  const {Apps,WindowWorld} = await import('../dist/targets.js');
  const driver = new Driver();
  t.after(() => driver.close());
  for (const [goal,standalone] of [['Visit Overview and verify the page.',true],['再確認一次',false]]) {
    const learned = await run('normal',goal,n => [n===1 ? {click:[196,49]} : {done:'Overview',proof:'Selected'}]);
    assert.equal(learned.metrics.learnedRoutes,1);
    await withPanel(async ({events}) => withRouter(res => stream(res,[standalone ? {done:'Overview',proof:'Selected'} : ask]),async (env,requests) => {
      const model = async () => ({url:env.SKYPILOT_BASE_URL+'/responses',model:'fixture',apiKey:env.SKYPILOT_API_KEY});
      const talk = [{role:'user',text:'目前是哪個分頁？'},{role:'assistant',text:'Home'}];
      const job = new Session({model,execute:true,instructions:'',maxTurns:3,timeoutMs:10000},goal,{talk});
      const result = await job.run(AbortSignal.timeout(15000),signal => WindowWorld.forApps(new Apps(driver),goal,
        [{app:'SkyPilotFixture'}],{launch:false,auto:false},signal));
      assert.equal(result.kind,standalone ? 'done' : 'blocked',result.reason);
      assert.equal(requests.length,1);
      assert.equal(result.metrics.reusedSteps,Number(standalone));
      assert.deepEqual(events.slice(1),standalone ? ['tab Overview'] : []);
    }),'moved');
  }
});

test('an ineffective action changes the next background method, even after a move, until forgotten',windows,async t => {
  const {home,run,memory} = await isolated(t);
  const goal = '在 SkyPilotFixture 啟用「Preview」';
  await memory('on');
  const failed = await run('toggleRefuse',goal);
  assert.equal(failed.kind,'blocked',JSON.stringify(failed));
  assert.deepEqual(failed.events,['preview False']);
  assert.equal(failed.requests,0);
  const next = await run('toggleMoved',goal);
  assert.equal(next.kind,'done',JSON.stringify(next));
  assert.deepEqual(next.events,['preview True']);
  assert.equal(next.metrics.methodHits,1);
  assert.equal(next.metrics.methods.point,1);
  const {methods} = await memory('list');
  assert.equal(methods.length,2);
  assert.ok(methods.some(m=>m.failures===1) && methods.some(m=>m.successes===1));
  assert.equal((await readFile(join(home,'navigation.sqlite'))).includes('Preview'),false);
  await memory('off');
  const off = await run('toggle',goal);
  assert.equal(off.metrics.methodHits,0);
  assert.deepEqual(off.events,['preview True']);
  assert.deepEqual((await memory('list')).methods,methods);
  await memory('on');
  assert.equal((await memory('forget-method',String(methods[0].id))).methods.length,1);
  assert.deepEqual((await memory('clear')).methods,[]);
  const fresh = await run('toggle',goal);
  assert.equal(fresh.metrics.methods.element,1);
  assert.equal(fresh.metrics.methodHits,0);
});

test('local checkbox commands observe the final state without duplicate, ambiguous or planned input',windows, async t => {
  const {run} = await isolated(t);
  for (const [mode,goal,kind] of [
    ['toggleOn','請勾選 Preview','done'],['toggle','「Preview」是否已勾選？','done'],
    ['toggleDuplicate','勾選「Preview」','blocked'],['toggle','勾選「Preview」並確認其他設定','blocked'],
  ]) {
    const r = await run(mode,goal);
    assert.equal(r.kind,kind,JSON.stringify(r));
    assert.equal(r.requests,goal.includes('並確認')?1:0);
    assert.deepEqual(r.events,[]);
    if (goal.includes('是否')) assert.match(r.answer,/未勾選/);
  }
  const plan = await run('toggle','勾選「Preview」',{click:[154,142]},['--plan']);
  assert.equal(plan.kind,'planned');
  assert.deepEqual(plan.events,[]);
  const reverted = await run('toggleRevert','勾選「Preview」');
  assert.equal(reverted.kind,'blocked',JSON.stringify(reverted));
  assert.deepEqual(reverted.events,['preview True','reverted']);
});

test('draft-only input never sends, overwrites or claims a truncated message was saved',windows, async t => {
  const {run} = await isolated(t);
  for (const [mode,kind,events] of [
    ['composer','done',['draft 明天開會']],['composerOccupied','blocked',[]],['composerReject','blocked',['draft 明天']],
  ]) {
    const r = await run(mode,'在訊息框輸入「明天開會」，不要送出',{key:'enter'});
    assert.equal(r.kind,kind,JSON.stringify(r));
    assert.deepEqual(r.events,events);
    assert.equal(r.requests,0);
  }
  const unchanged = await run('composerOccupied','在訊息框輸入「Existing」，不要送出');
  assert.equal(unchanged.kind,'done');
  assert.deepEqual(unchanged.events,[]);
  assert.equal(unchanged.metrics.dispatched,0);
  assert.match(unchanged.answer,/未重複輸入/);
  const refused = await run('refuse','切換到下一個分頁',{done:'已完成',proof:'畫面顯示完成'});
  assert.equal(refused.kind,'blocked',JSON.stringify(refused));
  assert.deepEqual(refused.events,['refused']);
});

test('a streamed Enter is held back until an ordinary message draft can be checked',windows,async t => {
  const {run}=await isolated(t);
  for (const mode of ['composer','composerReject']) {
    const r=await run(mode,'請把「明天開會」打到訊息欄，留給我檢查', (n,req)=>{
      const ref=told(req).split('\n').find(s=>s.startsWith('v') && s.includes('"訊息"'))?.split(' ')[0];
      return n===1?[{type:'明天開會',at:{ref}},{key:'enter'}]:[{done:'草稿已填好',proof:'已讀回'}];
    });
    assert.equal(r.kind,mode==='composer'?'done':'blocked',JSON.stringify(r));
    assert.deepEqual(r.events,[mode==='composer'?'draft 明天開會':'draft 明天']);
    assert.equal(r.metrics.dispatched+r.metrics.uncertainInputs,1);
    assert.equal(r.metrics.verifiedFields,Number(mode==='composer'));
  }
});
