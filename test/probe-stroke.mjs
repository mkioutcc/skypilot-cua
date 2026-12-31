// Temporary: repeats the overlapping stroke scenario and reports why a step was not sent.
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPanel } from './fixture.mjs';
import { invoke } from './client.mjs';
import { complete, withRouter } from './router.mjs';
const scribble = [[110,160],[160,160],[110,172],[160,172],[110,184],[160,184],[110,196],[160,196]];
const overlap = [[135,178],[260,178]];
const cases = { stroke: [[{ stroke: scribble }, { click: [280, 220] }, { stroke: overlap }], 3, 0], drag: [[{ drag: scribble }, { drag: overlap }], 1, 1] };
const rounds = Number(process.argv[2] ?? 60), tally = {}, causes = {};
// Stands in for someone using the mouse: a small nudge at random moments.
if (process.argv[3] === 'mouse') {
  const { device } = await import('../dist/win32.js');
  const nudge = () => { const [x, y] = device.cursor(); device.move([x + (Math.random() < .5 ? -4 : 4), y]); setTimeout(nudge, 300 + Math.random() * 2500); };
  nudge();
}
for (let i = 1; i <= rounds; i++) for (const [name, [batch, sent, interrupted]] of Object.entries(cases)) {
  const home = await mkdtemp(join(tmpdir(), 'skypilot-probe-'));
  await writeFile(join(home, 'settings.json'), JSON.stringify({ log: true }));
  await withPanel(async ({ pid, events }) => withRouter((res, n) => res.end(JSON.stringify(complete(n === 1 ? batch : [{ done: 'drawn', proof: 'Ink visible' }]))), async (env, requests) => {
    const proc = await invoke(['run', '--app', 'SkyPilotFixture', '--title', 'Disposable pad ' + pid, 'draw on the pad'], { ...env, SKYPILOT_HOME: home });
    let r; try { r = JSON.parse(proc.output); } catch { r = { kind: 'unparsed', output: proc.output, error: proc.error }; }
    const downs = events.filter(e => e === 'down').length;
    const ok = r.kind === 'done' && requests.length === 2 && r.metrics.dispatched === sent && r.metrics.interruptedInputs === interrupted && downs === sent;
    const t = tally[name] ??= { ok: 0, bad: 0 }; t[ok ? 'ok' : 'bad']++;
    if (!ok || i === 1) {
      const files = await readdir(join(home, 'logs')).catch(() => []);
      const trace = files.length ? (await readFile(join(home, 'logs', files[0]), 'utf8')).trim().split('\n').map(l => JSON.parse(l)).filter(e => ['step', 'turn', 'look', 'hold'].includes(e.event)) : [];
      console.log(`${ok ? 'SAMPLE' : 'BAD'} ${name} #${i} kind=${r.kind} dispatched=${r.metrics?.dispatched} interrupted=${r.metrics?.interruptedInputs} requests=${requests.length} events=${JSON.stringify(events)}`);
      for (const e of trace) console.log('   ' + JSON.stringify(e));
      if (!ok) for (const e of trace.filter(e => e.cause)) { const k = name + ': ' + e.cause + ' / ' + e.delivery; causes[k] = (causes[k] ?? 0) + 1; }
      if (r.kind !== 'done') console.log('   ' + JSON.stringify(r).slice(0, 600));
    }
  }), 'stroke');
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
console.log('TALLY ' + JSON.stringify(tally));
console.log('CAUSES ' + JSON.stringify(causes));
process.exit(0);
