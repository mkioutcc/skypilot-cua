// Usage after build: node test/responsiveness.mjs LABEL [RUNS] [MODEL_MS] [cli|mcp]
// Real WinForms events, fresh window each time, isolated local Responses endpoint.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { invoke, withMcp } from './client.mjs';
import { withPanel } from './fixture.mjs';
import { stream, told, withRouter } from './router.mjs';

const [label = 'current', count = '8', latency = '350', client = 'cli'] = process.argv.slice(2);
assert.match(label, /^[a-zA-Z0-9_-]+$/);
assert.ok(Number.isInteger(+count) && +count > 0 && +count <= 100);
assert.ok(Number.isInteger(+latency) && +latency >= 0 && +latency <= 5000);
assert.ok(['cli', 'mcp'].includes(client));
const root = 'e2e-report/freefall';
const app = 'SkyPilotFixture';
const fields = [{ field: 'City', text: 'Taipei' }, { field: 'District', text: 'Beitou' }];
const cases = [
  ['single', '切換到「Details」分頁。', ['tab Details']],
  ['double', '依序切換到「Overview」、「Details」分頁。', ['tab Overview', 'tab Details']],
  ['fields', '在「City」欄位輸入「Taipei」，在「District」欄位輸入「Beitou」。', ['city Taipei', 'district Beitou']],
  ['mint', 'Click MINT once.', ['click MINT']],
  ['flow', 'Visit Overview and Details', ['tab Overview', 'tab Details']],
];
const results = [];
let reply;

async function measure(run) {
  for (let i = 0; i < +count; i++) for (const [type, goal, expected] of cases) {
    const layout = type === 'fields' ? 'profileVisible' : type === 'mint' ? '' : i % 2 ? 'moved' : 'normal';
    await withPanel(async ({ events }) => {
      let requests = 0;
      const observed = () => events.slice(1).map(e => e.replace(/MINT \d+$/, 'MINT'));
      reply = async (res, req) => {
        const row = told(req).split('\n').find(s => /^v\d+\.\d+ Button .*"MINT"/.test(s));
        const first = type === 'fields' ? { flow: fields } :
          type === 'mint' ? (row ? { click: { ref: row.split(' ')[0] } } : { ask: 'Missing button' }) :
          { flow: expected.map(s => ({ select: s.slice(4) })) };
        const step = ++requests === 1 && events.length === 1 ? first :
          JSON.stringify(observed()) === JSON.stringify(expected) ? { done: 'Checked', proof: 'Fixture result' } : { ask: 'Unexpected state' };
        await delay(+latency);
        await stream(res, [step]);
      };
      const start = performance.now();
      let firstEventMs = null;
      const watch = setInterval(() => {
        if (firstEventMs === null && events.some(e => /^(tab|city|click) /.test(e))) firstEventMs = Math.round(performance.now() - start);
      }, 2);
      let result;
      try { result = await run(goal); }
      finally { clearInterval(watch); }
      const wallMs = Math.round(performance.now() - start);
      const ok = result.kind === 'done' && result.metrics.foregroundLoans === 0 && firstEventMs !== null &&
        JSON.stringify(observed()) === JSON.stringify(expected);
      results.push({ i, type, layout, client, latency: +latency, ok, observed: observed(), firstEventMs, wallMs, ...result.metrics });
      console.log(i, type, firstEventMs, wallMs, requests, ok ? 'ok' : JSON.stringify({ observed: observed(), result }));
      await writeFile(join(root, label + '.json'), JSON.stringify(results, null, 2));
    }, layout);
  }
}

const home = await mkdtemp(join(tmpdir(), 'sky-speed-'));
try {
  await mkdir(root, { recursive: true });
  await withRouter((res, _n, req) => reply(res, req), async model => {
    const env = { ...model, SKYPILOT_HOME: home, SKYPILOT_TRANSPORT: 'http' };
    if (client === 'mcp') {
      await withMcp(['--max-turns', '5'], env, (_client, call) =>
        measure(async goal => (await call('desktop_run', { goal, apps: [{ app }] })).structuredContent));
    } else {
      await measure(async goal => JSON.parse((await invoke(['run', '--app', app, '--max-turns', '5', goal], env)).output));
    }
  });
  assert.equal(results.filter(r => !r.ok).length, 0, 'See failed fixture events in the report');
} finally { await rm(home, { recursive: true, force: true }); }
