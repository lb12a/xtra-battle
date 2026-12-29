// Self-play training. A new network replaces the current one only after it has
// beaten it in a league match on fresh seeds, never because its loss is lower.
import { tx } from '../core/i18n.ts';
import path from 'node:path';
import fs from 'node:fs';
import type { Store } from '../core/db.ts';
import { MODELS, ROOT } from '../core/paths.ts';
import { pack } from '../core/team.ts';
import { Rng } from '../core/rng.ts';
import type { AgentSpec, Engine } from '../engine/client.ts';
import { loadPool } from '../meta/pool.ts';

export interface LeagueRow { w: number; l: number; t: number; unfinished: number; rate: number; se: number }

export async function league(e: Engine, format: string, teams: string[], a: AgentSpec, b: AgentSpec, games: number, seed: number, prio = 0): Promise<LeagueRow> {
  const rng = new Rng(seed);
  const matchups = Array.from({ length: Math.ceil(games / 4) }, (_, k) => ({ a: rng.int(teams.length), b: rng.int(teams.length), n: 2, seed: seed * 7 + k * 13 }))
    // Each pairing is played with the teams exchanged too, so team strength cancels.
    .flatMap((m) => [m, { ...m, a: m.b, b: m.a }]);
  const r = await e.eval({ format, teams, matchups, agents: [a, b], prio });
  if (r.cancelled) throw new Error('cancelled');
  const x = r.matchups.reduce((s, m) => ({ w: s.w + m.w, l: s.l + m.l, t: s.t + m.t, unfinished: s.unfinished + m.unfinished + m.errors }), { w: 0, l: 0, t: 0, unfinished: 0 });
  const n = x.w + x.l + x.t, rate = (x.w + x.t / 2) / n;
  return { ...x, rate, se: Math.sqrt((rate * (1 - rate)) / n) };
}

export interface TrainStep { ok: boolean; promoted: boolean; name: string; games: number; positions: number; lossBefore: number; lossAfter: number; accAfter: number; league: LeagueRow; ms: number }

export class Trainer {
  private db: Store;
  private e: Engine;
  readonly format: string;
  /** The learner goes on from its last state, promoted or not. */
  private learner = '';
  constructor(db: Store, e: Engine, format: string) { this.db = db; this.e = e; this.format = format; }

  current(): any | undefined { return this.db.get("SELECT * FROM models WHERE format=? AND status='current' ORDER BY id DESC", this.format); }

  /** Loads the league winner of this format, or the hand-written evaluation. */
  async load(): Promise<string> {
    const m = this.current();
    if (m && fs.existsSync(m.path)) {
      try { await this.e.configure({ op: 'model', name: 'current', path: m.path }); return m.name; } catch { this.db.run("UPDATE models SET status='broken' WHERE id=?", m.id); return this.load(); }
    }
    // Nothing trained on this computer yet: start with the network that ships
    // with the program, else with the hand-written evaluation.
    const shipped = path.join(ROOT, 'engine/models', `${this.format}.bin`);
    if (fs.existsSync(shipped)) { try { await this.e.configure({ op: 'model', name: 'current', path: shipped }); return tx`Bundled network`; } catch { /* other network size */ } }
    await this.e.configure({ op: 'model', name: 'current' });
    return tx`hand-written rules`;
  }

  async step(games: number, seed: number, kind = 'search-fast', prio = 0, epochs = 2): Promise<TrainStep> {
    const t0 = Date.now();
    const pool = loadPool(this.db, this.format).filter((o) => o.split === 'train');
    if (pool.length < 10) throw new Error(tx`Too few teams for training.`);
    const teams = pool.map((o) => pack(o.team));
    const n = (this.db.get('SELECT MAX(id) n FROM models')?.n ?? 0) + 1;
    const name = `${this.format}-${String(n).padStart(4, '0')}`;
    const out = path.join(MODELS, `${name}.bin`);
    const r = await this.e.send({ op: 'train', format: this.format, teams, games, agent: { kind, model: 'current' }, ...(this.learner ? { init: 'learner' } : {}), seed, out, epochs, mix: 0.35 });
    if (r.cancelled) throw new Error('cancelled');
    await this.e.send({ op: 'model', name: 'challenger', path: out });
    const L = await league(this.e, this.format, teams, { kind, model: 'challenger' }, { kind, model: 'current' }, 3000, seed ^ 0x5bd1, prio);
    const promoted = L.rate - 1.64 * L.se > 0.5;
    const total = (this.current()?.games ?? 0) + r.games;
    this.db.tx(() => {
      if (promoted) this.db.run("UPDATE models SET status='former' WHERE format=? AND status='current'", this.format);
      this.db.run('INSERT INTO models(id,format,name,path,status,games,metrics,created) VALUES(?,?,?,?,?,?,?,?)', n, this.format, name, out, promoted ? 'current' : 'rejected', total,
        JSON.stringify({ lossBefore: r.lossBefore, lossAfter: r.lossAfter, accuracy: r.accAfter, positions: r.positions, league: L, agent: kind }), Date.now());
    });
    // Clearly behind: start again from the champion instead of drifting on.
    const lost = L.rate + 1.64 * L.se < 0.5;
    this.learner = lost ? '' : name;
    if (!lost) await this.e.send({ op: 'model', name: 'learner', path: out });
    if (promoted) await this.load(); else fs.rmSync(out, { force: true });
    // Former winners beyond the newest six are only history rows.
    for (const o of this.db.all("SELECT id, path FROM models WHERE format=? AND status='former' ORDER BY id DESC LIMIT -1 OFFSET 6", this.format)) fs.rmSync(o.path, { force: true });
    return { ok: true, promoted, name, games: r.games, positions: r.positions, lossBefore: r.lossBefore, lossAfter: r.lossAfter, accAfter: r.accAfter, league: L, ms: Date.now() - t0 };
  }
}
