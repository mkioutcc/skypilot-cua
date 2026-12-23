import { controlScope, type Control, type Controls } from './controls.js';
import { Memory, type Method } from './memory.js';

/** A surface supplies the legal methods afresh. History can change their order
 * but cannot grant a capability, replay a step or switch to the foreground. */
export class Methods {
  private store?: Memory;
  private pending?: { item: Control; method: Method; app: string; key?: string; hit: boolean };
  readonly counts = { methodHits: 0, methods: {} as Record<string, number> };

  choose(map: Controls, item: Control, allowed: [Method, ...Method[]], scope?: string) {
    this.store ??= Memory.enabled();
    const store = this.store;
    const app = map.app;
    const host = /^(?:applicationframehost|rundll32|dllhost|mmc)(?:\.exe)?$/i.test(app);
    const key = store?.key('method-v1', app.toLowerCase(), scope ?? (host ? map.title : controlScope(map)),
      item.role, item.label, !!item.toggle, !!item.selectable);
    const preferred = key && store ? store.preferred(key, allowed) : undefined;
    const method = preferred ?? allowed[0];
    this.pending = { item, key, app, method, hit:!!preferred };
    return method;
  }

  sent(item: Control) {
    const selection = this.pending;
    if (selection?.item !== item) return;
    if (selection.hit) this.counts.methodHits++;
    const { methods } = this.counts;
    methods[selection.method] = (methods[selection.method] ?? 0) + 1;
  }

  current(item: Control) { return this.pending?.item === item ? this.pending.method : undefined; }

  feedback(item: Control, verified: boolean) {
    const p = this.pending;
    if (p?.item !== item) return;
    this.pending = undefined;
    if (p.key) this.store?.recordMethod(p.app, p.key, p.method, verified);
  }

  close() { this.store?.close(); }
}
