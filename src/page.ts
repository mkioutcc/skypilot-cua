import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AgentError } from './contract.js';
import type { Driver, WindowInfo } from './cua.js';

export const pageUrl = z.url({ protocol: /^https?$/ }).max(8000).refine(value => {
  const u = new URL(value);
  return !u.username && !u.password;
}, 'Do not include credentials in the page address.');

// For display only. Matching must still use the complete address, including its fragment.
export function summaryUrl(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  const query = new URLSearchParams();
  for (const [key, part] of url.searchParams) {
    if (!/token|key|secret|auth|sig|pass|code|session|jwt|cookie|pwd|credential/i.test(key)) query.append(key, part);
  }
  const address = url.origin + url.pathname + (query.size ? '?' + query : '');
  return address.length <= 160 ? address : address.slice(0, 159).replace(/%[0-9a-f]?$/i, '') + '…';
}

const binding = z.object({
  status:z.literal('ok'), binding_quality:z.literal('exact'), target_id:z.string().min(1),
  tabs:z.array(z.object({tab_id:z.string(), active:z.boolean().nullish(), url:z.string().nullish()})),
});
const snapshot = z.object({
  pid:z.number(), window_id:z.number(), elements:z.array(z.object({
    role:z.string(), value:z.unknown().optional(), offscreen:z.boolean().optional(),
    depth:z.number().optional(), password:z.boolean().optional(), is_password:z.boolean().optional(),
  })),
});

/** Never accept a URL in a text box, tab caption, link, or nested document as the active page. */
export function activeDocument(raw: unknown, pid: number, window: number) {
  const tree = snapshot.safeParse(raw).data;
  if (!tree || tree.pid !== pid || tree.window_id !== window) return;
  return documentValue(tree.elements);
}

export function documentRoot<T extends z.infer<typeof snapshot>['elements'][number]>(elements: T[]) {
  const documents = elements.filter(e => e.role === 'Document' && !e.offscreen);
  const depth = Math.min(...documents.map(e => e.depth ?? 0));
  const roots = documents.filter(e => (e.depth ?? 0) === depth);
  const root = roots.length === 1 ? roots[0] : undefined;
  if (root && !root.password && !root.is_password) return root;
}

export function documentValue(elements: z.infer<typeof snapshot>['elements']) {
  const value = documentRoot(elements)?.value;
  if (typeof value === 'string') return value;
}

// A page can have its own tab lists. Keep these as ordinary controls, separate
// from the window's tabs, even when the driver returns only part of the tree.
export function windowTabs<T extends { role: string; depth?: number; in_web_content?: boolean }>(elements: T[]) {
  let documentDepth: number | undefined;
  return elements.filter(element => {
    const { depth, role } = element;
    if (documentDepth !== undefined && depth !== undefined && depth <= documentDepth) documentDepth = undefined;
    if (role === 'Document') documentDepth ??= depth;
    return role === 'TabItem' && !element.in_web_content && documentDepth === undefined;
  });
}

export const samePage = (value: string | undefined, url: string) => !!value && URL.canParse(value) && new URL(value).href === new URL(url).href;

export async function matchesPage(driver: Driver, pid: number, window_id: number, url: string, signal: AbortSignal) {
  const target = {pid,window_id};
  const read = async (tool:string, args:Record<string,unknown>) => {
    try {
      const result = await driver.call(tool, args, signal, 1800);
      if (!result.isError) return result.structuredContent;
    } catch { signal.throwIfAborted(); }
  };
  const native = binding.safeParse(await read('get_browser_state',target)).data;
  const active = native?.tabs.filter(t=>t.active);
  if (active?.length && active.some(t=>t.url)) return active.length === 1 && samePage(active[0]?.url ?? undefined,url);
  const query = {...target,include_screenshot:false,tree_format:'elements',query:'Document',max_elements:250,timeout_ms:700};
  const tree = await read('get_window_state',query);
  const document = activeDocument(tree,pid,window_id);
  if (document || !tree) return samePage(document,url);
  // A new renderer may not have registered its document on the first UIA walk.
  await delay(150, undefined, {signal});
  return samePage(activeDocument(await read('get_window_state',query),pid,window_id),url);
}

const tabTree = z.object({
  pid:z.number(), window_id:z.number(), snapshot_id:z.string(), ui_tree_revision:z.number(),
  elements_complete:z.literal(true), truncated:z.literal(false),
  elements:z.array(z.object({
    role:z.string(), label:z.string().nullish(), offscreen:z.boolean().optional(),
    depth:z.number().optional(), in_web_content:z.boolean().optional(),
    selected:z.boolean().nullish(), enabled:z.boolean().optional(), element_token:z.string().optional(),
    actions:z.array(z.string()).optional(), frame:z.object({y:z.number(),h:z.number()}).nullish(),
  })),
});

// Inactive tabs often lack URLs. Scope automatic selection to the tab strip
// outside the document in one identified window.
async function searchStrip(driver: Driver, w: WindowInfo, url: string, signal: AbortSignal, beforeSelect: (window: number) => Promise<void>) {
  const target = {pid:w.pid,window_id:w.window_id};
  const read = async () => {
    const reply = await driver.call('get_window_state',{...target,tree_format:'elements',include_screenshot:false,
      query:'TabItem|Document',max_elements:250,timeout_ms:1500},signal);
    const tree = tabTree.safeParse(reply.structuredContent).data;
    if (reply.isError || !tree || tree.pid !== w.pid || tree.window_id !== w.window_id) return;
    const doc = tree.elements.find(e => e.role === 'Document' && !e.offscreen);
    const top = doc?.frame?.y;
    if (top === undefined) return;
    const tabs = windowTabs(tree.elements).filter(e => e.frame && e.frame.y + e.frame.h <= top);
    if (tabs.filter(e => e.selected).length !== 1 || tabs.some(e => !e.enabled || !e.label || !e.actions?.includes('select') ||
        !e.element_token?.startsWith(tree.snapshot_id + ':'))) return;
    return {tabs, active:tabs.findIndex(e => e.selected), revision:tree.ui_tree_revision};
  };
  const start = await read();
  if (!start || start.tabs.length < 2) return false;
  const order = start.tabs.map((_,i) => i).filter(i => i !== start.active);
  let current = start.active;
  for (const index of [...order,start.active]) {
    const now = await read();
    if (!now || current !== now.active || now.tabs.length !== start.tabs.length ||
        start.tabs.some((t,i) => t.label !== now.tabs[i]?.label)) {
      throw new AgentError('The browser tabs changed during lookup. Check the selected tab.');
    }
    await beforeSelect(w.window_id);
    signal.throwIfAborted();
    await driver.clickElement(w.pid, w.window_id, {token:now.tabs[index]!.element_token!, revision:now.revision}, signal);
    let selected = false;
    for (const ms of [50,120,300]) {
      await delay(ms,undefined,{signal});
      const result = await read();
      if (result?.active === index && result.tabs[index]?.label === start.tabs[index]?.label) { selected = true; break; }
    }
    if (!selected) throw new AgentError('Tab selection changed or could not be confirmed. No click was repeated.');
    current = index;
    if (index !== start.active && await matchesPage(driver,w.pid,w.window_id,url,signal)) return true;
  }
  return false;
}

export async function findPage(driver: Driver, windows: WindowInfo[], url: string, signal: AbortSignal, beforeSelect?: (window: number) => Promise<void>) {
  let match: WindowInfo | undefined;
  for (const w of windows) {
    if (!await matchesPage(driver,w.pid,w.window_id,url,signal)) continue;
    if (match) throw new AgentError('Several windows show this existing page. Specify the app and window title. Nothing was opened.');
    match = w;
  }
  if (!match && beforeSelect && windows.length === 1 && await searchStrip(driver,windows[0]!,url,signal,beforeSelect)) return windows[0]!;
  if (!match) throw new AgentError('No verified matching document. Inspect the windows or tab strip using another observation. No tab or window was opened.');
  return match;
}
