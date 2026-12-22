import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'jsonc-parser';
import { parse as toml } from 'smol-toml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { invoke } from './client.mjs';

const shared = '.agents/skills/skypilot/SKILL.md';
const clients = {
  pi: ['.pi/agent/mcp.json', '.pi/agent/skills'],
  claude: ['.claude.json', '.claude/skills'],
  codex: ['.codex/config.toml', '.codex/skills'],
  cursor: ['.cursor/mcp.json', '.cursor/skills'],
  droid: ['.factory/mcp.json', '.factory/skills'],
  opencode: ['.config/opencode/opencode.jsonc', '.config/opencode/skills'],
  antigravity: ['.gemini/config/mcp_config.json', '.gemini/antigravity/skills'],
};

async function sandbox(t) {
  const home = await mkdtemp(join(tmpdir(), 'skypilot setup '));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const env = { USERPROFILE: home, HOME: home, SKYPILOT_HEADLESS: '1', PI_CODING_AGENT_DIR: '', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', XDG_CONFIG_HOME: '', SKYPILOT_API_KEY: 'never-write-this-value' };
  const put = async (path, contents) => {
    const file = join(home, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  };
  const get = path => readFile(join(home, path), 'utf8');
  const setup = (...args) => invoke(['setup', ...args], env);
  const uninstall = (...args) => invoke(['uninstall', ...args], env);
  return { home, put, get, setup, uninstall };
}

test('installs a real dynamic MCP and portable skill, preserves existing settings and repeats cleanly', async t => {
  const { home, put, get, setup, uninstall } = await sandbox(t);
  const targets = ['--harness', Object.keys(clients).join(',')];
  for (const [name, [file]] of Object.entries(clients)) {
    const original = name === 'codex' ? '# keep\n[mcp_servers.existing]\ncommand = "example"\n'
      : name === 'opencode' ? '{\n // keep\n "mcp": {"servers": {"existing":{"type":"local"}}},\n}'
      : '{"keep": 42, "mcpServers":{"existing":{"command":"example"}}}';
    await put(file, original);
  }
  for (const action of [setup, uninstall]) {
    for (const args of [[], ['--harness', 'pi,typo'], ['--harness', 'pi,']]) {
      const result = await action(...args);
      assert.notEqual(result.code, 0);
      assert.match(result.error, /--harness/);
    }
  }
  const dry = await setup(...targets, '--dry-run');
  assert.ok(!existsSync(join(home, shared)));
  assert.equal(dry.code, 0, dry.error);
  assert.match(dry.output, /Would update/);
  assert.ok(!existsSync(join(home, '.pi/agent/skills/skypilot')));
  assert.doesNotMatch(await get('.pi/agent/mcp.json'), /skypilot/);
  const installed = await setup(...targets);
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
    const local = join(skills, 'skypilot/SKILL.md');
    if (name !== 'claude') assert.ok(!existsSync(join(home, local)));
    assert.equal(await get(name === 'claude' ? local : shared), skill);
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
  const again = await setup(...targets);
  assert.equal(again.code, 0, again.error);
  assert.match(again.output, /Already configured/);
  assert.equal(await get(shared), skill);
  const pi = await get(clients.pi[0]);
  const codex = await get(clients.codex[0]);
  await put(clients.codex[0], codex.trimEnd() + '\n\n[features]\nkeep = true\n');
  const preview = await uninstall('--harness', 'pi', '--dry-run');
  assert.match(preview.output, /Would remove/);
  assert.equal(await get(clients.pi[0]), pi);
  assert.equal(await get(shared), skill);
  assert.equal((await uninstall('--harness', 'pi')).code, 0);
  assert.doesNotMatch(await get(clients.pi[0]), /skypilot/);
  assert.ok(!existsSync(join(home, '.pi/agent/skills/skypilot')));
  assert.equal(await get(shared), skill);
  assert.match(await get(clients.claude[0]), /skypilot/);
  assert.equal(await get('.claude/skills/skypilot/SKILL.md'), skill);
  const removed = await uninstall(...targets);
  assert.equal(removed.code, 0, removed.error);
  for (const [name, [file, skills]] of Object.entries(clients)) {
    const text = await get(file);
    assert.match(text, /keep/);
    assert.doesNotMatch(text, /skypilot/i);
    const cfg = name === 'codex' ? toml(text) : name === 'opencode' ? parse(text) : JSON.parse(text);
    assert.ok((cfg.mcp_servers ?? cfg.mcp?.servers ?? cfg.mcpServers).existing);
    if (name === 'codex') assert.equal(cfg.features.keep, true);
    assert.ok(!existsSync(join(home, skills, 'skypilot')));
  }
  assert.ok(!existsSync(join(home, '.agents/skills/skypilot')));
  assert.match((await uninstall(...targets)).output, /Nothing to remove/);
});

test('separate installs share one Skill until the last client opts out; Claude stays independent', async t => {
  const { home, setup, uninstall, put, get } = await sandbox(t);
  const claude = '.claude/skills/skypilot/SKILL.md';
  assert.equal((await setup('--harness', 'claude')).code, 0);
  const skill = await get(claude);
  assert.ok(!existsSync(join(home, shared)));
  const old = '.pi/agent/skills/skypilot/SKILL.md';
  await put(old, skill);
  await put('.cursor/skills/skypilot/SKILL.md', skill);
  assert.equal((await setup('--harness', 'pi')).code, 0);
  assert.ok(!existsSync(join(home, old)));
  assert.equal(await get('.cursor/skills/skypilot/SKILL.md'), skill);
  assert.equal((await setup('--harness', 'codex', '--skill-only')).code, 0);
  assert.ok(!existsSync(join(home, clients.codex[0])));
  assert.equal((await uninstall('--harness', 'pi')).code, 0);
  assert.equal((await uninstall('--harness', 'pi')).code, 0);
  assert.equal(await get(shared), skill);
  assert.equal((await uninstall('--harness', 'codex', '--skill-only')).code, 0);
  assert.ok(!existsSync(join(home, shared)));
  assert.equal(await get(claude), skill);
});

test('a linked Skill directory never changes another client’s Skill', async t => {
  const { home, setup, uninstall, get } = await sandbox(t);
  const installed = await setup('--harness', 'pi');
  assert.equal(installed.code, 0, installed.error);
  assert.ok(!existsSync(join(home, clients.claude[0])));
  await mkdir(join(home, '.claude'));
  await symlink(join(home, '.agents/skills'), join(home, clients.claude[1]), 'junction');
  assert.notEqual((await uninstall('--harness', 'claude')).code, 0);
  assert.match(await get(shared), /name: skypilot/);
  assert.ok(!existsSync(join(home, clients.claude[0])));
});

test('a conflicting or invalid config leaves the other client untouched', async t => {
  const { home, put, get, setup, uninstall } = await sandbox(t);
  for (const original of ['{bad', '{"mcpServers":{"skypilot":{"command":"mine"}}}']) {
    await put('.cursor/mcp.json', original);
    const result = await setup('--harness', 'pi,cursor');
    assert.notEqual(result.code, 0);
    const removal = await uninstall('--harness', 'cursor');
    assert.notEqual(removal.code, 0);
    assert.equal(await get('.cursor/mcp.json'), original);
    assert.ok(!existsSync(join(home, '.pi/agent/mcp.json')));
  }
});

test('independent MCP and Skill installation, OpenCode legacy layout and explicit scope', async t => {
  const { home, put, get, setup, uninstall } = await sandbox(t);
  await put('.config/opencode/opencode.json', '{"mcp":{"other":{"type":"local"}}}');
  const result = await setup('--harness', 'opencode', '--mcp-only');
  assert.equal(result.code, 0, result.error);
  assert.equal(JSON.parse(await get('.config/opencode/opencode.json')).mcp.skypilot.type, 'local');
  assert.ok(!existsSync(join(home, '.config/opencode/skills')));
  assert.ok(!existsSync(join(home, shared)));
  assert.equal((await setup('--harness', 'pi', '--skill-only')).code, 0);
  assert.match(await get(shared), /name: skypilot/);
  assert.ok(!existsSync(join(home, '.pi/agent/mcp.json')));
  const path = shared;
  await put(path, 'custom');
  assert.notEqual((await setup('--harness', 'pi', '--skill-only')).code, 0);
  assert.equal(await get(path), 'custom');
  assert.equal((await setup('--harness', 'pi', '--skill-only', '--update-skill')).code, 0);
  assert.match(await get(path), /^name: skypilot$/m);
  assert.equal((await uninstall('--harness', 'opencode', '--mcp-only')).code, 0);
  assert.deepEqual(JSON.parse(await get('.config/opencode/opencode.json')).mcp, { other: { type: 'local' } });
  assert.equal((await setup('--harness', 'pi', '--mcp-only')).code, 0);
  const config = await get(clients.pi[0]);
  await put('.agents/skills/skypilot/notes.md', 'mine');
  assert.equal((await uninstall('--harness', 'pi', '--skill-only')).code, 0);
  assert.equal(await get(clients.pi[0]), config);
  assert.equal(await get('.agents/skills/skypilot/notes.md'), 'mine');
  assert.ok(!existsSync(join(home, path)));
  assert.equal((await setup('--harness', 'pi', '--skill-only')).code, 0);
  await put(path, 'custom');
  assert.notEqual((await uninstall('--harness', 'pi')).code, 0);
  assert.equal(await get(clients.pi[0]), config);
  assert.equal((await uninstall('--harness', 'pi', '--mcp-only')).code, 0);
  assert.equal(await get(path), 'custom');
  assert.doesNotMatch(await get(clients.pi[0]), /skypilot/);
});
