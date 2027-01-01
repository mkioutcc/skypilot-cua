import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ModelConfig } from './config.js';
import { ask, hold, reachable, reserveInput, type Delegated } from './control.js';
import { AgentError, type Targets } from './contract.js';
import { loadPreferences } from './preferences.js';
import type { Limits } from './session.js';
import { openTrace } from './trace.js';

export type Settings = Limits & {
  model: () => Promise<ModelConfig>;
  /** The model was chosen for this process alone, so another process must not substitute its own. */
  ownModel: boolean;
  backgroundOnly?: boolean;
  targets?: Targets;
  execute: boolean;
  foreground: boolean;
};
export type Task = Omit<Delegated, 'op' | 'plan' | keyof Limits>;
export type Running = { status: () => unknown; stop: () => void; steer: (text: string) => void };

const require = createRequire(import.meta.url);

/** The Electron binary is downloaded on first use, not with the package. */
export function installedApp() {
  try {
    const root = dirname(require.resolve('electron/package.json'));
    const file = join(root, 'dist', readFileSync(join(root, 'path.txt'), 'utf8').trim());
    return existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

/** Downloads the app runtime if it is not here yet. */
export async function ensureApp() {
  const present = installedApp();
  if (present) return present;
  console.log('Downloading the app runtime once (about 140 MB)…');
  try {
    await import('electron');
  } catch {
    throw new AgentError('The app runtime could not be downloaded. Check the connection and run skypilot app again.');
  }
  return installedApp();
}

export async function startApp(executable: string, args: string[] = []) {
  if (await reachable()) return true;
  const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
  spawn(executable, [fileURLToPath(new URL('app/main.js', import.meta.url)), ...args], { detached: true, stdio: 'ignore', windowsHide: false, env }).unref();
  for (let i = 0; i < 60; i++) {
    await delay(200);
    if (await reachable()) return true;
  }
  return false;
}

export function canDelegate(settings: Pick<Settings, 'targets' | 'ownModel'>) {
  return process.platform === 'win32' && !settings.targets && !settings.ownModel && process.env.SKYPILOT_HEADLESS !== '1';
}

function loadLocal() {
  return Promise.all([import('./cua.js'), import('./ego.js'), import('./session.js'), import('./targets.js')]);
}

/** A correction can arrive with the goal. Load local dependencies before accepting commands. */
export async function prepare(settings: Settings) {
  if (canDelegate(settings)) return perform.bind(null, settings);
  return here.bind(null, await loadLocal(), settings);
}

async function here(local: Awaited<ReturnType<typeof loadLocal>>, settings: Settings, task: Task, signal: AbortSignal, started: (running: Running) => void) {
  const [{ Driver }, { egoRequest, EgoWorld }, { Session }, { Apps, WindowWorld }] = local;
  const page = settings.targets ? undefined : egoRequest(task.goal,task.apps);
  const automatic = !page && settings.execute && !settings.targets && !settings.backgroundOnly && !task.backgroundOnly;
  const trace = loadPreferences().log ? openTrace() : undefined;
  const controls = automatic && process.platform === 'win32' ? (await import('./assist.js')).standalone(trace) : undefined;
  const computer = automatic ? { apps: task.apps, foreground: settings.foreground || task.foreground, lease: controls?.lease } : undefined;
  trace?.('start', { from: 'command line', foreground: settings.foreground || task.foreground,
    backgroundOnly: !!(settings.backgroundOnly || task.backgroundOnly), followUp: false });
  const session = new Session({ computer, trace, model: settings.model, execute: settings.execute, instructions: '', maxTurns: settings.maxTurns, timeoutMs: settings.timeoutMs }, page?.goal ?? task.goal);
  started(session);
  const release = await hold(async request => {
    if (request.op === 'stop') session.stop();
    else if (request.op === 'steer') session.steer(request.text);
    else if (request.op !== 'status') throw new AgentError('SkyPilot is busy with another task. Run skypilot status, or skypilot stop.');
    return session.status();
  });
  const driver = new Driver();
  let unlock;
  try {
    unlock = await reserveInput();
    return await session.run(signal, async inner => {
      if (page) return new EgoWorld(page.target);
      const options = { foreground: !settings.backgroundOnly && !task.backgroundOnly && (settings.foreground || task.foreground), launch: settings.execute,
        auto: controls ?? automatic };
      if (settings.targets) return await WindowWorld.forTargets(settings.targets, options, inner, driver);
      const apps = new Apps(driver);
      if (computer) return WindowWorld.start(apps, task.goal, task.apps ?? [], options, inner);
      const named = task.apps ?? (await apps.named(task.goal, inner)).slice(0,4);
      if (!named.length) throw new AgentError('Name an app for a restricted session.');
      return await WindowWorld.forApps(apps, task.goal, named, options, inner);
    });
  } finally {
    controls?.lease.end();
    unlock?.();
    release();
    await driver.close();
  }
}

/** Runs in the desktop app when possible, so the user sees the work and can take over. */
export async function perform(settings: Settings, task: Task, signal: AbortSignal, started: (running: Running) => void = () => {}): Promise<Record<string, unknown>> {
  if (canDelegate(settings)) {
    const executable = installedApp();
    if (await reachable() || (executable && await startApp(executable, ['--background']))) {
      started({ status: () => ask({ op: 'status' }), stop: () => void ask({ op: 'stop' }), steer: text => void ask({ op: 'steer', text }) });
      const backgroundOnly = settings.backgroundOnly || task.backgroundOnly;
      const result = await ask({ op: 'run', ...task, backgroundOnly, foreground: !backgroundOnly && (settings.foreground || task.foreground),
        plan: !settings.execute, maxTurns: settings.maxTurns, timeoutMs: settings.timeoutMs }, signal);
      if (result) return result;
    }
  }
  return await here(await loadLocal(), settings, task, signal, started);
}
