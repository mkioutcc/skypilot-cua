// Opt in on Windows: temporary, unprivileged control panels. No external model,
// no stored images, no foreground input, no clicks outside a validated tab strip.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { withRouter, complete } from './router.mjs';

assert.equal(process.platform, 'win32');
const home = await mkdtemp(join(tmpdir(), 'sky-native-'));
process.env.SKYPILOT_HOME = home;
const { Driver, LiveWindow } = await import('../dist/cua.js');
const { Session } = await import('../dist/session.js');
const { center } = await import('../dist/controls.js');
const driver = new Driver();
const rows = [];
const output = 'e2e-report/native.json';
await mkdir('e2e-report', { recursive: true });
async function trial(panel) {
  const proc = spawn(join(process.env.SystemRoot, 'System32', 'rundll32.exe'), ['shell32.dll,Control_RunDLL', panel], { stdio: 'ignore', windowsHide: true });
  const pid = proc.pid;
  assert.ok(pid);
  const signal = AbortSignal.timeout(12000);
  let view;
  try {
    let win;
    for (let i = 0; i < 30 && !win; i++) {
      await wait(100);
      win = (await driver.windows(signal, { pid })).find(w => w.pid === pid && w.is_on_screen && w.app_name.toLowerCase() === 'rundll32.exe');
    }
    assert.ok(win, panel + ' not available in an isolated process');
    const window = win.window_id;
    const tabs = async () => {
      const result = await driver.call('get_window_state', { pid, window_id: window, include_screenshot: false, tree_format: 'elements', max_elements: 250 }, signal);
      const tree = result.structuredContent;
      assert.equal(tree.pid, pid);
      assert.equal(tree.window_id, window);
      return tree.elements.filter(e => e.role === 'TabItem');
    };
    const initial = await tabs();
    const target = initial.at(-2);
    assert.ok(target && target.enabled && target.selected === false && target.label);
    const goal = '切換到「' + target.label + '」分頁。';
    view = new LiveWindow({ pid, window, driver });
    const perform = view.perform.bind(view);
    let clicks = 0;
    view.perform = async (step, turn, learned, item, receipt) => {
      assert.ok(!clicks && step.kind === 'click' && !step.hold.length);
      assert.ok(item?.selectable && item.role === 'TabItem' && item.label === target.label);
      assert.deepEqual(step.at, center(item.rect));
      clicks++;
      await perform(step, turn, learned, item, receipt);
    };
    await withRouter(async res => {
      await wait(350);
      res.end(JSON.stringify(complete([{ done: 'checked', proof: 'tab selected' }])));
    }, async env => {
      const model = async () => ({ url: env.SKYPILOT_BASE_URL + '/responses', model: 'fixture', apiKey: env.SKYPILOT_API_KEY });
      const session = new Session({ model, instructions: '', execute: true, maxTurns: 3, timeoutMs: 8000 }, goal);
      const result = await session.run(signal, async s => {
        await view.connect(s);
        return { kind: 'window', views: new Map([['trial',view]]), open() { throw Error('No other windows'); }, close: () => view.close() };
      });
      view = undefined;
      const check = (await tabs()).filter(e => e.selected);
      assert.deepEqual(check.map(e => e.label), [target.label]);
      assert.equal(clicks, 1);
      assert.equal(result.kind, 'done');
      rows.push({ panel, ...result.metrics });
      console.log(panel, result.metrics.requests, result.metrics.elapsedMs);
    });
  } finally {
    await view?.close().catch(() => {});
    if (proc.exitCode === null) proc.kill();
  }
}
try {
  for (let round = 0; round < 4; round++) for (const panel of ['main.cpl','mmsys.cpl']) await trial(panel);
  await writeFile(output, JSON.stringify(rows, null, 2));
} finally {
  await driver.close();
  await rm(home, { recursive: true, force: true });
}
