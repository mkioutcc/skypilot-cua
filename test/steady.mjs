// Same inputs, same simulated model delay, three kinds of windows. Counts model requests and how often
// the target took the foreground, and reads the reasons from the action log. All windows are disposable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Driver } from '../dist/cua.js';
import { device, foreground } from '../dist/win32.js';
import { withMcp } from './client.mjs';
import { withPanel } from './fixture.mjs';
import { stream, withRouter } from './router.mjs';
import { withRemote } from './terminal.mjs';

const think = 1000;
const signal = () => AbortSignal.timeout(5000);
const finished = [{ done: 'Checked', proof: 'Both results are visible' }];
/** What a careful model writes next: every step up to the first result it has to see. */
const typing = (commands, { draft, done, running }) => running ? [{ wait: 300 }] : done >= commands.length ? finished :
  draft === commands[done] ? [{ key: 'enter' }] : draft ? [{ ask: 'Unexpected draft: ' + draft }] : [{ type: commands[done] }, { key: 'enter' }];

/** A shell that only echoes. Its state file is the oracle, nothing it receives is run. */
async function withConsole(use) {
  const folder = await mkdtemp(join(tmpdir(), 'sky-console-'));
  const state = join(folder, 'state.json');
  const title = 'SkyPilot-Trial-' + crypto.randomUUID();
  const system = join(process.env.SystemRoot, 'System32');
  const start = join(folder, 'start.cmd');
  await writeFile(start, `@title ${title}\r\n@"${process.execPath}" "${resolve('test/guest.mjs')}" "${state}"\r\n`);
  const child = spawn(join(system, 'conhost.exe'), [join(system, 'cmd.exe'), '/d', '/q', '/c', start], { detached: true, windowsHide: false, stdio: 'pipe' });
  const driver = new Driver();
  try {
    for (let i = 0; i < 40; i++) {
      await delay(200);
      const row = (await driver.windows(signal())).find(w => w.title.includes(title));
      const read = async () => JSON.parse(await readFile(state, 'utf8'));
      if (row && await read().catch(() => undefined)) return await use({ app: row.app_name.replace(/\.exe$/i, ''), title, window: row.window_id, read });
    }
    throw new Error('No console window.');
  } finally {
    await driver.close();
    child.kill();
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const surfaces = {
  async canvas(use) {
    await withRemote('canvas', async ({ pid, window, check }) => use({ apps: [{ app: 'electron', title: 'Workspace ' + pid }], window,
      goal: '在這個視窗點擊 Click to connect，連上後輸入 uptime 並按 Enter。', inputs: 3,
      next: async () => {
        const state = await check();
        return state.selected ? typing(['uptime'], { draft: state.draft, done: state.commands.length, running: state.running }) : [{ click: [450, 225] }];
      },
      verify: async () => assert.deepEqual((await check()).commands, ['uptime']) }));
  },
  async remote(use) {
    await withRemote('normal', async ({ pid, window, check }) => use({ apps: [{ app: 'electron', title: 'Isolated RDP console ' + pid }], window,
      goal: '在已連線的網頁 RDP 終端依序執行 uptime 和 whoami。', inputs: 4,
      next: async () => { const { draft, commands, running } = await check(); return typing(['uptime', 'whoami'], { draft, done: commands.length, running }); },
      verify: async () => assert.deepEqual((await check()).commands, ['uptime', 'whoami']) }));
  },
  /** The same desktop over a slow connection: a large late repaint after every command. */
  async late(use) {
    const commands = ['uptime', 'whoami', 'hostname', 'uptime', 'whoami'];
    await withRemote('late', async ({ pid, window, check }) => use({ apps: [{ app: 'electron', title: 'Isolated RDP console ' + pid }], window,
      goal: '在已連線的網頁 RDP 終端依序執行 uptime、whoami、hostname、uptime、whoami。', inputs: 2 * commands.length,
      next: async () => { const state = await check(); return typing(commands, { draft: state.draft, done: state.commands.length }); },
      verify: async () => assert.deepEqual((await check()).commands, commands) }));
  },
  async console(use) {
    await withConsole(async ({ app, title, window, read }) => use({ apps: [{ app, title }], window,
      goal: '在這個終端視窗依序輸入 alpha 和 beta。', inputs: 4,
      next: async () => { const { draft, commands } = await read(); return typing(['alpha', 'beta'], { draft, done: commands.length }); },
      verify: async () => assert.deepEqual((await read()).commands, ['alpha', 'beta']) }));
  },
  async ordinary(use) {
    await withPanel(async ({ pid, mint, events }) => {
      const driver = new Driver();
      const [row] = await driver.windows(signal(), { pid });
      await driver.close();
      await use({ apps: [{ app: 'SkyPilotFixture' }], window: row.window_id, goal: 'Click MINT once and check the number.', inputs: 1,
        next: async () => events.some(e => e.startsWith('click ')) ? finished : [{ click: [mint + 130, 250] }],
        verify: async () => assert.equal(events.filter(e => e.startsWith('click ')).length, 1) });
    });
  },
};

/** Someone at the keyboard changes the numbers, and a trial must not interrupt them. */
async function quiet(ms) {
  while (device.idle() < ms) await delay(1000);
}

async function trial(name) {
  const home = await mkdtemp(join(tmpdir(), 'sky-steady-'));
  let row;
  try {
    await writeFile(join(home, 'settings.json'), JSON.stringify({ log: true }));
    await surfaces[name](async ({ apps, goal, window, inputs, next, verify }) => {
      let fronts = 0, last = foreground();
      const watch = setInterval(() => { const now = foreground(); if (now !== last && now === window) fronts++; last = now; }, 4);
      try {
        await withRouter(async (res, _n) => {
          await delay(think);
          if (!res.destroyed) await stream(res, await next());
        }, async env => {
          await withMcp([], { ...process.env, ...env, SKYPILOT_HOME: home }, async (_client, call) => {
            const { structuredContent: result } = await call('desktop_run', { goal, apps }, { timeout: 90000 });
            const { requests, cancelledRequests, elapsedMs, dispatched, modelMs, observeMs, inputMs } = result.metrics ?? {};
            row = { name, kind: result.kind, reason: result.reason, inputs, dispatched, requests, cancelledRequests, fronts, elapsedMs, modelMs, observeMs, inputMs };
          });
        });
      } finally { clearInterval(watch); }
      if (row.kind === 'done') await verify();
    });
    const folder = join(home, 'logs');
    const log = (await Promise.all((await readdir(folder)).map(f => readFile(join(folder, f), 'utf8')))).join('').trim().split('\n').map(line => JSON.parse(line));
    row.ended = log.filter(e => e.event === 'turn').map(e => e.ended);
    row.routes = log.filter(e => e.event === 'step').map(e => e.route);
    if (name === 'canvas') {
      assert.equal(row.kind, 'done');
      assert.deepEqual(row.routes, ['foreground', 'foreground', 'foreground']);
    }
    return row;
  } catch (err) {
    const folder = join(home, 'logs');
    for (const file of await readdir(folder).catch(() => [])) console.error(await readFile(join(folder, file), 'utf8'));
    throw err;
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 4 }); }
}

const [label = 'steady', rounds = '3', ...names] = process.argv.slice(2);
const rows = [];
await mkdir('e2e-report', { recursive: true });
for (const name of names.length ? names : Object.keys(surfaces)) {
  for (let i = 0; i < Number(rounds); i++) {
    await quiet(Number(process.env.QUIET_MS ?? 4000));
    const row = await trial(name);
    rows.push(row);
    console.log(JSON.stringify(row));
    await writeFile(`e2e-report/${label}.json`, JSON.stringify(rows, null, 2));
  }
}
process.exit(0);
