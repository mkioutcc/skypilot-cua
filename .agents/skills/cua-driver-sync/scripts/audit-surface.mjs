// Read-only audit comparing the installed cua-driver (and optional previous cached release)
// against SkyPilot's compiled dist/ surface (input routing, packed computer schema, PNG filters).
// Usage: node .agents/skills/cua-driver-sync/scripts/audit-surface.mjs [prevVersion]
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';

const imp = p => import(pathToFileURL(resolve(p)).href);
if (!existsSync(resolve('dist/cua.js'))) {
  console.error('dist/ not found. Run `npm run build` first.');
  process.exit(1);
}

const { Driver } = await imp('dist/cua.js');
const { access, nativeInput } = await imp('dist/input.js');
const { toolGuide } = await imp('dist/prompt.js');

function cachedReleases() {
  const dir = join(homedir(), '.cua-driver', 'packages', 'releases');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map(name => {
      const m = /^(\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)-(?:x86_64|aarch64|arm64|universal)-/i.exec(name);
      const exe = join(dir, name, process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver');
      return m && existsSync(exe) ? { version: m[1], dir: name, exe } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
}

function probePacked(exe) {
  const req = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'audit', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  ].join('\n') + '\n';
  const r = spawnSync(exe, ['mcp', '--direct', '--pid', String(process.pid)], { input: req, encoding: 'utf8', timeout: 10000 });
  if (r.status !== 0) return { error: r.stderr || `exit ${r.status}` };
  const msgs = r.stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const init = msgs.find(m => m.id === 1)?.result;
  const tool = msgs.find(m => m.id === 2)?.result?.tools?.[0];
  return {
    version: init?.serverInfo?.version,
    toolName: tool?.name,
    properties: Object.keys(tool?.inputSchema?.properties ?? {}).sort(),
    actions: Object.keys(tool?.inputSchema?.properties?.actions?.items?.properties ?? {}).sort(),
    hasImageOnly: !!tool?.inputSchema?.properties?.image_only,
  };
}

async function probeLegacy(exe) {
  const prev = process.env.SKYPILOT_DRIVER;
  if (exe) process.env.SKYPILOT_DRIVER = exe;
  else delete process.env.SKYPILOT_DRIVER;
  const driver = new Driver();
  const signal = AbortSignal.timeout(10000);
  try {
    const version = await driver.version(signal);
    const tools = await driver.tools(signal);
    return { version, tools };
  } finally {
    await driver.close().catch(() => {});
    if (prev === undefined) delete process.env.SKYPILOT_DRIVER;
    else process.env.SKYPILOT_DRIVER = prev;
  }
}

function inspectPngFilters(buf) {
  let at = 8, w = 0, h = 0, ch = 0;
  const parts = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') { w = body.readUInt32BE(0); h = body.readUInt32BE(4); ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[body[9]] ?? 0; }
    else if (type === 'IDAT') parts.push(body);
    else if (type === 'IEND') break;
    at += len + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const stride = w * ch;
  const filters = [0, 0, 0, 0, 0];
  for (let y = 0; y < h; y++) filters[raw[y * (stride + 1)]]++;
  return { width: w, height: h, channels: ch, bytes: buf.length, filters };
}

function localSkillVersion() {
  const candidates = [
    join(homedir(), '.cua-driver', 'skills', 'cua-driver', 'SKILL.md'),
    join(homedir(), '.gemini', 'antigravity-cli', 'skills', 'cua-driver', 'SKILL.md'),
  ];
  return candidates.filter(existsSync).map(path => {
    const text = readFileSync(path, 'utf8');
    const m = /^\s*version:\s*([^\s#]+)/m.exec(text);
    return { path, version: m?.[1] ?? 'unknown' };
  });
}

const releases = cachedReleases();
const current = await probeLegacy(undefined);
const requestedPrev = process.argv[2];
const prevEntry = requestedPrev
  ? releases.find(r => r.version === requestedPrev)
  : releases.filter(r => r.version !== current.version).at(-1);
const previous = prevEntry ? await probeLegacy(prevEntry.exe) : undefined;

const curMap = new Map(current.tools.map(t => [t.name, t]));
const prevMap = previous ? new Map(previous.tools.map(t => [t.name, t])) : undefined;

// Check every writable/delivery_mode tool against SkyPilot's src/input.ts
const routingAudit = [];
for (const t of current.tools) {
  const readOnly = t.annotations?.readOnlyHint === true;
  const hasDelivery = !!t.inputSchema?.properties?.delivery_mode;
  const isInput = nativeInput(t.name);
  const bgAccess = readOnly ? null : access(t.name, { pid: 1, window_id: 2, x: 10, y: 10, delivery_mode: 'background' });
  const fgAccess = readOnly ? null : access(t.name, { pid: 1, window_id: 2, x: 10, y: 10, delivery_mode: 'foreground' });
  const flag =
    (hasDelivery && t.name !== 'run_steps' && t.name !== 'browser_prepare' && !isInput) ? 'UNCLASSIFIED_INPUT' :
    (hasDelivery && t.name !== 'run_steps' && t.name !== 'browser_prepare' && t.name !== 'invoke_menu' && bgAccess?.channel !== 'background') ? 'BG_DOWNGRADED_TO_FG' :
    null;
  if (flag || hasDelivery) {
    routingAudit.push({ name: t.name, readOnly, hasDelivery, nativeInput: isInput, bgAccess, fgAccess, flag });
  }
}

const schemaDiff = {};
if (prevMap) {
  schemaDiff.addedTools = [...curMap.keys()].filter(k => !prevMap.has(k)).sort();
  schemaDiff.removedTools = [...prevMap.keys()].filter(k => !curMap.has(k)).sort();
  schemaDiff.changedArgs = [];
  for (const [name, cur] of curMap) {
    const old = prevMap.get(name);
    if (!old) continue;
    const oldProps = Object.keys(old.inputSchema?.properties ?? {}).sort();
    const curProps = Object.keys(cur.inputSchema?.properties ?? {}).sort();
    const addedProps = curProps.filter(p => !oldProps.includes(p));
    const removedProps = oldProps.filter(p => !curProps.includes(p));
    if (addedProps.length || removedProps.length) {
      schemaDiff.changedArgs.push({ name, addedProps, removedProps });
    }
  }
}

const currentExe = releases.find(r => r.version === current.version)?.exe
  ?? (process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver');
const packedCurrent = probePacked(currentExe);
const packedPrev = prevEntry ? probePacked(prevEntry.exe) : undefined;

// Sample a desktop PNG from current driver to inspect encoding & filter mix
let desktopPng = null;
{
  const driver = new Driver();
  try {
    const res = await driver.call('get_desktop_state', { max_image_dimension: 1024 }, AbortSignal.timeout(10000));
    const img = (res.content ?? []).find(b => b?.type === 'image' && b.mimeType === 'image/png');
    if (img) desktopPng = inspectPngFilters(Buffer.from(img.data, 'base64'));
  } catch (err) {
    desktopPng = { error: String(err) };
  } finally {
    await driver.close().catch(() => {});
  }
}

const report = {
  installedVersion: current.version,
  previousCompared: previous?.version ?? null,
  cachedReleases: releases.map(r => r.version),
  localSkillPacks: localSkillVersion(),
  legacyToolCount: current.tools.length,
  packedComputer: { current: packedCurrent, previous: packedPrev ?? null },
  schemaDiff,
  routingGaps: routingAudit.filter(r => r.flag),
  deliveryModeTools: routingAudit,
  promptToolGuide: toolGuide(curMap.keys()),
  desktopPngEncoding: desktopPng,
};

console.log(JSON.stringify(report, null, 2));
