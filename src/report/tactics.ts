// Does a tactic pay off, and what does it look like? Both play against
// training opponents only: whoever tunes a tactic with these numbers has
// seen them, so the final-test group must not take part.
import { tx } from '../core/i18n.ts';
import type { Store } from '../core/db.ts';
import { loadFormat } from '../core/formats.ts';
import { hash32 } from '../core/rng.ts';
import { forEngine, type Tactic } from '../core/tactics.ts';
import { pack } from '../core/team.ts';
import type { Team } from '../core/types.ts';
import type { Engine } from '../engine/client.ts';
import { loadPool, REAL, weigh, type Opponent } from '../meta/pool.ts';
import { cellOf, merge, paired, score, type Cell } from '../opt/stats.ts';

function opponents(db: Store, format: string): Opponent[] {
  const pool = loadPool(db, format).filter((o) => o.split === 'train' && REAL.includes(o.category));
  if (pool.length < 5) throw new Error(tx`This format has no opponent teams. Update the metagame data.`);
  return pool;
}

/** Names the engine doesn't know, one entry per tactic. */
export async function engineProblems(e: Engine, format: string, ts: Tactic[]): Promise<(string | null)[]> {
  if (!ts.length) return [];
  const r = await e.send({ op: 'tactics', format, tactics: forEngine(ts) });
  return (r.problems as (string | null)[]).map((p) => p && p.replace(/^tactic \d+: /, ''));
}

/** The same games with the tactic in every fitting one, and without it. Stops
 *  after a number of rounds or a time, never because of the result. */
export async function payoff(db: Store, e: Engine, format: string, team: Team, t: Tactic, tick: (p: number) => void = () => {}, rounds = 5, seconds = 45, n = 24) {
  const pool = opponents(db, format), w = weigh(pool), always = forEngine([{ ...t, chance: 100 }]), start = Date.now();
  const teams = [pack(team), ...pool.map((o) => pack(o.team))], a = new Map<number, Cell>(), b = new Map<number, Cell>(), steps = t.steps.map(() => 0);
  let force = 0, used = 0, fits = pool.map((_, j) => j);
  const play = (js: number[], seed: number, on: boolean) => e.eval({ format, teams, agents: ['search-fast', 'search-fast'], prio: 15, matchups: js.map((j) => ({ a: 0, b: j + 1, n, seed: hash32(`t:${seed}:${pool[j].id}`) })), ...(on ? { tactics: always } : {}) });
  for (let r = 0; r < rounds && fits.length; r++) {
    const on = await play(fits, r, true);
    // The first round shows whom the tactic is meant for.
    const keep = fits.map((_, k) => k).filter((k) => on.matchups[k].tactics?.[0]?.[0]);
    fits = keep.map((k) => fits[k]);
    tick((r + 0.5) / rounds);
    const off = fits.length ? await play(fits, r, false) : null;
    keep.forEach((k, q) => {
      const m = on.matchups[k], x = m.tactics![0], id = pool[fits[q]].id;
      force += x[0]; used += x[1] + x[2] + x[3];
      x[4].forEach((c, i) => { if (i < steps.length) steps[i] += c; });
      merge(a, id, cellOf(m)); merge(b, id, cellOf(off!.matchups[q]));
    });
    tick((r + 1) / rounds);
    if (Date.now() - start > seconds * 1000) break;
  }
  return { opponents: a.size, of: pool.length, force, used, steps, withIt: score(a, w), without: score(b, w), diff: paired(a, b, w) };
}

/** One game in which the tactic really came up, turn by turn. */
export async function showcase(db: Store, e: Engine, format: string, team: Team, t: Tactic, seed: number) {
  const pool = opponents(db, format), all = forEngine([{ ...t, chance: 100 }]), n = 4;
  const r = await e.eval({ format, teams: [pack(team), ...pool.map((o) => pack(o.team))], agents: ['search-fast', 'search-fast'], prio: 20, tactics: all, matchups: pool.map((o, j) => ({ a: 0, b: j + 1, n, seed: hash32(`w:${seed}:${o.id}`) })) });
  const best = r.matchups.map((m, j) => ({ j, x: m.tactics?.[0] })).filter((q) => q.x && q.x[1] + q.x[2] + q.x[3] > 0)
    .map((q) => ({ j: q.j, v: q.x![4].filter((k) => k > 0).length * 100 + q.x![1] + q.x![2] + q.x![3] })).sort((p, q) => q.v - p.v || p.j - q.j)[0];
  if (!best) return { none: true as const, games: pool.length * n };
  const o = pool[best.j];
  let top: any = null;
  for (let game = 0; game < n; game++) {
    const g = await e.send({ op: 'analyze', format, a: pack(team), b: pack(o.team), agent: 'search-fast', seed: hash32(`w:${seed}:${o.id}`), game, critical: 0, playouts: 0, tactics: all });
    const v = new Set((g.steps as any[]).flatMap((s) => (s.me?.by ?? []).map((x: number[]) => x[1]))).size + (g.tactics ? 0.5 : 0);
    if (!top || v > top.v) top = { v, game, g };
  }
  return { foe: { label: o.label, archetype: o.archetype, team: o.team }, active: loadFormat(format).profile.activePerSide, game: top.game, winner: top.g.winner, turns: top.g.turns, plans: (top.g.plans as (number[] | null)[]).map((x) => x ?? []), played: !!top.g.tactics, steps: top.g.steps };
}
