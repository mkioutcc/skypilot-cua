import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadModel } from '../dist/config.js';
import { invoke } from './client.mjs';

test('doctor checks the saved desktop model offline and respects explicit CLI settings', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'skypilot-doctor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    SKYPILOT_HOME: dir, SKYPILOT_CHANNEL: 'doctor-' + process.pid, SKYPILOT_HEADLESS: '',
    SKYPILOT_CONFIG: '', SKYPILOT_PROVIDER: '', SKYPILOT_MODEL: 'cli-model',
    SKYPILOT_API_KEY: 'cli-secret', SKYPILOT_BASE_URL: 'https://provider.invalid/v1',
  };
  const save = model => writeFile(join(dir, 'settings.json'), JSON.stringify({ model }));
  const check = async (args, overrides = {}) => {
    const result = await invoke(['doctor', ...args], { ...env, ...overrides });
    assert.doesNotMatch(result.output + result.error, /cli-secret|opaque-secret|provider\.invalid/);
    return result;
  };
  // Deliberately not decryptable. A settings check must not require a working credential.
  await save({ name: 'desktop-model', key: 'opaque-secret', baseUrl: 'https://provider.invalid/v1' });
  const desktop = await check([]);
  assert.equal(desktop.code, 0, desktop.error);
  const report = JSON.parse(desktop.output);
  assert.equal(report.model, 'desktop-model');
  assert.equal(report.modelSource, 'desktop');
  assert.equal(report.credentials, 'present');
  assert.equal(report.inference, 'not called');
  assert.notEqual(report.app, 'running');
  const explicit = await check(['--model', 'override']);
  assert.equal(JSON.parse(explicit.output).model, 'override');
  const standalone = await check([], { SKYPILOT_HEADLESS: '1' });
  assert.equal(JSON.parse(standalone.output).model, 'cli-model');
  await save({ name: 'desktop-model', key: 'opaque-secret', baseUrl: 'https://provider.invalid/?key=opaque-secret' });
  assert.equal((await check([])).code, 1);
  await save({ name: 'desktop-model' });
  assert.match((await check([], { SKYPILOT_API_KEY: '' })).error, /SKYPILOT_API_KEY/);
  assert.equal(JSON.parse((await check([])).output).model, 'desktop-model');
  await save({});
  assert.equal(JSON.parse((await check([])).output).modelSource, 'cli');
});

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
