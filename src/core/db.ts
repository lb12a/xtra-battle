// SQLite with WAL. Migrations only ever add; each runs once in a transaction.
import { tx } from './i18n.ts';
import { RENAME_SQL } from './legacy.ts';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DATA } from './paths.ts';

const MIGRATIONS: string[] = [`
CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE teams(id INTEGER PRIMARY KEY, name TEXT NOT NULL, format TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', constraints TEXT NOT NULL DEFAULT '{}',
  current INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
CREATE TABLE versions(id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE, parent INTEGER, hash TEXT NOT NULL,
  team TEXT NOT NULL, label TEXT NOT NULL, source TEXT NOT NULL, run_id INTEGER, stats TEXT, created INTEGER NOT NULL);
CREATE INDEX versions_team ON versions(team_id, id);
CREATE TABLE changes(id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE, ts INTEGER NOT NULL, text TEXT NOT NULL);
CREATE TABLE sources(id TEXT NOT NULL, format TEXT NOT NULL, label TEXT NOT NULL, url TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, last_try INTEGER, last_ok INTEGER,
  rows INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', PRIMARY KEY(id, format)) WITHOUT ROWID;
CREATE TABLE meta_teams(ref TEXT PRIMARY KEY, format TEXT NOT NULL, source TEXT NOT NULL, hash TEXT NOT NULL, species TEXT NOT NULL, team TEXT NOT NULL,
  event TEXT NOT NULL DEFAULT '', date INTEGER NOT NULL, placing INTEGER, players INTEGER, wins INTEGER, losses INTEGER, rating INTEGER, points_known INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE INDEX meta_format ON meta_teams(format, date);
CREATE TABLE ladder(ref TEXT PRIMARY KEY, format TEXT NOT NULL, date INTEGER NOT NULL, rating INTEGER, species TEXT NOT NULL, won INTEGER) WITHOUT ROWID;
CREATE TABLE usage_prior(format TEXT PRIMARY KEY, source_format TEXT NOT NULL, month TEXT NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE opponents(id INTEGER PRIMARY KEY, format TEXT NOT NULL, hash TEXT NOT NULL, team TEXT NOT NULL, category TEXT NOT NULL, split TEXT NOT NULL, weight REAL NOT NULL,
  label TEXT NOT NULL, archetype TEXT NOT NULL, origin TEXT NOT NULL DEFAULT '', run_id INTEGER, active INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, UNIQUE(format, hash));
CREATE TABLE runs(id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL, format TEXT NOT NULL, state TEXT NOT NULL, config TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
  checkpoint BLOB, summary TEXT NOT NULL DEFAULT '{}');
CREATE TABLE candidates(run_id INTEGER NOT NULL, hash TEXT NOT NULL, team TEXT NOT NULL, parent TEXT, island INTEGER NOT NULL, op TEXT NOT NULL, gen INTEGER NOT NULL,
  games INTEGER NOT NULL, score REAL NOT NULL, diff REAL NOT NULL, se REAL NOT NULL, stage TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(run_id, hash)) WITHOUT ROWID;
CREATE INDEX candidates_score ON candidates(run_id, score);
CREATE TABLE run_events(id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}');
CREATE INDEX events_run ON run_events(run_id, id);
CREATE TABLE history(run_id INTEGER NOT NULL, ts INTEGER NOT NULL, games INTEGER NOT NULL, best REAL NOT NULL, incumbent REAL NOT NULL, heat REAL NOT NULL, variants INTEGER NOT NULL);
CREATE INDEX history_run ON history(run_id, ts);
CREATE TABLE failures(run_id INTEGER NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, count REAL NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(run_id, key)) WITHOUT ROWID;
CREATE TABLE duels(format TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, kos REAL NOT NULL, PRIMARY KEY(format, a, b)) WITHOUT ROWID;
CREATE TABLE models(id INTEGER PRIMARY KEY, format TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, status TEXT NOT NULL, games INTEGER NOT NULL, metrics TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE plans(key TEXT PRIMARY KEY, format TEXT NOT NULL, data TEXT NOT NULL, created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE replays(id INTEGER PRIMARY KEY, format TEXT NOT NULL, name TEXT NOT NULL, log BLOB NOT NULL, summary TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE checks(id INTEGER PRIMARY KEY, format TEXT NOT NULL, battles INTEGER NOT NULL, identical INTEGER NOT NULL, failed INTEGER NOT NULL, data TEXT NOT NULL, created INTEGER NOT NULL);
`,
RENAME_SQL,
`ALTER TABLE teams ADD COLUMN tactics TEXT NOT NULL DEFAULT '[]';`];

export class Store {
  readonly db: DatabaseSync;
  readonly file: string;
  private stmts = new Map<string, StatementSync>();

  constructor(file = path.join(DATA, 'xtrabattle.sqlite')) {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;');
    const v = (this.db.prepare('PRAGMA user_version').get() as any).user_version as number;
    if (v > MIGRATIONS.length) throw new Error(tx`This database comes from a newer version of the program.`);
    for (let k = v; k < MIGRATIONS.length; k++) {
      this.tx(() => { this.db.exec(MIGRATIONS[k]); this.db.exec(`PRAGMA user_version=${k + 1}`); });
    }
  }

  private st(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) this.stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }
  all<T = any>(sql: string, ...p: any[]): T[] { return this.st(sql).all(...p) as T[]; }
  get<T = any>(sql: string, ...p: any[]): T | undefined { return this.st(sql).get(...p) as T | undefined; }
  run(sql: string, ...p: any[]): number { return Number(this.st(sql).run(...p).lastInsertRowid); }

  tx<T>(f: () => T): T {
    if (this.db.isTransaction) return f();
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = f(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  kv<T>(key: string, fallback: T): T {
    const r = this.get<{ value: string }>('SELECT value FROM kv WHERE key=?', key);
    return r ? JSON.parse(r.value) : fallback;
  }
  setKv(key: string, value: unknown): void { this.run('INSERT INTO kv VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value)); }

  /** A consistent copy of the whole database; keeps the newest seven. */
  backup(): string {
    const dir = path.join(path.dirname(this.file), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const to = path.join(dir, `xtrabattle-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.sqlite`);
    if (!fs.existsSync(to)) this.db.exec(`VACUUM INTO '${to.replaceAll("'", "''")}'`);
    const old = fs.readdirSync(dir).filter((f) => /^xtrabattle-.*\.sqlite$/.test(f)).sort();
    for (const f of old.slice(0, -7)) fs.rmSync(path.join(dir, f));
    return to;
  }
  close(): void { this.stmts.clear(); this.db.close(); }
}

export const zip = (v: unknown): Uint8Array => zlib.gzipSync(JSON.stringify(v), { level: 5 });
export const unzip = <T = any>(b: Uint8Array): T => JSON.parse(zlib.gunzipSync(b).toString('utf8'));
