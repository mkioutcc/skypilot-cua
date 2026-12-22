import test from 'node:test';
import assert from 'node:assert/strict';
import { withPanel } from './fixture.mjs';
import { invoke, withMcp } from './client.mjs';
import { complete, withRouter } from './router.mjs';
import { LiveWindow } from '../dist/cua.js';

const windows = { skip: process.platform !== 'win32', timeout: 35000 };
const blocked = { kind: 'blocked', reason: 'No action required.' };
const click = mint => ({ kind: 'act', actions: [{ click: { point: [mint + 130, 250] } }] });
const json = (res, decision) => res.end(JSON.stringify(complete(decision)));

test('one MCP connection resolves the reopened app each time without a PID, prompt or extra model turn', windows, async () => {
  let center;
  await withRouter((res, n) => json(res, n % 2 === 1 ? click(center) : { kind: 'done', answer: 'clicked', evidence: 'Verified' }), async (env, requests) => {
    await withMcp([], env, async (_client, call) => {
      assert.equal((await call('desktop_status')).structuredContent.phase, 'idle');
      for (const params of [
        { goal: 'Click MINT', apps: [{ app: 'SkyPilotFixture', title: 'disposable test' }] },
        { goal: 'Click MINT in SkyPilotFixture' },
      ]) {
        await withPanel(async ({ mint, events }) => {
          center = mint;
          const reply = await call('desktop_run', params);
          assert.equal(reply.structuredContent?.kind, 'done', reply.content[0].text);
          assert.equal(reply.structuredContent.metrics.dispatched, 1);
          assert.equal(events.length, 2);
          assert.match(events[1], /^click MINT /);
        });
      }
      const absent = await call('desktop_run', { goal: 'inspect', apps: [{ app: 'SkyPilotFixture' }] });
      assert.equal(absent.isError, true);
      assert.equal(requests.length, 4);
      for (const req of requests) assert.doesNotMatch(req.input[0].content[0].text, /disposable test panel/i);
    });
  });
});

test('pinning a process forbids redirecting it from an MCP request', windows, async () => {
  await withRouter(res => json(res, blocked), async (env, requests) => {
    await withMcp(['--pid', String(process.pid)], env, async (_client, call) => {
      const redirected = await call('desktop_run', { goal: 'read', apps: [{ app: 'SkyPilotFixture' }] });
      assert.equal(redirected.isError, true);
      assert.match(redirected.content[0].text, /fixed targets/);
      const changed = await call('desktop_run', { goal: 'draw', foreground: true });
      assert.equal(changed.isError, true);
      assert.match(changed.content[0].text, /fixed targets/);
      assert.equal(requests.length, 0);
    });
  });
});

test('CLI pinned to a PID defaults to a plan and delivers no input', windows, async () => {
  await withPanel(async ({ pid, mint, events }) => {
    await withRouter(res => json(res, click(mint)), async (env, requests) => {
      const proc = await invoke(['run', '--pid', String(pid), 'test'], env);
      assert.equal(proc.code, 0, proc.error || proc.output);
      const plan = JSON.parse(proc.output);
      assert.equal(plan.kind, 'planned');
      assert.deepEqual(plan.actions, click(mint).actions);
      assert.equal(requests.length, 1);
      assert.equal(events.length, 1);
    });
  });
});

test('a CLI app name and title route to the exact window, --plan sends no input', windows, async () => {
  await withPanel(async ({ mint, events }) => {
    await withRouter(res => json(res, click(mint)), async (env, requests) => {
      const args = ['run', '--app', 'SkyPilotFixture', '--plan', '--title'];
      const missing = await invoke([...args, 'other document', 'click'], env);
      assert.equal(JSON.parse(missing.output).kind, 'failed');
      assert.equal(requests.length, 0);
      const proc = await invoke([...args, 'disposable test', 'click'], env);
      assert.equal(proc.code, 0, proc.error || proc.output);
      assert.equal(JSON.parse(proc.output).kind, 'planned');
      assert.equal(requests.length, 1);
      assert.equal(events.length, 1);
    });
  });
});

test('a view consumed by Cua cannot be replayed', windows, async () => {
  await withPanel(async ({ pid, mint, events }) => {
    const win = new LiveWindow(AbortSignal.timeout(12000));
    try {
      await win.connect(pid);
      const view = await win.observe();
      const after = await win.act(view, click(mint).actions);
      assert.notEqual(view.view, after.view);
      assert.throws(() => win.act(view, click(mint).actions), /Stale/);
      assert.equal(events.length, 2);
    } finally {
      await win.close();
    }
  });
});

test('while MCP awaits a model, other workers cannot input; steer cancels inference and CLI stop works', windows, async () => {
  await withPanel(async ({ pid, events }) => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    await withRouter((_res, n) => (n === 1 ? first : second).resolve(), async (env, requests) => {
      const args = ['--pid', String(pid), '--execute', '--timeout', '20'];
      await withMcp(args, env, async (_client, call) => {
        const pending = call('desktop_run', { goal: 'read the test window' });
        await Promise.race([first.promise, pending.then(res => assert.fail(res.content[0].text))]);
        assert.equal((await call('desktop_status')).structuredContent.phase, 'thinking');
        assert.equal(JSON.parse((await invoke(['status'])).output).phase, 'thinking');
        const duplicate = await invoke(['run', ...args, 'duplicate'], env);
        assert.notEqual(duplicate.code, 0);
        assert.match(duplicate.error, /busy/);
        assert.equal((await call('desktop_steer', { correction: 'look again' })).structuredContent.accepted, true);
        await Promise.race([second.promise, pending.then(res => assert.fail(res.content[0].text))]);
        assert.deepEqual(JSON.parse(requests[1].input[0].content[0].text).corrections, ['look again']);
        assert.equal(JSON.parse((await invoke(['stop'])).output).phase, 'stopping');
        assert.equal((await pending).structuredContent.kind, 'stopped');
        assert.equal((await call('desktop_status')).structuredContent.phase, 'idle');
        assert.equal(events.length, 1);
      });
    });
  });
});

test('switching uses only named, host-authorized targets and refuses unknown aliases', windows, async () => {
  await withPanel(async a => withPanel(async b => {
    await withRouter((res, n) => json(res, { kind: 'switch', target: n === 1 ? 'second' : 'not_allowed' }), async (env, requests) => {
      const proc = await invoke(['run', '--target', 'first=' + a.pid, '--target', 'second=' + b.pid, '--execute', 'compare'], env);
      const result = JSON.parse(proc.output);
      assert.equal(result.kind, 'failed');
      assert.match(result.reason, /Unknown/);
      assert.deepEqual(requests.map(r => JSON.parse(r.input[0].content[0].text).active), ['first', 'second']);
      assert.equal(a.events.length + b.events.length, 2);
    });
  }));
});

test('a changed window cannot confirm a stale completion or receive stale keys', windows, async () => {
  for (const stale of [{ kind: 'done', answer: 'stale result', evidence: 'old image' }, { kind: 'act', actions: [{ key: 'tab' }] }]) {
    await withPanel(async ({ pid, change }) => {
      await withRouter(async (res, n) => {
        if (n === 1) await change();
        json(res, n === 1 ? stale : blocked);
      }, async (env, requests) => {
        const proc = await invoke(['run', '--pid', String(pid), '--execute', 'inspect'], env);
        const result = JSON.parse(proc.output);
        assert.equal(result.kind, 'blocked', proc.output);
        assert.equal(result.metrics.dispatched, 0);
        assert.equal(requests.length, 2);
        assert.notEqual(requests[0].input[0].content[1].image_url, requests[1].input[0].content[1].image_url);
      });
    });
  }
});

test('changing the screen mid-inference discards a pending click', windows, async () => {
  await withPanel(async ({ pid, mint, events, change }) => {
    await withRouter(async (res, n) => {
      if (n === 1) {
        await change();
        json(res, click(mint));
      } else json(res, blocked);
    }, async (env, requests) => {
      const proc = await invoke(['run', '--pid', String(pid), '--execute', 'select a color'], env);
      const result = JSON.parse(proc.output);
      if (result.kind === 'failed') assert.match(result.reason, /outcome partial or unknown/);
      else assert.equal(result.kind, 'blocked');
      assert.equal(result.metrics.dispatched, 0);
      assert.equal(events.filter(e => e.startsWith('click ')).length, 0);
      if (result.kind === 'blocked') assert.equal(requests.length, 2);
    });
  });
});
