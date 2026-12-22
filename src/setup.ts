import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AgentError } from './contract.js';
import { editMcp, harnesses, type Harness } from './harnesses.js';

type Options = { harness?: string[]; 'dry-run'?: boolean; 'mcp-only'?: boolean; 'skill-only'?: boolean; 'update-skill'?: boolean };
type Change = { path: string; before: string | undefined; after: string | undefined; description?: string };

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function existing(path: string) {
  const info = await inspect(path);
  if (!info) return undefined;
  if (!info.isFile()) throw new AgentError(`${path} is not a regular file.`);
  return readFile(path, 'utf8');
}

async function replace(path: string, before: string | undefined, after: string | undefined) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    if (after !== undefined) await writeFile(tmp, after, { flag: 'wx', mode: 0o600 });
    if (await existing(path) !== before) throw new AgentError(`${path} changed during setup. Run setup again.`);
    if (after === undefined) await rm(path);
    else await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function apply(changes: Change[]) {
  const written: Change[] = [];
  try {
    for (const change of changes) {
      await replace(change.path, change.before, change.after);
      written.push(change);
    }
  } catch (err) {
    for (const file of written.reverse()) {
      await replace(file.path, file.after, file.before).catch(() => console.error(`Check ${file.path}: rollback incomplete.`));
    }
    throw err;
  }
}

function originalSkill(contents: string) {
  // Before 0.5.1 only Codex installed a shared Skill. Recognize the exact 0.5.0 release.
  return createHash('sha256').update(contents.replaceAll('\r\n', '\n')).digest('hex') === '43e12080bbba033f3dfe89e17c7284278d9e717278dffc61a787f3a93ac9e504';
}

async function skillFile(root: string, legacy = false) {
  const folder = join(root, 'skypilot');
  for (const dir of [root, folder]) {
    if ((await inspect(dir))?.isSymbolicLink()) {
      if (legacy) return;
      throw new AgentError(`Kept the linked Skill directory at ${dir}. Use --mcp-only to change just the MCP server.`);
    }
  }
  const path = join(folder, 'SKILL.md');
  if (legacy && (await inspect(path))?.isSymbolicLink()) return;
  return { path, before: await existing(path) };
}

function changeSkill(changes: Change[], file: Pick<Change, 'path' | 'before'>, skill: string, remove: boolean, update: boolean) {
  const { path, before } = file;
  const after = remove ? undefined : skill;
  if (before === after) return;
  if (before !== undefined && before.replaceAll('\r\n', '\n') !== skill.replaceAll('\r\n', '\n') && !originalSkill(before)) {
    if (remove) throw new AgentError(`Kept the modified Skill at ${path}. Use --mcp-only to remove just the MCP server.`);
    if (!update) throw new AgentError(`Different Skill at ${path}. Use --update-skill to replace it with the packaged version.`);
  }
  changes.push({ path, before, after });
}

async function planSkills(changes: Change[], selected: Harness[], remove: boolean, update: boolean) {
  const skill = await readFile(new URL('../skills/skypilot/SKILL.md', import.meta.url), 'utf8');
  const shared: string[] = [];
  for (const h of selected) {
    const legacy = h.id !== 'claude';
    const file = await skillFile(h.privateSkills, legacy);
    if (!legacy) {
      if (file) changeSkill(changes, file, skill, remove, update);
      continue;
    }
    shared.push(h.id);
    // Retire only the selected client's unmodified, pre-sharing copy.
    if (file?.before !== undefined) changeSkill(changes, file, skill, true, false);
  }
  if (!shared.length) return;
  const file = await skillFile(join(homedir(), '.agents/skills'));
  if (!file) return;
  // MCP registrations cannot tell us which clients requested --skill-only.
  const path = join(dirname(file.path), '.skypilot-harnesses.json');
  const before = await existing(path);
  let owners: string[];
  try {
    owners = before === undefined ? (file.before && originalSkill(file.before) ? ['codex'] : []) : JSON.parse(before);
    if (!Array.isArray(owners) || owners.some(id => typeof id !== 'string' || !id)) throw new Error();
  } catch {
    throw new AgentError(`Cannot read the shared Skill registration at ${path}. No changes made.`);
  }
  if (remove && !shared.some(id => owners.includes(id))) return;
  const remaining = remove ? owners.filter(id => !shared.includes(id)) : [...new Set([...owners, ...shared])].sort();
  const after = remaining.length ? JSON.stringify(remaining) + '\n' : undefined;
  if (before !== after) changes.push({ path, before, after, description: 'shared Skill registration' });
  if (remove && remaining.length) {
    console.log(`Keeping the shared Skill for: ${remaining.join(', ')}.`);
  } else {
    changeSkill(changes, file, skill, remove, update);
  }
}

export async function setup(command: 'setup' | 'uninstall', options: Options) {
  const remove = command === 'uninstall';
  if (remove && options['update-skill']) throw new AgentError('Use --update-skill with setup, not uninstall.');
  if (options['mcp-only'] && options['skill-only']) throw new AgentError('Choose one of --mcp-only and --skill-only.');
  const all = harnesses();
  const names = options.harness?.flatMap(value => value.split(',').map(s => s.trim()));
  if (!names?.length || names.some(name => !all.some(h => h.id === name))) {
    throw new AgentError(`Choose a harness, e.g. skypilot ${command} --harness pi. Options: ${all.map(h => h.id).join(', ')}.`);
  }
  const selected = all.filter(h => names.includes(h.id));
  const changes: Change[] = [];
  if (!options['skill-only']) {
    for (const h of selected) {
      const before = await existing(h.config);
      const after = remove && before === undefined ? undefined : editMcp(h, before ?? '', remove);
      if (before !== after) changes.push({ path: h.config, before, after });
    }
  }
  if (!options['mcp-only']) await planSkills(changes, selected, remove, !!options['update-skill']);
  console.log(`SkyPilot • ${selected.map(h => h.id).join(', ')}`);
  if (!changes.length) return console.log(remove ? 'Nothing to remove.' : 'Already configured.');
  if (!options['dry-run']) {
    await apply(changes);
    for (const change of changes) {
      // Only remove the now-empty Skill directory. Never recurse into user files.
      if (change.after === undefined) await rmdir(dirname(change.path)).catch(() => {});
    }
  }
  for (const change of changes) {
    const deleting = change.after === undefined || (remove && !change.description);
    const action = options['dry-run'] ? (deleting ? 'Would remove' : 'Would update') : (deleting ? 'Removed' : 'Updated');
    const target = change.description ? `${change.description}: ${change.path}` : change.after === undefined ? change.path : `SkyPilot ${remove ? 'from' : 'in'} ${change.path}`;
    console.log(`${action}  ${target}`);
  }
  if (!options['dry-run']) console.log('Restart the selected clients to apply the changes.');
}
