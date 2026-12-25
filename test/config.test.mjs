import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadModel } from '../dist/config.js';
import { invoke } from './client.mjs';

test('CLI asks for a model first, then the key once a model is selected', async () => {
  const env = {
    SKYPILOT_CONFIG: '', SKYPILOT_PROVIDER: '', SKYPILOT_MODEL: '', SKYPILOT_API_KEY: '',
    SKYPILOT_BASE_URL: '', SKYPILOT_HEADLESS: '1', SKYPILOT_CHANNEL: 'config-' + process.pid,
  };
  for (const [args, hint] of [[[], /SKYPILOT_MODEL/], [['--model', 'vision'], /SKYPILOT_API_KEY/]]) {
    const result = await invoke(['run', '--plan', ...args, 'inspect'], env);
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.output).reason, hint);
  }
});

test('an explicit process endpoint cannot inherit a key saved for another host', async t => {
  const values = { SKYPILOT_CONFIG: '', SKYPILOT_PROVIDER: '', SKYPILOT_MODEL: 'vision', SKYPILOT_BASE_URL: 'https://unrelated.invalid/v1' };
  for (const key of [...Object.keys(values), 'SKYPILOT_API_KEY']) {
    const original = process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  Object.assign(process.env, values);
  delete process.env.SKYPILOT_API_KEY;
  await assert.rejects(loadModel({}), /Set SKYPILOT_API_KEY/);
});

test('provider JSON cannot choose an unrelated process secret', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skypilot-config-'));
  const config = join(dir, 'provider.json');
  const id = 'local-test';
  const apiKeyEnv = 'UNRELATED_FIXTURE_KEY';
  const previous = process.env.SKYPILOT_KEY_ENV;
  delete process.env.SKYPILOT_KEY_ENV;
  process.env[apiKeyEnv] = 'fixture-only';
  try {
    await writeFile(config, JSON.stringify({ providers: [{ id, baseUrl: 'https://invalid.example/v1', apiKeyEnv }] }));
    const args = { config, provider: id, model: 'vision' };
    await assert.rejects(loadModel(args), /--key-env/);
    await assert.rejects(loadModel({ ...args, 'key-env': 'OTHER' }), /--key-env/);
    const allowed = await loadModel({ ...args, 'key-env': apiKeyEnv });
    assert.equal(allowed.apiKey, 'fixture-only');
    assert.equal(allowed.url, 'https://invalid.example/v1/responses');
  } finally {
    if (previous !== undefined) process.env.SKYPILOT_KEY_ENV = previous;
    delete process.env[apiKeyEnv];
    await rm(dir, { recursive: true, force: true });
  }
});
