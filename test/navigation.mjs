import { strict as assert } from 'node:assert';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withPanel } from './fixture.mjs';
import { invoke } from './client.mjs';
import { complete, withRouter } from './router.mjs';

// Same real Windows task on each run. Only the model endpoint is scripted.
const mode = process.argv[2] ?? 'baseline';
assert.ok(['baseline', 'adaptive'].includes(mode), 'Use baseline or adaptive');
const home = await mkdtemp(join(tmpdir(), 'sky-navigation-'));
const results = [];
const goal = 'Visit Overview then Details. Verify the page is open.';
const reports = 'e2e-report';
await mkdir(reports, {recursive:true});
try {
  const config = { SKYPILOT_HOME: home, SKYPILOT_HEADLESS: '1' };
  if (mode !== 'baseline') assert.equal((await invoke(['memory','on'], config)).code, 0);
  for (const layout of ['normal','moved','normal','moved','normal','moved']) {
    await withPanel(async ({events}) => {
      const coords = layout === 'moved' ? [326,196] : [196,326];
      await withRouter(async (res, n, req) => {
        const screenshot = req.input.at(-1).content[1].image_url.split(',')[1];
        const bytes = Buffer.from(screenshot,'base64');
        await writeFile(join(reports, mode+'-'+results.length+'-'+n+'.png'),bytes);
        const x = coords[events.length - 1];
        await delay(350);
        res.end(JSON.stringify(complete([x ? { click:[x,49] } : { done:'Details', proof:'Verified' }])));
      }, async (env, requests) => {
        const proc = await invoke(['run','--app','SkyPilotFixture','--max-turns','5',goal], {...env,...config});
        const result = JSON.parse(proc.output);
        console.log(layout, requests.length, result.metrics?.elapsedMs, 'ms');
        assert.equal(result.kind, 'done', proc.output);
        const warm = mode === 'adaptive' && results.length > 0;
        assert.equal(requests.length, warm ? 1 : 3);
        if (warm) assert.equal(result.metrics.reusedSteps, 2);
        assert.deepEqual(events.slice(1), ['tab Overview','tab Details']);
        results.push({layout,requests:requests.length,imageBytes:requests.reduce((sum,r)=>sum+Buffer.from(r.input.at(-1).content[1].image_url.split(',')[1],'base64').length,0), ...result.metrics});
      });
    },layout);
  }
  await writeFile(join(reports,mode+'.json'),JSON.stringify(results,null,2));
} finally { await rm(home,{recursive:true,force:true}); }
