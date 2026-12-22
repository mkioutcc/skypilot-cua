import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AgentError } from './contract.js';
import { detected, harnesses, register } from './harnesses.js';

type Options = { harness?: string[]; 'dry-run'?: boolean; 'mcp-only'?: boolean; 'skill-only'?: boolean; 'update-skill'?: boolean };
type Change = { path: string; before: string | undefined; after: string };

async function existing(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new AgentError(`${path} is not a regular file.`);
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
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

export async function setup(options: Options) {
  if (options['mcp-only'] && options['skill-only']) throw new AgentError('Choose one of --mcp-only and --skill-only.');
  const all = harnesses();
  const names = options.harness?.flatMap(value => value.split(',').map(s => s.trim()));
  if (names?.some(name => !all.some(h => h.id === name))) {
    throw new AgentError(`Valid harnesses: ${all.map(h => h.id).join(', ')}.`);
  }
  const selected = all.filter(h => names ? names.includes(h.id) : detected(h));
  if (!selected.length) throw new AgentError('No harness detected. Specify one, e.g. skypilot setup --harness pi.');
  const changes: Change[] = [];
  const skill = options['mcp-only'] ? undefined : await readFile(new URL('../skills/skypilot/SKILL.md', import.meta.url), 'utf8');
  for (const h of selected) {
    if (!options['skill-only']) {
      const before = await existing(h.config);
      const after = register(h, before ?? '');
      if (before !== after) changes.push({ path: h.config, before, after });
    }
    if (skill) {
      const path = join(h.skills, 'skypilot', 'SKILL.md');
      const before = await existing(path);
      if (before !== undefined && before !== skill && !options['update-skill']) {
        throw new AgentError(`Different Skill at ${path}. Use --update-skill to replace it with the packaged version.`);
      }
      if (before !== skill) changes.push({ path, before, after: skill });
    }
  }
  console.log(`SkyPilot • ${selected.map(h => h.id).join(', ')}`);
  if (!changes.length) return console.log('Already configured.');
  if (!options['dry-run']) await apply(changes);
  for (const change of changes) console.log(`${options['dry-run'] ? 'Would update' : 'Installed'}  ${change.path}`);
  if (!options['dry-run']) console.log('Restart the selected clients to load SkyPilot.');
}
