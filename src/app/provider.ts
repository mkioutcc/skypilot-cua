import { safeStorage } from 'electron';
import { z } from 'zod';
import { chatEndpoint, loadModel, loadProvider, modelUrl, type ModelConfig } from '../config.js';
import { AgentError } from '../contract.js';
import type { RelayConfig } from '../model.js';
import type { Preferences } from '../preferences.js';

const endpoint = (baseUrl: string) => modelUrl(baseUrl || 'https://api.openai.com/v1');
const decrypt = async (key: string) => (await safeStorage.decryptStringAsync(Buffer.from(key, 'base64'))).result;

/** Resolve the desktop provider only inside the Electron main process. */
export async function desktopModel(preferences: Preferences, missing: string): Promise<RelayConfig> {
  const { name, baseUrl, key } = preferences.model;
  const own: ModelConfig = key ? { url: endpoint(baseUrl), model: name, apiKey: await decrypt(key) } : await loadModel(name ? { model: name } : {});
  if (!own.model) throw new AgentError(missing);
  const { speed, transport, effort } = preferences;
  const fast = preferences.fastModel.trim();
  const relay = { ...own, transport, fastModel: fast && fast !== own.model ? fast : undefined };
  if (speed === 'fastest') return { ...relay, priority: true, effort: 'low' };
  return { ...relay, effort: effort || own.effort };
}

/** Never reuse a stored or inherited key at an edited address. */
export async function connection(saved: Preferences['model'], draft: { baseUrl: string; key?: string }, keyNeeded: string) {
  const baseUrl = draft.baseUrl.trim();
  if (draft.key) return { url: endpoint(baseUrl), apiKey: draft.key };
  if (draft.key === undefined && saved.key) {
    const url = endpoint(saved.baseUrl);
    if (url !== endpoint(baseUrl)) throw new AgentError(keyNeeded);
    return { url, apiKey: await decrypt(saved.key) };
  }
  const inherited = await loadProvider({}).catch(error => {
    if (error instanceof AgentError) throw new AgentError(keyNeeded);
    throw error;
  });
  if (baseUrl && inherited.url !== modelUrl(baseUrl)) throw new AgentError(keyNeeded);
  return inherited;
}

const catalogue = z.object({ data: z.array(z.object({ id: z.string().trim().min(1).max(180) })) });

export async function listModels({ url, apiKey }: Pick<ModelConfig, 'url' | 'apiKey'>) {
  const response = await fetch(new URL(chatEndpoint(url) ? '../models' : 'models', url), {
    headers: { Authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
  }).catch(() => { throw new AgentError('Cannot reach the model service.'); });
  if (!response.ok) throw new AgentError(`HTTP ${response.status}`);
  const body = await response.json().catch(() => { throw new AgentError('Invalid model list.'); });
  const data = catalogue.safeParse(body).data;
  if (!data) throw new AgentError('Invalid model list.');
  return [...new Set(data.data.map(item => item.id))].sort();
}
