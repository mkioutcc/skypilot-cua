import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { AgentError } from './contract.js';

export type Harness = {
  id: string;
  executable: string;
  config: string;
  skills: string;
  root: string;
};

export function harnesses(): Harness[] {
  const home = homedir();
  const env = process.env;
  const pi = env.PI_CODING_AGENT_DIR || join(home, '.pi/agent');
  const claude = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const codex = env.CODEX_HOME || join(home, '.codex');
  const oc = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  const openConfig = existsSync(join(oc, 'opencode.jsonc')) ? 'opencode.jsonc' : 'opencode.json';
  const local = (id: string, root: string, config: string, executable = id, skills = join(root, 'skills')) =>
    ({ id, executable, root, config, skills });
  return [
    local('pi', pi, join(pi, 'mcp.json')),
    local('claude', claude, env.CLAUDE_CONFIG_DIR ? join(claude, '.claude.json') : join(home, '.claude.json')),
    local('codex', codex, join(codex, 'config.toml'), 'codex', join(home, '.agents/skills')),
    local('droid', join(home, '.factory'), join(home, '.factory/mcp.json')),
    local('cursor', join(home, '.cursor'), join(home, '.cursor/mcp.json')),
    local('opencode', oc, join(oc, openConfig)),
    local('antigravity', join(home, '.gemini/antigravity'), join(home, '.gemini/config/mcp_config.json'), 'agy'),
  ];
}

export function detected(h: Harness) {
  if (existsSync(h.root) || existsSync(h.config)) return true;
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  return (process.env.PATH ?? '').split(delimiter).some(dir =>
    isAbsolute(dir) && suffixes.some(ext => existsSync(join(dir, h.executable + ext))));
}

const launch = { command: process.execPath, args: [fileURLToPath(new URL('./cli.js', import.meta.url)), 'mcp'] };
const modelEnv = ['SKYPILOT_API_KEY', 'SKYPILOT_BASE_URL', 'SKYPILOT_MODEL', 'SKYPILOT_EFFORT',
  'SKYPILOT_CONFIG', 'SKYPILOT_PROVIDER', 'SKYPILOT_KEY_ENV', 'SKYPILOT_DRIVER'];

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entry(root: unknown, path: string[]): unknown {
  let v = root;
  for (const part of path) {
    if (!object(v)) throw new AgentError('MCP configuration must be an object.');
    if (!Object.hasOwn(v, part)) return undefined;
    v = v[part];
  }
  return v;
}

function alreadyInstalled(existing: unknown, expected: unknown) {
  if (existing === undefined) return false;
  if (object(existing) && isDeepStrictEqual({ ...existing }, expected)) return true;
  throw new AgentError('A different skypilot entry already exists. Kept the original.');
}

function addCodex(text: string) {
  const config = parseToml(text);
  const server = { ...launch, env_vars: modelEnv, tool_timeout_sec: 150 };
  const path = ['mcp_servers', 'skypilot'];
  if (alreadyInstalled(entry(config, path), server)) return text;
  const addition = stringifyToml({ mcp_servers: { skypilot: server } });
  const output = (text ? text.trimEnd() + '\n\n' : '') + addition;
  if (!alreadyInstalled(entry(parseToml(output), path), server)) throw new AgentError('Could not verify Codex configuration.');
  return output;
}

function addJson(id: string, text: string) {
  const errors: ParseError[] = [];
  const document = text.trim() ? text : '{}\n';
  const root: unknown = parse(document, errors, { allowTrailingComma: true });
  if (errors.length || !object(root)) throw new AgentError('Invalid JSON or JSONC configuration.');
  let path = ['mcpServers', 'skypilot'];
  let server: Record<string, unknown> = { ...launch, type: 'stdio' };
  if (id === 'pi') server = { ...launch, exposure: 'direct', timeout: 150 };
  if (id === 'antigravity') server = launch;
  if (id === 'opencode') {
    const v1 = object(root.mcp) && Object.keys(root.mcp).length !== 0 && !Object.hasOwn(root.mcp, 'servers');
    path = v1 ? ['mcp', 'skypilot'] : ['mcp', 'servers', 'skypilot'];
    server = { type: 'local', command: [launch.command, ...launch.args],
      ...(v1 ? { enabled: true, timeout: 150000 } : { disabled: false, codemode: false }) };
  }
  if (alreadyInstalled(entry(root, path), server)) return text;
  const eol = document.includes('\r\n') ? '\r\n' : '\n';
  const edits = modify(document, path, server, { formattingOptions: { tabSize: 2, insertSpaces: true, eol } });
  const output = applyEdits(document, edits);
  const updated: unknown = parse(output, errors, { allowTrailingComma: true });
  if (errors.length || !alreadyInstalled(entry(updated, path), server)) throw new AgentError('Could not verify MCP registration.');
  return output;
}

export function register(h: Harness, original: string) {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = original.slice(bom.length);
  try {
    return bom + (h.id === 'codex' ? addCodex(text) : addJson(h.id, text));
  } catch (err) {
    const problem = err instanceof AgentError ? err.message : 'Cannot safely edit this configuration.';
    throw new AgentError(`${h.config}: ${problem}`);
  }
}
