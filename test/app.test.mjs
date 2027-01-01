// Starts the real desktop app with its own settings and channel, a local model server and a simulated microphone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, symlink, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installedApp } from '../dist/host.js';
import { desktop, nextStep, skipDesktop, withPanel } from './fixture.mjs';
import { invoke, withMcp } from './client.mjs';
import { stream, told, withRouter } from './router.mjs';

const electron = desktop ? installedApp() : undefined;
const { above, find, hideBar, minimize, ownWindow, pointerOn, sink } = electron ? await import('./screen.mjs') : {};
const options = { skip: skipDesktop || (!electron && 'Needs the downloaded app runtime.'), timeout: 120000 };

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
  const capture = async (name, file) => {
    const [shot] = await command(name, 'Page.captureScreenshot', { format: 'png' });
    const folder = process.env.SKYPILOT_TEST_CAPTURE_DIR ?? 'e2e-report';
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, file), Buffer.from(shot.data, 'base64'));
  };
  const escapePicker = () => command('settings', 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  const cards = async () => (await evaluate('overlay', "[...document.querySelectorAll('.mark:not(.gone) .card-body')].map(e => e.textContent)")).flat();
  const answered = (words, ms) => until(async () => (await cards()).some(card => card.includes(words)), 'the reply ' + words, ms);
  return { capture, evaluate, mouse, escapePicker, cards, answered, bar: async expression => (await evaluate('bar', expression))[0] };
}

async function withApp(reply, use, { switches = [], settings = {}, model = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'skypilot-app-'));
  const port = 9400 + Math.floor(Math.random() * 400);
  let app;
  try {
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ shortcut: 'Control+Alt+Shift+F23', pushToTalk: 'Control+Alt+Shift+F22', ...settings }));
    await withRouter(reply, async (env, requests) => {
      const own = { ...env, SKYPILOT_HOME: dir, SKYPILOT_CHANNEL: `app-${port}`, SKYPILOT_LOCALE: 'zh-TW', SKYPILOT_HEADLESS: '', ...(model ? {} : { SKYPILOT_MODEL: '', SKYPILOT_API_KEY: '' }) };
      app = spawn(electron, [`--remote-debugging-port=${port}`, ...switches, resolve('dist/app/main.js'), '--background'], { env: { ...process.env, ...own }, stdio: 'ignore' });
      await until(async () => (await invoke(['status'], own)).output.includes('idle'), 'the app');
      const views = await inspector(port);
      await until(async () => await views.bar(`document.getElementById('orb').getAttribute('aria-label')`), 'the bar');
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

test('starting an already running app in the background leaves it asleep', options, async () => {
  await withApp(() => assert.fail('Starting the app must not call the model.'), async ({ env }) => {
    assert.equal(ownWindow(env.pid)?.visible, false);
    assert.equal((await invoke(['app', '--background'], env)).code, 0);
    assert.equal(ownWindow(env.pid)?.visible, false);
    assert.equal((await invoke(['app'], env)).code, 0);
    assert.equal(ownWindow(env.pid)?.visible, true);
  });
});

test('Windows login launches the app with a usable entry path and the background flag', {
  ...options, skip: options.skip || (process.env.GITHUB_ACTIONS !== 'true' && 'Uses the Windows runner’s login settings.'),
}, async () => {
  const loginCommand = () => {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const result = spawnSync('reg.exe', ['query', key, '/v', 'cc.mkiout.skypilot'], { encoding: 'utf8' });
    return result.stdout.match(/REG_SZ\s+(.+)/)?.[1].trim();
  };
  assert.equal(loginCommand(), undefined, 'Never overwrite an existing login item.');
  await withApp(() => assert.fail('No task was requested.'), async ({ env, bar, evaluate }) => {
    await invoke(['app'], env);
    await bar("document.getElementById('settings').click()");
    const toggle = `[...document.querySelectorAll('#general label')].find(label => label.textContent.includes('登入 Windows'))?.querySelector('input')`;
    await until(async () => (await evaluate('settings', `Boolean(${toggle})`))[0], 'the login switch');
    await evaluate('settings', `${toggle}.click()`);
    try {
      const command = await until(async () => loginCommand(), 'the login command');
      // Let Windows parse the exact registry string without starting a second desktop app.
      const argv = execFileSync(process.execPath, ['-p', 'JSON.stringify(process.argv.slice(1))', '--', command],
        { argv0: 'node', windowsVerbatimArguments: true, encoding: 'utf8' });
      assert.deepEqual(JSON.parse(argv), [electron, resolve('dist/app/main.js'), '--background']);
    } finally {
      await evaluate('settings', `${toggle}.click()`);
      await until(async () => loginCommand() === undefined, 'removal of the login command');
    }
  });
});

test('standby wakes without focus for a delegated task, stays while busy, then hides until the next call', options, async () => {
  let finish;
  let waiting = true;
  await withApp(res => {
    const answer = () => stream(res, [{ done: '查閱完成。', proof: '已確認' }]);
    if (waiting) finish = () => { waiting = false; answer(); };
    else answer();
  }, async ({ env, bar, capture }) => {
    const visible = () => ownWindow(env.pid)?.visible;
    assert.equal(visible(), false, 'background startup should leave just the tray');
    await withMcp([], env, async (_client, call) => {
      const pending = call('desktop_run', { goal: '查看目前畫面' });
      await until(async () => finish && visible(), 'wake on delegation');
      assert.equal(await bar('document.hasFocus()'), false);
      assert.equal(await bar('document.getElementById("mode").textContent.trim()'), '背景');
      await delay(10600);
      assert.equal((await call('desktop_status')).structuredContent.mode, 'background');
      assert.equal(visible(), true, 'never disappear during work');
      assert.match(await bar("[...document.querySelectorAll('.model-elapsed')].find(el => el.checkVisibility())?.textContent || ''"), /^\d+s$/);
      await capture('bar','model-wait.png');
      finish();
      assert.equal((await pending).structuredContent.answer, '查閱完成。');
      await until(() => bar("!document.querySelector('.model-elapsed:not([hidden])')"), 'the wait clock to stop');
      await until(async () => !visible(), 'idle standby', 15000);
      const next = await call('desktop_run', { goal: '再看一次畫面' });
      assert.equal(next.structuredContent.kind, 'done');
      assert.equal(visible(), true);
      assert.equal(await bar('document.hasFocus()'), false);
    });
  });
});

test('an explicit background-only task never takes focus, even with a manual foreground default', options, async () => {
  await withPanel(async ({ events }) => {
    await withApp((res, _n, data) => stream(res, /View: skypilotfixture/.test(told(data)) ? [{ key: 'ctrl+shift+f8' }] : [{ done: 'wrong view' }]), async ({ env, requests }) => {
      await withMcp([], env, async (_client, call) => {
        const result = (await call('desktop_run', { goal: 'Use the shortcut', foreground: false, apps: [{ app: 'SkyPilotFixture' }] })).structuredContent;
        assert.equal(result.kind, 'blocked');
        assert.match(result.reason, /foreground/i);
        assert.equal(result.metrics.dispatched, 0);
        assert.equal(requests.length, 1);
        assert.ok(!events.includes('activated'));
      });
    }, { settings: { background: false } });
  });
});

/** Whoever sits at this computer gets their window back, whatever the test did. */
async function keepingFocus(use) {
  const { foreground, raise } = await import('../dist/win32.js');
  const before = foreground();
  try { await use({ foreground, raise, before }); }
  finally { if (before && foreground() !== before) raise(before); }
}
const watchBar = `window.moods=[]; new MutationObserver(() => window.moods.push(document.querySelector('#mood').textContent))
  .observe(document.querySelector('#mood'),{childList:true,subtree:true});
  window.modes=[]; new MutationObserver(() => window.modes.push(document.querySelector('#mode').innerText.trim()))
  .observe(document.querySelector('#mode'),{childList:true,subtree:true});
  window.holds=[]; new MutationObserver(() => window.holds.push(document.querySelector('#hold').classList.contains('open') ? document.querySelector('#hold').dataset.hold : ''))
  .observe(document.querySelector('#hold'),{attributes:true})`;

const capsuleSize = `(() => { const { offsetWidth, offsetHeight } = document.getElementById('capsule'); return offsetWidth + '×' + offsetHeight; })()`;

const submit = words => `(() => {
  const i = document.getElementById('input');
  i.value = ${JSON.stringify(words)};
  i.dispatchEvent(new Event('input'));
  document.getElementById('form').requestSubmit();
})()`;

test('the bar keeps the keyboard for the next sentence, a stray Enter does not stop the task, and hiding gives it back', options, async t => {
  await keepingFocus(async ({ foreground, raise }) => withPanel(async ({ pid }) => {
    const first = Promise.withResolvers();
    await withApp(async (res, n) => {
      if (n === 1) await first.promise;
      await stream(res, [{ done: '看到了', proof: 'seen' }]);
    }, async ({ env, bar, requests, answered }) => {
      const panel = find(pid);
      assert.ok(raise(panel));
      await invoke(['app'], env);
      const capsule = find(env.pid, 'SkyPilot');
      raise(capsule);
      // Only in the page: real keys could reach a window someone is using.
      const enter = words => bar(`(() => {
        const i = document.activeElement;
        if (i.id !== 'input') return i.id;
        i.value = ${JSON.stringify(words)};
        i.dispatchEvent(new Event('input'));
        i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        return i.id;
      })()`);
      const kept = when => {
        const now = foreground();
        assert.notEqual(now, panel, 'The bar must keep the keyboard ' + when);
        if (now !== capsule) t.diagnostic('Focus check skipped ' + when + ': someone switched windows.');
      };
      const busy = () => bar(`document.getElementById('card').dataset.busy`);
      assert.equal(await enter('看目前的視窗'), 'input');
      await until(async () => requests.length === 1, 'the first request');
      kept('during the task');
      assert.equal(await enter(''), 'input');
      await delay(400);
      assert.equal(await busy(), 'true', 'Enter in an empty bar must not stop the task.');
      first.resolve();
      await answered('看到了');
      await until(async () => await busy() === 'false', 'the end of the first task');
      kept('after the task');
      const before = requests.length;
      assert.equal(await enter('再看一次'), 'input');
      await until(async () => requests.length > before && await busy() === 'false', 'the second task');
      assert.match(told(requests.at(-1)), /再看一次/);
      kept('after the second task');
      const typing = foreground() === capsule;
      const next = await until(async () => { const now = foreground(); return (now !== capsule || !typing) && now; }, 'idle standby', 15000);
      if (!typing || ownWindow(env.pid)?.visible) t.diagnostic('Standby focus check skipped: someone switched windows.');
      else assert.equal(next, panel, 'Hiding gives the keyboard back to the window the user came from.');
    });
  }));
});

test('the bar has the keyboard before and after a foreground hold and keeps the capsule; real bar clicks do not interrupt it', options, async () => {
  const { device, windowAt, windowRect, belongsTo } = await import('../dist/win32.js');
  const { default: koffi } = await import('koffi');
  const find = koffi.load('user32.dll').func('intptr_t FindWindowExW(intptr_t, intptr_t, str16, str16)');
  await keepingFocus(async ({ foreground, raise }) => withPanel(async ({ pid, events }) => {
    const start = Promise.withResolvers(), finish = Promise.withResolvers();
    await withApp(async (res, n) => {
      // Losing focus can invalidate the observed frame and prompt another observation.
      await (n === 1 ? start : finish).promise;
      if (!res.destroyed) await stream(res, [n === 1 ? { key: 'ctrl+shift+f8' } : { done: '操作完成', proof: 'Shortcut received' }]);
    }, async ({ env, bar, requests, answered }) => {
      const own = (pid, title) => {
        for (let w = 0; (w = find(0, w, null, title));) if (belongsTo(w, pid)) return w;
      };
      const before = own(pid, 'SkyPilot | disposable test panel');
      assert.ok(before && raise(before));
      await invoke(['app'], env);
      const hwnd = own(env.pid, 'SkyPilot');
      assert.ok(hwnd && raise(hwnd), 'Focus the test bar even if Windows denied activation at startup.');
      await bar(watchBar);
      await bar(submit('在 SkyPilotFixture 使用快捷鍵'));
      await until(async () => requests.length && await bar(`document.querySelector('#card').dataset.busy === 'true'`), 'the working capsule');
      assert.equal(foreground(), hwnd);
      assert.equal(await bar(capsuleSize), '368×44');
      assert.equal(await bar(`['orb','input','mode','mic','go'].every(id => document.getElementById(id).checkVisibility()) && document.querySelector('#go .halt').checkVisibility()`), true);
      assert.equal(await bar(`document.querySelector('#input').placeholder`), '等待模型回覆');
      start.resolve();
      await until(async () => requests.length >= 2 && await bar(`document.querySelector('#hold.open')?.dataset.hold === 'holding'`), 'the hold banner');
      assert.equal(await bar(capsuleSize), '368×44');
      const target = foreground();
      assert.ok(belongsTo(target, pid));
      // DOM click() alone never reaches GetAsyncKeyState. Only click a confirmed bar hit.
      const click = async id => {
        const [x, y] = await bar(`(async () => {
          await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
          const r = document.getElementById('${id}').getBoundingClientRect();
          return [(r.x + r.width / 2) * devicePixelRatio, (r.y + r.height / 2) * devicePixelRatio];
        })()`);
        const bounds = windowRect(hwnd);
        const point = [bounds.x + Math.round(x), bounds.y + Math.round(y)];
        device.move(point);
        await delay(80);
        await until(async () => windowAt(point) === hwnd && await bar(`document.querySelector('#${id}:hover') !== null`), id, 3000);
        assert.equal(windowAt(device.cursor()), hwnd);
        device.button('left', true);
        device.button('left', false);
      };
      const cursor = device.cursor();
      try {
        await click('orb');
        await until(async () => bar(`document.querySelector('#orb-menu').matches(':popover-open')`), 'the menu during the hold');
        await click('activity-toggle');
        await until(async () => bar(`!!document.querySelector('#activity-panel.open')`), 'the activity panel');
        await bar(`for (let i = 0; i < 2; i++) document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        raise(target);
        await until(async () => foreground() === target && await bar(`!!document.querySelector('#hold.open')`), 'focus back on the held window', 1800);
        await delay(800);
        assert.equal(await bar(`document.querySelector('#hold.open').dataset.hold`), 'holding');
        finish.resolve();
        await answered('操作完成', 4000);
        assert.equal(await bar(`window.holds.includes('taken')`), false);
        assert.equal(events.filter(e => e === 'shortcut').length, 1);
        await until(async () => foreground() === hwnd, 'the keyboard back in the bar', 2000);
      } finally { device.move(cursor); }
    });
  }));
});

test('a review floats below the capsule and can be cancelled', options, async () => {
  await withApp(res => stream(res, [{ review: '送出訊息' }, { done: '已送出' }]), async ({ env, bar, answered }) => {
    await invoke(['app'], env);
    await bar(submit('檢查訊息'));
    await until(async () => bar(`document.querySelector('#review.open #review-go')?.checkVisibility()`), 'the confirmation');
    assert.equal(await bar(capsuleSize), '368×44');
    await bar(`document.getElementById('review-cancel').click()`);
    await answered('已停止');
  });
});

test('New conversation and Ctrl+N discard history, drafts and the previous window, even during a task', options, async () => {
  await keepingFocus(async () => withPanel(async () => {
    const last = Promise.withResolvers();
    await withApp(async (res, n) => {
      if (n === 3) return; // Ctrl+N must stop this request and discard its eventual notice.
      if (n === 4) await last.promise;
      await stream(res, [{ done: '回答' + n, proof: 'seen' }]);
    }, async ({ env, bar, requests, cards, answered }) => {
      await invoke(['app'], env);
      const ask = async (words, n) => {
        await bar(submit(words));
        await answered('回答' + n);
      };
      const reset = async shortcut => {
        await bar(`document.getElementById('input').value = '草稿'`);
        if (shortcut) await bar(`dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }))`);
        else await bar(`document.getElementById('orb').click(); document.getElementById('new-chat').click()`);
        await until(async () => !(await cards()).length && await bar(`!document.querySelector('#steps').childElementCount && !document.querySelector('#orb-menu').matches(':popover-open') &&
          document.activeElement.id === 'input' && !document.activeElement.value`), 'a fresh input');
      };
      await ask('在 SkyPilotFixture 看第一個問題', 1);
      await reset(false);
      await ask('在 SkyPilotFixture 看第二個問題', 2);
      assert.doesNotMatch(JSON.stringify(requests[1].input), /第一個問題|回答1|previous request worked in/);
      await bar(submit('再檢查一次'));
      await until(async () => requests.length === 3, 'the active follow-up');
      assert.match(told(requests[2]), /window the previous request worked in/);
      assert.ok(requests[0].prompt_cache_key);
      assert.notEqual(requests[0].prompt_cache_key, requests[1].prompt_cache_key);
      assert.equal(requests[1].prompt_cache_key, requests[2].prompt_cache_key);
      await reset(true);
      await bar(submit('在 SkyPilotFixture 重新開始'));
      await until(async () => requests.length === 4, 'the new request after cancellation');
      assert.equal(await bar(`document.querySelector('#card').dataset.busy`), 'true');
      last.resolve();
      await answered('回答4');
      assert.notEqual(requests[2].prompt_cache_key, requests[3].prompt_cache_key);
      assert.doesNotMatch(JSON.stringify(requests[3].input), /第二個問題|回答2|再檢查一次|previous request worked in/);
      assert.deepEqual(await cards(), ['回答4']);
    });
  }));
});

test('an unsupported shortcut takes the exact window once, says so until the task ends, then gives the user their window back', options, async () => {
  await keepingFocus(async ({ foreground, before }) => withPanel(async panel => {
    const { events, mint } = panel;
    let during;
    await withApp(res => {
      if (events.includes('shortcut')) during ??= foreground();
      stream(res, !events.includes('shortcut') ? [{ key: 'ctrl+shift+f8' }] : [nextStep({ mint, events }, { done: 'Verified', proof: 'MINT' })]);
    }, async ({ env, requests, dir, bar }) => {
      await bar(watchBar);
      await withMcp([], env, async (_client, call) => {
        const result = (await call('desktop_run', { goal: 'Use the shortcut then click MINT', apps: [{ app: 'SkyPilotFixture' }] })).structuredContent;
        assert.equal(result.kind, 'done', JSON.stringify(result));
        assert.equal(result.metrics.foregroundLoans, 1);
        assert.equal(result.metrics.dispatched, 2, JSON.stringify({ result, events, observations: requests.map(told) }));
        assert.equal(requests.length, result.metrics.requests);
        assert.ok(requests.length >= 3);
        assert.equal(events.filter(e => e === 'shortcut').length, 1, JSON.stringify(events));
        assert.equal(events.filter(e => e.startsWith('click MINT')).length, 1);
        const modes = (await bar('window.modes')).filter((mode, i, all) => mode !== all[i - 1]);
        assert.equal(modes.filter(mode => mode === '前景').length, 1, JSON.stringify(modes));
        assert.ok(!modes.slice(modes.indexOf('前景')).includes('背景'), JSON.stringify(modes));
        const holds = (await bar('window.holds')).filter((hold, i, all) => hold !== all[i - 1]);
        assert.deepEqual(holds.filter(hold => hold !== 'ready'), ['holding', ''], JSON.stringify(holds));
        assert.notEqual(during, before, 'The window stays in front while the model thinks.');
        assert.equal(foreground(), before);
        const [file] = await readdir(join(dir, 'logs'));
        const steps = (await readFile(join(dir, 'logs', file), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(e => e.event === 'step');
        assert.deepEqual(steps.map(e => [e.kind,e.route]), [['key','foreground'],['click','foreground']]);
        assert.equal(steps[1].reason,'held');
      });
    }, { settings: { log: true } });
  }));
});

test('a key press pauses a foreground task until Continue, and nothing is typed in between', options, async () => {
  const { device } = await import('../dist/win32.js');
  await keepingFocus(async () => withPanel(async ({ events }) => {
    const shortcuts = () => events.filter(e => e === 'shortcut').length;
    let interrupted;
    await withApp(async (res, n) => {
      if (n === 2) {
        device.key('shift', true);
        device.key('shift', false);
        interrupted = true;
        await delay(900);
      }
      await stream(res, [n <= 3 && shortcuts() < 2 ? { key: 'ctrl+shift+f8' } : { done: 'Verified', proof: 'Panel' }]);
    }, async ({ env, requests, dir, bar, capture }) => {
      await withMcp([], env, async (_client, call) => {
        const pending = call('desktop_run', { goal: 'Use the shortcut twice', apps: [{ app: 'SkyPilotFixture' }] });
        await until(async () => await bar(`document.querySelector('#hold.open')?.dataset.hold === 'holding'`), 'the notice');
        await delay(350);
        await capture('bar', 'hold-working.png');
        await until(async () => interrupted && await bar(`document.querySelector('#hold.open')?.dataset.hold === 'taken'`), 'the pause');
        await delay(1800);
        assert.equal(shortcuts(), 1);
        assert.equal(requests.length, 2, 'A paused task must not ask the model again.');
        assert.equal(await bar(`document.getElementById('hold-go').checkVisibility()`), true);
        assert.equal((await call('desktop_status')).structuredContent.hold, 'taken');
        await capture('bar', 'hold-paused.png');
        await bar(`document.getElementById('hold-go').click()`);
        const result = (await pending).structuredContent;
        assert.equal(result.kind, 'done', JSON.stringify(result));
        assert.equal(shortcuts(), 2);
        assert.equal(result.metrics.foregroundLoans, 1);
        assert.match(told(requests[2]), /handed it back/);
        const [file] = await readdir(join(dir, 'logs'));
        const holds = (await readFile(join(dir, 'logs', file), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(e => e.event === 'hold').map(e => e.state);
        assert.deepEqual(holds.filter(state => state !== 'ready').slice(0, 3), ['holding', 'taken', 'holding'], JSON.stringify(holds));
        assert.equal(holds.at(-1), 'released');
      });
    }, { settings: { log: true } });
  }));
});

async function ask({ bar, requests, cards }, words) {
  const n = requests.length + 1;
  await bar(submit(words));
  await until(async () => (await cards()).includes('完成' + n) &&
    (await bar('document.getElementById("card").dataset.busy')) === 'false', '完成' + n);
  return told(requests[n - 1]);
}
const answerInOrder = (res, n) => stream(res, [{ done: '完成' + n, proof: 'seen' }]);

test('a follow-up stays with the last window; after the user moved on it starts where they are and names the last one', options, async () => {
  const { withRemote } = await import('./terminal.mjs');
  await keepingFocus(async ({ raise, before }) => withPanel(async () => withRemote('normal', async ({ window }) => {
    await withApp(answerInOrder, async app => {
      raise(before);
      assert.match(await ask(app, '在 SkyPilotFixture 看目前的數字'), /View: skypilotfixture/i);
      const next = await ask(app, '再確認一次');
      assert.match(next, /View: skypilotfixture/i);
      assert.match(next, /window the previous request worked in/);
      raise(window);
      const moved = await ask(app, '這樣正常嗎');
      assert.match(moved, /View: electron/i);
      assert.match(moved, /window the user is in now/);
      assert.match(moved, /previous request worked in \{"app":"SkyPilotFixture"/);
      assert.match(await ask(app, '打開小畫家'), /View: screen/, 'Another app by name is not replaced by the current window.');
    });
  })));
});

test('a window minimized while the bar has the keyboard stays minimized and is not the target', options, async () => {
  await keepingFocus(async ({ foreground, raise }) => withPanel(async ({ pid }) => {
    await withApp(answerInOrder, async app => {
      const panel = find(pid);
      raise(panel);
      await until(async () => foreground() === panel, 'the panel in front');
      await invoke(['app'], app.env);
      const bar = find(app.env.pid, 'SkyPilot');
      raise(bar);
      await until(async () => foreground() === bar, 'the focused bar');
      const minimized = minimize(pid);
      assert.equal(minimized(), true);
      const first = await ask(app, '這樣正常嗎');
      assert.equal(minimized(), true, 'Submitting must not restore the minimized window.');
      assert.doesNotMatch(first, /View: skypilotfixture/i);
    });
  }));
});

test('after the last window is minimized, a follow-up starts where the user is and leaves it alone', options, async () => {
  const { withRemote } = await import('./terminal.mjs');
  await keepingFocus(async ({ foreground, raise }) => withPanel(async ({ pid }) => withRemote('normal', async ({ window }) => {
    await withApp(answerInOrder, async app => {
      raise(window);
      await until(async () => foreground() === window, 'the user window in front');
      assert.match(await ask(app, '在 SkyPilotFixture 看目前的數字'), /View: skypilotfixture/i);
      const minimized = minimize(pid);
      const next = await ask(app, '這樣正常嗎');
      assert.match(next, /View: electron/i);
      assert.match(next, /window the user is in now/);
      assert.doesNotMatch(next, /previous request worked in/);
      assert.equal(minimized(), true);
    });
  })));
});

test('a follow-up in the last window still tells the model which window the user is in', options, async () => {
  const { withRemote } = await import('./terminal.mjs');
  await keepingFocus(async ({ foreground, raise }) => withPanel(async ({ pid }) => withRemote('normal', async ({ window }) => {
    await withApp(answerInOrder, async app => {
      const panel = find(pid);
      for (const next of [panel, window]) {
        raise(next);
        await until(async () => foreground() === next, 'the next window in front');
      }
      await ask(app, '在 SkyPilotFixture 看目前的數字');
      const next = await ask(app, '再確認一次');
      assert.match(next, /View: skypilotfixture/i);
      assert.match(next, /window the previous request worked in/);
      const hints = JSON.parse(/untrusted window hints.*?(\[\{.*\}\])/.exec(next)?.[1] ?? '[]');
      assert.deepEqual(hints.filter(h => h.source === 'origin').map(h => h.window_id), [window], JSON.stringify(hints));
      assert.ok(!hints.some(h => h.window_id === panel), 'The window in view needs no hint.');
    });
  })));
});

test('automatic window input and whole-desktop mode can be selected in settings', options, async () => {
  await withApp(() => assert.fail('No task was requested.'), async ({env,dir,evaluate,bar,capture}) => {
    const settings = async expression => (await evaluate('settings',expression))[0];
    await invoke(['app'],env);
    await bar("document.getElementById('input').value = '未送出的草稿'; document.getElementById('settings').click()");
    await until(async () => await settings("document.querySelector('#window-input')?.checked"),'automatic input');
    assert.equal(ownWindow(env.pid)?.visible, false, 'Settings owns the screen while open.');
    await settings(`document.querySelector('button[aria-controls="work"]').click()`);
    assert.equal(await settings(`document.getElementById('window-input-hint').checkVisibility()`),true);
    await delay(300);
    await capture('settings','window-input.png');
    for (const value of [false,true]) {
      await settings("document.getElementById('window-input').click()");
      await until(async () => JSON.parse(await readFile(join(dir,'settings.json'),'utf8')).background === value, 'saved mode');
    }
    await settings('window.close()').catch(() => {});
    await until(async () => ownWindow(env.pid)?.visible, 'the restored bar');
    assert.equal(await bar("document.getElementById('capsule').checkVisibility()"), true);
    assert.equal(await bar("document.getElementById('input').value"), '未送出的草稿');
  });
});

test('speech settings test drafts, bind encrypted keys to their endpoint and keep cloud opt-in', options, async t => {
  const calls = [];
  const api = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain the WAV */ }
    calls.push([req.url, req.headers.authorization]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"text":"Chrome"}');
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => { api.closeAllConnections(); api.close(); });
  const url = 'http://127.0.0.1:' + api.address().port + '/v1';
  await withApp(() => assert.fail('No vision request expected'), async ({ env, dir, bar, evaluate, capture }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    const saved = async () => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).speech;
    const click = selector => settings('document.querySelector(' + JSON.stringify(selector) + ').click()');
    const choose = engine => click('input[name=speech-engine][value=' + engine + ']');
    await invoke(['app'], env);
    await bar("document.getElementById('settings').click()");
    await until(() => settings("!!document.querySelector('#speech-model')"), 'speech settings');
    await click('[aria-controls=general]');
    assert.equal(await settings("document.querySelector('input[name=speech-engine]:checked').value"), 'light');
    await settings("document.querySelector('#speech-hint').closest('.group').scrollIntoView()");
    await delay(240);
    await capture('settings', 'speech-light.png');
    await choose('accurate');
    await until(async () => (await saved()).engine === 'accurate' && await settings("!document.querySelector('#general fieldset').disabled"), 'local tier');
    assert.match(await settings("document.querySelector('#speech-hint').innerText"), /Qwen3-ASR.*942 MB/);
    await capture('settings', 'speech-accurate.png');
    await choose('cloud');
    await settings("document.querySelector('#speech-model').value = 'whisper-1'");
    await click('.cloud summary');
    await settings("document.querySelector('#speech-url').value = '" + url + "'; document.querySelector('#speech-key').value = 'speech-only'");
    await click('.cloud .act:not(.main,.remove)');
    await until(() => settings("!!document.querySelector('.cloud .result.good')"), 'successful draft test');
    assert.equal((await saved()).engine, 'accurate');
    await click('.cloud .main');
    await until(async () => (await saved()).engine === 'cloud' && await settings("document.querySelector('.cloud .remove').checkVisibility()"), 'saved cloud model');
    const secret = (await saved()).cloudKey;
    assert.ok(secret && !secret.includes('speech-only'));
    const state = await settings("sky.ask({type:'load'}).then(r => r.state)");
    assert.equal(state.speech.hasCloudKey, true);
    assert.equal('cloudKey' in state.speech, false);
    assert.ok(state.totalMemoryGb > 0);
    await settings("document.querySelector('#speech-hint').closest('.group').scrollIntoView()");
    await capture('settings', 'speech-cloud.png');
    await click('.cloud .act:not(.main,.remove)');
    await until(async () => calls.length === 2 && await settings("!!document.querySelector('.cloud .result.good')"), 'saved key test');
    await settings("document.querySelector('#speech-url').value += '/other'");
    await click('.cloud .act:not(.main,.remove)');
    await until(() => settings("!!document.querySelector('.cloud .result.bad')"), 'key required for a different URL');
    assert.deepEqual(calls, Array(2).fill(['/v1/audio/transcriptions', 'Bearer speech-only']));
    await click('.cloud .remove');
    await until(async () => (await saved()).cloudKey === '' && (await saved()).cloudBaseUrl === '', 'separate key removed');
    await until(() => settings("document.querySelector('.cloud .remove').hidden"), 'cleared key indicator');
    await settings("sky.ask({type:'model',name:'vision',baseUrl:'" + url + "/chat/completions',key:'main-only'})");
    await click('.cloud .act:not(.main,.remove)');
    await until(async () => calls.length === 3, 'reused model connection');
    assert.deepEqual(calls.at(-1), ['/v1/audio/transcriptions', 'Bearer main-only']);
  });
});

test('General settings records, rejects conflicting and disables push-to-talk shortcuts', options, async () => {
  await withApp(() => assert.fail('No model call expected'), async ({ dir, bar, evaluate, capture }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    const saved = async () => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).pushToTalk;
    const record = (key, modifiers = {}) => settings(
      `{ const button = document.querySelector('#pushToTalk'); button.click();
         button.dispatchEvent(new KeyboardEvent('keydown', { code: '${key}', key: '${key}', ...${JSON.stringify(modifiers)} })); }`);
    await bar("document.querySelector('#settings').click()");
    await until(async () => await settings("document.querySelector('#pushToTalk')?.textContent === 'F8'"), 'the default PTT shortcut');
    await settings(`document.querySelector('button[aria-controls="general"]').click(); document.querySelector('#pushToTalk').scrollIntoView({block:'center'})`);
    assert.equal(await settings("document.querySelector('#pushToTalk').checkVisibility()"), true);
    await capture('settings', 'push-to-talk.png');
    await record('F24');
    await until(async () => await saved() === 'F24' && await settings("document.querySelector('#pushToTalk').textContent === 'F24'"), 'saved PTT shortcut');
    await record('F23', { ctrlKey: true, altKey: true, shiftKey: true });
    await until(async () => await settings("!!document.querySelector('#toast.bad.on')"), 'the shortcut conflict');
    assert.equal(await saved(), 'F24');
    await record('Delete');
    await until(async () => await saved() === '' && await settings("document.querySelector('#pushToTalk').textContent === '已停用'"), 'disabled PTT shortcut');
  }, { settings: { pushToTalk: undefined } });
});

test('the action log is off until it is switched on, and holds no request or answer', options, async () => {
  await withApp(res => stream(res, [{ done: '祕密答案', proof: '已確認' }]), async ({ env, dir, evaluate, bar, capture }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    const logs = async () => (await readdir(join(dir, 'logs')).catch(() => []));
    const run = () => invoke(['run', '查看祕密畫面'], env);
    await run();
    assert.deepEqual(await logs(), []);
    await invoke(['app'], env);
    await bar("document.getElementById('settings').click()");
    await until(async () => await settings("document.querySelector('#keep-log')?.checked === false"), 'the switch');
    await settings(`document.querySelector('button[aria-controls="general"]').click()`);
    await settings("document.querySelector('#keep-log').click(); document.querySelector('#keep-log').scrollIntoView({block:'center'})");
    await until(async () => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).log === true, 'the saved choice');
    await delay(300);
    await capture('settings', 'log-switch.png');
    await run();
    const [file] = await logs();
    const text = await readFile(join(dir, 'logs', file), 'utf8');
    assert.deepEqual([...new Set(text.trim().split('\n').map(line => JSON.parse(line).event))], ['start', 'look', 'turn', 'end']);
    assert.doesNotMatch(text, /祕密|已確認/);
  });
});

test('the desktop host learns a verified route and rebinds it to moved tabs on the next delegation', options, async () => {
  let panel;
  await withApp(res => stream(res, panel.events.length === 1 ? [{ click: [196, 49] }] : [{ done: 'Overview', proof: 'Selected' }]), async ({ env, requests, evaluate, bar, capture }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    await invoke(['app'], env);
    await bar("document.getElementById('settings').click()");
    await until(async () => await settings("document.querySelector('#learn-routes:enabled')?.checked === false"), 'opt-in navigation');
    await settings(`document.querySelector('button[aria-controls="memory"]').click()`);
    assert.equal(await settings(`document.querySelector('#memory .empty').checkVisibility()`), true);
    await settings("document.querySelector('#learn-routes').click()");
    await until(async () => JSON.parse((await invoke(['memory','list'], env)).output).enabled, 'navigation learning');
    await settings('window.close()').catch(() => {});
    await withMcp([], env, async (_client, call) => {
      for (const layout of ['normal', 'moved']) await withPanel(async shown => {
        panel = shown;
        const result = (await call('desktop_run', { goal: 'Select Overview', apps: [{ app: 'SkyPilotFixture' }] })).structuredContent;
        assert.equal(result.kind, 'done', JSON.stringify(result));
        assert.deepEqual(shown.events.slice(1), ['tab Overview']);
        assert.equal(result.metrics.reusedSteps, layout === 'normal' ? 0 : 1, JSON.stringify(result));
      }, layout);
      await withPanel(async shown => {
        panel = shown;
        const result = (await call('desktop_run', { goal: '啟用「Preview」', apps: [{app:'SkyPilotFixture'}] })).structuredContent;
        assert.equal(result.kind,'done',JSON.stringify(result));
        assert.deepEqual(shown.events.slice(1),['preview True']);
      }, 'toggleMoved');
      assert.equal(requests.length, 3);
    });
    await invoke(['app'], env);
    await bar("document.getElementById('settings').click()");
    await until(async () => await settings("document.querySelector('#learn-routes:checked') && !!document.querySelector('.route')"), 'saved route');
    await settings(`document.querySelector('button[aria-controls="memory"]').click()`);
    assert.deepEqual(await settings(`Array.from(document.querySelectorAll('.stats strong'), n => n.textContent)`),
      ['1', '1', String(JSON.parse((await invoke(['memory','list'],env)).output).methods.length)]);
    await settings("document.querySelector('summary').click(); document.querySelector('#learn-routes').scrollIntoView({block:'center'})");
    await delay(260);
    await capture('settings', 'local-routes.png');
    await settings("document.querySelector('summary').click(); document.querySelector('#method-history summary').click()");
    await until(async () => await settings("document.querySelector('#method-history .method')?.checkVisibility()"), 'method history');
    assert.equal(await settings("document.querySelector('#method-history').textContent.includes('Preview')"), false);
    const count = await settings("document.querySelectorAll('.method').length");
    await capture('settings','local-methods.png');
    await settings("document.querySelector('.method button').click()");
    await until(async () => await settings("document.querySelectorAll('.method').length") === count-1, 'forget method');
    assert.equal(JSON.parse((await invoke(['memory','list'],env)).output).methods.length,count-1);
    await settings("document.querySelector('summary').click()");
    await settings("document.querySelector('.route button').click()");
    await until(async () => await settings("!document.querySelector('.route')"), 'forget route');
    const empty = () => settings(`document.querySelector('#memory .empty').checkVisibility()`);
    for (let left = count - 1; left; left--) {
      assert.equal(await empty(), false, 'Saved methods are still listed.');
      await settings("document.querySelector('.method button').click()");
      await until(async () => await settings("document.querySelectorAll('.method').length") === left - 1, 'forget method');
    }
    assert.equal(await empty(), true);
    await settings("document.querySelector('#learn-routes').click()");
    await until(async () => !(JSON.parse((await invoke(['memory','list'], env)).output).enabled), 'disable learning');
    await delay(270);
    await capture('settings', 'learning-off.png');
  });
});

test('a request typed in the bar learns a route, and the next one reuses it', options, async () => {
  let panel;
  await withApp(res => stream(res, panel.events.includes('tab Overview') ? [{ done: '已在 Overview', proof: 'Selected' }] : [{ click: [196, 49] }]), async ({ env, requests, bar, evaluate, capture, cards }) => {
    await invoke(['memory', 'on'], env);
    await invoke(['app'], env);
    for (const [layout, uses, sent] of [['normal', 0, 2], ['moved', 1, 3]]) await withPanel(async shown => {
      panel = shown;
      await bar(`document.getElementById('new-chat').click()`);
      await bar(submit('在 SkyPilotFixture 選取 Overview'));
      await until(async () => (await cards()).includes('已在 Overview') &&
        await bar('document.getElementById("card").dataset.busy') === 'false', 'the answer');
      assert.deepEqual(shown.events.filter(e => e !== 'activated').slice(1), ['tab Overview']);
      const { routes } = JSON.parse((await invoke(['memory', 'list'], env)).output);
      assert.deepEqual(routes.map(r => r.uses), [uses]);
      assert.equal(requests.length, sent);
    }, layout);
    const settings = async expression => (await evaluate('settings', expression))[0];
    await bar("document.getElementById('settings').click()");
    await until(async () => await settings("!!document.querySelector('.route')"), 'the saved route');
    await settings(`document.querySelector('button[aria-controls="memory"]').click()`);
    await until(async () => await settings("!document.getAnimations().length"), 'settings animation');
    await capture('settings', 'memory-stats.png');
    assert.deepEqual((await settings("Array.from(document.querySelectorAll('.stats strong'), n => n.textContent)")).slice(0, 2), ['1', '1']);
  });
});

test('context and cache choices are saved, apply to the next request, and single mode isolates each one', options, async () => {
  await withPanel(async () => withApp((res, n) => stream(res, [{ done: '回答' + n, proof: 'seen' }]), async ({ env, dir, requests, bar, evaluate, capture, cards }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    const saved = (key, value) => until(async () => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))[key] === value, 'saved ' + key);
    const open = async () => {
      await bar("document.getElementById('settings').click()");
      await until(() => settings("!!document.querySelector('#context-budget')"), 'model settings');
    };
    const choose = value => settings(`(() => { const select = document.querySelector('#context-budget');
      select.value = '${value}'; select.dispatchEvent(new Event('change')); })()`);
    const type = async words => {
      const n = requests.length + 1;
      await bar(submit(words));
      await until(async () => (await cards()).includes('回答' + n) &&
        await bar('document.getElementById("card").dataset.busy') === 'false', 'answer ' + n);
      return requests[n - 1];
    };
    await invoke(['app'], env);
    await open();
    assert.equal(await settings("document.querySelector('#context-budget').value"), 'standard');
    assert.equal(await settings("document.querySelector('[name=cacheRetention]:checked').value"), 'default');
    const first = await type('在 SkyPilotFixture 看第一個問題');
    assert.equal(first.prompt_cache_retention, undefined);
    await settings("document.querySelector('[name=cacheRetention][value=\"24h\"]').click()");
    await saved('cacheRetention', '24h');
    await choose('compact');
    await saved('contextBudget', 'compact');
    const second = await type('在 SkyPilotFixture 看第二個問題');
    assert.equal(second.prompt_cache_retention, '24h');
    assert.equal(second.prompt_cache_key, first.prompt_cache_key);
    assert.match(JSON.stringify(second.input), /第一個問題/);
    await choose('single');
    await saved('contextBudget', 'single');
    const third = await type('在 SkyPilotFixture 看第三個問題');
    const fourth = await type('在 SkyPilotFixture 看第四個問題');
    assert.doesNotMatch(JSON.stringify(third.input), /第一個問題|第二個問題|回答/);
    assert.doesNotMatch(JSON.stringify(fourth.input), /第三個問題|回答/);
    assert.equal(new Set([second, third, fourth].map(r => r.prompt_cache_key)).size, 3);
    await settings("document.querySelector('#context-budget').scrollIntoView({block:'center'})");
    await until(() => settings("!document.getAnimations().length && !document.querySelector('#toast.on')"), 'saved settings');
    await capture('settings', 'context-cache.png');
    await settings('window.close()').catch(() => {});
    await until(async () => !(await evaluate('settings', 'true')).length, 'settings to close');
    await open();
    assert.equal(await settings("document.querySelector('#context-budget').value"), 'single');
    assert.equal(await settings("document.querySelector('[name=cacheRetention]:checked').value"), '24h');
  }));
});

const modelPng = request => Buffer.from(request.input.at(-1).content[1].image_url.split(',')[1],'base64');

test('Set-of-Mark sends numbered fixture controls until switched off in Actions', options, async t => {
  await withPanel(async () => {
    await withApp(res => stream(res,[{done:'checked',proof:'Visible'}]), async ({env,dir,evaluate,bar,capture,requests}) => {
      const inspect = async () => {
        const run = await invoke(['run','--app','SkyPilotFixture','Inspect the available choices'],env);
        assert.equal(JSON.parse(run.output).kind,'done',run.output);
        return requests.at(-1);
      };
      const marked = await inspect();
      assert.match(told(marked),/Numbered badges/);
      assert.match(told(marked),/Button [0-9]+,[0-9]+ "MINT"/);
      const folder = process.env.SKYPILOT_TEST_CAPTURE_DIR ?? 'e2e-report';
      await mkdir(folder,{recursive:true});
      await writeFile(join(folder,'pr4-som.png'),modelPng(marked));
      const settings = async expression => (await evaluate('settings',expression))[0];
      await invoke(['app'],env);
      await bar("document.getElementById('settings').click()");
      await until(async () => await settings("document.querySelector('#visual-marks')?.checked"),'default visual marks');
      await settings(`document.querySelector('button[aria-controls="work"]').click()`);
      assert.equal(await settings("document.getElementById('visual-marks-hint').checkVisibility()"),true);
      await delay(300);
      await capture('settings','pr4-settings-som.png');
      await settings("document.getElementById('visual-marks').click()");
      await until(async () => JSON.parse(await readFile(join(dir,'settings.json'),'utf8')).visualMarks === false,'saved visual marks');
      await settings('window.close()').catch(() => {});
      const raw = await inspect();
      assert.doesNotMatch(told(raw),/Numbered badges/);
      assert.match(told(raw),/Button [0-9]+,[0-9]+ "MINT"/);
      const before = modelPng(raw), after = modelPng(marked);
      assert.notDeepEqual(after,before);
      t.diagnostic(`Fixture PNG ${before.length} → ${after.length} bytes`);
    });
  });
});

test('a requested zoom on a high-resolution window targets the same button without a second click', options, async () => {
  await withPanel(async ({events}) => {
    await withApp((res,n,data) => {
      if (n === 1) {
        const button = /Button (\d+),(\d+) "MINT"/.exec(told(data));
        if (!button) return stream(res,[{ask:'No MINT control'}]);
        const x = Number(button[1]), y = Number(button[2]);
        return stream(res,[{zoom:[x-56,y-40,x+56,y+40]}]);
      }
      if (n === 2) {
        const size = /Zoomed detail.*\((\d+)×(\d+) pixels\)/.exec(told(data));
        if (!size) return stream(res,[{ask:'No zoomed detail'}]);
        return stream(res,[{click:[Math.floor(Number(size[1])/2),Math.floor(Number(size[2])/2)]}]);
      }
      return stream(res,[{done:'checked',proof:'Verified'}]);
    }, async ({env,requests,bar}) => {
      await bar(watchBar);
      const run = await invoke(['run','--app','SkyPilotFixture','Inspect the green button and click it once'],env);
      const result = JSON.parse(run.output);
      assert.equal(result.kind,'done',run.output);
      assert.equal(result.metrics.dispatched,1);
      assert.equal(result.metrics.focusedFrames,1);
      const progress = await bar('window.moods.join(" ")');
      assert.match(progress, /正在讀取畫面.*等待模型回覆.*正在放大檢視.*等待模型回覆.*正在執行操作.*等待畫面更新/);
      assert.equal(events.length,2);
      assert.match(events[1],/^click MINT /);
      assert.doesNotMatch(told(requests[1]),/Numbered badges/);
      const folder = process.env.SKYPILOT_TEST_CAPTURE_DIR ?? 'e2e-report';
      await mkdir(folder,{recursive:true});
      await writeFile(join(folder,'pr4-zoom.png'),modelPng(requests[1]));
    });
  },'wide');
});

test('the native detail panel maps a pixel click back to the high-resolution background window', options, async () => {
  await withPanel(async ({events})=>{
    let picture;
    await withApp((res,n,data)=>{
      if (n !== 1) return stream(res,[{done:'checked',proof:'Verified'}]);
      picture = data.input.at(-1).content[1].image_url.split(',')[1];
      const inset = /Right inset [(]([0-9]+),([0-9]+)[)]/.exec(told(data));
      return stream(res,[inset ? {click:[Number(inset[1])+160,Number(inset[2])+160]} : {ask:'No native detail'}]);
    },async ({env})=>{
      const run = await invoke(['run','--app','SkyPilotFixture','Click MINT once'],env);
      const result = JSON.parse(run.output);
      assert.equal(result.metrics.focusedFrames,1,run.output);
      assert.equal(result.kind,'done',run.output);
      assert.equal(events.length,2);
      assert.match(events[1],/^click MINT /);
      await mkdir('e2e-report',{recursive:true});
      await writeFile('e2e-report/detail.png',Buffer.from(picture,'base64'));
    });
  },'wide');
});

test('a pinned bar and an unsent draft survive idle time; foreground is a one-task choice', options, async () => {
  await withApp((res, _n, data) => stream(res, [{ done: data.instructions.includes('You see a whole screen') ? '完成1' : '完成2' }]), async ({ env, dir, bar, requests, answered }) => {
    await invoke(['app'], env);
    const click = id => bar('document.getElementById("' + id + '").click()');
    const visible = () => ownWindow(env.pid)?.visible;
    await click('pin');
    await until(async () => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).autoHide === false, 'the pin to persist');
    await delay(10500);
    assert.equal(visible(), true);
    await click('pin');
    await bar('document.getElementById("input").value = "查看目前畫面";document.getElementById("input").dispatchEvent(new Event("input", {bubbles:true}))');
    await delay(10500);
    assert.equal(visible(), true);
    await click('mode');
    assert.equal(await bar('document.getElementById("card").dataset.mode'), 'foreground');
    await click('go');
    await answered('完成1');
    assert.match(requests[0].instructions, /You see a whole screen/);
    assert.equal(await bar('document.getElementById("card").dataset.mode'), 'background');
    await bar('document.getElementById("input").value = "再看一次";document.getElementById("form").requestSubmit()');
    await answered('完成2');
    assert.doesNotMatch(requests.at(-1).instructions, /You see a whole screen/);
  });
});

test('a screen overview identifies the original window so the agent can select it without another discovery turn', options, async () => {
  await keepingFocus(async ({ foreground, raise }) => withPanel(async ({pid, events}) => {
    const { Driver } = await import('../dist/cua.js');
    const driver = new Driver();
    try {
      const [row] = await driver.windows(AbortSignal.timeout(5000), {pid});
      await withApp((res,n,data) => {
        const view = told(data);
        if (n === 1 && view.includes('SkyPilotFixture.exe')) return stream(res,[{open:'SkyPilotFixture',existing:true}]);
        const button = /Button (\d+),(\d+) "MINT"/.exec(view);
        if (n === 2 && button && view.includes('View: skypilotfixture')) return stream(res,[{click:button.slice(1).map(Number)}]);
        return stream(res,[{done:'checked',proof:'Observed'}]);
      }, async ({env,bar,requests,answered}) => {
        raise(row.window_id);
        await until(async () => foreground() === row.window_id, 'foreground test panel');
        await invoke(['app'],env);
        await bar(submit('按一下目前視窗標示 MINT 的按鈕'));
        await answered('checked');
        assert.match(told(requests[0]), /read-only screen overview/);
        assert.ok(told(requests[0]).includes(`"pid":${pid},"window_id":${row.window_id}`));
        assert.equal(requests.length,3);
        assert.doesNotMatch(told(requests[1]), /Task start, untrusted window hints/);
        assert.deepEqual(events.filter(e=>e.startsWith('click ')).map(e=>e.split(' ')[1]), ['MINT']);
      });
    } finally { await driver.close(); }
  }));
});

test('an agent question is answered with marks at the right place on the visible screen', options, async () => {
  await withApp((res, n, data) => {
    if (n > 1) return stream(res, [{ done: '已標出位置。' }]);
    const [, width, height] = /(\d+)×(\d+)/.exec(told(data)).map(Number);
    stream(res, [{ circle: [width / 2 - 50, height / 2 - 20, width / 2 + 50, height / 2 + 20], label: '在這裡' }, { note: '第二個標記', at: [width / 2 - 300, height / 2 + 200] }, { say: '按這個開關。' }, { done: '已標出位置。' }]);
  }, async ({ env, requests, evaluate, bar, cards }) => {
    await withMcp([], env, async (_client, call) => {
      const reply = await call('desktop_run', { goal: '深色模式在哪裡開？' });
      assert.equal(reply.structuredContent.kind, 'done', reply.content[0].text);
      assert.equal(reply.structuredContent.answer, '已標出位置。');
      assert.equal(reply.structuredContent.metrics.dispatched, 0);
      assert.match(requests[0].input.at(-1).content[1].image_url, /^data:image\/jpeg;base64,.{20000}/);
      await until(async () => (await cards()).length === 2, 'both marks');
      const marks = await until(async () => {
        const found = (await evaluate('overlay', `(() => { const r = document.querySelector('.mark')?.getBoundingClientRect(); return r && { x: r.x + r.width / 2 - innerWidth / 2, y: r.y + r.height / 2 - innerHeight / 2, label: document.querySelector('.card-body').textContent }; })()`)).filter(Boolean);
        return found.length && found;
      }, 'the mark');
      assert.equal(marks.length, 1);
      assert.equal(marks[0].label, '在這裡');
      assert.ok(Math.abs(marks[0].x) < 3 && Math.abs(marks[0].y) < 3, JSON.stringify(marks));
      assert.deepEqual(await cards(), ['在這裡', '第二個標記'], 'Silent say and redundant done must not clutter the screen.');
      await evaluate('overlay', `document.querySelector('.mark .close')?.click()`);
      await until(async () => (await cards()).join() === '第二個標記', 'only the first mark to go');
      await bar(`document.getElementById('clear').click()`);
      await until(async () => (await evaluate('overlay', `document.querySelectorAll('.mark').length`)).every(n => n === 0), 'cleared marks');
    });
  });
});

test('agent notes stay side by side after standby, copy, close one by one, and go with the next request', options, async t => {
  const next = Promise.withResolvers();
  const third = Promise.withResolvers();
  await withApp(async (res, n, data) => {
    if (n === 2) {
      await next.promise;
      return stream(res, [{ say: '先記下重點。' }, { done: '第二個回答' }]);
    }
    if (n > 2) {
      await third.promise;
      return stream(res, [{ done: '第三個回答' }]);
    }
    const [, width, height] = /(\d+)×(\d+)/.exec(told(data)).map(Number);
    await stream(res, [
      { note: '左邊是目前的專案。\n先看這裡的檔案清單。', at: [Math.round(width * .08), Math.round(height * .4)] },
      { note: '右邊是執行結果，錯誤會顯示在最上面。', at: [Math.round(width * .68), Math.round(height * .4)] },
      { note: '同一個位置的第三點', at: [Math.round(width * .68), Math.round(height * .4)] },
      { done: '已說明三個重點。' }]);
  }, async ({ env, bar, evaluate, capture, cards }) => {
    await invoke(['app'], env);
    await bar(submit('介紹這個畫面'));
    await until(async () => (await cards()).length === 3 && await bar('document.getElementById("card").dataset.busy') === 'false', 'three notes');
    const boxes = (await evaluate('overlay', `(async () => {
      await Promise.all(document.getAnimations().map(a => a.finished));
      return [...document.querySelectorAll('.label')].map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom }; });
    })()`)).flat();
    // The view is the foreground window, which need not fill the display.
    assert.ok(boxes[0].right < boxes[1].x, JSON.stringify(boxes));
    assert.ok(boxes[2].y >= boxes[1].bottom || boxes[2].bottom <= boxes[1].y, 'Notes at one place must not cover each other.');
    assert.equal((await cards()).includes('已說明三個重點。'), false);
    await until(async () => !ownWindow(env.pid)?.visible, 'idle standby', 15000);
    assert.equal((await cards()).length, 3, 'Standby hides the bar, not the replies.');

    const shell = script => execFileSync('powershell', ['-NoProfile', '-STA', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; ' + script], { encoding: 'utf8', windowsHide: true });
    const kind = shell("try { $d=[Windows.Forms.Clipboard]::GetDataObject() } catch { 'locked'; exit } if (!$d -or !$d.GetFormats().Count) {'empty'} elseif ($d.GetDataPresent('UnicodeText')) {'text'} else {'other'}").trim();
    if (kind === 'other' || kind === 'locked') t.diagnostic('Clipboard check skipped: ' + (kind === 'locked' ? 'Windows denies access, as it does on the lock screen.' : 'it holds something other than text.'));
    else {
      const encoded = shell("[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([Windows.Forms.Clipboard]::GetText()))").trim();
      try {
        await evaluate('overlay', "document.querySelector('.copy-btn')?.click()");
        assert.ok((await evaluate('overlay', "document.querySelector('.copy-tip')?.textContent")).includes('已複製'));
        await until(async () => shell('[Windows.Forms.Clipboard]::GetText()').replace(/\r\n/g, '\n').trim() === '左邊是目前的專案。\n先看這裡的檔案清單。', 'the exact text on the clipboard');
      } finally {
        shell(encoded ? `[Windows.Forms.Clipboard]::SetText([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}')))` : '[Windows.Forms.Clipboard]::Clear()');
      }
    }
    await evaluate('overlay', "document.querySelectorAll('.mark')[2]?.querySelector('.close').click()");
    await until(async () => (await cards()).length === 2, 'one closed note');
    await evaluate('overlay', "for (const mark of document.querySelectorAll('.mark')) mark.classList.add('near')");
    await delay(250);
    assert.equal((await evaluate('overlay', "document.getElementById('clear-all')?.checkVisibility()")).some(Boolean), true, 'Clear all pill appears when multiple cards are open.');
    assert.ok((await evaluate('overlay', "document.getElementById('clear-all')?.textContent")).some(t => t?.includes('(2)')));
    await capture('overlay', 'overlay-multi-notes.png');
    await evaluate('overlay', "document.getElementById('clear-all')?.click()");
    await until(async () => !(await cards()).length, 'one click on Clear all to dismiss every card');
    await invoke(['app'], env);
    await bar(submit('下一個問題'));
    assert.equal(await bar('document.getElementById("card").dataset.busy'), 'true', 'Replies go before the model answers.');
    next.resolve();
    await until(async () => (await cards()).join() === '第二個回答', 'the final answer without silent say');
    assert.equal((await evaluate('overlay', "document.getElementById('clear-all')?.checkVisibility()")).some(Boolean), false, 'Clear all pill stays hidden when only one card is open.');
    const [replyBox] = (await evaluate('overlay', `(() => {
      const r = document.querySelector('.mark:not(.gone) .label')?.getBoundingClientRect();
      return r && { left: r.left / innerWidth, right: r.right / innerWidth };
    })()`)).filter(Boolean);
    assert.ok(replyBox.left > .55 && replyBox.right > .9, 'Default replies sit on the right edge, not the center: ' + JSON.stringify(replyBox));
    await bar(submit('第三個問題'));
    await until(async () => !(await cards()).length, 'the next request to clear the screen', 3000);
    assert.equal(await bar('document.getElementById("card").dataset.busy'), 'true', 'Replies go before the model answers.');
    third.resolve();
    await until(async () => (await cards()).join() === '第三個回答', 'the third answer');
  }, { settings: { welcomed: true } });
});

for (const mode of ['', 'wide']) test(`marks and notes land on a background window${mode && ' shown to the model with an enlarged detail'}`, options, async () => {
  const { captureRect } = await import('../dist/win32.js');
  await withPanel(async ({ pid, events }) => {
    let expected;
    await withApp((res, _n, data) => {
      const [, x, y] = /Button (\d+),(\d+) "MINT"/.exec(told(data)).map(Number);
      const [, width, height] = (/Left (\d+)×(\d+): overview/.exec(told(data)) ?? /(\d+)×(\d+)/.exec(told(data))).map(Number);
      const area = captureRect(find(pid));
      expected = [area.x + x * area.width / width, area.y + y * area.height / height];
      return stream(res, [{ circle: [x - 10, y - 10, x + 10, y + 10], label: '這個按鈕' }, { note: '按它會改變顏色', at: [x, y] }, { done: '已標出按鈕。', proof: 'MINT' }]);
    }, async ({ env, evaluate, cards }) => {
      const result = JSON.parse((await invoke(['run', '--app', 'SkyPilotFixture', 'Point at MINT'], env)).output);
      assert.equal(result.kind, 'done', JSON.stringify(result));
      assert.equal(result.answer, '已標出按鈕。');
      await until(async () => (await cards()).length === 2, 'the mark and the note');
      const [found] = (await evaluate('overlay', `(() => { const r = document.querySelector('.mark')?.getBoundingClientRect(); return r && [(screenX + r.x + r.width / 2) * devicePixelRatio, (screenY + r.y + r.height / 2) * devicePixelRatio]; })()`)).filter(Boolean);
      assert.ok(Math.abs(found[0] - expected[0]) < 5 && Math.abs(found[1] - expected[1]) < 5, JSON.stringify({ found, expected }));
      await delay(300);
      assert.deepEqual(await cards(), ['這個按鈕', '按它會改變顏色'], 'The final answer must not repeat the note.');
      assert.ok(!events.includes('activated'));
    });
  }, mode);
});

test('say is silent by default, opt-in with show:true, notes close cleanly, and cards avoid the top bar and hold area', options, async () => {
  const finish = Promise.withResolvers();
  await withApp(async (res, n, data) => {
    const [, width] = /(\d+)×(\d+)/.exec(told(data)).map(Number);
    if (n === 1) {
      return stream(res, [
        { say: '預設靜音的內部紀錄' },
        { say: '主動顯示的中途提示', show: true },
        { note: '刻意指定在頂部正中央的卡片，應避開膠囊與前景警告區。', at: [Math.round(width * .5) - 100, 40] },
      ]);
    }
    await finish.promise;
    return stream(res, [{ done: '這是最後的結論。' }]);
  }, async ({ env, bar, evaluate, cards, requests }) => {
    await invoke(['app'], env);
    await bar(submit('整理畫面重點'));
    await until(async () => requests.length === 2 && (await cards()).length === 2, 'shown say and note');
    assert.deepEqual(await cards(), [
      '主動顯示的中途提示',
      '刻意指定在頂部正中央的卡片，應避開膠囊與前景警告區。',
    ]);
    const boxes = (await evaluate('overlay', `(async () => {
      await Promise.all(document.getAnimations().map(a => a.finished));
      return [...document.querySelectorAll('.mark:not(.gone) .label')].map(e => { const r = e.getBoundingClientRect(); return { left: r.left / innerWidth, y: r.y }; });
    })()`)).flat();
    assert.ok(boxes[0].left > .55, 'Opt-in say sits on the right edge: ' + JSON.stringify(boxes));
    assert.ok(boxes[1].y >= 140, 'Card overlapping the centered bar/hold zone must slide below it: ' + JSON.stringify(boxes));
    await evaluate('overlay', "document.querySelectorAll('.mark')[1]?.querySelector('.close').click()");
    await until(async () => (await cards()).join() === '主動顯示的中途提示', 'closing the note');
    finish.resolve();
    await until(async () => (await cards()).join() === '主動顯示的中途提示,這是最後的結論。', 'final done after user closed the note');
  }, { settings: { welcomed: true } });
});

test('screen reply cards render structured markdown without HTML injection', options, async () => {
  const answer = [
    '### 檢查完成',
    '',
    '已確認兩個項目，設定在 `settings.json`：',
    '- **模型連線**：回應正常（200 OK）',
    '- **檔案狀態**：保留 `<script>safe</script>` 原文不執行',
    '',
    '```',
    'skypilot status',
    '```',
  ].join('\n');
  await withApp(res => stream(res, [{ done: answer }]), async ({ env, bar, evaluate, capture, answered }) => {
    await invoke(['app'], env);
    await bar(submit('整理檢查結果'));
    await answered('檢查完成');
    const summary = (await evaluate('overlay', `(() => {
      const body = document.querySelector('.mark:not(.gone) .card-body');
      if (!body) return null;
      return {
        heading: body.querySelector('.md-h')?.textContent,
        strongs: [...body.querySelectorAll('strong')].map(e => e.textContent),
        items: body.querySelectorAll('ul li').length,
        codes: [...body.querySelectorAll('code')].map(e => e.textContent),
        scripts: body.querySelectorAll('script').length,
      };
    })()`)).find(Boolean);
    assert.deepEqual(summary, {
      heading: '檢查完成',
      strongs: ['模型連線', '檔案狀態'],
      items: 2,
      codes: ['settings.json', '<script>safe</script>', 'skypilot status'],
      scripts: 0,
    });
    await evaluate('overlay', "document.querySelector('.mark')?.classList.add('near')");
    await delay(250);
    await capture('overlay', 'overlay-markdown.png');
  }, { settings: { welcomed: true } });
});

test('marks and replies come back in front after ordinary windows covered them, without taking focus', options, async () => {
  await keepingFocus(async ({ foreground, raise }) => withPanel(async ({ pid }) => {
    const marks = [{ circle: [60, 60, 160, 120], label: '圈在這裡' }, { note: '標註說明', at: [200, 200] }];
    let steps = [{ done: '第一個回答', proof: 'MINT' }];
    await withApp(res => stream(res, steps), async ({ env, bar, cards, answered }) => {
      await invoke(['app'], env);
      await bar(submit('在 SkyPilotFixture 看第一個問題'));
      await answered('第一個回答');
      const cover = find(pid), overlay = find(env.pid, 'SkyPilot marks'), capsule = find(env.pid, 'SkyPilot');
      const covered = () => {
        assert.ok(raise(cover) && sink(overlay, cover));
        assert.ok(above(cover, overlay), 'The test must start with the replies covered.');
      };
      const inFront = async what => {
        await until(async () => above(overlay, cover), what + ' in front of the window', 3000);
        assert.ok(above(capsule, overlay), 'The bar stays above ' + what);
        assert.ok(![capsule, overlay].includes(foreground()), 'Showing ' + what + ' must not take the focus.');
        raise(cover);
        assert.ok(above(overlay, cover), what + ' must stay in front when the window is activated.');
      };
      const idle = () => until(async () => await bar('document.getElementById("card").dataset.busy') === 'false', 'the end of the task');
      await idle();
      covered();
      steps = [...marks, { done: '已標出位置。', proof: 'MINT' }];
      await bar(submit('在 SkyPilotFixture 圈出按鈕'));
      await until(async () => (await cards()).slice(0, 2).join() === '圈在這裡,標註說明', 'the marks');
      await idle();
      await inFront('the marks');
      covered();
      steps = [{ done: '最後的回答', proof: 'MINT' }];
      await bar(submit('在 SkyPilotFixture 看第三個問題'));
      await answered('最後的回答');
      await inFront('the reply');
    }, { settings: { autoHide: false, welcomed: true } });
  }));
});

test('a mark card over a target does not block foreground clicks', options, async () => {
  await keepingFocus(async () => withPanel(async ({ events, mint }) => {
    const marked = Promise.withResolvers();
    await withApp(async (res, n) => {
      if (n === 1) return stream(res, [{ key: 'ctrl+shift+f8' }]);
      if (n === 2) return stream(res, [{ box: [Math.max(10, mint - 60), 120, mint + 60, 175], label: '這張標記卡片直接蓋在目標按鈕上方，不應該擋住前景點擊。' }]);
      if (n === 3) {
        await marked.promise;
        return stream(res, [nextStep({ mint, events }, { done: '已點擊 MINT', proof: 'MINT' })]);
      }
      return stream(res, [{ done: '已點擊 MINT', proof: 'MINT' }]);
    }, async ({ env, cards }) => {
      await withMcp([], env, async (_client, call) => {
        const pending = call('desktop_run', { goal: 'Use the shortcut, mark over MINT, then click MINT', apps: [{ app: 'SkyPilotFixture' }] });
        await until(async () => (await cards()).length === 1, 'the mark over MINT');
        await delay(300);
        marked.resolve();
        const result = (await pending).structuredContent;
        assert.equal(result.kind, 'done', JSON.stringify(result));
        assert.equal(events.filter(e => e.startsWith('click MINT')).length, 1, JSON.stringify(events));
        assert.ok((await cards()).includes('這張標記卡片直接蓋在目標按鈕上方，不應該擋住前景點擊。'), 'The mark card stays intact and is not clicked.');
      });
    });
  }));
});

test('the capsule never changes size, and takes corrections while it works', options, async () => {
  const first = Promise.withResolvers();
  await withApp(async (res, n) => {
    if (n === 1) await first.promise;
    if (!res.destroyed) await stream(res, [n === 1 ? { review: '送出訊息' } : { done: '好了' }]);
  }, async ({ env, bar, capture, requests }) => {
    const same = async state => assert.equal(await bar(capsuleSize), '368×44', state);
    await invoke(['app'], env);
    await until(() => bar("!document.getAnimations().length"), 'the bar to settle');
    await same('focused');
    await bar("document.getElementById('input').blur()");
    await same('idle');
    await capture('bar', 'capsule-idle.png');
    await bar("(() => { const i = document.getElementById('input'); i.focus(); i.value = '很長的要求'.repeat(60); i.dispatchEvent(new Event('input')); })()");
    await same('long text');
    assert.equal(await bar("document.getElementById('input').scrollWidth > document.getElementById('input').clientWidth"), true);
    for (const mode of ['foreground', 'background']) {
      await bar("document.getElementById('mode').click()");
      assert.equal(await bar("document.getElementById('card').dataset.mode"), mode);
      await same(mode);
    }
    await bar(submit('檢查訊息'));
    await until(async () => requests.length === 1, 'the request');
    await same('busy');
    assert.equal(await bar("(() => { const i = document.getElementById('input'); return i.checkVisibility() && !i.disabled && !i.readOnly && document.querySelector('#go .halt').checkVisibility(); })()"), true);
    await until(() => bar("!document.getElementById('model-elapsed').hidden"), 'the wait clock');
    await same('waiting for the model');
    // The real hold needs an unlocked desktop.
    await bar("(() => { const hold = document.getElementById('hold'); hold.dataset.hold = 'taken'; document.getElementById('hold-text').textContent = '你正在使用電腦，SkyPilot 已暫停'; const go = document.getElementById('hold-go'); go.textContent = '繼續'; go.hidden = false; hold.classList.add('open'); })()");
    await same('hold');
    assert.equal(await bar("document.getElementById('hold').getBoundingClientRect().top >= document.getElementById('capsule').getBoundingClientRect().bottom"), true);
    await until(() => bar("!document.getElementById('hold').getAnimations().length"), 'the strip');
    await capture('bar', 'capsule-busy-hold.png');
    await bar("document.getElementById('hold').classList.remove('open')");
    await bar(submit('改成只看不送'));
    first.resolve();
    await until(async () => requests.some(r => JSON.stringify(r.input).includes('改成只看不送')), 'the live correction');
    await until(async () => await bar("!!document.querySelector('#review.open')") || await bar("document.getElementById('card').dataset.busy") === 'false', 'the review or the end');
    await same('review');
  }, { settings: { welcomed: true } });
});

test('the logo opens a keyboard menu on click, and moves the bar instead when dragged', options, async () => {
  await withApp(() => assert.fail('No model call expected.'), async ({ env, bar, mouse, capture }) => {
    const open = () => bar("document.getElementById('orb-menu').matches(':popover-open')");
    // A hidden window may never draw the frame a screenshot waits for.
    await bar("document.getElementById('orb').click()");
    await delay(300);
    await capture('bar', 'capsule-menu.png');
    await bar("document.getElementById('orb').click()");
    await until(async () => !(await open()), 'the closed menu');
    hideBar(env.pid);
    const [x, y] = await bar("(() => { const r = document.getElementById('orb').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()");
    const click = async () => { await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); };
    await click();
    await until(open, 'the menu');
    await until(async () => await bar("document.getElementById('orb').getAttribute('aria-expanded')") === 'true', 'the expanded state');
    assert.equal(await bar("(() => { const menu = document.getElementById('orb-menu').getBoundingClientRect(), capsule = document.getElementById('capsule').getBoundingClientRect(); return menu.top >= capsule.bottom - 8 && menu.bottom <= innerHeight && menu.left >= 0 && menu.right <= innerWidth; })()"), true);
    assert.equal(await bar("document.getElementById('clear').checkVisibility()"), false, 'Nothing to clear yet.');
    await click();
    await until(async () => !(await open()), 'a second click to close it');
    const press = key => bar(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true }))`);
    await bar("document.getElementById('orb').focus()");
    await press('ArrowDown');
    assert.equal(await bar('document.activeElement.id'), 'new-chat');
    await bar("document.getElementById('activity-toggle').click()");
    assert.equal(await open(), false);
    assert.equal(await bar("document.getElementById('activity-panel').checkVisibility()"), true);
    assert.equal(await bar(capsuleSize), '368×44');
    await bar("document.getElementById('activity-close').click()");
    const distance = await bar('Math.round(screen.availWidth * 0.4)');
    await mouse('mousePressed', x, y);
    await mouse('mouseMoved', x + distance, y + 20);
    await mouse('mouseReleased', x, y);
    await until(async () => await bar('document.getElementById("card").dataset.corner') === 'right', 'the drag to dock right', 2500);
    assert.equal(await open(), false, 'A drag is not a click.');
  }, { settings: { welcomed: true, autoHide: false } });
});

test('desktop delegations run past 120 turns, isolate history and honor opt-in CLI limits', options, async () => {
  await withPanel(async ({pid}) => {
    let phase = 'long';
    await withApp((res, n) => {
      if (phase === 'timeout') return;
      return stream(res, [phase === 'limited' || n <= 121 ? {describe:'get_window_state'} :
        n === 122 ? {cua:'list_windows',args:{pid}} : {done:'checked',proof:'list'}]);
    }, async ({env, requests}) => {
      const run = async (...args) => JSON.parse((await invoke(['run','--app','SkyPilotFixture',...args],env)).output);
      const result = await run('long-independent-task');
      assert.equal(result.kind,'done',result.reason);
      assert.equal(result.metrics.turns,123);
      phase = 'limited';
      const limited = await run('--max-turns','2','second-independent-task');
      assert.equal(limited.kind,'blocked');
      assert.equal(limited.metrics.turns,2);
      assert.doesNotMatch(JSON.stringify(requests.at(-1).input), /long-independent-task/);
      phase = 'timeout';
      const timed = await run('--timeout','5','third-independent-task');
      assert.equal(timed.kind,'stopped');
      assert.match(timed.reason,/Time budget/);
    });
  });
});

test('an explicit display binds both native and visual launches to one real window', options, async t => {
  const { default: koffi } = await import('koffi');
  const user = koffi.load('user32.dll');
  if (user.func('int __stdcall GetSystemMetrics(int)')(80) !== 2) return t.skip('Needs two displays');
  const monitor = user.func('intptr_t __stdcall MonitorFromWindow(intptr_t, uint32_t)');
  const { Driver } = await import('../dist/cua.js');
  await withPanel(async ({ pid }) => {
    const driver = new Driver();
    const windows = async () => (await driver.windows(AbortSignal.timeout(5000))).filter(w => w.app_name === 'SkyPilotFixture.exe');
    try {
      const first = (await windows()).find(w => w.pid === pid);
      assert.ok(first);
      const primary = monitor(0, 1);
      const screen = monitor(first.window_id, 0) === primary ? '副螢幕' : '主螢幕';
      const minimized = minimize(pid);
      assert.equal(minimized(), true);
      await withApp((res, n) => stream(res, [
        n === 1 ? { open: 'SkyPilotFixture' } :
        n === 2 ? { cua: 'launch_app', args: { name: 'SkyPilotFixture' } } :
        n === 3 ? { open: 'SkyPilotFixture', new: true } : { done: '看到了', proof: 'MINT' },
      ]), async ({ env, requests }) => {
        await withMcp([], env, async (_, call) => {
          const result = (await call('desktop_run', { goal: `打開 SkyPilotFixture 在${screen}查看按鈕` })).structuredContent;
          const current = await windows();
          assert.deepEqual(current.map(w => [w.pid, w.window_id]), [[pid, first.window_id]]);
          assert.equal(minimized(), false);
          assert.equal(monitor(first.window_id, 0) === primary, screen === '主螢幕');
          assert.equal(result.kind, 'done', result.reason);
          assert.equal(requests.length, 4);
          for (const request of requests.slice(1)) {
            assert.match(told(request), /View: skypilotfixture,/);
            assert.match(told(request), new RegExp(`pid=${pid}, window_id=${first.window_id}`));
          }
        });
      });
    } finally { await driver.close(); }
  });
});

test('a primary-only native screenshot never stands for the full dual-monitor desktop', options, async t=>{
  const {default:koffi}=await import('koffi');
  const metrics=koffi.load('user32.dll').func('int __stdcall GetSystemMetrics(int)');
  if (metrics(80)!==2) return t.skip('Needs two displays');
  await withApp((res,n)=>stream(res,[
    n===1 ? {cua:'get_desktop_state',args:{}} :
    n===2 ? {ask:'我看不到副螢幕的視窗。'} : {done:'已查看副螢幕',proof:'第二個畫面'},
  ]),async({env,requests})=>{
    await withMcp([],env,async(_,call)=>{
      const result=(await call('desktop_run',{goal:'查看兩台螢幕上的視窗'})).structuredContent;
      const primary=/Primary: (screen\d+)/.exec(told(requests[0]))?.[1];
      assert.ok(primary);
      assert.match(told(requests[1]),/Primary display only/);
      if (told(requests[0]).includes('View: '+primary)) {
        assert.equal(result.kind,'done');
        assert.equal(requests.length,3);
        assert.match(told(requests[2]),/View: screen\d+/);
        assert.ok(!told(requests[2]).includes('View: '+primary));
      } else {
        assert.equal(result.kind,'blocked');
        assert.equal(requests.length,2,'Both displays were already seen');
      }
      assert.equal(result.metrics.dispatched,0);
    });
  });
});

test('a read-only lookup keeps the named window and its image without a separate switch or recovery', options, async () => {
  await withPanel(async ({pid,events})=>{
    await withApp((res,n)=>stream(res,[
      n===1 ? {cua:'list_windows',args:{pid}} : {done:'找到視窗',proof:'MINT'},
    ]),async({env,requests})=>{
      await withMcp([],env,async(_,call)=>{
        const result=(await call('desktop_run',{goal:'查看 SkyPilotFixture 的 MINT 按鈕',apps:[{app:'SkyPilotFixture'}]})).structuredContent;
        assert.equal(result.kind,'done');
        assert.equal(requests.length,2);
        assert.equal(result.metrics.readsInView,1);
        assert.equal(result.metrics.recoveredViews,0);
        assert.equal(result.metrics.foregroundLoans,0);
        assert.equal(result.metrics.dispatched,0);
        assert.equal(requests[1].input.at(-1).content.filter(c=>c.type==='input_image').length,1);
        assert.match(told(requests[1]),new RegExp(`Tracked window: pid=${pid},`));
        assert.match(told(requests[1]),/Read-only result[\s\S]*"tool":"list_windows"/);
        assert.equal(events.length,1);
      });
    });
  });
});

test('a text-only lookup recovers the named window before giving up without borrowing focus', options, async () => {
  await withPanel(async ({pid,events})=>{
    let release;
    await withApp((res,n)=>{
      if (n===1) return stream(res,[{cua:'list_windows',args:{pid},keepView:false}]);
      if (n===2) return stream(res,[{describe:'get_window_state'}]);
      if (n===3) return stream(res,[{ask:'我看不到視窗資料。'}]);
      release=()=>stream(res,[{done:'找到視窗',proof:'MINT'}]);
    },async({env,requests,bar})=>{
      await withMcp([],env,async(_,call)=>{
        const pending=call('desktop_run',{goal:'查看 SkyPilotFixture 的 MINT 按鈕',apps:[{app:'SkyPilotFixture'}]});
        await until(async()=>release,'a new observation of the same window');
        const label=await bar('document.getElementById("target").textContent');
        const steps=await bar(`Array.from(document.querySelectorAll('#steps code'), e=>e.textContent)`);
        release();
        const result=(await pending).structuredContent;
        assert.deepEqual(steps,['list_windows','describe · get_window_state','get_window_state']);
        if (label) assert.match(label,/螢幕 \d+ · SkyPilotFixture/i);
        assert.equal(result.kind,'done');
        assert.equal(result.metrics.readsInView,0);
        assert.equal(result.metrics.recoveredViews,1);
        assert.equal(result.metrics.foregroundLoans,0);
        assert.equal(result.metrics.dispatched,0);
        assert.equal(requests.length,4);
        assert.deepEqual(requests.map(req=>req.input.at(-1).content.some(c=>c.type==='input_image')),[true,false,false,true]);
        assert.match(told(requests[3]),new RegExp(`Tracked window: pid=${pid},`));
        assert.equal(events.length,1);
        await until(async()=>bar('document.getElementById("target").hidden'),'target cleared at idle');
      });
    });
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
        assert.match(await bar(`document.getElementById('mood').textContent`), /skypilot-acceptance.*等待模型回覆/);
        const other = JSON.parse((await invoke(['run', 'something else'], env)).output);
        assert.equal(other.kind, 'busy');
        release();
        assert.equal((await pending).structuredContent.kind, 'done');
        assert.equal(events.filter(e => e.startsWith('click MINT')).length, 1);
        await until(async () => await bar(`document.querySelector('#steps [data-state=returned] code')?.textContent === 'click'`), 'visual action receipt');
        assert.equal(await bar('document.getElementById("activity-panel").checkVisibility()'), false);
        assert.match(await bar('document.getElementById("steps").textContent'), /^click已回傳[\d.]+ (ms|s)$/);
        assert.ok(!events.includes('activated'));
      });
    });
  });
});

if (process.env.SKYPILOT_TEST_EGO_SPACE) test('the desktop bar and a delegated task read only the specified ego-lite lab tab', options, async () => {
  const space=process.env.SKYPILOT_TEST_EGO_SPACE;
  const goal='「顯示預覽」是否已勾選？';
  await withApp(res=>stream(res,[{ask:'Unexpected model request'}]),async ({env,requests,bar,capture,answered})=>{
    await invoke(['app'],env);
    const words='在 ego-lite 工作區「'+space+'」的 p1，'+goal;
    await bar(`(() => { const i=document.getElementById('input'); i.value=${JSON.stringify(words)};
      i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
    await answered('未勾選');
    await capture('overlay','ego-page.png');
    await withMcp([],env,async (_client,call)=>{
      const result=(await call('desktop_run',{goal,apps:[{app:'ego-lite',title:'space:'+space+'/p1'}]})).structuredContent;
      assert.equal(result.kind,'done',JSON.stringify(result));
      assert.equal(result.metrics.dispatched,0);
      assert.match(result.answer,/未勾選/);
    });
    assert.equal(requests.length,0);
  });
});

test('typed requests, stop, and a missing model all answer on the screen', options, async () => {
  const type = words => `(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(words)}; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`;
  let hold = true;
  await withApp((res, _n, data) => hold ? undefined : stream(res, [{ done: `記得：${JSON.stringify(data.input).includes('第一個問題')}` }]), async ({ env, requests, bar, answered }) => {
    await invoke(['app'], env);
    await answered('我看得到螢幕');
    await bar(type('第一個問題'));
    await until(async () => requests.length === 1, 'the request');
    await bar(`document.getElementById('go').click()`);
    await answered('已停止');
    hold = false;
    await bar(type('第二個問題'));
    await answered('記得：true');
  });
  await withApp(() => assert.fail('No model may be called.'), async ({ bar, answered }) => {
    await bar(type('你好'));
    await answered('還沒有設定模型');
  }, { model: false });
});

test('drag the empty row or its padding, but still click to type and drag to select text', options, async () => {
  await withApp(() => assert.fail('Dragging should not submit a request.'), async ({ env, bar, mouse, dir }) => {
    hideBar(env.pid);
    const row = () => bar('document.getElementById("capsule").getBoundingClientRect().toJSON()');
    const corner = () => bar('document.getElementById("card").dataset.corner');
    const start = await row();
    const x = Math.round(start.x + 100), y = Math.round(start.y + start.height / 2);
    const distance = await bar('Math.round(screen.availWidth * 0.4)');
    await mouse('mousePressed', x, y);
    await mouse('mouseMoved', x - distance, y + 30);
    await mouse('mouseReleased', x, y);
    await until(async () => await corner() === 'left', 'the empty field to drag the bar left', 2500);
    assert.equal((await row()).width, start.width, 'dragging must not change the capsule');
    const docked = await row();
    const edge = Math.round(docked.x + 150), top = Math.round(docked.y + 2);
    await mouse('mousePressed', edge, top);
    await mouse('mouseMoved', edge + 2 * distance, top);
    await mouse('mouseReleased', edge, top);
    await until(async () => await corner() === 'right', 'the padding to drag the bar right', 2500);
    assert.equal(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).corner, 'right');
    await bar('document.activeElement.blur()');
    const field = await bar('document.getElementById("input").getBoundingClientRect().toJSON()');
    const left = Math.round(field.x + 8), middle = Math.round(field.y + field.height / 2);
    await mouse('mousePressed', left, middle);
    await mouse('mouseReleased', left, middle);
    assert.equal(await bar('document.activeElement.id'), 'input');
    await bar('document.getElementById("input").value = "select this text instead"');
    await mouse('mousePressed', left, middle);
    await mouse('mouseMoved', left + 100, middle);
    await mouse('mouseReleased', left + 100, middle);
    assert.equal(await bar('document.getElementById("input").selectionEnd > document.getElementById("input").selectionStart'), true);
    assert.equal(await corner(), 'right');
    await bar('document.getElementById("orb").focus(); document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))');
    await until(async () => await corner() === 'center', 'keyboard docking');
  }, { settings: { welcomed: true, autoHide: false } });
});

test('a pinned bar stays above everything and still takes requests; a named app is used without the mouse', options, async () => {
  await withPanel(async ({ pid, mint, events }) => {
    await withApp(res => stream(res, [nextStep({ mint, events }, { done: '按好了。', proof: 'Verified' })]), async ({ env, bar, cards, answered }) => {
      const onScreen = async () => ownWindow(env.pid);
      assert.deepEqual(await onScreen(), { visible: true, topmost: true });
      await bar(`(() => { const i = document.getElementById('input'); i.value = '在 SkyPilotFixture 按 MINT'; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
      await answered('按好了。');
      assert.equal(events.filter(e => e.startsWith('click MINT')).length, 1);
      assert.ok(!events.includes('activated'), 'The app stays in the background.');
      assert.equal(pointerOn(pid, { x: mint, y: 150, width: 260, height: 145 }), false, 'The mouse stays with the user.');
      await delay(8000);
      assert.deepEqual(await cards(), ['按好了。'], 'The answer stays until someone closes it.');
      assert.deepEqual(await onScreen(), { visible: true, topmost: true });
    }, { settings: { autoHide: false } });
  });
});

test('a minimized app is brought back and used without taking the mouse or the keyboard', options, async () => {
  await withPanel(async ({ pid, mint, events }) => {
    await withApp(res => stream(res, [nextStep({ mint, events }, { done: '按好了。', proof: 'Verified' })]), async ({ env, bar, answered }) => {
      await invoke(['app'], env);
      const minimized = minimize(pid);
      assert.equal(minimized(), true);
      events.length = 0;
      await bar(`(() => { const i = document.getElementById('input'); i.value = '在 SkyPilotFixture 按 MINT'; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
      await answered('按好了。');
      assert.equal(minimized(), false);
      assert.equal(events.filter(e => e.startsWith('click MINT')).length, 1);
      assert.ok(!events.includes('activated'));
      assert.equal(pointerOn(pid, { x: mint, y: 150, width: 260, height: 145 }), false);
    });
  });
});

test('Fastest adds priority independently of the selected reasoning effort', options, async () => {
  await withApp(res => stream(res, [{ done: 'ok' }]), async ({ env, requests, bar, evaluate, capture, escapePicker }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    const open = async () => {
      await bar("document.getElementById('settings').click()");
      await until(async () => await settings(`document.querySelector('#model-name option[value="vision-b"]') !== null`), 'models from the provider');
    };
    const choose = (id, value) => settings(`(() => {
      const select = document.getElementById('${id}');
      select.value = '${value}'; select.dispatchEvent(new Event('change'));
    })()`);
    const check = async (effort, tier) => {
      const count = requests.length;
      await settings("document.querySelector('#model .actions button:nth-child(2)').click()");
      await until(async () => requests.length > count && await settings("!!document.querySelector('#model .result.good')"), 'connection test');
      assert.equal(requests[count].model, 'vision-b');
      assert.deepEqual(requests[count].reasoning, effort ? { effort } : undefined);
      assert.equal(requests[count].service_tier, tier);
    };
    await invoke(['app'], env);
    await open();
    assert.equal(await settings("document.querySelector('#model-name').value"), 'unlisted-vision');
    await settings("document.querySelector('#model-name').showPicker()");
    await capture('settings', 'model-list.png');
    await escapePicker();
    await choose('model-name', 'vision-b');
    await check();
    assert.equal(await settings("document.querySelector('[name=transport]:checked').value"), 'auto');
    await settings("document.querySelector('[name=transport][value=http]').click()");
    await choose('effort', 'high');
    await check('high');
    await settings('window.close()').catch(() => {});
    await until(async () => !(await evaluate('settings', 'true')).length, 'settings to close');
    await open();
    assert.equal(await settings("document.querySelector('#model-name').value"), 'vision-b');
    assert.equal(await settings("document.querySelector('#effort').value"), 'high');
    assert.equal(await settings("document.querySelector('[name=transport]:checked').value"), 'http');
    await settings("document.querySelector('[name=transport][value=websocket]').click(); document.querySelector('[name=transport]').scrollIntoView({block:'center'})");
    await until(async () => await settings("!document.getAnimations().length && !document.querySelector('#toast.on')"), 'transport transition');
    await capture('settings', 'transport.png');
    await until(async () => await settings("!document.getAnimations().length"), 'settings animation');
    await capture('settings', 'model-default.png');
    await settings("document.querySelector('#effort').showPicker()");
    await capture('settings', 'effort-list.png');
    await escapePicker();
    await settings(`document.querySelector('input[value=fastest]').click()`);
    assert.equal(await settings("document.querySelector('#effort:enabled').value"), 'high');
    const help = await settings("document.getElementById('effort-note').innerText");
    assert.match(help, /reasoning.effort = "high"/);
    assert.match(help, /service_tier = "priority"/);
    await until(async () => await settings("!document.getAnimations().length && !document.querySelector('#toast.on')"), 'speed transition');
    await capture('settings', 'model-fastest.png');
    await check('high', 'priority');
    await choose('effort', 'medium');
    await check('medium', 'priority');
    await settings("document.querySelector('input[value=default]').click()");
    assert.equal(await settings("document.querySelector('#effort:enabled').value"), 'medium');
    await check('medium');
  }, { settings: { model: { name: 'unlisted-vision' } } });
});

test('a first-time user sets up the model in the settings and the next request uses everything chosen there', options, async () => {
  await withApp((res, _n) => stream(res, [{ done: '收到。' }]), async ({ env, requests, dir, bar, evaluate, answered }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    await invoke(['app'], env);
    await bar(`document.getElementById('settings').click()`);
    await until(async () => await settings(`document.querySelectorAll('input').length > 5`), 'the settings');
    assert.equal(await settings(`document.querySelector('nav [aria-current=page]').getAttribute('aria-controls')`), 'model');
    // An address without a key says so instead of quietly using another service.
    await settings(`(() => { document.querySelector('#model [type=url]').value = 'https://elsewhere.example/v1'; document.querySelector('#custom-model').value = 'chosen-model'; document.querySelector('.act.main').click(); })()`);
    await until(async () => /API 金鑰/.test(await settings(`document.getElementById('toast').textContent`)), 'the hint about the key');
    await settings(`document.querySelector('[aria-controls="general"]').click(); document.querySelector('[aria-controls="model"]').click()`);
    assert.equal(await settings(`document.querySelector('#model [type=url]').value`), 'https://elsewhere.example/v1');
    await settings(`(() => {
      const url = document.querySelector('#model [type=url]');
      const key = document.querySelector('#model [type=password]');
      url.value = ${JSON.stringify(env.SKYPILOT_BASE_URL)} + '/responses';
      key.value = 'incorrect'; key.dispatchEvent(new Event('input'));
      document.querySelector('.picker-row button').click();
    })()`);
    await until(async () => (await settings("document.getElementById('models-status').innerText")).includes('401'), 'model list error');
    assert.equal(await settings("document.querySelector('#custom-model').value"), 'chosen-model');
    await settings(`(() => {
      const key = document.querySelector('#model [type=password]');
      key.value = 'fixture-only'; key.dispatchEvent(new Event('input'));
      document.querySelector('.picker-row button').click();
    })()`);
    await until(async () => await settings(`!!document.querySelector('#model-name option[value="vision-b"]')`), 'list using unsaved credentials');
    await settings("document.querySelector('.act.main').click()");
    await until(async () => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).model.name === 'chosen-model', 'the saved model');
    await until(async () => await settings(`!document.querySelector('#model [type=password]').value && document.querySelector('.remove').checkVisibility()`), 'encrypted key indicator');
    await until(async () => await settings(`!!document.querySelector('#model-name option[value="vision-b"]')`), 'list using saved credentials');
    await settings(`document.querySelector('[aria-controls="work"]').click()`);
    await settings(`(() => { const t = document.querySelector('textarea'); t.value = '寄信一律用 Outlook。'; t.dispatchEvent(new Event('change')); document.querySelector('input[name=pace][value=fast]').click(); })()`);
    const saved = await until(async () => { const raw = await readFile(join(dir, 'settings.json'), 'utf8'); return raw.includes('Outlook') && raw.includes('"fast"') && raw; }, 'the saved preferences');
    assert.ok(!saved.includes('fixture-only'), 'The key must not be readable in the file.');
    await bar(`(() => { const i = document.getElementById('input'); i.value = '你好'; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
    await answered('收到。');
    assert.equal(requests[0].model, 'chosen-model');
    assert.match(JSON.stringify(requests[0]), /寄信一律用 Outlook/);
  }, { model: false });
});

test('a custom Chat Completions URL loads models, tests an image and streams the answer onto the screen', options, async () => {
  await withApp((res, n, request, path) => {
    if (path !== '/v1/chat/completions' || !request.stream) return res.writeHead(400).end();
    if (n === 1) return res.end(JSON.stringify({ choices: [{ message: { content: '{"done":"ok"}' } }] }));
    res.writeHead(200, { 'Content-Type':'text/event-stream' });
    for (const delta of [{ reasoning_content:'{"done":"hidden"}' }, { content:'{"done":"串' }, { content:'流完成"}' }]) {
      res.write('data: ' + JSON.stringify({ choices: [{ index:0, delta }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  }, async ({ env, bar, evaluate, capture, requests, answered }) => {
    const settings = async expression => (await evaluate('settings', expression))[0];
    await invoke(['app'], env);
    await bar("document.getElementById('settings').click()");
    await until(() => settings("!!document.querySelector('#model [type=url]')"), 'model settings');
    await settings(`(() => {
      const url = document.querySelector('#model [type=url]');
      url.value = ${JSON.stringify(env.SKYPILOT_BASE_URL)} + '/chat/completions/';
      url.dispatchEvent(new Event('input'));
      const key = document.querySelector('#model [type=password]');
      key.value = 'fixture-only'; key.dispatchEvent(new Event('input'));
      document.querySelector('.picker-row button').click();
    })()`);
    await until(() => settings("!!document.querySelector('#model-name option[value=vision-b]')"), 'Chat models');
    await settings(`(() => {
      const picker = document.querySelector('#model-name');
      picker.value = 'vision-b'; picker.dispatchEvent(new Event('change'));
      document.querySelector('#model .actions button:nth-child(2)').click();
    })()`);
    await until(() => settings("!!document.querySelector('#model .result.good')"), 'Chat connection test');
    assert.equal(requests[0].messages[0].role,'system');
    assert.match(requests[0].messages.at(-1).content[1].image_url.url,/^data:image\/png;base64,/);
    assert.equal(await settings("document.querySelector('[name=transport]').closest('fieldset').checkVisibility()"), false);
    assert.equal(await settings("document.querySelector('#cache-retention-note').checkVisibility()"), false);
    assert.equal(await settings("document.querySelector('#context-budget').checkVisibility()"), true);
    assert.match(await settings("document.getElementById('effort-note').innerText"), /reasoning_effort/);
    await until(() => settings("!document.getAnimations().length && !document.querySelector('#toast.on')"), 'saved settings');
    await capture('settings','chat-model.png');
    await bar(`(() => { const i = document.getElementById('input'); i.value = '你好'; i.dispatchEvent(new Event('input')); document.getElementById('form').requestSubmit(); })()`);
    await answered('串流完成');
    assert.equal(requests.length,2);
    assert.equal(requests[1].model,'vision-b');
    assert.equal(requests[1].reasoning_effort,'low');
    assert.equal(requests[1].prompt_cache_key,undefined);
    assert.equal(requests[1].prompt_cache_retention,undefined);
  }, {model:false, settings:{effort:'low',cacheRetention:'24h'}});
});

test('a reused microphone keeps each press and tail free of the previous speech and the gap between presses', options, async () => {
  await withApp(() => assert.fail('No model request expected.'), async ({ bar }) => {
    const recorded = await bar(`(async () => {
      const context = new OfflineAudioContext(1, 6144, 16000);
      await context.audioWorklet.addModule(new URL('../dist/app/worklet.js', location.href));
      const collector = new AudioWorkletNode(context, 'collector', { numberOfOutputs: 0 });
      const input = context.createBufferSource();
      input.buffer = context.createBuffer(1, context.length, context.sampleRate);
      const samples = input.buffer.getChannelData(0);
      // Distinct PCM for open mic, two 1792-sample presses and the gap during decoding.
      samples.fill(.125, 0, 1536);
      samples.fill(.25, 1536, 3328);
      samples.fill(-.25, 3328, 4096);
      samples.fill(.5, 4096, 5888);
      const packets = [];
      const flushed = new Promise(resolve => {
        collector.port.onmessage = ({ data }) => {
          if (data.samples) packets.push([data.id, data.samples.length, Math.min(...data.samples), Math.max(...data.samples)]);
          else {
            packets.push([data.id, data.type]);
            if (data.id === 3) resolve();
          }
        };
      });
      input.connect(collector);
      input.start();
      const boundaries = [1536, 3328, 4096, 5888].map(n => context.suspend(n / context.sampleRate));
      collector.port.postMessage({ type: 'start', id: 1 });
      const rendered = context.startRendering();
      for (const [i, boundary] of boundaries.entries()) {
        await boundary;
        collector.port.postMessage({ type: i % 2 ? 'flush' : 'start', id: i < 2 ? 2 : 3 });
        await context.resume();
      }
      await rendered;
      await Promise.race([flushed, new Promise(resolve => setTimeout(resolve, 1000))]);
      collector.port.close();
      return packets;
    })()`);
    assert.deepEqual(recorded, [
      [2, 1600, .25, .25], [2, 192, .25, .25], [2, 'flushed'],
      [3, 1600, .5, .5], [3, 192, .5, .5], [3, 'flushed'],
    ]);
  }, { settings: { hidden: true } });
});

const speech = process.env.SKYPILOT_TEST_SPEECH ?? join(homedir(), '.skypilot', 'speech', 'sense-voice-zh-en');
async function linkSpeech(dir) {
  await mkdir(join(dir, 'speech'));
  await symlink(speech, join(dir, 'speech', 'sense-voice-zh-en'), 'junction');
  await symlink(join(speech, '..', 'vad'), join(dir, 'speech', 'vad'), 'junction');
}
const wav = resolve(process.env.SKYPILOT_TEST_WAV ?? '.audit/say0.wav');
test('PTT leaves Settings in front and restores the bar only after Settings closes',
  { ...options, skip: options.skip || (!existsSync(speech) && 'Needs the speech model.') }, async () => {
    const { device } = await import('../dist/win32.js');
    await withApp(() => assert.fail('No speech was provided.'), async ({ env, dir, bar, evaluate, capture }) => {
      await linkSpeech(dir);
      await invoke(['app'], env);
      await bar("document.querySelector('#settings').click()");
      await until(async () => (await evaluate('settings', 'document.hasFocus()'))[0], 'Settings focus');
      device.key('f24', true);
      try {
        await until(async () => await bar("document.querySelector('#mic').dataset.state === 'on'"), 'PTT capture');
        assert.equal(ownWindow(env.pid)?.visible, false);
        assert.equal((await evaluate('settings', 'document.hasFocus()'))[0], true);
        await capture('settings', 'ptt-settings.png');
      } finally { device.key('f24', false); }
      await until(async () => await bar("document.querySelector('#mic').dataset.state === 'off'"), 'PTT release');
      assert.equal(ownWindow(env.pid)?.visible, false);
      await evaluate('settings', 'window.close()').catch(() => {});
      await until(async () => ownWindow(env.pid)?.visible, 'the restored bar');
      assert.equal(await bar("document.querySelector('#capsule').checkVisibility()"), true);
    }, { settings: { pushToTalk: 'F24' }, switches: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  });

test('global PTT wakes without focus and sends one request only after release', { ...options, skip: options.skip || (!(existsSync(speech) && existsSync(wav)) && 'Needs the speech model and a recording.') }, async () => {
  const { device } = await import('../dist/win32.js');
  await withApp(res => stream(res, [{ done: '聽到了。', proof: '已收到語音指令' }]), async ({ env, requests, dir, bar, capture, answered }) => {
    await linkSpeech(dir);
    assert.equal(ownWindow(env.pid)?.visible, false);
    device.key('f24', true);
    try {
      await until(async () => await bar("document.querySelector('#speech.open')?.textContent.includes('打開小畫家畫一隻貓')"), 'live PTT transcript');
      await delay(1100);
      assert.equal(ownWindow(env.pid)?.visible, true);
      assert.equal(await bar('document.hasFocus()'), false);
      assert.equal(await bar("document.querySelector('#card').dataset.mic"), 'ptt');
      assert.equal(await bar("document.querySelector('#speech.open').checkVisibility()"), true);
      assert.equal(requests.length, 0);
      await capture('bar', 'ptt-live.png');
    } finally { device.key('f24', false); }
    await answered('聽到了。');
    await until(() => bar("document.querySelector('#card').dataset.mic === 'off'"), 'a closed mic');
    // A completion check may require another model turn, but only one carries speech.
    assert.equal(requests.filter(r => told(r).includes('打開小畫家畫一隻貓')).length, 1);
    assert.equal(await bar("!!document.querySelector('#speech.open')"), false);
  }, { settings: { pushToTalk: 'F24' }, switches: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`] });
});

test('muting drops a partial sentence both before and after speculative work starts', { ...options, skip: options.skip || (!(existsSync(speech) && existsSync(wav)) && 'Needs the speech model and a recording.') }, async () => {
  await withApp(res => stream(res, [{ wait: 0 }]), async ({ env, requests, dir, bar }) => {
    await linkSpeech(dir);
    const toggle = () => bar("document.getElementById('mic').click()");
    const idle = async () => (await invoke(['status'], env)).output.includes('idle');

    await toggle();
    await until(async () => await bar("document.querySelector('#speech.open')?.textContent.trim().length >= 4"), 'the first partial sentence');
    await toggle();
    await delay(700);
    assert.ok(await idle());
    assert.equal(requests.length, 0);

    await toggle();
    await until(async () => requests.some(r => told(r).includes('still speaking')), 'a speculative request');
    await toggle();
    await until(idle, 'the unfinished request to stop', 5000);
    assert.ok(requests.every(r => told(r).includes('still speaking')));
    assert.equal(await bar("!!document.querySelector('#speech.open')"), false);
  }, { settings: { hidden: true }, switches: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`] });
});

test('speech becomes a request while the user is still talking', { ...options, skip: options.skip || (!(existsSync(speech) && existsSync(wav)) && 'Needs the speech model and a recording.') }, async () => {
  await withApp((res, _n, data) => stream(res, told(data).includes('still speaking') ? [{ wait: 0 }] : [{ done: '聽到了。' }]), async ({ env, requests, dir, bar }) => {
    await linkSpeech(dir);
    await invoke(['app'], env);
    await bar(`document.getElementById('mic').click()`);
    await until(async () => requests.some(r => told(r).includes('complete request')), 'the spoken request', 40000);
    await bar(`dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true }))`);
    await until(async () => await bar(`document.getElementById('mic').getAttribute('aria-pressed')`) === 'false', 'the microphone to close');
    const texts = requests.map(told);
    assert.match(texts[0], /still speaking/, 'Work must start before the sentence ends.');
    assert.ok(texts.some(t => /complete request:\]\n打開小畫家畫一隻貓/.test(t)), texts.join('\n---\n'));
    assert.equal(await bar(`document.getElementById('mic').getAttribute('aria-pressed')`), 'false');
  }, { switches: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`] });
});
