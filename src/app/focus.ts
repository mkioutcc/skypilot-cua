import { observedDocument, sanitizeLabel } from '../controls.js';
import type { Driver, WindowInfo } from '../cua.js';
import { belongsTo, desktopReachable, foreground, identify, watchForeground, windowVisible } from '../win32.js';
import type { WindowTarget } from '../world.js';

type Recent = WindowTarget & { at: number; source: 'foreground' | 'switch' | 'bar' };
const matches = (row: WindowInfo, target?: WindowTarget) =>
  row.pid === target?.pid && row.window_id === target.window_id;

/** Hints only. Never feed a historical window into a focus lease or a delivery decision. */
export class FocusHistory {
  private recent: Recent[] = [];
  private readonly watcher;

  constructor(busy: () => boolean) {
    this.watcher = watchForeground((window, source) => {
      if (!busy()) this.remember(window, source);
    });
  }

  remember(window: number, source: Recent['source'] = 'bar') {
    const target = identify(window);
    if (!target || target.pid === process.pid) return;
    this.recent = [{ ...target, at: performance.now(), source },
      ...this.recent.filter(w => w.window_id !== window).slice(0, 4)];
  }

  get hooks() { return this.watcher.enabled; }
  clear() { this.recent = []; }
  close() { this.watcher.close(); }

  snapshot() {
    const now = performance.now();
    return this.recent.filter(w => now - w.at < 30_000 && belongsTo(w.window_id, w.pid) && windowVisible(w.window_id));
  }
}

type Start = {
  rows?: WindowInfo[];
  origin?: WindowTarget;
  /** The window in view, unless the task starts with an overview. */
  initial?: WindowTarget;
  recent: Recent[];
  overview: boolean;
};

/** Prepare only what fits in the time already spent capturing the initial view. */
export function startingWindows(driver: Driver, lifetime: AbortSignal, start: Start) {
  const finished = new AbortController();
  const signal = AbortSignal.any([lifetime, finished.signal, AbortSignal.timeout(1000)]);
  let summary: (() => string) | undefined;
  const prepare = (rows: WindowInfo[]) => {
    if (!signal.aborted) summary = windowHints(rows, start, driver, signal);
  };
  // Desktop and early speech requests may have skipped window discovery.
  if (start.rows) prepare(start.rows);
  else void driver.windows(signal).then(prepare).catch(() => {});
  return () => {
    finished.abort();
    return summary?.() ?? '';
  };
}

function windowHints(rows: WindowInfo[], { origin, initial, recent, overview }: Start, driver: Driver, signal: AbortSignal) {
  const visible = rows.filter(w => w.is_on_screen && !w.minimized);
  const current = visible.find(w => matches(w, origin));
  const started = overview ? undefined : visible.find(w => matches(w, initial));
  const hints = new Map<WindowInfo, string>();
  if (current && current !== started) hints.set(current, 'origin');
  for (const past of recent) {
    const row = visible.find(w => matches(w, past));
    if (row && row !== started && !hints.has(row)) hints.set(row, 'recent');
    if (hints.size >= (overview ? 3 : 2)) break;
  }
  if (overview) {
    for (const row of visible) {
      if (!hints.has(row)) hints.set(row, 'other');
      if (hints.size >= 5) break;
    }
  }
  if (!hints.size) return;
  // Overlap one narrow read with the overview screenshot. Never wait for a slow
  // provider, inspect a background document, or replace a tracked view's refs.
  let document: ReturnType<typeof observedDocument>;
  const isCurrent = () => current && foreground() === current.window_id && belongsTo(current.window_id, current.pid) && desktopReachable();
  if (overview && current && isCurrent()) {
    const { pid, window_id } = current;
    void driver.call('get_window_state', { pid, window_id, query: 'Document', tree_format: 'elements',
      include_screenshot: false, max_elements: 250, timeout_ms: 180 }, signal, 320).then(result => {
      if (!result.isError) document = observedDocument(result.structuredContent, pid, window_id);
    }).catch(() => {}); // Optional evidence. The screen remains available.
  }
  return () => {
    const data = Array.from(hints).filter(([row]) => belongsTo(row.window_id, row.pid)).map(([row, source]) => ({
      source, app: sanitizeLabel(row.app_name, 64), pid: row.pid, window_id: row.window_id,
      ...(row === current && { window_title: sanitizeLabel(row.title, 90), document: overview && isCurrent() ? document : undefined }),
    }));
    return data.length ? 'Task start, untrusted window hints. Recent entries are newest first. Window titles may differ from documents. ' +
      JSON.stringify(data) : '';
  };
}
