// Starts the real desktop app with its own settings and channel, a local model server and a simulated microphone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installedApp } from '../dist/host.js';
import { nextStep, withPanel } from './fixture.mjs';
import { invoke, withMcp } from './client.mjs';
import { stream, told, withRouter } from './router.mjs';

const electron = process.platform === 'win32' ? installedApp() : undefined;
const { hideBar, minimize, ownWindow, pointerOn } = electron ? await import('./screen.mjs') : {};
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
  const command = async (name, method, params) => {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = pages.filter(p => p.url.endsWith(`${name}.html`));
    const results = await Promise.all(page.map(p => new Promise((ok, no) => {
      const socket = new WebSocket(p.webSocketDebuggerUrl);
      socket.onerror = no;
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
      socket.onmessage = m => {
        const data = JSON.parse(m.data);
        if (data.id !== 1) return;
        socket.close();
        if (data.error || data.result.exceptionDetails) no(new Error(JSON.stringify(data.error ?? data.result.exceptionDetails)));
        else ok(data.result);
      };
    })));
    return results;
  };
  const evaluate = async (name, expression) => (await command(name, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })).map(r => r.result.value);
  const mouse = (type, x, y) => command('bar', 'Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  return { evaluate, mouse, bar: async expression => (await evaluate('bar', expression))[0] };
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
      await use({ env: { ...own, pid: app.pid }, requests, dir, ...views });
      await invoke(['app', '--quit'], own);
      await until(async () => app.exitCode !== null, 'a clean exit', 8000);
      const log = await readFile(join(dir, 'app.log'), 'utf8').catch(() => '');
      assert.equal(log, '', 'The app logged a problem.');
    });
  } finally {
    if (app && app.exitCode === null) execFileSync('taskkill', ['/pid', String(app.pid), '/t', '/f'], { stdio: 'ignore' });
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

test('an agent question is answered with marks at the right place on the visible screen', options, async () => {
  await withApp((res, _n, data) => {
    const [, width, height] = /(\d+)×(\d+)/.exec(told(data)).map(Number);
    stream(res, [{ circle: [width / 2 - 50, height / 2 - 20, width / 2 + 50, height / 2 + 20], label: '在這裡' }, { note: '第二個標記', at: [width / 2 - 300, height / 2 + 200] }, { say: '按這個開關。' }, { done: '已標出位置。' }]);
  }, async ({ env, requests, evaluate, bar }) => {
    await withMcp([], env, async (_client, call) => {
      const reply = await call('desktop_run', { goal: '深色模式在哪裡開？' });
      assert.equal(reply.structuredContent.kind, 'done', reply.content[0].text);
      assert.equal(reply.structuredContent.answer, '已標出位置。');
      assert.equal(reply.structuredContent.metrics.dispatched, 0);
      assert.match(requests[0].input.at(-1).content[1].image_url, /^data:image\/jpeg;base64,.{20000}/);
      const labels = async () => (await evaluate('overlay', `[...document.querySelectorAll('.mark')].map(m => m.querySelector('.label')?.textContent ?? '')`)).flat();
      await until(async () => (await labels()).length === 2, 'both marks');
      const marks = await until(async () => {
        const found = (await evaluate('overlay', `(() => { const r = document.querySelector('.mark')?.getBoundingClientRect(); return r && { x: r.x + r.width / 2 - innerWidth / 2, y: r.y + r.height / 2 - innerHeight / 2, label: document.querySelector('.label').textContent }; })()`)).filter(Boolean);
        return found.length && found;
      }, 'the mark');
      assert.equal(marks.length, 1);
      assert.equal(marks[0].label, '在這裡');
      assert.ok(Math.abs(marks[0].x) < 3 && Math.abs(marks[0].y) < 3, JSON.stringify(marks));
      await bar(`document.getElementById('unfold').click()`);
      const feed = await until(async () => { const all = await bar(`document.getElementById('lines').innerText`); return all.includes('深色模式') && all; }, 'the conversation');
      assert.match(feed, /深色模式在哪裡開？[\s\S]*按這個開關。[\s\S]*已標出位置。/);
      await evaluate('overlay', `document.querySelector('.mark .close')?.click()`);
      await until(async () => (await labels()).join() === '第二個標記', 'only the first mark to go');
      await bar(`document.getElementById('clear').click()`);
      await until(async () => (await evaluate('overlay', `document.querySelectorAll('.mark').length`)).every(n => n === 0), 'cleared marks');
    });
  });
});

test('marks of an earlier request stay for a follow-up question and go once the next request does something', options, async () => {
  const marks = [[{ box: [100, 100, 300, 200], label: '你的 IP' }, { say: '在這裡。' }, { done: '已標出。' }], [{ done: '那是內部位址。' }], [{ circle: [400, 300, 600, 400], label: '新的' }, { done: '好了。' }]];
  await withApp((res, n) => stream(res, marks[n - 1]), async ({ env, bar, evaluate }) => {
    const labels = async () => (await evaluate('overlay', `[...document.querySelectorAll('.mark')].map(m => m.querySelector('.label')?.textContent ?? '')`)).flat().join();
    const ask = async (words, answer) => {
      await bar(`(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(words)}; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
      await until(async () => (await bar(`document.getElementById('lines').textContent`)).includes(answer), answer);
    };
    await invoke(['app'], env);
    await ask('我的 IP 在哪裡？', '已標出。');
    await until(async () => await labels() === '你的 IP', 'the first mark');
    await ask('那是什麼？', '那是內部位址。');
    assert.equal(await labels(), '你的 IP');
    await ask('圈出另一個', '好了。');
    await until(async () => await labels() === '新的', 'only the new mark');
  });
});

test('background work on a named app runs inside the app, and others wait their turn', options, async () => {
  await withPanel(async ({ mint, events }) => {
    let release;
    await withApp(async (res, n) => {
      if (n === 1) await new Promise(ok => { release = ok; });
      stream(res, [nextStep({ mint, events }, { done: 'ok', proof: 'Verified' })]);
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

test('drag the empty row or its padding, but still click to type and drag to select text', options, async () => {
  await withApp(() => assert.fail('Dragging should not submit a request.'), async ({ env, bar, mouse, dir }) => {
    hideBar(env.pid);
    const row = () => bar('document.getElementById("form").getBoundingClientRect().toJSON()');
    const corner = () => bar('document.getElementById("card").dataset.corner');
    const start = await until(async () => {
      const rect = await row();
      return rect.width === 288 && rect;
    }, 'compact row to finish shrinking');
    const x = Math.round(start.x + start.width / 2), y = Math.round(start.y + start.height / 2);
    const distance = await bar('Math.round(screen.availWidth * 0.4)');
    await mouse('mousePressed', x, y);
    await mouse('mouseMoved', x - distance, y + 30);
    await mouse('mouseReleased', x, y);
    await until(async () => await corner() === 'left', 'the empty middle of the compact row to drag the bar left', 2500);
    assert.equal((await row()).width, start.width, 'dragging must not expand the input');
    await bar('document.getElementById("unfold").click()');
    await until(async () => (await row()).width === 440, 'expanded bar');
    hideBar(env.pid);
    const wide = await row();
    const edge = Math.round(wide.x + 150), top = Math.round(wide.y + 3);
    await mouse('mousePressed', edge, top);
    await mouse('mouseMoved', edge + 2 * distance, top);
    await mouse('mouseReleased', edge, top);
    await until(async () => await corner() === 'right', 'the top edge to drag the expanded bar right', 2500);
    assert.equal(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).corner, 'right');
    await bar('document.activeElement.blur()');
    await mouse('mousePressed', x, y);
    await mouse('mouseReleased', x, y);
    assert.equal(await bar('document.activeElement.id'), 'input');
    await bar('document.getElementById("input").value = "select this text instead"');
    await mouse('mousePressed', 76, y);
    await mouse('mouseMoved', 176, y);
    await mouse('mouseReleased', 176, y);
    assert.equal(await bar('document.getElementById("input").selectionEnd > document.getElementById("input").selectionStart'), true);
    assert.equal(await corner(), 'right');
    await bar('document.getElementById("orb").focus(); document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))');
    await until(async () => await corner() === 'center', 'keyboard docking');
  }, { settings: { welcomed: true } });
});

test('collapsed, the bar stays above everything and still takes requests; a named app is used without the mouse', options, async () => {
  await withPanel(async ({ pid, mint, events }) => {
    await withApp(res => stream(res, [nextStep({ mint, events }, { done: '按好了。', proof: 'Verified' })]), async ({ env, bar }) => {
      const feed = `getComputedStyle(document.getElementById('feed')).visibility`;
      const compact = `document.getElementById('card').classList.contains('compact')`;
      const onScreen = async () => ownWindow(env.pid);
      assert.equal(await bar(compact), true, 'Started in the background it shows the small row.');
      assert.deepEqual(await onScreen(), { visible: true, topmost: true });
      await bar(`document.getElementById('unfold').click()`);
      await until(async () => !(await bar(compact)), 'the conversation');
      await bar(`document.getElementById('hide').click()`);
      await until(async () => await bar(compact), 'the small row');
      assert.deepEqual(await onScreen(), { visible: true, topmost: true });
      await bar(`(() => { const i = document.getElementById('input'); i.value = '在 SkyPilotFixture 按 MINT'; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
      await until(async () => (await bar(`document.getElementById('lines').innerText`)).includes('按好了。'), 'the answer');
      assert.equal(await bar(feed), 'visible', 'The answer shows below the row.');
      assert.equal(events.filter(e => e.startsWith('click MINT')).length, 1);
      assert.ok(!events.includes('activated'), 'The app stays in the background.');
      assert.equal(pointerOn(pid, { x: mint, y: 150, width: 260, height: 145 }), false, 'The mouse stays with the user.');
      // While the real mouse rests on the bar, the answer stays readable on purpose.
      await until(async () => await bar(feed) === 'hidden' || await bar(`document.getElementById('card').matches(':hover')`), 'the answer to fade', 12000);
      assert.deepEqual(await onScreen(), { visible: true, topmost: true });
    });
  });
});

test('a minimized app is brought back and used without taking the mouse or the keyboard', options, async () => {
  await withPanel(async ({ pid, mint, events }) => {
    await withApp(res => stream(res, [nextStep({ mint, events }, { done: '按好了。', proof: 'Verified' })]), async ({ env, bar }) => {
      const minimized = minimize(pid);
      assert.equal(minimized(), true);
      events.length = 0;
      await bar(`(() => { const i = document.getElementById('input'); i.value = '在 SkyPilotFixture 按 MINT'; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
      await until(async () => (await bar(`document.getElementById('lines').textContent`)).includes('按好了。'), 'the answer');
      assert.equal(minimized(), false);
      assert.equal(events.filter(e => e.startsWith('click MINT')).length, 1);
      assert.ok(!events.includes('activated'));
      assert.equal(pointerOn(pid, { x: mint, y: 150, width: 260, height: 145 }), false);
    });
  });
});

test('a first-time user sets up the model in the settings and the next request uses everything chosen there', options, async () => {
  await withApp((res, _n) => stream(res, [{ done: '收到。' }]), async ({ env, requests, dir, bar, evaluate }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    await invoke(['app'], env);
    await bar(`document.getElementById('settings').click()`);
    await until(async () => await settings(`document.querySelectorAll('input').length > 5`), 'the settings');
    // An address without a key says so instead of quietly using another service.
    await settings(`(() => { document.querySelectorAll('section:first-child .field input')[1].value = 'https://elsewhere.example/v1'; document.querySelector('.act.main').click(); })()`);
    await until(async () => /API 金鑰/.test(await settings(`document.getElementById('toast').textContent`)), 'the hint about the key');
    await settings(`(() => { const [name, url, key] = document.querySelectorAll('section:first-child .field input');
      name.value = 'chosen-model'; url.value = ${JSON.stringify(env.SKYPILOT_BASE_URL)}; key.value = 'fixture-only'; document.querySelector('.act.main').click(); })()`);
    await until(async () => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).model.name === 'chosen-model', 'the saved model');
    await settings(`(() => { const t = document.querySelector('textarea'); t.value = '寄信一律用 Outlook。'; t.dispatchEvent(new Event('change')); document.querySelector('input[name=pace][value=fast]').click(); })()`);
    const saved = await until(async () => { const raw = await readFile(join(dir, 'settings.json'), 'utf8'); return raw.includes('Outlook') && raw.includes('"fast"') && raw; }, 'the saved preferences');
    assert.ok(!saved.includes('fixture-only'), 'The key must not be readable in the file.');
    await bar(`(() => { const i = document.getElementById('input'); i.value = '你好'; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
    await until(async () => (await bar(`document.getElementById('lines').innerText`)).includes('收到。'), 'an answer');
    assert.equal(requests[0].model, 'chosen-model');
    assert.match(JSON.stringify(requests[0]), /寄信一律用 Outlook/);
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
    await bar(`dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true }))`);
    await until(async () => await bar(`document.getElementById('mic').getAttribute('aria-pressed')`) === 'false', 'the microphone to close');
    const texts = requests.map(told);
    assert.match(texts[0], /still speaking/, 'Work must start before the sentence ends.');
    assert.ok(texts.some(t => /complete request:\]\n打開小畫家畫一隻貓/.test(t)), texts.join('\n---\n'));
    assert.match(await bar(`document.getElementById('lines').innerText`), /打開小畫家畫一隻貓/);
    assert.equal(await bar(`document.getElementById('mic').getAttribute('aria-pressed')`), 'false');
  }, { switches: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`] });
});
