import { safeStorage } from 'electron';
import { loadModel, responsesUrl, type ModelConfig } from '../config.js';
import { AgentError } from '../contract.js';
import type { Preferences } from '../preferences.js';

/** Resolve the desktop provider only inside the Electron main process. */
export async function desktopModel(preferences: Preferences, missing: string): Promise<ModelConfig> {
  const { name, baseUrl, key } = preferences.model;
  const own = key ? { url: responsesUrl(baseUrl || 'https://api.openai.com/v1'), model: name, apiKey: (await safeStorage.decryptStringAsync(Buffer.from(key, 'base64'))).result } : await loadModel(name ? { model: name } : {});
  if (!own.model) throw new AgentError(missing);
  return preferences.speed === 'fastest' ? { ...own, priority: true, effort: 'low' } : own;
}
