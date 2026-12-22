import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { applyEdits, findNodeAtLocation, modify, parse, parseTree, stripComments, type ParseError } from 'jsonc-parser';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { AgentError } from './contract.js';

export type Harness = {
  id: string;
  config: string;
  privateSkills: string;
};

export function harnesses(): Harness[] {
  const home = homedir();
  const env = process.env;
  const pi = env.PI_CODING_AGENT_DIR || join(home, '.pi/agent');
  const claude = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const codex = env.CODEX_HOME || join(home, '.codex');
  const oc = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  const openConfig = existsSync(join(oc, 'opencode.jsonc')) ? 'opencode.jsonc' : 'opencode.json';
  const local = (id: string, root: string, config: string) => ({ id, config, privateSkills: join(root, 'skills') });
  return [
    local('pi', pi, join(pi, 'mcp.json')),
    local('claude', claude, env.CLAUDE_CONFIG_DIR ? join(claude, '.claude.json') : join(home, '.claude.json')),
    local('codex', codex, join(codex, 'config.toml')),
    local('droid', join(home, '.factory'), join(home, '.factory/mcp.json')),
    local('cursor', join(home, '.cursor'), join(home, '.cursor/mcp.json')),
    local('opencode', oc, join(oc, openConfig)),
    local('antigravity', join(home, '.gemini/antigravity'), join(home, '.gemini/config/mcp_config.json')),
  ];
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

function editCodex(text: string, remove: boolean) {
  const config = parseToml(text);
  const server = { ...launch, env_vars: modelEnv, tool_timeout_sec: 150 };
  const path = ['mcp_servers', 'skypilot'];
  if (alreadyInstalled(entry(config, path), server) !== remove) return text;
  const addition = stringifyToml({ mcp_servers: { skypilot: server } });
  if (remove) {
    // Remove only the block we wrote. Re-serializing the whole file would lose comments.
    const block = addition.trimEnd();
    const crlf = block.replaceAll('\n', '\r\n');
    const match = text.includes(block) ? block : crlf;
    const start = text.indexOf(match);
    if (start < 0 || start !== text.lastIndexOf(match)) throw new AgentError('Codex reformatted the SkyPilot block. Remove [mcp_servers.skypilot] manually.');
    const output = text.slice(0, start) + text.slice(start + match.length).replace(/^\r?\n/, '');
    if (entry(parseToml(output), path) !== undefined) throw new AgentError('Could not verify Codex removal.');
    return output;
  }
  const output = (text ? text.trimEnd() + '\n\n' : '') + addition;
  if (!alreadyInstalled(entry(parseToml(output), path), server)) throw new AgentError('Could not verify Codex configuration.');
  return output;
}

// Preserve comments around neighbouring servers, including JSONC trailing commas.
function removeProperty(document: string, path: string[]) {
  const tree = parseTree(document, [], { allowTrailingComma: true });
  const prop = tree && findNodeAtLocation(tree, path)?.parent;
  const parent = prop?.parent;
  const siblings = parent?.children;
  if (!prop || !parent || !siblings) throw new AgentError('Cannot locate the SkyPilot entry.');
  const end = prop.offset + prop.length;
  const startOfLine = document.lastIndexOf('\n', prop.offset) + 1;
  const lineBreak = /^\r?\n/.exec(document.slice(end));
  const wholeLine = lineBreak && !document.slice(startOfLine, prop.offset).trim();
  const start = wholeLine ? startOfLine : prop.offset;
  const stop = wholeLine ? end + lineBreak[0].length : end;
  const edits = [{ offset: start, length: stop - start, content: '' }];
  const index = siblings.indexOf(prop);
  const previous = siblings[index - 1];
  const next = siblings[index + 1];
  const trailing = document.slice(end, next?.offset ?? parent.offset + parent.length);
  const comma = stripComments(trailing, ' ').indexOf(',');
  if (comma >= 0) {
    edits.push({ offset: end + comma, length: 1, content: '' });
  } else if (previous) {
    const from = previous.offset + previous.length;
    const separator = stripComments(document.slice(from, prop.offset), ' ').indexOf(',');
    if (separator >= 0) edits.push({ offset: from + separator, length: 1, content: '' });
  }
  return applyEdits(document, edits);
}

function editJson(id: string, text: string, remove: boolean) {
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
  if (alreadyInstalled(entry(root, path), server) !== remove) return text;
  if (remove) {
    const output = removeProperty(document, path);
    const updated: unknown = parse(output, errors, { allowTrailingComma: true });
    const servers = entry(root, path.slice(0, -1));
    if (!object(servers)) throw new AgentError('Cannot locate the MCP servers.');
    delete servers.skypilot;
    if (errors.length || !isDeepStrictEqual(updated, root)) throw new AgentError('Could not verify MCP removal.');
    return output;
  }
  const eol = document.includes('\r\n') ? '\r\n' : '\n';
  const edits = modify(document, path, server, { formattingOptions: { tabSize: 2, insertSpaces: true, eol } });
  const output = applyEdits(document, edits);
  const updated: unknown = parse(output, errors, { allowTrailingComma: true });
  if (errors.length || !alreadyInstalled(entry(updated, path), server)) throw new AgentError('Could not verify MCP registration.');
  return output;
}

export function editMcp(h: Harness, original: string, remove: boolean) {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = original.slice(bom.length);
  try {
    return bom + (h.id === 'codex' ? editCodex(text, remove) : editJson(h.id, text, remove));
  } catch (err) {
    const problem = err instanceof AgentError ? err.message : 'Cannot safely edit this configuration.';
    throw new AgentError(`${h.config}: ${problem}`);
  }
}
