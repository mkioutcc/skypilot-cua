#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { AgentError } from './agent-error.js';
import type { Targets } from './contract.js';
import type { Running, Settings } from './host.js';
import { version } from './version.js';

const help = `SkyPilot ${version} • talk to your computer, watch it work

  skypilot app                         Open the desktop app (Windows)
  skypilot setup --harness pi          Add the MCP server and Skill to Pi
  skypilot uninstall --harness pi      Remove Pi’s integration, not the app
  skypilot doctor                      Check driver, model settings and app without capturing a screen
  skypilot run "Read the result in Excel"
  skypilot run --app Notepad "Type Hello"
  skypilot run --app ego-lite --title "space:Research/p1" "往下捲動"
  skypilot memory on | off | list | forget ID | forget-method ID | clear   Local learning (off by default)
  skypilot status | stop               Inspect or interrupt the current task
  skypilot mcp                         Start the MCP server over stdio

App:     --background starts it in the notification area, --quit closes it
Setup and uninstall require --harness: pi, claude, codex, droid, cursor, opencode, antigravity
         Use --harness pi,claude to select both. Preview with --dry-run.
         --mcp-only or --skill-only limits changes. --update-skill is for setup only.
         All except Claude Code share ~/.agents/skills/skypilot. The last uninstall removes it.
Targets: name an app in your task or use --app NAME [--title TEXT].
         --pid N or --target name=PID pins a process (plan only unless --execute).
Model:   SKYPILOT_MODEL, SKYPILOT_BASE_URL and SKYPILOT_API_KEY
         or --model ID [--config FILE [--provider ID] [--key-env NAME]] [--effort LEVEL]
         --effort adaptive lets the same model choose low, medium or high for the next turn
Optional limits: --max-turns N (2-200), --timeout SECONDS (5-3600). No task limits by default.

--plan shows the next steps without input. Windows uses the selected window and takes
focus for typing or pixel-only input. Use --background to forbid focus changes, or
--foreground to start on screen.
Stop a task with Ctrl+C, skypilot stop, or Esc twice while the desktop app runs.
While a task runs, type a correction and press Enter to steer.`;

async function parseTargets(pid?: string, targets?: string[]): Promise<Targets> {
  const { aliasSchema, pidSchema } = await import('./contract.js');
  if ((pid !== undefined) === (targets !== undefined)) throw new AgentError('Specify either --pid or --target name=PID.');
  const entries = targets ?? [`app=${pid}`];
  if (entries.length > 4) throw new AgentError('Use at most four explicit targets.');
  const parsed = entries.map(entry => {
    const [name, id, ...rest] = entry.split('=');
    const alias = aliasSchema.safeParse(name);
    const number = pidSchema.safeParse(Number(id));
    if (rest.length || !alias.success || !number.success || !id || !/^\d+$/.test(id)) throw new AgentError('Expected a simple alias and a positive numeric PID.');
    return { alias: alias.data, pid: number.data };
  });
  const [first, ...others] = parsed;
  if (!first || new Set(parsed.map(t => t.alias)).size !== parsed.length || new Set(parsed.map(t => t.pid)).size !== parsed.length) {
    throw new AgentError('Targets need distinct names and PIDs.');
  }
  return [first, ...others];
}

function limit(raw: string, min: number, max: number) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new AgentError(`Expected an integer in ${min}..${max}.`);
  return n;
}

function argumentsFromHost() {
  try {
    return parseArgs({ allowPositionals: true, options: {
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      foreground: { type: 'boolean' }, background: { type: 'boolean' }, quit: { type: 'boolean' }, execute: { type: 'boolean' }, plan: { type: 'boolean' }, app: { type: 'string' }, title: { type: 'string' },
      harness: { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' },
      'mcp-only': { type: 'boolean' }, 'skill-only': { type: 'boolean' }, 'update-skill': { type: 'boolean' },
      pid: { type: 'string' }, target: { type: 'string', multiple: true },
      'key-env': { type: 'string' }, model: { type: 'string' }, config: { type: 'string' }, provider: { type: 'string' }, effort: { type: 'string' },
      'max-turns': { type: 'string' }, timeout: { type: 'string' }, patience: { type: 'string', default: '100' },
    } });
  } catch {
    throw new AgentError('Invalid option. Run skypilot --help.');
  }
}

async function app(options: { background?: boolean; quit?: boolean }) {
  const { ask, reachable } = await import('./control.js');
  if (options.quit) return console.log(await ask({ op: 'quit' }) ? 'SkyPilot closed.' : 'SkyPilot is not running.');
  if (process.platform !== 'win32') throw new AgentError('The desktop app supports Windows only for now. skypilot run and skypilot mcp work here.');
  if (await reachable()) {
    if (!options.background) await ask({ op: 'show' });
    return;
  }
  const { ensureApp, startApp } = await import('./host.js');
  const executable = await ensureApp();
  if (!executable || !await startApp(executable, options.background ? ['--background'] : [])) throw new AgentError('The desktop app did not start. Run skypilot doctor.');
}

async function main() {
  const { values, positionals: [command, ...args] } = argumentsFromHost();
  if (values.version) return console.log(version);
  if (values.help || !command || command === 'help') return console.log(help);
  if (command === 'memory') {
    const { manageMemory } = await import('./memory.js');
    return console.log(JSON.stringify(manageMemory(args), null, 2));
  }
  if (command === 'setup' || command === 'uninstall') {
    if (args.length) throw new AgentError(`Use skypilot ${command} --harness pi to select Pi.`);
    const { setup } = await import('./setup.js');
    await setup(command, values);
    if (command === 'uninstall') return;
    // Tasks from agents then start at once instead of waiting for a download.
    if (process.platform === 'win32' && !values['dry-run'] && !values['skill-only'] && process.env.SKYPILOT_HEADLESS !== '1') {
      const { ensureApp } = await import('./host.js');
      await ensureApp();
    }
    return;
  }
  if (command === 'status' || command === 'stop') {
    const { ask } = await import('./control.js');
    return console.log(JSON.stringify(await ask({ op: command }) ?? { phase: 'idle' }));
  }
  if (command === 'app') return await app(values);
  if (!['run', 'mcp', 'doctor'].includes(command)) throw new AgentError('Unknown command. Run skypilot --help.');
  const { loadModel, doctorModel } = await import('./config.js');
  const { appSchema, goalSchema } = await import('./contract.js');
  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  const targets = values.pid !== undefined || values.target ? await parseTargets(values.pid, values.target) : undefined;
  const ownModel = Boolean(values.model ?? values.config ?? values.provider ?? values.effort);
  if (command === 'doctor') {
    const { LiveWindow } = await import('./cua.js');
    const { canDelegate, installedApp } = await import('./host.js');
    const { reachable } = await import('./control.js');
    const driver = new LiveWindow({ pid: process.pid });
    try {
      const version = await driver.connect(shutdown.signal);
      const { model, modelSource } = await doctorModel(values, canDelegate({ targets, ownModel }) && values['key-env'] === undefined);
      const app = process.platform !== 'win32' ? 'windows only' : await reachable() ? 'running' : installedApp() ? 'installed' : 'not downloaded, run skypilot app';
      console.log(JSON.stringify({ driver: version, model, modelSource, credentials: 'present', app, inference: 'not called' }));
    } finally {
      await driver.close();
    }
    return;
  }
  if (values.execute && values.plan) throw new AgentError('Use either --plan or --execute.');
  if ((values.app || values.title) && (targets || command === 'mcp' || !values.app)) {
    throw new AgentError('Use --app and optional --title only with an unpinned run.');
  }
  const wanted = values.app !== undefined ? appSchema.safeParse({ app: values.app, title: values.title }) : undefined;
  if (wanted && !wanted.success) throw new AgentError('Expected an application name and nonempty title filter.');
  if (values.background && values.foreground) throw new AgentError('Use either --background or --foreground.');
  const settings: Settings = {
    backgroundOnly: values.background,
    targets, model: () => loadModel(values), foreground: values.foreground ?? false, execute: !values.plan && (!targets || Boolean(values.execute)),
    ownModel,
    maxTurns: values['max-turns'] === undefined ? undefined : limit(values['max-turns'], 2, 200),
    timeoutMs: values.timeout === undefined ? undefined : 1000 * limit(values.timeout, 5, 3600),
  };
  if (command === 'mcp') {
    const { serve } = await import('./mcp.js');
    return serve(settings, shutdown.signal, 1000 * limit(values.patience, 1, 3600));
  }
  const goal = goalSchema.safeParse(args.join(' '));
  if (!goal.success) throw new AgentError('Provide a task (1–8000 characters).');
  const { prepare } = await import('./host.js');
  const perform = await prepare(settings);
  shutdown.signal.throwIfAborted();
  let running: Running | undefined;
  const input = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  input?.on('SIGINT', () => shutdown.abort());
  input?.on('line', line => {
    if (line.trim() === '/stop') return shutdown.abort();
    const correction = goalSchema.safeParse(line);
    if (correction.success) {
      try { running?.steer(correction.data); } catch { console.error('Correction rejected.'); }
    }
  });
  try {
    const result = await perform({ goal: goal.data, apps: wanted ? [wanted.data] : undefined, foreground: settings.foreground, from: 'CLI' }, shutdown.signal, r => { running = r; });
    console.log(JSON.stringify(result));
    if (result.kind !== 'done' && result.kind !== 'planned') process.exitCode = 1;
  } finally {
    input?.close();
  }
}

main().catch(error => {
  console.error(error instanceof AgentError ? error.message : error instanceof Error && error.name === 'AbortError' ? 'Stopped.' : 'SkyPilot could not start. Run skypilot doctor.');
  process.exitCode = 1;
});
