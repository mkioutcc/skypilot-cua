import test from 'node:test';
import assert from 'node:assert/strict';
import { nextStep, withPanel } from './fixture.mjs';
import { invoke, withMcp } from './client.mjs';
import { complete, told, withRouter } from './router.mjs';

const windows = { skip: process.platform !== 'win32', timeout: 60000 };
const click = mint => [{ click: [mint + 130, 250] }];
const done = [{ done: 'clicked', proof: 'Verified' }];
const json = (res, steps) => res.end(JSON.stringify(complete(steps)));
const clicks = events => events.filter(e => e.startsWith('click '));

test('one MCP connection finds the reopened app each time, without a PID or a prompt', windows, async () => {
  let panel;
  await withRouter(res => json(res, [nextStep(panel, done[0])]), async (env, requests) => {
    await withMcp([], env, async (_client, call) => {
      assert.equal((await call('desktop_status')).structuredContent.phase, 'idle');
      for (const apps of [[{ app: 'SkyPilotFixture', title: 'disposable test' }], [{ app: 'SkyPilotFixture' }]]) {
        await withPanel(async shown => {
          panel = shown;
          const { events } = shown;
          const reply = await call('desktop_run', { goal: 'Click MINT', apps });
          assert.equal(reply.structuredContent?.kind, 'done', reply.content[0].text);
          assert.equal(reply.structuredContent.metrics.dispatched, 1);
          assert.equal(clicks(events).length, 1);
          assert.match(clicks(events)[0], /^click MINT /);
          assert.ok(!events.includes('activated'), 'Background work must not take the focus.');
        });
      }
      const absent = await call('desktop_run', { goal: 'inspect', apps: [{ app: 'SkyPilotFixture', title: 'gone' }] });
      assert.equal(absent.isError, true);
      assert.match(absent.content[0].text, /No open window matches/);
      assert.ok(requests.length >= 4);
      for (const req of requests) assert.doesNotMatch(JSON.stringify(req.input.map(i => i.content[0])), /disposable test panel/i);
    });
  });
});

test('MCP connects without a configured model and says what is missing when used', windows, async () => {
  const env = { SKYPILOT_MODEL: '', SKYPILOT_API_KEY: '', SKYPILOT_BASE_URL: '', SKYPILOT_HEADLESS: '1', SKYPILOT_CHANNEL: `test-${process.pid}` };
  await withMcp([], env, async (client, call) => {
    assert.equal((await client.listTools()).tools.length, 4);
    const reply = await call('desktop_run', { goal: 'read Notepad' });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /SKYPILOT_MODEL/);
    assert.equal((await call('desktop_status')).structuredContent.phase, 'idle');
  });
});

test('a pinned process cannot be redirected by a request', windows, async () => {
  await withRouter(res => json(res, done), async (env, requests) => {
    await withMcp(['--pid', String(process.pid)], env, async (_client, call) => {
      for (const extra of [{ apps: [{ app: 'SkyPilotFixture' }] }, { foreground: true }]) {
        const reply = await call('desktop_run', { goal: 'read', ...extra });
        assert.equal(reply.isError, true);
        assert.match(reply.content[0].text, /fixed targets/);
      }
      assert.equal(requests.length, 0);
    });
  });
});

test('planning sends no input, by PID or by app name and title', windows, async () => {
  await withPanel(async ({ pid, mint, events }) => {
    await withRouter(res => json(res, click(mint)), async (env, requests) => {
      const missing = await invoke(['run', '--app', 'SkyPilotFixture', '--title', 'other document', '--plan', 'click'], env);
      assert.equal(JSON.parse(missing.output).kind, 'failed');
      assert.equal(requests.length, 0);
      for (const target of [['--pid', String(pid)], ['--app', 'SkyPilotFixture', '--title', 'disposable test', '--plan']]) {
        const proc = await invoke(['run', ...target, 'click'], env);
        assert.equal(proc.code, 0, proc.error || proc.output);
        const plan = JSON.parse(proc.output);
        assert.equal(plan.kind, 'planned');
        assert.deepEqual(plan.actions[0].at, click(mint)[0].click);
      }
      assert.equal(clicks(events).length, 0);
    });
  });
});

test('while a task waits for the model, others are refused; steer and stop reach it', windows, async () => {
  await withPanel(async ({ pid, events }) => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    await withRouter((_res, n) => (n === 1 ? first : second).resolve(), async (env, requests) => {
      const args = ['--pid', String(pid), '--execute', '--timeout', '30'];
      await withMcp(args, env, async (_client, call) => {
        const pending = call('desktop_run', { goal: 'read the test window' });
        await Promise.race([first.promise, pending.then(res => assert.fail(res.content[0].text))]);
        assert.equal((await call('desktop_status')).structuredContent.phase, 'thinking');
        assert.equal(JSON.parse((await invoke(['status'], env)).output).phase, 'thinking');
        const duplicate = await invoke(['run', ...args, 'duplicate'], env);
        assert.notEqual(duplicate.code, 0);
        assert.match(duplicate.error + duplicate.output, /busy/);
        assert.equal((await call('desktop_run', { goal: 'again' })).structuredContent.kind, 'busy');
        assert.equal((await call('desktop_steer', { correction: 'look again' })).structuredContent.accepted, true);
        await Promise.race([second.promise, pending.then(res => assert.fail(res.content[0].text))]);
        assert.match(told(requests[1]), /look again/);
        await invoke(['stop'], env);
        assert.equal((await pending).structuredContent.kind, 'stopped');
        assert.equal((await call('desktop_status')).structuredContent.phase, 'idle');
        assert.equal(clicks(events).length, 0);
      });
    });
  });
});

test('a task longer than the client waits keeps running and hands over its result', windows, async () => {
  await withPanel(async ({ mint, events }) => {
    await withRouter((res, n) => setTimeout(() => json(res, [nextStep({ mint, events }, done[0])]), n === 1 ? 2500 : 0), async env => {
      await withMcp(['--patience', '1'], env, async (_client, call) => {
        const early = await call('desktop_run', { goal: 'Click MINT', apps: [{ app: 'SkyPilotFixture' }] });
        assert.equal(early.structuredContent.kind, 'running');
        let state = early;
        for (let i = 0; i < 15 && state.structuredContent.kind === 'running'; i++) state = await call('desktop_status', { wait: true });
        const result = state.structuredContent.last ?? state.structuredContent;
        assert.equal(result.kind, 'done', state.content[0].text);
        assert.equal(result.answer, 'clicked');
        assert.equal(result.evidence, 'Verified');
        assert.deepEqual((await call('desktop_status')).structuredContent.last, result);
        assert.equal(clicks(events).length, 1);
      });
    });
  });
});

test('several windows: the model switches by name and unknown names are refused', windows, async () => {
  await withPanel(async a => withPanel(async b => {
    await withRouter((res, n) => json(res, [[{ switch: 'second' }], [{ switch: 'stranger' }], done][n - 1]), async (env, requests) => {
      const proc = await invoke(['run', '--target', 'first=' + a.pid, '--target', 'second=' + b.pid, '--execute', 'compare'], env);
      assert.equal(JSON.parse(proc.output).kind, 'done', proc.output);
      assert.match(told(requests[0]), /View: first/);
      assert.match(told(requests[1]), /View: second/);
      assert.match(told(requests[2]), /Unknown view stranger/);
      assert.equal(clicks(a.events).length + clicks(b.events).length, 0);
    });
  }));
});

test('a window that changed while the model was thinking gets neither a stale click nor a stale result', windows, async () => {
  for (const kind of ['click', 'done']) {
    await withPanel(async ({ pid, mint, events, change }) => {
      await withRouter(async (res, n) => {
        if (n === 1) await change();
        json(res, n > 1 ? [{ ask: 'enough' }] : kind === 'click' ? click(mint) : [{ done: 'stale', proof: 'old image' }]);
      }, async (env, requests) => {
        const result = JSON.parse((await invoke(['run', '--pid', String(pid), '--execute', 'inspect'], env)).output);
        assert.equal(result.kind, 'blocked', kind);
        assert.equal(result.metrics.dispatched, 0);
        assert.equal(clicks(events).length, 0);
        assert.equal(requests.length, 2);
        assert.notEqual(requests[0].input.at(-1).content[1].image_url, requests[1].input.at(-1).content[1].image_url);
      });
    });
  }
});
