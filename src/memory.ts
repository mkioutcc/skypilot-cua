import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AgentError } from './contract.js';
import { home } from './preferences.js';

const file = join(home, 'navigation.sqlite');
const summaries = z.array(z.object({
  id: z.int(), app: z.string(), steps: z.int(), uses: z.int(), failures: z.int(), updatedUTC: z.string(),
}));
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const program = z.array(z.strictObject({ before: fingerprint, target: fingerprint, after: fingerprint })).min(1).max(6);
export type Route = z.infer<typeof program>;
const method = z.enum(['element', 'point', 'capture', 'live']);
export type Method = z.infer<typeof method>;
const methodRows = z.array(z.object({ id: z.int(), app: z.string(), method, successes: z.int(), failures: z.int() }));
export const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// Keep SQLite optional on runtimes without the built-in module. Never store screenshots,
// coordinates, window titles, instructions, control labels, user input or model outputs.
function open() {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=100; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, enabled INTEGER, epoch TEXT, salt TEXT);
      CREATE TABLE IF NOT EXISTS routes (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT, task TEXT UNIQUE,
        steps TEXT, uses INTEGER, failures INTEGER, updated INTEGER);
      CREATE TABLE IF NOT EXISTS methods (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT, target TEXT, method TEXT,
        successes INTEGER, failures INTEGER, updated INTEGER, UNIQUE(target, method));`);
    db.prepare('INSERT OR IGNORE INTO settings VALUES (1,0,?,?)').run(randomUUID(), randomUUID());
    return db;
  } catch (error) { db.close(); throw error; }
}

export function manageMemory(args: string[]) {
  const [action = 'list', id] = args;
  if (action === 'forget' || action === 'forget-method' ? args.length !== 2 || !/^[1-9][0-9]*$/.test(id ?? '') :
    args.length > 1 || !['on','off','list','clear'].includes(action)) {
    throw new AgentError('Use skypilot memory on | off | list | forget ID | forget-method ID | clear.');
  }
  if (!existsSync(file) && action !== 'on') return { enabled: false, routes: [], methods: [] };
  let db: DatabaseSync | undefined;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    db = open();
    if (action !== 'list') {
      db.exec('BEGIN IMMEDIATE');
      // Invalidate in-flight readers and writers, even across processes.
      db.prepare('UPDATE settings SET epoch=?').run(randomUUID());
      if (action === 'off' || action === 'on') db.prepare('UPDATE settings SET enabled=?').run(Number(action === 'on'));
      if (action === 'forget') db.prepare('DELETE FROM routes WHERE id=?').run(id!);
      if (action === 'forget-method') db.prepare('DELETE FROM methods WHERE id=?').run(id!);
      if (action === 'clear') {
        db.exec('DELETE FROM routes');
        db.exec('DELETE FROM methods');
        db.prepare('UPDATE settings SET salt=?').run(randomUUID());
      }
      db.exec('COMMIT');
    }
    return { enabled: db.prepare('SELECT enabled FROM settings WHERE id=1').get()?.enabled === 1,
      methods: methodRows.parse(db.prepare('SELECT id,app,method,successes,failures FROM methods ORDER BY updated DESC').all()),
      routes: summaries.parse(db.prepare(`SELECT id,app,json_array_length(steps) AS steps,uses,failures,
        datetime(updated/1000,'unixepoch') AS updatedUTC FROM routes ORDER BY updated DESC`).all()) };
  } catch { throw new AgentError('Cannot manage navigation memory. Check write access to ' + file + '.'); }
  finally { db?.close(); }
}

/** One session, one exact task. A failed route is quarantined until learned again. */
export class Memory {
  private constructor(private db: DatabaseSync, private epoch: string, private salt: string) {}

  static enabled() {
    if (!existsSync(file)) return;
    let db: DatabaseSync | undefined;
    try {
      db = open();
      const settings = db.prepare('SELECT * FROM settings WHERE id=1').get();
      if (settings?.enabled === 1 && typeof settings.epoch === 'string' && typeof settings.salt === 'string') {
        return new Memory(db, settings.epoch, settings.salt);
      }
    } catch { /* Unavailable storage never blocks the ordinary visual loop. */ }
    db?.close();
  }

  key(...identity: unknown[]) { return digest('navigation-v1', this.salt, identity); }

  /** Rank only the currently admitted background methods. No stored action or coordinates. */
  preferred(key: string, allowed: Method[]) {
    try {
      const rows = methodRows.parse(this.db.prepare(`SELECT id,app,method,successes,failures FROM methods
        WHERE target=? AND updated>=? AND EXISTS (SELECT 1 FROM settings WHERE enabled=1 AND epoch=?)`)
        .all(key, Date.now() - 30 * 86400000, this.epoch));
      if (!rows.length) return;
      const score = (m: Method) => {
        const row = rows.find(r => r.method === m);
        return !row ? 0 : row.failures ? -row.failures : row.successes;
      };
      return allowed.toSorted((a,b) => score(b)-score(a))[0];
    } catch { return; }
  }

  recordMethod(app: string, key: string, how: Method, verified: boolean) {
    try {
      this.db.prepare(`INSERT INTO methods(app,target,method,successes,failures,updated)
        SELECT ?,?,?,?,?,? FROM settings WHERE epoch=? AND enabled=1
        ON CONFLICT(target,method) DO UPDATE SET successes=min(1000,successes+excluded.successes),
          failures=CASE WHEN excluded.successes THEN 0 ELSE min(10,failures+1) END, updated=excluded.updated`)
        .run(app, key, how, Number(verified), Number(!verified), Date.now(), this.epoch);
      this.db.exec('DELETE FROM methods WHERE id IN (SELECT id FROM methods ORDER BY updated DESC LIMIT -1 OFFSET 256)');
    } catch { /* An unavailable store never changes a receipt. */ }
  }

  lookup(key: string): Route | undefined {
    try {
      const row = this.db.prepare('SELECT steps FROM routes WHERE task=? AND failures=0').get(key);
      if (typeof row?.steps === 'string') return program.parse(JSON.parse(row.steps));
    } catch { /* Never execute a malformed route. */ }
  }

  /** The graph is a projection of live, successful routes. Forgetting a route
   * removes its edges too; there is no second store of private navigation data. */
  graph(app: string) {
    const edges = new Map<string, { transition: Route[number]; owner: string }[]>();
    try {
      const rows = this.db.prepare('SELECT task,steps FROM routes WHERE app=? AND failures=0 ORDER BY uses DESC, updated DESC LIMIT 256').all(app);
      for (const row of rows) {
        if (typeof row.steps !== 'string' || typeof row.task !== 'string') continue;
        for (const transition of program.parse(JSON.parse(row.steps))) {
          const outbound = edges.get(transition.before) ?? [];
          outbound.push({ transition, owner: row.task });
          edges.set(transition.before, outbound);
        }
      }
    } catch { edges.clear(); }
    return edges;
  }

  current() {
    try { return !!this.db.prepare('SELECT 1 FROM settings WHERE enabled=1 AND epoch=?').get(this.epoch); }
    catch { return false; }
  }

  save(key: string, app: string, steps: Route) {
    if (!program.safeParse(steps).success) return false;
    try {
      const saved = this.db.prepare(`INSERT INTO routes(app,task,steps,uses,failures,updated)
        SELECT ?,?,?,0,0,? FROM settings WHERE epoch=? AND enabled=1
        ON CONFLICT(task) DO UPDATE SET steps=excluded.steps, uses=0, failures=0, updated=excluded.updated`)
        .run(app, key, JSON.stringify(steps), Date.now(), this.epoch);
      this.db.exec('DELETE FROM routes WHERE id IN (SELECT id FROM routes ORDER BY updated DESC LIMIT -1 OFFSET 256)');
      return !!saved.changes;
    } catch { return false; }
  }

  feedback(key: string, success: boolean) {
    try {
      this.db.prepare(`UPDATE routes SET uses=uses+?,failures=failures+?,updated=?
        WHERE task=? AND EXISTS (SELECT 1 FROM settings WHERE enabled=1 AND epoch=?)`)
        .run(Number(success), Number(!success), Date.now(), key, this.epoch);
    } catch { /* Best effort only. */ }
  }

  close() { this.db.close(); }
}
