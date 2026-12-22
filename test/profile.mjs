// A repeatable form workload. A fixture endpoint uses only the abilities advertised by the client.
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { withPanel } from './fixture.mjs';
import { invoke } from './client.mjs';
import { complete, withRouter } from './router.mjs';

const home = await mkdtemp(join(tmpdir(), 'sky-profile-'));
const env = { SKYPILOT_HOME: home, SKYPILOT_HEADLESS: '1' };
const rows = [];
try {
  assert.equal((await invoke(['memory','on'], env)).code, 0);
  for (const city of ['Taipei','Tainan','Hsinchu','Taichung','Kaohsiung','Keelung']) {
    const district = 'Area' + rows.length;
    const goal = 'Fill "City" with "' + city + '" and "District" with "' + district + '".';
    await withPanel(async ({ events }) => {
      await withRouter(async (res, n, request) => {
        const field = { field: 'City', text: city };
        const next = { field: 'District', text: district };
        const flow = [{ select: 'Overview' }, field];
        if (request.instructions.includes('multiple fields')) flow.push(next);
        const reply = events.includes('district ' + district) ? { done: 'Filled', proof: 'both fields' } :
          events.includes('city ' + city) ? { flow: [next] } : n === 1 ? { flow } : { ask: 'Unverified form' };
        await delay(350);
        res.end(JSON.stringify(complete([reply])));
      }, async model => {
        const proc = await invoke(['run','--app','SkyPilotFixture','--background',goal], { ...model, ...env });
        const result = JSON.parse(proc.output);
        assert.equal(result.kind, 'done', proc.output + JSON.stringify(events));
        assert.equal(events[1], 'tab Overview');
        assert.equal(events.filter(e => e === 'city ' + city).length, 1);
        assert.equal(events.at(-1), 'district ' + district);
        assert.equal(events.includes('activated'), false);
        rows.push(result.metrics);
        console.log(rows.length, result.metrics.requests, result.metrics.elapsedMs, result.metrics.foregroundLoans);
      });
    }, 'profile');
  }
  await mkdir('e2e-report', {recursive:true});
  await writeFile('e2e-report/profile.json', JSON.stringify(rows, null, 2));
} finally { await rm(home, {recursive:true,force:true}); }
