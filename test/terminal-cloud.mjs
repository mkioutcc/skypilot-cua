// Opt in only. Uses the existing Responses provider; only a synthetic Chromium
// window is shared. The guest is offline and merely paints a scripted response.
import { app } from 'electron';
import { mkdir, writeFile } from 'node:fs/promises';
import { desktopModel } from '../dist/app/provider.js';
import { loadPreferences } from '../dist/preferences.js';
import { trial } from './terminal.mjs';
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.whenReady().then(async () => {
  if (!process.argv.includes('--live')) throw Error('This test requires --live');
  const model = await desktopModel(loadPreferences(), 'Set up a model first.');
  await mkdir('e2e-report', {recursive:true});
  const direct = process.argv.includes('--direct');
  const result = await trial(direct ? 'direct' : 'normal', model);
  await writeFile(direct ? 'e2e-report/terminal-direct.json' : 'e2e-report/terminal-cloud.json', JSON.stringify(result,null,2));
  app.exit(0);
}).catch(() => { console.error('Could not verify the offline terminal trial.'); app.exit(1); });
