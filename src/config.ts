import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { AgentError } from './contract.js';

const provider = z.object({
  baseUrl: z.string(),
  apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/),
  model: z.string().optional(),
});
const registry = z.object({ providers: z.array(z.unknown()) });
const identity = z.object({ id: z.string() });

export type ModelConfig = { url: string; model: string; apiKey: string; effort?: string; priority?: boolean };
export type ModelOptions = { config?: string; provider?: string; model?: string; effort?: string; 'key-env'?: string };

async function selectedProvider(path: string, id?: string) {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new AgentError('Cannot read model configuration as JSON. Check --config.');
  }
  if (id) {
    const result = registry.safeParse(data);
    const entries = result.data?.providers.filter(x => identity.safeParse(x).data?.id === id);
    if (entries?.length !== 1) throw new AgentError('Expected one provider matching --provider.');
    data = entries[0];
  }
  const selected = provider.safeParse(data);
  if (!selected.success) throw new AgentError('Provider needs baseUrl and apiKeyEnv.');
  return selected.data;
}

const execute = promisify(execFile);

async function savedValue(reg: string, name: string) {
  try {
    const { stdout } = await execute(reg, ['query', join('HKCU', 'Environment'), '/v', name], { windowsHide: true, timeout: 2000 });
    return stdout.match(/\bREG_SZ[ \t]+([^\r\n]+)/)?.[1]?.trim();
  } catch {
    return undefined;
  }
}

// A long-lived host can spawn MCP with the environment from before setup.
async function modelEnvironment(options: ModelOptions): Promise<NodeJS.ProcessEnv> {
  const env = process.env;
  if (process.platform !== 'win32' || !env.SystemRoot || options.config || env.SKYPILOT_CONFIG ||
      env.SKYPILOT_API_KEY !== undefined || env.SKYPILOT_BASE_URL !== undefined) return env;
  const reg = join(env.SystemRoot, 'System32', 'reg.exe');
  const [model, baseUrl, apiKey] = await Promise.all([
    savedValue(reg, 'SKYPILOT_MODEL'), savedValue(reg, 'SKYPILOT_BASE_URL'), savedValue(reg, 'SKYPILOT_API_KEY'),
  ]);
  if (!baseUrl || !apiKey) return env;
  return { SKYPILOT_MODEL: env.SKYPILOT_MODEL ?? model, SKYPILOT_BASE_URL: baseUrl,
    SKYPILOT_API_KEY: apiKey, SKYPILOT_EFFORT: env.SKYPILOT_EFFORT, SKYPILOT_PROVIDER: env.SKYPILOT_PROVIDER };
}

async function resolveProvider(options: ModelOptions) {
  const env = await modelEnvironment(options);
  const path = options.config ?? env.SKYPILOT_CONFIG;
  const id = options.provider ?? env.SKYPILOT_PROVIDER;
  if (id && !path) throw new AgentError('Set --config when using --provider.');
  const settings = path ? await selectedProvider(path, id) : {
    baseUrl: env.SKYPILOT_BASE_URL ?? 'https://api.openai.com/v1',
    apiKeyEnv: 'SKYPILOT_API_KEY', model: undefined,
  };
  const model = options.model ?? env.SKYPILOT_MODEL ?? settings.model;
  const authorizedKey = options['key-env'] ?? env.SKYPILOT_KEY_ENV ?? 'SKYPILOT_API_KEY';
  if (path && settings.apiKeyEnv !== authorizedKey) {
    throw new AgentError('Confirm the provider URL and authorize its key variable with --key-env NAME.');
  }

  function credentials() {
    const apiKey = env[settings.apiKeyEnv];
    if (!apiKey?.trim()) throw new AgentError(`Set ${settings.apiKeyEnv} in the host environment.`);
    return { url: modelUrl(settings.baseUrl), apiKey, effort: options.effort ?? env.SKYPILOT_EFFORT };
  }
  return { model, credentials };
}

// The settings screen can list models before one is selected.
export async function loadProvider(options: ModelOptions) {
  const { model, credentials } = await resolveProvider(options);
  return { ...credentials(), model };
}

export async function loadModel(options: ModelOptions): Promise<ModelConfig> {
  const { model, credentials } = await resolveProvider(options);
  if (!model?.trim() || model.length > 180) throw new AgentError('Choose a vision model with --model or SKYPILOT_MODEL.');
  return { ...credentials(), model };
}

/** Mirror desktopModel's saved vs inherited settings without loading Electron or decrypting a key. */
export async function doctorModel(options: ModelOptions, desktop: boolean) {
  const saved = desktop ? (await import('./preferences.js')).loadPreferences().model : undefined;
  if (saved?.key) {
    if (!saved.name.trim()) throw new AgentError('Choose a model in SkyPilot desktop settings.');
    if (saved.baseUrl) modelUrl(saved.baseUrl);
    return { model: saved.name, modelSource: 'desktop' };
  }
  // A desktop model name alone still needs credentials from the configured provider.
  const { model } = await loadModel(saved?.name ? { model: saved.name } : options);
  return { model, modelSource: saved?.name ? 'desktop' : 'cli' };
}

/** The full path is an explicit protocol choice. Never probe another destination with a saved key. */
export const chatEndpoint = (url: string) => url.endsWith('/chat/completions');

export function apiEndpoint(baseUrl: string) {
  if (!URL.canParse(baseUrl)) throw new AgentError('Invalid baseUrl.');
  const endpoint = new URL(baseUrl);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !(endpoint.protocol === 'https:' || (local && endpoint.protocol === 'http:'))) {
    throw new AgentError('Use HTTPS or loopback HTTP without credentials, query or fragment.');
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '');
  return endpoint;
}

export function modelUrl(baseUrl: string) {
  const endpoint = apiEndpoint(baseUrl);
  if (!chatEndpoint(endpoint.pathname) && !endpoint.pathname.endsWith('/responses')) {
    endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/responses';
  }
  return endpoint.href;
}
