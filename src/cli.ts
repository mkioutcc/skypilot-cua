#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { loadModel } from './config.js';
import { AgentError, aliasSchema, goalSchema, pidSchema, type Target } from './contract.js';
import { LiveWindow } from './cua.js';
import { Run, type Settings } from './run.js';
import { control, withLease } from './control.js';
import { serve } from './mcp.js';

const help = `SkyPilot • vision-only desktop agent

  skypilot doctor [model options]       Check driver capabilities without capturing a screen
  skypilot run --pid 1234 "goal"        Plan one batch without input
  skypilot run --pid 1234 --execute "goal"
  skypilot mcp --pid 1234 [--execute]   Serve four tools over stdio
  skypilot status | stop                Inspect or stop an active local run

Targets: --pid N or --target name=PID [--target name=PID ...] (up to 4)
Model:   --model ID [--config FILE [--provider ID] [--key-env NAME]] [--effort low]
         or SKYPILOT_MODEL, SKYPILOT_BASE_URL and SKYPILOT_API_KEY
Limits:  --max-turns 12 (2-60), --timeout 120 (seconds, 5-600)

Even a plan sends selected window images to the model. Use disposable windows.
Input stays in the background. Use Ctrl+C or skypilot stop to interrupt.
During interactive runs, type a correction and press Enter to steer.`;

function parseTargets(pid?: string, targets?: string[]): [Target, ...Target[]] {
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
      help: { type: 'boolean', short: 'h' }, execute: { type: 'boolean' },
      pid: { type: 'string' }, target: { type: 'string', multiple: true },
      'key-env': { type: 'string' }, model: { type: 'string' }, config: { type: 'string' }, provider: { type: 'string' }, effort: { type: 'string' },
      'max-turns': { type: 'string', default: '12' }, timeout: { type: 'string', default: '120' },
    } });
  } catch {
    throw new AgentError('Invalid option. Run skypilot --help.');
  }
}

async function main() {
  const { values, positionals: [command, ...args] } = argumentsFromHost();
  if (values.help || !command || command === 'help') return console.log(help);
  if (command === 'status' || command === 'stop') return console.log(JSON.stringify(await control(command)));
  if (!['run', 'mcp', 'doctor'].includes(command)) throw new AgentError('Unknown command. Run skypilot --help.');
  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  if (command === 'doctor') {
    const driver = new LiveWindow(shutdown.signal);
    try {
      const version = await driver.connect(process.pid);
      const model = await loadModel(values);
      console.log(JSON.stringify({ driver: version, preview: 'subscribed', model: model.model, credentials: 'present', inference: 'not called' }));
    } finally {
      await driver.close();
    }
    return;
  }
  const settings: Settings = {
    targets: parseTargets(values.pid, values.target), model: await loadModel(values), execute: values.execute ?? false,
    maxTurns: limit(values['max-turns'], 2, 60), timeoutMs: 1000 * limit(values.timeout, 5, 600),
  };
  if (command === 'mcp') return serve(settings, shutdown.signal);
  const goal = goalSchema.safeParse(args.join(' '));
  if (!goal.success) throw new AgentError('Provide a task (1–4000 characters).');
  const run = new Run(settings);
  const input = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  input?.on('SIGINT', () => run.stop());
  input?.on('line', line => {
    if (line.trim() === '/stop') return run.stop();
    const correction = goalSchema.safeParse(line);
    if (correction.success) {
      try { run.steer(correction.data); } catch { console.error('Correction rejected.'); }
    }
  });
  try {
    const result = await withLease(run, () => run.execute(goal.data, shutdown.signal));
    console.log(JSON.stringify(result));
    if (result.kind !== 'done' && result.kind !== 'planned') process.exitCode = 1;
  } finally {
    input?.close();
  }
}

main().catch(error => {
  console.error(error instanceof AgentError ? error.message : 'SkyPilot could not start. Check configuration and driver.');
  process.exitCode = 1;
});
