import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/** These tests open windows, move the pointer and press keys, so they stay off a computer in use. */
export const desktop = process.platform === 'win32' && !!(process.env.CI || process.env.SKYPILOT_TEST_DESKTOP);
export const skipDesktop = !desktop && 'Opens windows. Runs on GitHub, or on Windows with SKYPILOT_TEST_DESKTOP=1.';

/**
 * What a model that looks at the panel does next. SkyPilot asks again whenever the view changed, so counting requests is not enough.
 */
export const nextStep = ({ mint, events }, done) => events.some(e => e.startsWith('click ')) ? done : { click: [mint + 130, 250] };

export async function withPanel(use, mode = '') {
  if (process.platform !== 'win32') throw new Error('The live panel needs Windows.');
  const dir = await mkdtemp(join(tmpdir(), 'skypilot-trial-'));
  const exe = join(dir, 'SkyPilotFixture.exe');
  let app;
  try {
    const csc = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    execFileSync(csc, ['/nologo', '/target:winexe', '/out:' + exe, fileURLToPath(new URL('Panel.cs', import.meta.url))], { windowsHide: true });
    app = spawn(exe, mode ? [mode] : [], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: app.stdout });
    const events = [], times = [];
    lines.on('line', line => { events.push(line); times.push(performance.now()); });
    const [ready] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
    if (!ready.startsWith('ready ')) throw new Error('Test window did not initialize.');
    const change = async () => {
      const response = once(lines, 'line', { signal: AbortSignal.timeout(4000) });
      app.stdin.write('change\n');
      if ((await response)[0] !== 'changed') throw new Error('Fixture update not acknowledged.');
    };
    await use({ pid: app.pid, mint: Number(ready.split(' ')[1]), events, times, change });
  } finally {
    if (app?.pid && app.exitCode === null && !app.signalCode) {
      const closed = once(app, 'close');
      app.kill();
      await closed;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
