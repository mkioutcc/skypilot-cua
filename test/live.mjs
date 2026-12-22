import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { loadModel } from '../dist/config.js';
import { withPanel } from './fixture.mjs';
import { invoke, withMcp } from './client.mjs';

const { values } = parseArgs({ options: {
  via: { type: 'string', default: 'cli' }, model: { type: 'string' }, effort: { type: 'string' },
  'key-env': { type: 'string' }, provider: { type: 'string' }, config: { type: 'string' },
} });
assert.ok(['mcp', 'cli'].includes(values.via), 'Use --via cli or --via mcp.');
const config = await loadModel(values);
const env = {
  SKYPILOT_MODEL: config.model, SKYPILOT_BASE_URL: config.url, SKYPILOT_API_KEY: config.apiKey,
  SKYPILOT_CONFIG: '', SKYPILOT_PROVIDER: '',
  ...(config.effort ? { SKYPILOT_EFFORT: config.effort } : {}),
};
const goal = 'Click the MINT button once. Read the six-digit Verified number that then appears. Return only the digits in answer. If the number is already visible never click again.';

await withPanel(async ({ events }) => {
  const args = ['--max-turns', '4', '--timeout', '45'];
  let result;
  if (values.via === 'cli') {
    const proc = await invoke(['run', ...args, '--app', 'SkyPilotFixture', goal], env);
    assert.equal(proc.code, 0, proc.error || proc.output);
    result = JSON.parse(proc.output);
  } else {
    await withMcp(args, env, async (client, call) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(t => t.name).sort(), ['desktop_run', 'desktop_status', 'desktop_steer', 'desktop_stop']);
      const res = await call('desktop_run', { goal, apps: [{ app: 'SkyPilotFixture' }] });
      assert.equal(res.isError, false, res.content[0].text);
      result = res.structuredContent;
      assert.equal((await call('desktop_status')).structuredContent.phase, 'idle');
    });
  }
  assert.equal(result.kind, 'done');
  assert.ok(!events.includes('activated'), 'Background control activated the test window.');
  assert.equal(events.length, 2, 'The panel must receive exactly one click.');
  assert.match(events[1], /^click MINT [0-9]{6}$/);
  const code = events[1].split(' ')[2];
  assert.equal(result.answer, code, 'The model must read the new random number, not infer success from a receipt.');
  assert.equal(result.metrics.dispatched, 1);
  assert.ok(result.metrics.updates > 0, 'No Cua preview updates received.');
  console.log(JSON.stringify({ model: config.model, via: values.via, verified: true, ...result.metrics }));
});
