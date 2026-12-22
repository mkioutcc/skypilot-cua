// Starts the real desktop app with its own settings and channel, a local model server and a simulated microphone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, symlink, mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installedApp } from '../dist/host.js';
import { withPanel } from './fixture.mjs';
import { invoke, withMcp } from './client.mjs';
import { stream, told, withRouter } from './router.mjs';

const electron = process.platform === 'win32' ? installedApp() : undefined;
const options = { skip: !electron && 'Needs Windows and the downloaded app runtime.', timeout: 120000 };

async function until(check, what, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    await delay(100);
  }
  assert.fail(`Timed out waiting for ${what}`);
}

/** Looks into the app's own windows through the debugging protocol. */
async function inspector(port) {
  const evaluate = async (name, expression) => {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = pages.filter(p => p.url.endsWith(`${name}.html`));
    const results = await Promise.all(page.map(p => new Promise((ok, no) => {
      const socket = new WebSocket(p.webSocketDebuggerUrl);
      socket.onerror = no;
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
      socket.onmessage = m => { const data = JSON.parse(m.data); if (data.id === 1) { socket.close(); ok(data.result.result.value); } };
    })));
    return results;
  };
  return { evaluate, bar: async expression => (await evaluate('bar', expression))[0] };
}

async function withApp(reply, use, { switches = [], settings = {}, model = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'skypilot-app-'));
  const port = 9400 + Math.floor(Math.random() * 400);
  let app;
  try {
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ shortcut: 'Control+Alt+Shift+F23', ...settings }));
    await withRouter(reply, async (env, requests) => {
      const own = { ...env, SKYPILOT_HOME: dir, SKYPILOT_CHANNEL: `app-${port}`, SKYPILOT_LOCALE: 'zh-TW', SKYPILOT_HEADLESS: '', ...(model ? {} : { SKYPILOT_MODEL: '', SKYPILOT_API_KEY: '' }) };
      app = spawn(electron, [`--remote-debugging-port=${port}`, ...switches, resolve('dist/app/main.js'), '--background'], { env: { ...process.env, ...own }, stdio: 'ignore' });
      await until(async () => (await invoke(['status'], own)).output.includes('idle'), 'the app');
      const views = await inspector(port);
      await until(async () => await views.bar(`document.getElementById('hide').textContent`), 'the bar');
      await use({ env: own, requests, dir, ...views });
      await invoke(['app', '--quit'], own);
      await until(async () => app.exitCode !== null, 'a clean exit', 8000);
      assert.equal(existsSync(join(dir, 'app.log')), false, 'The app logged a problem.');
    });
  } finally {
    if (app && app.exitCode === null) execFileSync('taskkill', ['/pid', String(app.pid), '/t', '/f'], { stdio: 'ignore' });
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

test('an agent question is answered with marks at the right place on the visible screen', options, async () => {
  await withApp((res, _n, data) => {
    const [, width, height] = /(\d+)×(\d+)/.exec(told(data)).map(Number);
    stream(res, [{ circle: [width / 2 - 50, height / 2 - 20, width / 2 + 50, height / 2 + 20], label: '在這裡' }, { say: '按這個開關。' }, { done: '已標出位置。' }]);
  }, async ({ env, requests, evaluate, bar }) => {
    await withMcp([], env, async (_client, call) => {
      const reply = await call('desktop_run', { goal: '深色模式在哪裡開？' });
      assert.equal(reply.structuredContent.kind, 'done', reply.content[0].text);
      assert.equal(reply.structuredContent.metrics.dispatched, 0);
      assert.match(requests[0].input.at(-1).content[1].image_url, /^data:image\/jpeg;base64,.{20000}/);
      const marks = await until(async () => {
        const found = (await evaluate('overlay', `(() => { const r = document.querySelector('.mark')?.getBoundingClientRect(); return r && { x: r.x + r.width / 2 - innerWidth / 2, y: r.y + r.height / 2 - innerHeight / 2, label: document.querySelector('.label').textContent }; })()`)).filter(Boolean);
        return found.length && found;
      }, 'the mark');
      assert.equal(marks.length, 1);
      assert.equal(marks[0].label, '在這裡');
      assert.ok(Math.abs(marks[0].x) < 3 && Math.abs(marks[0].y) < 3, JSON.stringify(marks));
      const feed = await bar(`document.getElementById('lines').innerText`);
      assert.match(feed, /深色模式在哪裡開？[\s\S]*按這個開關。[\s\S]*已標出位置。/);
      await bar(`document.getElementById('clear').click()`);
      await until(async () => (await evaluate('overlay', `document.querySelectorAll('.mark').length`)).every(n => n === 0), 'cleared marks');
    });
  });
});

test('background work on a named app runs inside the app, and others wait their turn', options, async () => {
  await withPanel(async ({ mint, events }) => {
    let release;
    await withApp(async (res, n) => {
      if (n === 1) await new Promise(ok => { release = ok; });
      stream(res, n === 1 ? [{ click: [mint + 130, 250] }] : [{ done: 'ok', proof: 'Verified' }]);
    }, async ({ env, bar }) => {
      await withMcp([], env, async (_client, call) => {
        const pending = call('desktop_run', { goal: 'Click MINT', apps: [{ app: 'SkyPilotFixture' }] });
        await until(async () => release, 'the first model call');
        assert.equal((await call('desktop_status')).structuredContent.phase, 'thinking');
        assert.match(await bar(`document.getElementById('mood').textContent`), /skypilot-acceptance.*正在看畫面/);
        const other = JSON.parse((await invoke(['run', 'something else'], env)).output);
        assert.equal(other.kind, 'busy');
        release();
        assert.equal((await pending).structuredContent.kind, 'done');
        assert.equal(events.filter(e => e.startsWith('click MINT')).length, 1);
        assert.ok(!events.includes('activated'));
      });
    });
  });
});

test('typed requests, stop, and a missing model all answer in the bar', options, async () => {
  const type = words => `(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(words)}; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`;
  const feed = `document.getElementById('lines').innerText`;
  let hold = true;
  await withApp((res, _n, data) => hold ? undefined : stream(res, [{ done: `記得：${JSON.stringify(data.input).includes('第一個問題')}` }]), async ({ env, requests, bar }) => {
    await invoke(['app'], env);
    await bar(type('第一個問題'));
    await until(async () => requests.length === 1, 'the request');
    await bar(`document.getElementById('go').click()`);
    await until(async () => (await bar(feed)).includes('已停止'), 'the stop notice');
    hold = false;
    await bar(type('第二個問題'));
    await until(async () => (await bar(feed)).includes('記得：true'), 'an answer that knows the earlier question');
  });
  await withApp(() => assert.fail('No model may be called.'), async ({ bar }) => {
    await bar(type('你好'));
    await until(async () => (await bar(feed)).includes('還沒有設定模型'), 'the setup hint');
  }, { model: false });
});

const speech = join(homedir(), '.skypilot', 'speech', 'paraformer-zh-en');
const wav = resolve('.audit/say0.wav');
test('speech becomes a request while the user is still talking', { ...options, skip: options.skip || (!(existsSync(speech) && existsSync(wav)) && 'Needs the speech model and a recording.') }, async () => {
  await withApp((res, _n, data) => stream(res, told(data).includes('still speaking') ? [{ wait: 0 }] : [{ done: '聽到了。' }]), async ({ env, requests, dir, bar }) => {
    await mkdir(join(dir, 'speech'));
    await symlink(speech, join(dir, 'speech', 'paraformer-zh-en'), 'junction');
    await invoke(['app'], env);
    await bar(`document.getElementById('mic').click()`);
    await until(async () => requests.some(r => told(r).includes('complete request')), 'the spoken request', 40000);
    await bar(`document.getElementById('mic').click()`);
    const texts = requests.map(told);
    assert.match(texts[0], /still speaking/, 'Work must start before the sentence ends.');
    assert.ok(texts.some(t => /complete request:\]\n打開小畫家畫一隻貓/.test(t)), texts.join('\n---\n'));
    assert.match(await bar(`document.getElementById('lines').innerText`), /打開小畫家畫一隻貓/);
    assert.equal(await bar(`document.getElementById('mic').getAttribute('aria-pressed')`), 'false');
  }, { switches: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`] });
});
