// Opt-in only: run in Electron with --live. Only the disposable fixture can receive input.
import { app } from 'electron';
import { writeFile, mkdir } from 'node:fs/promises';
import { withPanel } from './fixture.mjs';
import { Driver, LiveWindow } from '../dist/cua.js';
import { Session } from '../dist/session.js';
import { desktopModel } from '../dist/app/provider.js';
import { loadPreferences } from '../dist/preferences.js';

app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

async function trial() {
  if (!process.argv.includes('--live')) throw new Error('This trial sends test panel images to your configured model. Pass --live to run it.');
  await app.whenReady();
  const model = await desktopModel(loadPreferences(), 'Configure a vision model in the desktop app first.');
  if (process.argv.includes('--low')) model.effort = 'low';
  const tabs = process.argv.includes('--tabs');
  const results = [];
  const driver = new Driver();
  try {
    for (let i = 0; i < 4; i++) {
      await withPanel(async ({ pid, events }) => {
        const session = new Session({ model: async () => model, instructions: '', execute: true, maxTurns: 4, timeoutMs: 45000 },
          tabs ? 'Switch to the "Details" tab.' : 'Click MINT once, read the new six-digit Verified number and return just the digits. Never click again if already visible.');
        const result = await session.run(new AbortController().signal, async signal => {
          const row = (await driver.windows(signal, {pid})).find(w => w.pid === pid && w.app_name === 'SkyPilotFixture.exe');
          if (!row) throw new Error('Missing trial window');
          const view = new LiveWindow({ pid, window: row.window_id, driver });
          await view.connect(signal);
          view.navigation = undefined; // never read or train the user's routes in a benchmark
          if (process.argv.includes('--pixels-only')) {
            // Use identical requests to compare the two transports with a second model turn.
            const observe = view.observe.bind(view);
            view.observe = async (...args) => {
              const frame = await observe(...args);
              frame.controls = undefined;
              return frame;
            };
          }
          const click = view.perform.bind(view);
          let used = false;
          view.perform = async (step, ...args) => {
            if (step.kind !== 'click' || step.hold.length || used) throw new Error('Trial permits one click only.');
            used = true;
            return click(step,...args);
          };
          return { kind: 'window', views: new Map([['panel',view]]), open() { throw new Error('No other windows'); }, close: () => view.close() };
        });
        const passed = result.kind === 'done' && events.length === 2 && (tabs ? events[1] === 'tab Details' :
          events[1] === 'click MINT ' + result.answer && /^[0-9]{6}$/.test(result.answer));
        console.log(i, result.kind, passed, result.metrics.elapsedMs, result.metrics.requests);
        results.push({ passed, kind: result.kind, ...result.metrics });
      }, tabs ? (i % 2 ? 'moved' : 'normal') : '');
      if (results.at(-1).kind === 'failed' && !results.at(-1).dispatched) break;
    }
  } finally { await driver.close(); }
  await mkdir('e2e-report',{recursive:true});
  const mode = tabs ? '-tabs' : process.argv.includes('--pixels-only') ? '-pixels' : process.argv.includes('--low') ? '-low' : '';
  const suffix = process.env.SKYPILOT_TRANSPORT === 'websocket' ? '-ws' : '';
  await writeFile(`e2e-report/cloud${mode}${suffix}.json`, JSON.stringify(results,null,2));
  return results.length === 4 && results.every(r=>r.passed);
}
trial().then(ok => app.exit(ok ? 0 : 1), () => { console.error('Could not run the cloud trial. Check desktop model settings.'); app.exit(1); });
