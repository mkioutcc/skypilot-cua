import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'jsonc-parser';
import { parse as toml } from 'smol-toml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { invoke } from './client.mjs';

const clients = {
  pi: ['.pi/agent/mcp.json', '.pi/agent/skills'],
  claude: ['.claude.json', '.claude/skills'],
  codex: ['.codex/config.toml', '.agents/skills'],
  cursor: ['.cursor/mcp.json', '.cursor/skills'],
  droid: ['.factory/mcp.json', '.factory/skills'],
  opencode: ['.config/opencode/opencode.jsonc', '.config/opencode/skills'],
  antigravity: ['.gemini/config/mcp_config.json', '.gemini/antigravity/skills'],
};

async function sandbox(t) {
  const home = await mkdtemp(join(tmpdir(), 'skypilot setup '));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const env = { USERPROFILE: home, HOME: home, PI_CODING_AGENT_DIR: '', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', XDG_CONFIG_HOME: '', SKYPILOT_API_KEY: 'never-write-this-value' };
  const put = async (path, contents) => {
    const file = join(home, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  };
  const get = path => readFile(join(home, path), 'utf8');
  const setup = (...args) => invoke(['setup', ...args], env);
  return { home, put, get, setup };
}

test('installs a real dynamic MCP and portable skill, preserves existing settings and repeats cleanly', async t => {
  const { home, put, get, setup } = await sandbox(t);
  for (const [name, [file]] of Object.entries(clients)) {
    const original = name === 'codex' ? '# keep\n[mcp_servers.existing]\ncommand = "example"\n'
      : name === 'opencode' ? '{\n // keep\n "mcp": {"servers": {"existing":{"type":"local"}}},\n}'
      : '{"keep": 42, "mcpServers":{"existing":{"command":"example"}}}';
    await put(file, original);
  }
  const dry = await setup('--dry-run');
  assert.equal(dry.code, 0, dry.error);
  assert.match(dry.output, /Would update/);
  assert.ok(!existsSync(join(home, '.pi/agent/skills/skypilot')));
  assert.doesNotMatch(await get('.pi/agent/mcp.json'), /skypilot/);
  const installed = await setup();
  assert.equal(installed.code, 0, installed.error);
  const skill = await readFile(new URL('../skills/skypilot/SKILL.md', import.meta.url), 'utf8');
  const transports = [];
  for (const [name, [file, skills]] of Object.entries(clients)) {
    const text = await get(file);
    assert.doesNotMatch(text, /never-write-this-value|--pid|--target/);
    assert.match(text, /keep/);
    const cfg = name === 'codex' ? toml(text) : name === 'opencode' ? parse(text) : JSON.parse(text);
    const servers = cfg.mcp_servers ?? cfg.mcp?.servers ?? cfg.mcpServers;
    assert.ok(servers.existing);
    const { command, args } = servers.skypilot;
    transports.push(Array.isArray(command) ? command : [command, ...args]);
    if (name === 'codex') assert.ok(servers.skypilot.env_vars.includes('SKYPILOT_API_KEY'));
    assert.equal(await get(join(skills, 'skypilot/SKILL.md')), skill);
  }
  for (const command of transports) assert.deepEqual(command, transports[0]);
  const [command, ...args] = transports[0];
  const client = new Client({ name: 'setup-check', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command, args, env: { SKYPILOT_MODEL: 'fixture', SKYPILOT_API_KEY: 'dummy' } }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(v => v.name).sort(), ['desktop_run', 'desktop_status', 'desktop_steer', 'desktop_stop']);
    for (const tool of tools) assert.ok(skill.includes(tool.name));
    assert.equal((await client.callTool({ name: 'desktop_status', arguments: {} })).structuredContent.phase, 'idle');
  } finally {
    await client.close();
  }
  const again = await setup();
  assert.equal(again.code, 0, again.error);
  assert.match(again.output, /Already configured/);
});

test('a conflicting or invalid config leaves the other client untouched', async t => {
  const { home, put, get, setup } = await sandbox(t);
  for (const original of ['{bad', '{"mcpServers":{"skypilot":{"command":"mine"}}}']) {
    await put('.cursor/mcp.json', original);
    const result = await setup('--harness', 'pi,cursor');
    assert.notEqual(result.code, 0);
    assert.equal(await get('.cursor/mcp.json'), original);
    assert.ok(!existsSync(join(home, '.pi/agent/mcp.json')));
  }
});

test('independent MCP and Skill installation, OpenCode legacy layout and explicit scope', async t => {
  const { home, put, get, setup } = await sandbox(t);
  await put('.config/opencode/opencode.json', '{"mcp":{"other":{"type":"local"}}}');
  const result = await setup('--harness', 'opencode', '--mcp-only');
  assert.equal(result.code, 0, result.error);
  assert.equal(JSON.parse(await get('.config/opencode/opencode.json')).mcp.skypilot.type, 'local');
  assert.ok(!existsSync(join(home, '.config/opencode/skills')));
  assert.equal((await setup('--harness', 'pi', '--skill-only')).code, 0);
  assert.match(await get('.pi/agent/skills/skypilot/SKILL.md'), /name: skypilot/);
  assert.ok(!existsSync(join(home, '.pi/agent/mcp.json')));
  const path = '.pi/agent/skills/skypilot/SKILL.md';
  await put(path, 'custom');
  assert.notEqual((await setup('--harness', 'pi', '--skill-only')).code, 0);
  assert.equal(await get(path), 'custom');
  assert.equal((await setup('--harness', 'pi', '--skill-only', '--update-skill')).code, 0);
  assert.match(await get(path), /^name: skypilot$/m);
});
