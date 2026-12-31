// The autonomous laboratory. Several islands evolve teams in parallel; every
// variant is raced against the current best on the same opponents and seeds; a
// surrogate and bandits learn which ideas pay off; losses feed targeted
// repairs; and only a team that wins on separate opponents becomes the new
// best. It runs until it is told to stop.
import { num, tr, tx } from '../core/i18n.ts';
import { upgradeCheckpoint } from '../core/legacy.ts';
import { unzip, zip, type Store } from '../core/db.ts';
import { loadFormat, megaOf, statOf, type FormatData } from '../core/formats.ts';
import { check, freeLock, pinned } from '../core/locks.ts';
import { toID } from '../core/ps.ts';
import { hash32, Rng } from '../core/rng.ts';
import { pack, speciesKey, teamHash } from '../core/team.ts';
import type { Constraints, OpponentCategory, Team } from '../core/types.ts';
import type { AgentSpec, Engine, MatchupResult } from '../engine/client.ts';
import { archetype } from '../meta/archetype.ts';
import { loadPool, REAL, weigh, type Opponent } from '../meta/pool.ts';
import { getPrior } from '../meta/providers.ts';
import { metaReport, metaTeams, setLibrary } from '../meta/stats.ts';
import { describe, OPS, propose, type Proposal, type Weakness, type World } from './operators.ts';
import { openParts } from '../core/draft.ts';
import { forEngine, type Tactic } from '../core/tactics.ts';
import { fill } from './fill.ts';
import { cellOf, merge, paired, played, promotionZ, rateOf, score, tail, wilson, type Cell, type Score } from './stats.ts';
import { Bandit, features, Surrogate } from './surrogate.ts';

export interface LabConfig { agent: AgentSpec; checkAgent: AgentSpec; finalAgent: AgentSpec; perGeneration: number; blocks: number; alpha: number; minGain: number; seed: number; tactics?: Tactic[] }
/** Percentage points, German style. */
const pp = (x: number): string => num(100 * x, 1);

export const LAB_DEFAULTS: LabConfig = { agent: 'search-fast', checkAgent: 'search-check', finalAgent: 'search', perGeneration: 36, blocks: 20, alpha: 0.1, minGain: 0, seed: 1 };

interface IslandDef { name: string; goal: string; ops: [string, number][]; elite: boolean; model: number }
export const ISLANDS: IslandDef[] = [
  { name: 'Fine-tuning', goal: 'Small changes to the best team', elite: true, model: 0.8, ops: [['move', 1], ['item', 1], ['nature', 0.6], ['points', 1], ['speed', 1], ['set', 1], ['ability', 0.4]] },
  { name: 'Structure', goal: 'Replace one or two Pokémon', elite: true, model: 1, ops: [['swap1', 1], ['swap2', 1], ['core', 0.8], ['megaswap', 0.8], ['set', 0.3]] },
  { name: 'Combinations', goal: 'Cross cores and teams', elite: false, model: 1, ops: [['cross', 1.2], ['core', 1.2], ['swap2', 0.7], ['set', 0.4], ['item', 0.3]] },
  { name: 'Radical rebuild', goal: 'Three new Pokémon at once, new plans', elite: false, model: 0.7, ops: [['swap3', 1], ['megaswap', 1], ['core', 0.7], ['cross', 0.6], ['move', 0.3], ['points', 0.3]] },
  { name: 'Outsiders', goal: 'Rarely played Pokémon', elite: false, model: 0.5, ops: [['wild', 1.2], ['set', 0.5], ['move', 0.6], ['item', 0.6], ['points', 0.4]] },
  { name: 'Loss repair', goal: 'Answers to measured losses', elite: true, model: 0.8, ops: [['fix-bulk', 1], ['fix-speed', 1], ['fix-resist', 0.8], ['fix-counter', 1.2], ['fix-hit', 1], ['fix-passenger', 1]] },
];

/** The steps of a round, in order. */
export const PHASES = ['Designing variants', 'Quick test', 'Comparison', 'Deep dive', 'Full opponent list', 'Re-measuring the candidate', 'Decision on separate opponents', 'Final test on untouched opponents', 'Studying losses', 'Opponents evolve counters'];

interface Entry { hash: string; team: Team; parent: string | null; island: number; op: string; why: string; gen: number; cells: Map<number, Cell>; block: number; score: Score; diff: number; se: number }
interface Island { pop: Entry[]; tried: number; good: number; born: number }

export interface LabSnapshot {
  runId: number; state: string; phase: string; phases: string[]; trail: string[]; progress: number;
  race: { id: string; island: number; text: string; diff: number; se: number; games: number; in: boolean }[]; generation: number; games: number; variants: number; invalid: number; unfinished: number; gamesPerSecond: number; elapsed: number;
  heat: number; stall: number; attempts: number; promotions: number; skill: number | null;
  original: Reading; best: Reading; bestTeam: Team; originalTeam: Team; bestHash: string; change: string; holdout: Holdout | null;
  islands: { name: string; goal: string; tried: number; good: number; best: number | null; size: number; age: number }[];
  ops: { op: string; label: string; tries: number; wins: number }[];
  weaknesses: Weakness[]; groups: { name: string; rate: number; games: number; se: number }[];
  /** Variants left out because this or an earlier run already knew them. */
  repeats: number; known: number;
  /** The entry had open spots and `originalTeam` is the lab's completion. */
  filled: { tried: number; games: number } | null; draft: Team | null;
  tactics: { name: string; chance: number; games: number; wins: number; force: number; steps: number[] }[];
  hall: { key: string; label: string; rate: number; se: number; games: number; tail: number; hash: string; team: Team; why: string }[];
}
interface Reading { rate: number; se: number; games: number; real: number; worst: number }
export interface Holdout { original: Score; best: Score; diff: number; se: number; hash: string; agent: string; opponents: number; at: number }

const mapOut = (m: Map<number, Cell>) => [...m].map(([k, c]) => [k, c.w, c.l, c.t, c.u]);
const mapIn = (a: number[][]): Map<number, Cell> => new Map(a.map(([k, w, l, t, u]) => [k, { w, l, t, u }]));
const entryOut = (e: Entry) => ({ ...e, cells: mapOut(e.cells) });
const entryIn = (j: any): Entry => ({ ...j, cells: mapIn(j.cells) });
class Stopped extends Error {}
/** A team with stat points rounded. Speed stays exact: one point can decide
 *  who moves first. */
const rough = (t: Team): string => t.map((s) => [toID(s.species), toID(s.item), toID(s.ability), s.moves.map(toID).sort().join('.'), s.nature, s.points.spe, ...(['hp', 'atk', 'def', 'spa', 'spd'] as const).map((k) => Math.round(s.points[k] / 4))].join('|')).sort().join('/');

export class Lab {
  readonly runId: number;
  readonly format: string;
  original: Team;
  c: Constraints;
  /** What the user entered, if parts of it were open. */
  readonly draft: Team | null;
  private draftLocks: Constraints;
  private filled: { tried: number; games: number } | null = null;
  readonly cfg: LabConfig;
  private db: Store;
  private e: Engine;
  private f: FormatData;
  private rng: Rng;
  private pool: Opponent[] = [];
  private byId = new Map<number, Opponent>();
  private weights = new Map<number, number>();
  private blockOf = new Map<number, number>();
  private epoch = 0;
  private world!: World;
  private sur: Surrogate;
  private groups: string[] = [];
  private bandits: Bandit[];
  private islandBandit = new Bandit(0.97);
  private islands: Island[] = ISLANDS.map(() => ({ pop: [], tried: 0, good: 0, born: 0 }));
  private origin!: Entry;
  private best!: Entry;
  private seen = new Set<string>();
  /** Results of earlier runs by team, and whether they were measured under the
   *  same conditions. */
  private memory = new Map<string, { score: number; se: number; games: number; same: boolean; run: number }>();
  /** Near copies of these lost clearly: a few stat points don't change that. */
  private dull = new Set<string>();
  private repeats = 0;
  private play: { games: number; wins: number; force: number; steps: number[] }[] = [];
  private archive = new Map<string, Entry>();
  private tested = new Set<string>();
  private heat = 1;
  private stall = 0;
  private attempts = 0;
  private checks = 0;
  private promotions = 0;
  /** The team the current best replaced, until the final test confirmed it. */
  private previous: Entry | null = null;
  private gen = 0;
  private games = 0;
  private variants = 0;
  private invalid = 0;
  private unfinished = 0;
  private elapsed = 0;
  private started = 0;
  private holdout: Holdout | null = null;
  private weakGen = -99;
  private weakHash = '';
  private weakRound = 0;
  private advGen = 0;
  private stopFlag = false;
  private jobs = new Set<number>();
  private rate: [number, number][] = [];
  private saved = 0;
  private step = 'Preparing';
  /** Battles the current step has finished and planned so far. */
  private done = 0; private planned = 0;
  get phase(): string { return this.step; }
  set phase(s: string) { this.step = s; this.done = this.planned = 0; if (s === PHASES[0]) this.trail = []; if (PHASES.includes(s)) this.trail.push(s); }
  /** Steps this round has reached, and the variants racing in it. */
  private trail: string[] = [];
  private racers: { x: Entry; text: string }[] = []; private alive = new Set<string>();
  onEvent: (kind: string, text: string, data?: any) => void = () => {};

  constructor(db: Store, e: Engine, runId: number, format: string, original: Team, c: Constraints, cfg: LabConfig) {
    this.db = db; this.e = e; this.runId = runId; this.format = format; this.original = original; this.c = this.draftLocks = c; this.cfg = cfg;
    this.f = loadFormat(format);
    this.draft = openParts(this.f, original, c) ? original : null;
    this.rng = new Rng(hash32(`${runId}:${cfg.seed}`));
    this.sur = new Surrogate(1);
    this.bandits = ISLANDS.map(() => new Bandit());
  }

  // ---- setup, checkpoint, restore ----------------------------------------

  private loadOpponents(): void {
    this.pool = loadPool(this.db, this.format, this.runId);
    this.byId = new Map(this.pool.map((o) => [o.id, o]));
    const train = this.pool.filter((o) => o.split === 'train');
    this.weights = weigh(train);
    for (const s of ['select', 'holdout'] as const) for (const [k, v] of weigh(this.pool.filter((o) => o.split === s && REAL.includes(o.category)))) this.weights.set(k, v);
    // Strata: neighbours in this order are alike, so each block gets one of each.
    const order = [...train].sort((a, b) => a.category.localeCompare(b.category) || a.archetype.localeCompare(b.archetype) || a.id - b.id);
    let i = 0;
    for (const o of order) if (!this.blockOf.has(o.id)) this.blockOf.set(o.id, (hash32(`b${Math.floor(i / this.cfg.blocks)}`) + i++) % this.cfg.blocks);
    if (!this.groups.length) {
      const w = new Map<string, number>();
      for (const o of train) w.set(o.archetype, (w.get(o.archetype) ?? 0) + this.weights.get(o.id)!);
      this.groups = [...w].sort((a, b) => b[1] - a[1]).slice(0, 7).map((x) => x[0]);
      this.sur = new Surrogate(1 + this.groups.length + 1);
    }
  }

  private makeWorld(): void {
    const teams = metaTeams(this.db, this.format), meta = metaReport(this.db, this.format);
    const speeds = [...new Set(teams.flatMap((t) => t.team.map((s) => statOf(this.f, s, 'spe', megaOf(this.f, s) ?? s.species))))].sort((a, b) => a - b);
    const duels = new Map<string, Map<string, number>>();
    for (const d of this.db.all('SELECT a, b, kos FROM duels WHERE format=?', this.format)) { let m = duels.get(d.a); if (!m) duels.set(d.a, (m = new Map())); m.set(d.b, d.kos); }
    this.world = { f: this.f, format: this.format, original: this.original, c: this.c, rng: this.rng, e: this.e, lib: setLibrary(this.db, this.format), prior: getPrior(this.db, this.format), meta, teams, visits: this.world?.visits ?? new Map(), duels, weak: this.world?.weak ?? [], speeds, partners: [] };
  }

  private entry(team: Team, parent: string | null, island: number, op: string, why: string): Entry {
    return { hash: teamHash(team), team, parent, island, op, why, gen: this.gen, cells: new Map(), block: 0, score: { rate: 0.5, se: 0.5, games: 0, unfinished: 0 }, diff: 0, se: 1 };
  }

  /** Makes `team` the original; the user's locks follow their Pokémon. */
  private adopt(team: Team): void {
    const d = this.draft!, at = team.map((s) => d.findIndex((o) => toID(o.species) === toID(s.species)));
    this.original = team;
    this.c = { ...this.draftLocks, locks: at.map((i) => (i >= 0 ? { ...this.draftLocks.locks[i], moves: [...this.draftLocks.locks[i].moves] } : freeLock())) };
    if (this.world) { this.world.original = team; this.world.c = this.c; }
  }

  /** Different, legal ways to finish the user's entry. */
  private async completions(n: number, tries: number): Promise<Team[]> {
    const out = new Map<string, Team>(), w = { ...this.world, original: this.draft!, c: this.draftLocks } as World;
    for (let t = 0; t < tries && out.size < n; t++) {
      if (t % 6 === 5) await new Promise((r) => setImmediate(r));
      const x = fill(w, this.draft!);
      if (x && !this.settled(teamHash(x))) out.set(teamHash(x), x);
    }
    return [...out.values()];
  }

  /** Plays many completions and starts from the best one. It then gets fresh
   *  games: the best of many always looks better than it is. */
  private async fillUp(): Promise<void> {
    this.phase = 'Completing your team';
    const from = this.games, teams = await this.completions(48, 700);
    let field = teams.map((t, i) => (teamHash(t) === this.origin.hash ? this.origin : this.entry(t, null, i % ISLANDS.length, 'fill', tx`Completes your team`)));
    // What earlier runs found around the same entry takes part again.
    const all = [...new Set([this.origin, ...field, ...this.heirs()])];
    field = all;
    this.racers = all.map((x) => ({ x, text: describe(this.draft!, x.team) })); this.alive = new Set(all.map((x) => x.hash));
    for (const [blocks, keep] of [[1, 0.4], [2, 0.4], [5, 0.4], [Math.max(1, this.reach - 8), 1]] as [number, number][]) {
      if (field.length < 2) break;
      await this.race(field, blocks);
      field = [...field].sort((a, b) => b.score.rate - a.score.rate);
      field = field.slice(0, Math.max(2, Math.ceil(field.length * keep)));
      this.alive = new Set(field.map((x) => x.hash));
    }
    const win = [...field].sort((a, b) => b.score.rate - a.score.rate)[0] ?? this.origin;
    this.adopt(win.team);
    this.db.tx(() => { for (const x of all) { this.seen.add(x.hash); this.sur.learn(features(this.f, x.team), this.outputs(x), x.score.games); this.record(x, 'dropped'); if (x !== win && x.score.games >= this.enough(200)) this.admit(x); } });
    this.variants += all.length;
    this.epoch++;
    this.origin = this.best = { ...this.entry(win.team, null, 0, 'start', tx`Original team`) };
    this.play = [];
    this.filled = { tried: all.length, games: this.games - from };
    this.record(this.origin, 'best');
    this.onEvent('filled', tx`Your team had open spots. The lab played ${all.length} ways to fill them over ${num(this.filled.games)} battles and starts with the best one: ${describe(this.draft!, win.team)}`, { team: win.team });
    this.save();
  }

  /** What a result depends on besides the team itself. */
  private context(): string {
    const m = this.db.get("SELECT name FROM models WHERE format=? AND status='current' ORDER BY id DESC", this.format)?.name ?? 'hand';
    return hash32(JSON.stringify([m, this.cfg.agent, forEngine(this.cfg.tactics ?? []), this.pool.filter((o) => o.split === 'train' && REAL.includes(o.category)).map((o) => o.hash).sort()])).toString(36);
  }

  /** Reads what earlier runs in this format found out. `learn` also teaches it
   *  to the team model, so a new run does not start from nothing. */
  private recall(learn: boolean): void {
    const now = this.context(), runs = new Map<number, boolean>();
    for (const r of this.db.all('SELECT id, summary FROM runs WHERE format=? AND id<>?', this.format, this.runId)) runs.set(r.id, JSON.parse(r.summary).context === now);
    if (!runs.size) return;
    const fresh: string[] = [];
    for (const r of this.db.all('SELECT c.run_id, c.hash, c.score, c.se, c.games FROM candidates c JOIN runs r ON r.id=c.run_id WHERE r.format=? AND c.run_id<>? AND c.games>0 ORDER BY c.run_id, c.gen, c.hash', this.format, this.runId)) {
      const same = runs.get(r.run_id)!, old = this.memory.get(r.hash);
      if (old && (old.same === same ? old.games >= r.games : old.same)) continue;
      if (!old) fresh.push(r.hash);
      this.memory.set(r.hash, { score: r.score, se: r.se, games: r.games, same, run: r.run_id });
    }
    if (!learn || !this.memory.size) return;
    for (const h of fresh.slice(-1000)) {
      const m = this.memory.get(h)!, t = this.db.get('SELECT team FROM candidates WHERE run_id=? AND hash=?', m.run, h);
      // Only the overall result was kept, and it counts for half.
      if (t) this.sur.learn(features(this.f, JSON.parse(t.team)), Array(this.sur.outputs).fill(m.score), m.games / 2);
    }
    this.onEvent('memory', tx`Remembers ${num(this.memory.size)} teams from earlier runs. Only the strongest of them play again.`);
  }

  /** Measured in an earlier run. Under the same conditions there is nothing
   *  new to find out: its strongest teams come back through `heirs`. Results
   *  from other conditions only count when they were clearly worse. */
  private settled(hash: string): boolean {
    const m = this.memory.get(hash);
    return !!m && (m.same || (this.best.score.games > 0 && m.score + 2 * m.se + 0.05 < this.best.score.rate));
  }

  /** The strongest teams of earlier runs that fit this one. */
  private heirs(): Entry[] {
    const out: Entry[] = [];
    const top = [...this.memory].filter(([h, m]) => m.games >= 100 && !this.seen.has(h)).sort((a, b) => b[1].score - b[1].se - (a[1].score - a[1].se)).slice(0, 200);
    for (const [h, m] of top) {
      if (out.length >= 8) break;
      const team = JSON.parse(this.db.get('SELECT team FROM candidates WHERE run_id=? AND hash=?', m.run, h)!.team) as Team;
      if (check(this.original, team, this.c, this.format).length) continue;
      this.seen.add(h);
      out.push(this.entry(team, null, out.length % ISLANDS.length, 'memory', tx`Strong in run ${m.run}`));
    }
    return out;
  }

  init(): void {
    this.loadOpponents();
    if (this.pool.filter((o) => o.split === 'train').length < 20) throw new Error(tx`Too few opponent teams. Update the metagame data first.`);
    this.makeWorld();
    if (this.draft) {
      // Something to stand on until the completions have been played.
      let first: Team | null = null;
      for (let t = 0; t < 400 && !first; t++) first = fill(this.world, this.draft);
      if (!first) throw new Error(tx`No legal team could be built around what you entered. Check the locks and rules.`);
      this.adopt(first);
    }
    const bad = check(this.original, this.original, this.c, this.format);
    if (bad.length) throw new Error(tx`The original team is not legal: ${bad[0]}`);
    this.recall(true);
    this.origin = this.entry(this.original, null, 0, 'start', tx`Original team`);
    this.best = this.origin;
    this.seen.add(this.origin.hash);
    this.record(this.origin, 'best');
  }

  save(): void {
    const j = {
      v: 2, rng: this.rng.s, epoch: this.epoch, blockOf: [...this.blockOf], groups: this.groups, sur: this.sur.save(), bandits: this.bandits.map((b) => b.save()), ib: this.islandBandit.save(),
      islands: this.islands.map((i) => ({ ...i, pop: i.pop.map(entryOut) })), origin: entryOut(this.origin), best: entryOut(this.best), previous: this.previous && entryOut(this.previous), archive: [...this.archive].map(([k, e]) => [k, entryOut(e)]), tested: [...this.tested],
      heat: this.heat, stall: this.stall, attempts: this.attempts, checks: this.checks, promotions: this.promotions, gen: this.gen, games: this.games, variants: this.variants, invalid: this.invalid, unfinished: this.unfinished,
      elapsed: this.elapsedNow(), holdout: this.holdout, visits: [...this.world.visits], weak: this.world.weak, weakGen: this.weakGen, weakHash: this.weakHash, weakRound: this.weakRound, advGen: this.advGen, filled: this.filled, repeats: this.repeats, play: this.play,
    };
    this.db.run('UPDATE runs SET checkpoint=?, summary=?, updated=? WHERE id=?', zip(j), JSON.stringify(this.summary()), Date.now(), this.runId);
    this.saved = Date.now();
  }

  restore(blob: Uint8Array): void {
    const j = upgradeCheckpoint(unzip(blob));
    this.epoch = j.epoch; this.blockOf = new Map(j.blockOf); this.groups = j.groups;
    this.loadOpponents();
    try { this.sur = Surrogate.restore(j.sur); } catch { this.sur = new Surrogate(this.groups.length + 2); this.onEvent('warn', tx`The learned team model doesn't match this version and is being rebuilt.`); }
    this.bandits.forEach((b, i) => b.restore(j.bandits[i])); this.islandBandit.restore(j.ib);
    this.islands = j.islands.map((i: any) => ({ ...i, pop: i.pop.map(entryIn) }));
    this.origin = entryIn(j.origin); this.best = j.best.hash === j.origin.hash ? this.origin : entryIn(j.best);
    this.previous = j.previous ? (j.previous.hash === j.origin.hash ? this.origin : entryIn(j.previous)) : null;
    this.archive = new Map(j.archive.map(([k, e]: any) => [k, entryIn(e)])); this.tested = new Set(j.tested);
    Object.assign(this, { heat: j.heat, stall: j.stall, attempts: j.attempts, checks: j.checks ?? 0, promotions: j.promotions, gen: j.gen, games: j.games, variants: j.variants, invalid: j.invalid, unfinished: j.unfinished, elapsed: j.elapsed, holdout: j.holdout, weakGen: j.weakGen, weakHash: j.weakHash, weakRound: j.weakRound, advGen: j.advGen, filled: j.filled ?? null, repeats: j.repeats ?? 0, play: j.play ?? [] });
    this.rng.s = j.rng;
    if (this.draft) this.adopt(this.origin.team);
    this.makeWorld();
    this.world.visits = new Map(j.visits); this.world.weak = j.weak;
    this.seen = new Set(this.db.all('SELECT hash FROM candidates WHERE run_id=?', this.runId).map((r) => r.hash));
    this.seen.add(this.origin.hash);
    for (const r of this.db.all("SELECT team FROM candidates WHERE run_id=? AND stage='dropped' AND diff+1.3*se<0 ORDER BY created DESC LIMIT 6000", this.runId)) this.dull.add(rough(JSON.parse(r.team)));
    this.recall(false);
  }

  // ---- battles ------------------------------------------------------------

  private async fight(sets: { e: Entry; ops: number[] }[], n: number, salt: number, agent: AgentSpec, detail = false, prio = 0, own = true): Promise<MatchupResult[][]> {
    const tactics = own && this.cfg.tactics?.length ? forEngine(this.cfg.tactics) : undefined;
    const teams: string[] = [], at = new Map<string, number>();
    const idx = (t: Team) => { const p = pack(t); let k = at.get(p); if (k === undefined) { at.set(p, (k = teams.length)); teams.push(p); } return k; };
    const matchups: any[] = [], where: [number, number][] = [];
    sets.forEach((s, i) => { const a = idx(s.e.team); for (const o of s.ops) { matchups.push({ a, b: idx(this.byId.get(o)!.team), n, seed: hash32(`${this.runId}:${salt}:${o}`) }); where.push([i, o]); } });
    const out: MatchupResult[][] = sets.map(() => []);
    if (!matchups.length) return out;
    this.planned += matchups.length * n;
    for (let tries = 0; ; tries++) {
      if (this.stopFlag) throw new Stopped();
      const p = this.e.eval({ format: this.format, teams, matchups, agents: [agent, agent], detail, prio, ...(tactics ? { tactics } : {}) });
      this.jobs.add(p.id);
      try {
        const r = await p;
        if (r.cancelled || this.stopFlag) throw new Stopped();
        r.matchups.forEach((m, k) => {
          const [i, o] = where[k];
          m.b = o;
          out[i].push(m);
          this.games += m.w + m.l + m.t; this.unfinished += m.unfinished + m.errors;
          if (tactics && sets[i].e === this.best) m.tactics?.forEach(([force, w, l, t, steps], q) => {
            const x = (this.play[q] ??= { games: 0, wins: 0, force: 0, steps: [] });
            x.force += force; x.games += w + l + t; x.wins += w + t / 2;
            steps.forEach((n, s) => { x.steps[s] = (x.steps[s] ?? 0) + n; });
          });
        });
        this.done += matchups.length * n;
        this.rate.push([Date.now(), this.games]);
        while (this.rate.length > 2 && Date.now() - this.rate[0][0] > 30000) this.rate.shift();
        return out;
      } catch (err) {
        // A stopped engine process loses the batch, not the run. Nothing of it
        // has been counted, so it is simply played again.
        if (err instanceof Stopped || this.stopFlag || tries >= 4 || !/engine/.test((err as Error).message)) throw err;
        this.onEvent('warn', tx`The simulation was interrupted and is repeating its last block.`);
        await new Promise((r2) => setTimeout(r2, 1500 * (tries + 1)));
      } finally { this.jobs.delete(p.id); }
    }
  }

  /** Blocks a finalist plays: 12 of 20, or all where few opponents are known. */
  private get reach(): number { return this.blockOf.size < 150 ? this.cfg.blocks : Math.min(12, this.cfg.blocks); }
  /** Games a team needs before it is judged. With few known opponents the
   *  usual number is out of reach, there nearly the whole list has to do. */
  private enough(n: number): number { return Math.min(n, Math.floor(0.85 * 8 * this.blockOf.size * this.reach / this.cfg.blocks)); }

  private blockIds(b: number): number[] { return [...this.blockOf].filter(([id, k]) => k === b % this.cfg.blocks && this.byId.has(id)).map((x) => x[0]); }

  /** Plays the next `count` blocks for every entry; the incumbent always has
   *  the same blocks, so each comparison is paired. */
  private async race(list: Entry[], count: number): Promise<void> {
    const need = new Map<Entry, number>();
    for (const x of list) need.set(x, x.block + count);
    const top = Math.max(...need.values());
    for (const x of [this.best, this.origin]) if (!need.has(x) && x.block < top) need.set(x, top);
    // The seeds depend on the block only: common random numbers.
    const byBlock = new Map<number, Entry[]>();
    for (const [x, to] of need) for (let b = x.block; b < to; b++) byBlock.set(b, [...(byBlock.get(b) ?? []), x]);
    const work = [...byBlock].map(async ([b, xs]) => {
      const ids = this.blockIds(b);
      const r = await this.fight(xs.map((e) => ({ e, ops: ids })), 8, 1000 * this.epoch + b, this.cfg.agent);
      xs.forEach((x, i) => { for (const m of r[i]) merge(x.cells, m.b, cellOf(m)); });
    });
    const res = await Promise.allSettled(work);
    const bad = res.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (bad) throw bad.reason;
    for (const [x, to] of need) { x.block = to; x.score = score(x.cells, this.weights); }
    for (const x of list) { const d = paired(x.cells, this.best.cells, this.weights); x.diff = d.diff; x.se = d.se; }
  }

  private outputs(x: Entry): number[] {
    const of = (test: (o: Opponent) => boolean): number => {
      let w = 0, s = 0, n = 0;
      for (const [id, c] of x.cells) { const o = this.byId.get(id); if (!o || !test(o)) continue; const q = this.weights.get(id) ?? 0; w += q; s += q * rateOf(c); n += played(c); }
      // Few games in a group: lean on the overall result.
      const m = w ? s / w : x.score.rate;
      return (m * n + x.score.rate * 20) / (n + 20);
    };
    return [x.score.rate, ...this.groups.map((g) => of((o) => o.archetype === g)), of((o) => !this.groups.includes(o.archetype))];
  }

  private record(x: Entry, stage: string): void {
    this.db.run(`INSERT INTO candidates VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,hash) DO UPDATE SET games=excluded.games, score=excluded.score, diff=excluded.diff, se=excluded.se, stage=excluded.stage`,
      this.runId, x.hash, JSON.stringify(x.team), x.parent, x.island, x.op, x.gen, x.score.games, x.score.rate, x.diff, x.se, stage, Date.now());
  }

  // ---- one generation ------------------------------------------------------

  private parentFor(i: number): Entry {
    const isl = this.islands[i], d = ISLANDS[i];
    if (!isl.pop.length || (d.elite && this.rng.chance(0.55 / Math.sqrt(this.heat)))) return this.best;
    const k = Math.max(2, Math.round(4 / this.heat));
    let win: Entry | null = null;
    for (let t = 0; t < k; t++) { const x = this.rng.pick(isl.pop); if (!win || x.score.rate - 0.4 * x.score.se > win.score.rate - 0.4 * win.score.se) win = x; }
    return win!;
  }

  private async breed(i: number, want: number): Promise<Entry[]> {
    const d = ISLANDS[i], pool: { p: Proposal; parent: Entry; hash: string; v: number }[] = [];
    const rare = new Set(this.world.meta.species.filter((s) => s.usage >= 0.03).map((s) => s.id));
    const tries = want * 7, near = rough(this.best.team);
    for (let t = 0; t < tries && pool.length < want * 4; t++) {
      if (t % 6 === 0) await new Promise((r) => setImmediate(r));
      const parent = this.parentFor(i);
      let op = this.bandits[i].draw(this.rng, d.ops);
      let p = await propose(this.world, parent.team, op);
      // Hotter search takes a second step before the first is judged.
      if (p && this.rng.chance(0.12 * (this.heat - 1) + (d.elite ? 0.08 : 0.15))) {
        const op2 = this.bandits[i].draw(this.rng, d.ops), q = await propose(this.world, p.team, op2);
        if (q) p = { team: q.team, op: p.op, why: `${p.why} · ${q.why}` };
      }
      if (i === 4 && p && !p.team.some((s) => !rare.has(toID(s.species)))) p = null;
      if (!p) { this.invalid++; continue; }
      const hash = teamHash(p.team);
      if (this.seen.has(hash) || pool.some((x) => x.hash === hash)) { this.repeats++; continue; }
      if (this.settled(hash) || (this.dull.has(rough(p.team)) && rough(p.team) !== near)) { this.seen.add(hash); this.repeats++; continue; }
      // Thompson-style: what the model hopes for, not only what it expects.
      const b = this.sur.belief(features(this.f, p.team));
      const worst = Math.min(...b.by.slice(1));
      pool.push({ p, parent, hash, v: d.model * (b.mean + 0.15 * worst) + b.sd * (0.6 + 0.5 * this.heat) * this.rng.normal() });
    }
    pool.sort((a, b) => b.v - a.v);
    // One in five ignores the model, so its mistakes can't close a door.
    const pick = pool.slice(0, Math.ceil(want * 0.8)), rest = this.rng.shuffle(pool.slice(pick.length));
    while (pick.length < want && rest.length) pick.push(rest.pop()!);
    return pick.map(({ p, parent, hash }) => {
      this.seen.add(hash);
      for (const s of p.team) if (!parent.team.some((o) => o.species === s.species)) this.world.visits.set(toID(s.species), (this.world.visits.get(toID(s.species)) ?? 0) + 1);
      return this.entry(p.team, parent.hash, i, p.op, p.why);
    });
  }

  private admit(x: Entry): void {
    const isl = this.islands[x.island];
    const same = isl.pop.filter((p) => speciesKey(p.team) === speciesKey(x.team));
    const cap = ISLANDS[x.island].elite ? 4 : 2;
    if (same.length >= cap) { const low = same.sort((a, b) => a.score.rate - b.score.rate)[0]; if (low.score.rate >= x.score.rate) return; isl.pop.splice(isl.pop.indexOf(low), 1); }
    isl.pop.push(x);
    isl.pop.sort((a, b) => b.score.rate - b.score.se * 0.4 - (a.score.rate - a.score.se * 0.4));
    isl.pop.length = Math.min(isl.pop.length, 12);
  }

  private lower(x: Entry): number { return x.score.rate - x.score.se; }

  private async generation(): Promise<void> {
    this.gen++;
    this.phase = 'Designing variants';
    // Every island keeps a share; the rest goes where progress happens.
    const share = ISLANDS.map(() => 3);
    for (let k = share.length * 3; k < this.cfg.perGeneration; k++) share[ISLANDS.findIndex((d) => d.name === this.islandBandit.draw(this.rng, ISLANDS.map((x) => [x.name, 1])))]++;
    this.world.partners = [...this.archive.values()].map((x) => x.team);
    let field: Entry[] = [];
    for (let i = 0; i < ISLANDS.length; i++) { const kids = await this.breed(i, share[i]); this.islands[i].tried += kids.length; field.push(...kids); }
    if (this.gen === 1) field.push(...this.heirs());
    if (!field.length) { this.stall++; return; }
    this.variants += field.length;
    const all = field;
    this.racers = all.map((x) => ({ x, text: describe(this.best.team, x.team) })); this.alive = new Set(all.map((x) => x.hash));
    // Racing: many variants play little, few play a lot.
    const steps: [number, number][] = [[1, 0.5], [1, 0.5], [3, 0.45], [this.reach - 5, 1]];
    for (const [n, [blocks, keep]] of steps.entries()) {
      this.phase = PHASES[1 + n];
      await this.race(field, blocks);
      const hope = (x: Entry) => x.diff + 0.35 * x.se;
      field = [...field].sort((a, b) => hope(b) - hope(a));
      const live = field.filter((x) => x.diff + 1.3 * x.se > 0);
      field = live.slice(0, Math.max(1, Math.ceil(field.length * keep)));
      if (live.length) this.alive = new Set(field.map((x) => x.hash)); else { this.alive.clear(); break; }
    }
    const finalists = new Set(field.map((x) => x.hash));
    const ranked = [...all].sort((a, b) => a.score.games - b.score.games || a.diff - b.diff);
    this.db.tx(() => ranked.forEach((x, k) => {
      this.sur.learn(features(this.f, x.team), this.outputs(x), x.score.games);
      const r = (k + 0.5) / ranked.length;
      this.bandits[x.island].reward(x.op, r > 0.8 && x.diff > 0 ? 1 : r > 0.5 ? 0.35 : 0);
      if (r > 0.6) this.admit(x);
      if (x.score.games >= this.enough(600)) this.keep(x);
      this.record(x, finalists.has(x.hash) ? 'full' : 'dropped');
      if (!finalists.has(x.hash) && x.diff + 1.3 * x.se < 0) this.dull.add(rough(x.team));
    }));
    for (let i = 0; i < ISLANDS.length; i++) {
      const mine = all.filter((x) => x.island === i), hit = mine.filter((x) => finalists.has(x.hash) && x.diff > 0).length;
      this.islands[i].good += hit;
      if (mine.length) this.islandBandit.reward(ISLANDS[i].name, Math.min(1, (3 * hit) / mine.length));
    }
    await this.challenge([...field, ...this.archive.values()]);
  }

  /** The most promising team, unless it has been tested against this best. */
  private async challenge(list: Entry[]): Promise<void> {
    const t = list.filter((x) => x.hash !== this.best.hash && !this.tested.has(`${x.hash}:${this.best.hash}`) && x.score.games >= this.enough(1200))
      .map((x) => { const d = paired(x.cells, this.best.cells, this.weights); return { x, d }; }).filter((q) => q.d.z > 0.9 && q.d.diff > 0.004).sort((a, b) => b.d.z - a.d.z)[0];
    if (!t) { this.stall++; return; }
    // Marked as tested only once it is: a pause in between loses nothing.
    const key = `${t.x.hash}:${this.best.hash}`;
    // The best of many looks better than it is. Fresh games on the training
    // opponents sort out the lucky ones before a real attempt is spent.
    this.phase = 'Re-measuring the candidate';
    const known = this.pool.filter((o) => o.split === 'train').map((o) => o.id);
    const again = await this.fight([{ e: t.x, ops: known }, { e: this.best, ops: known }], 8, 3_000_000 + ++this.checks, this.cfg.agent);
    const fresh = again.map((ms) => new Map(ms.map((m) => [m.b, cellOf(m)])));
    [t.x, this.best].forEach((x, i) => { for (const [id, c] of fresh[i]) merge(x.cells, id, c); x.score = score(x.cells, this.weights); });
    const f = paired(fresh[0], fresh[1], this.weights), now = paired(t.x.cells, this.best.cells, this.weights);
    t.x.diff = now.diff; t.x.se = now.se;
    this.record(t.x, 'remeasured');
    if (f.z < 0.3 || now.z < 0.9) { this.tested.add(key); this.stall++; return; }
    this.phase = 'Decision on separate opponents';
    const need = promotionZ(this.attempts + 1, this.cfg.alpha);
    const ids = this.pool.filter((o) => o.split === 'select' && REAL.includes(o.category)).map((o) => o.id);
    const a = new Map<number, Cell>(), b = new Map<number, Cell>();
    let d = { diff: 0, se: 1, n: 0, z: 0 }, won = false;
    // Success is judged twice, after 24 and 72 games per opponent. In between
    // a test only ends early when there is nothing left to hope for.
    for (let r = 1; r <= 9 && !won; r++) {
      const res = await this.fight([{ e: t.x, ops: ids }, { e: this.best, ops: ids }], 8, 5_000_000 + this.checks * 100 + r, this.cfg.checkAgent);
      for (const m of res[0]) merge(a, m.b, cellOf(m));
      for (const m of res[1]) merge(b, m.b, cellOf(m));
      d = paired(a, b, this.weights);
      if (r === 3 || r === 9) won = d.z >= need && d.diff >= this.cfg.minGain;
      if (!won && d.z < (r === 1 ? -1 : r < 3 ? 0 : r < 6 ? 0.6 : 1)) break;
    }
    this.tested.add(key); this.attempts++;
    const sa = score(a, this.weights), sb = score(b, this.weights);
    const data = { diff: d.diff, se: d.se, z: d.z, need, games: sa.games, rate: sa.rate, before: sb.rate, hash: t.x.hash, change: describe(this.best.team, t.x.team) };
    if (won) {
      this.previous = this.best; this.holdout = null;
      this.best = t.x;
      this.promotions++;
      this.islandBandit.reward(ISLANDS[t.x.island].name, 1); this.bandits[t.x.island].reward(t.x.op, 1);
      this.heat = 1; this.stall = 0; this.attempts = 0;
      this.record(t.x, 'best');
      this.onEvent('best', tx`New best team: ${pp(d.diff)} points better against ${ids.length} separate opponents (${num(sa.games)} battles). ${data.change}`, { ...data, team: t.x.team, island: ISLANDS[t.x.island].name, op: OPS[t.x.op] ?? t.x.op });
      await this.finalTest();
    } else {
      this.stall++;
      this.record(t.x, 'checked');
      this.onEvent('test', tx`Not adopted: a difference of ${pp(d.diff)} points is not enough proof (${num(sa.games)} battles). ${data.change}`, data);
    }
  }

  /** Measures on opponents no decision ever used, with the stronger AI. A
   *  clear loss there undoes the promotion. */
  private async finalTest(): Promise<void> {
    const old = this.previous;
    this.phase = 'Final test on untouched opponents';
    const ids = this.pool.filter((o) => o.split === 'holdout' && REAL.includes(o.category)).map((o) => o.id);
    if (ids.length < 10) return;
    const xs = [this.best, this.origin, ...(old && old !== this.origin ? [old] : [])];
    const cells = xs.map(() => new Map<number, Cell>());
    const r = await this.fight(xs.map((e) => ({ e, ops: ids })), 20, 9_000_000 + this.gen, this.cfg.finalAgent);
    r.forEach((ms, i) => { for (const m of ms) merge(cells[i], m.b, cellOf(m)); });
    const result = (k: number): Holdout => {
      const d = paired(cells[k], cells[1], this.weights);
      return { original: score(cells[1], this.weights), best: score(cells[k], this.weights), diff: d.diff, se: d.se, hash: xs[k].hash, agent: typeof this.cfg.finalAgent === 'string' ? this.cfg.finalAgent : this.cfg.finalAgent.kind, opponents: ids.length, at: Date.now() };
    };
    this.holdout = result(0);
    this.previous = null;
    if (!old) return;
    const k = old === this.origin ? 1 : 2, back = paired(cells[0], cells[k], this.weights);
    if (back.z < -2) {
      const wrong = this.best;
      this.best = old; this.promotions--;
      this.holdout = result(k);
      this.onEvent('rollback', tx`Rolled back: in the final test the new team was ${pp(-back.diff)} points worse than the previous one.`, { hash: wrong.hash });
    }
  }

  private keep(x: Entry): void {
    const put = (key: string, better: (a: Entry, b: Entry) => boolean) => { const o = this.archive.get(key); if (!o || o.hash === x.hash || better(x, o)) this.archive.set(key, x); };
    const by = (a: Entry, b: Entry) => this.lower(a) > this.lower(b);
    put(`art:${archetype(this.f, x.team)}`, by);
    const real = (e: Entry) => { let w = 0, s = 0; for (const [id, c] of e.cells) if (this.byId.get(id)?.category === 'meta') { const q = this.weights.get(id) ?? 0; w += q; s += q * rateOf(c); } return w ? s / w : 0; };
    if (x.score.games >= this.enough(1600)) {
      put('meta', (a, b) => real(a) > real(b));
      put('robust', (a, b) => tail(a.cells, this.weights, 0.2) > tail(b.cells, this.weights, 0.2));
      const rare = (e: Entry) => e.team.filter((s) => (this.world.meta.species.find((m) => m.id === toID(s.species))?.usage ?? 0) < 0.03).length;
      if (rare(x) >= 2) put('offmeta', by);
      const kept = x.team.filter((s) => this.original.some((o) => o.species === s.species)).length;
      if (kept <= this.original.length - 3) put('radical', by);
    }
    // At most 24 archetypes; the weakest leaves first.
    const arts = [...this.archive].filter(([k]) => k.startsWith('art:')).sort((a, b) => this.lower(a[1]) - this.lower(b[1]));
    while (arts.length > 24) this.archive.delete(arts.shift()![0]);
  }

  // ---- learning from losses -------------------------------------------------

  private async study(): Promise<void> {
    if (this.weakHash === this.best.hash && this.gen - this.weakGen < 12) return;
    this.phase = 'Studying losses';
    const ids = this.pool.filter((o) => o.split === 'train').map((o) => o.id);
    const [res] = await this.fight([{ e: this.best, ops: ids }], 8, 7_000_000 + ++this.weakRound, this.cfg.agent, true);
    this.weakHash = this.best.hash; this.weakGen = this.gen;
    const team = this.best.team, W = this.weights;
    const ko = new Map<string, Weakness & { n: number; hp: number; one: number }>(), sp = new Map<string, Weakness & { bad: number; all: number }>(), arch = new Map<string, { w: number; s: number; n: number }>();
    const brought = team.map(() => [0, 0, 0]);
    const duel = new Map<string, number>();
    for (const m of res) {
      const o = this.byId.get(m.b)!, q = W.get(m.b) ?? 0, n = m.w + m.l + m.t;
      if (!n) continue;
      const a = arch.get(o.archetype) ?? { w: 0, s: 0, n: 0 };
      a.w += q; a.s += q * ((m.w + m.t / 2) / n); a.n += n;
      arch.set(o.archetype, a);
      const loss = 0.25 + m.l / n;
      for (const [foe, move, own, c, hp, full] of m.lost ?? []) {
        const fs = o.team[foe], k = `${fs.species}|${move}|${team[own].species}`;
        const x = ko.get(k) ?? { key: k, kind: 'ko' as const, weight: 0, own: team[own].species, foe: fs.species, move, foeSet: fs, text: '', n: 0, hp: 0, one: 0 };
        x.weight += (q * loss * c) / n; x.n += c; x.hp += hp * c; x.one += full;
        ko.set(k, x);
        duel.set(`${toID(fs.species)}>${toID(team[own].species)}`, (duel.get(`${toID(fs.species)}>${toID(team[own].species)}`) ?? 0) + c);
      }
      for (const [own, , foe, c] of m.won ?? []) { const k = `${toID(team[own].species)}>${toID(o.team[foe].species)}`; duel.set(k, (duel.get(k) ?? 0) + c); }
      m.speed?.forEach((row, x) => row.forEach(([fast, slow], y) => {
        if (fast + slow < 1 || slow <= fast) return;
        const k = `${team[x].species}<${o.team[y].species}`, z = sp.get(k) ?? { key: k, kind: 'speed' as const, weight: 0, own: team[x].species, foe: o.team[y].species, foeSet: o.team[y], text: '', bad: 0, all: 0 };
        z.weight += (q * loss * (slow - fast)) / n; z.bad += slow; z.all += slow + fast;
        sp.set(k, z);
      }));
      m.brought?.forEach(([b, w], i) => { brought[i][0] += q * (b / n); brought[i][1] += q * (w / n); brought[i][2] += q * ((m.dealt?.[i] ?? 0) / n); });
    }
    const out: Weakness[] = [];
    for (const x of [...ko.values()].sort((a, b) => b.weight - a.weight).slice(0, 24)) out.push({ key: x.key, kind: 'ko', weight: x.weight, own: x.own, foe: x.foe, move: x.move, foeSet: x.foeSet, hpFrom: x.hp / x.n, oneHit: x.one / x.n, text: tx`${x.foe} knocks out ${x.own} with ${x.move} (${x.n} times, ${Math.round((100 * x.one) / x.n)}% from full HP)` });
    for (const x of [...sp.values()].sort((a, b) => b.weight - a.weight).slice(0, 10)) out.push({ key: x.key, kind: 'speed', weight: x.weight, own: x.own, foe: x.foe, foeSet: x.foeSet, rate: x.bad / x.all, text: tx`${x.foe} moves before ${x.own} in ${Math.round((100 * x.bad) / x.all)}% of shared turns` });
    const mean = [...arch.values()].reduce((s, a) => s + a.s, 0) / ([...arch.values()].reduce((s, a) => s + a.w, 0) || 1);
    for (const [name, a] of [...arch].filter((x) => x[1].n >= 24 && x[1].s / x[1].w < mean).sort((x, y) => (y[1].w * mean - y[1].s) - (x[1].w * mean - x[1].s)).slice(0, 6)) out.push({ key: `art:${name}`, kind: 'archetype', weight: a.w * mean - a.s, archetype: name, rate: a.s / a.w, text: tx`Only ${Math.round((100 * a.s) / a.w)}% wins against ${tr(name)} (${a.n} battles)` });
    const use = brought.map((b, i) => ({ i, v: (b[1] / Math.max(1e-6, b[0]) - 0.5) * b[0] + 0.12 * b[2], share: b[0] })).sort((a, b) => a.v - b.v);
    const total = brought.reduce((s, b) => s + b[0], 0) / this.f.profile.pick || 1;
    for (const u of use.slice(0, 2)) out.push({ key: `sitz:${team[u.i].species}`, kind: 'passenger', weight: 0.05 + Math.max(0, use[5]?.v - u.v || 0), own: team[u.i].species, rate: u.share / total, text: tx`${team[u.i].species} contributes least (brought in ${Math.round((100 * u.share) / total)}% of battles)` });
    this.world.weak = out;
    this.db.tx(() => {
      const now = Date.now();
      for (const x of out) { const { foeSet, ...d } = x; this.db.run('INSERT INTO failures VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,key) DO UPDATE SET count=count+excluded.count, data=excluded.data, updated=excluded.updated', this.runId, x.key, x.kind, x.weight, JSON.stringify({ ...d, team: this.best.hash }), now); }
      for (const [k, c] of duel) {
        const [a, b] = k.split('>');
        this.db.run('INSERT INTO duels VALUES(?,?,?,?) ON CONFLICT(format,a,b) DO UPDATE SET kos=kos+excluded.kos', this.format, a, b, c);
        let m = this.world.duels.get(a); if (!m) this.world.duels.set(a, (m = new Map())); m.set(b, (m.get(b) ?? 0) + c);
      }
    });
    if (out[0]) this.onEvent('study', tx`Most common cause of losses: ${out[0].text}`, { top: out.slice(0, 5).map((x) => x.text) });
  }

  /** Breeds opponents that beat the current best and still hold up against
   *  real teams, so the best cannot live off one blind spot. */
  private async adversaries(): Promise<void> {
    if (this.gen - this.advGen < 18) return;
    this.advGen = this.gen;
    this.phase = 'Opponents evolve counters';
    const train = this.pool.filter((o) => o.split === 'train');
    const hard = train.filter((o) => this.best.cells.has(o.id)).sort((a, b) => rateOf(this.best.cells.get(a.id)!) - rateOf(this.best.cells.get(b.id)!)).slice(0, 14);
    if (hard.length < 4) return;
    const free = { ...this.world, original: hard[0].team, c: { locks: hard[0].team.map(() => ({ species: false, item: false, ability: false, nature: false, points: false, moves: [] })), mustInclude: [], anyOf: [], mustNotInclude: [], bannedItems: [], maxReplaced: null }, weak: [], partners: hard.map((o) => o.team) } as World;
    const kids: Entry[] = [];
    for (let t = 0; t < 160 && kids.length < 40; t++) {
      const o = this.rng.pick(hard), p = await propose({ ...free, original: o.team }, o.team, this.rng.pick(['swap1', 'swap2', 'set', 'move', 'item', 'cross', 'points']));
      if (p && !this.pool.some((x) => x.hash === teamHash(p.team)) && !kids.some((k) => k.hash === teamHash(p.team))) kids.push(this.entry(p.team, null, 0, p.op, o.label));
      if (t % 6 === 0) await new Promise((r) => setImmediate(r));
    }
    // The best team plays them all: its own id space is the kids' index.
    const teams = [pack(this.best.team), ...kids.map((k) => pack(k.team))];
    const vs = await this.raw(teams, kids.map((_, i) => ({ a: i + 1, b: 0, n: 40, seed: hash32(`adv${this.gen}:${i}`) })));
    const rated = kids.map((k, i) => ({ k, p: rateOf(cellOf(vs[i])) })).sort((a, b) => b.p - a.p).slice(0, 8).filter((x) => x.p >= 0.55);
    const sample = this.rng.shuffle(train.filter((o) => o.category === 'meta')).slice(0, 40).map((o) => o.id);
    const res = await this.fight(rated.map((x) => ({ e: x.k, ops: sample })), 4, 6_000_000 + this.gen, this.cfg.agent, false, 0, false);
    let added = 0;
    this.db.tx(() => {
      rated.forEach((x, i) => {
        const c = res[i].reduce((s, m) => ({ w: s.w + m.w, l: s.l + m.l, t: s.t + m.t, u: 0 }), { w: 0, l: 0, t: 0, u: 0 });
        if (rateOf(c) < 0.46 || added >= 4) return;
        this.db.run("INSERT OR IGNORE INTO opponents(format,hash,team,category,split,weight,label,archetype,origin,run_id,created) VALUES(?,?,?,'adversarial','train',1,?,?,?,?,?)", this.format, x.k.hash, JSON.stringify(x.k.team), x.k.team.slice(0, 3).map((s) => s.species).join(', '), archetype(this.f, x.k.team),
          tx`Bred against the best team: wins ${Math.round(100 * x.p)}% against it, ${Math.round(100 * rateOf(c))}% against real teams`, this.runId, Date.now());
        added++;
      });
      const old = this.db.all("SELECT id FROM opponents WHERE run_id=? AND category='adversarial' AND active=1 ORDER BY id DESC LIMIT -1 OFFSET 24", this.runId);
      for (const o of old) this.db.run('UPDATE opponents SET active=0 WHERE id=?', o.id);
      // The strongest unlike teams of this run become opponents too.
      const elite = [...this.archive.values()].filter((x) => x.score.games >= this.enough(1600) && x.score.rate > 0.5 && x.team.filter((s) => this.best.team.some((o) => o.species === s.species)).length <= 3).sort((a, b) => this.lower(b) - this.lower(a)).slice(0, 2);
      for (const x of elite) this.db.run("INSERT OR IGNORE INTO opponents(format,hash,team,category,split,weight,label,archetype,origin,run_id,created) VALUES(?,?,?,'ai','train',1,?,?,?,?,?)", this.format, x.hash, JSON.stringify(x.team), x.team.slice(0, 3).map((s) => s.species).join(', '), archetype(this.f, x.team), tx`Developed in the lab: ${Math.round(100 * x.score.rate)}% wins`, this.runId, Date.now());
      if (added || elite.length) this.loadOpponents();
    });
    if (added) { this.onEvent('adversary', tx`${added} new counter teams against the best team joined the pool.`, {}); await this.catchUp(); }
  }

  private async raw(teams: string[], matchups: any[]): Promise<MatchupResult[]> {
    const p = this.e.eval({ format: this.format, teams, matchups, agents: [this.cfg.agent, this.cfg.agent] });
    this.jobs.add(p.id);
    try { const r = await p; if (r.cancelled || this.stopFlag) throw new Stopped(); for (const m of r.matchups) { this.games += m.w + m.l + m.t; this.unfinished += m.unfinished + m.errors; } return r.matchups; } finally { this.jobs.delete(p.id); }
  }

  /** New opponents: the best and the original meet them at once. */
  private async catchUp(): Promise<void> {
    const xs = this.best === this.origin ? [this.best] : [this.best, this.origin];
    const ids = this.pool.filter((o) => o.split === 'train' && !this.best.cells.has(o.id)).map((o) => o.id);
    const r = await this.fight(xs.map((e) => ({ e, ops: ids })), 8, 1000 * this.epoch + 999, this.cfg.agent);
    r.forEach((ms, i) => { for (const m of ms) merge(xs[i].cells, m.b, cellOf(m)); xs[i].score = score(xs[i].cells, this.weights); });
  }

  /** No progress: look elsewhere, step by step further away. */
  private async unstick(): Promise<void> {
    const s = this.stall;
    this.heat = Math.min(4, 1 + s / 9);
    if (!s || s % 8) return;
    const worst = this.islands.map((isl, i) => ({ i, v: isl.pop[0] ? this.lower(isl.pop[0]) : 0 })).filter((x) => x.i !== 0 && x.i !== 5).sort((a, b) => a.v - b.v)[0].i;
    if (s % 24 === 0) {
      // New seeds and mixed blocks: what looked good by luck is exposed.
      this.epoch++;
      for (const x of new Set([this.best, this.origin])) { x.cells = new Map(); x.block = 0; }
      await this.race([this.best], this.cfg.blocks);
      for (const isl of this.islands) isl.pop = isl.pop.slice(0, 3);
      this.sur.forget(0.0015);
      for (const b of [...this.bandits, this.islandBandit]) for (const a of Object.values(b.arms)) { a.a = 1 + (a.a - 1) * 0.3; a.b = 2 + (a.b - 2) * 0.3; }
      this.onEvent('unstick', tx`No progress for a long time: all islands are thinned out, new random streams start, old beliefs count less.`, { stall: s, heat: this.heat });
    } else if (s % 16 === 0) {
      const from = this.islands.flatMap((x, i) => (i === worst ? [] : x.pop.slice(0, 2)));
      this.islands[worst].pop = this.rng.shuffle(from).slice(0, 5); this.islands[worst].born = this.gen;
      this.onEvent('unstick', tx`No progress for ${s} rounds: the island “${tr(ISLANDS[worst].name)}” restarts with teams from the other islands.`, { stall: s, heat: this.heat });
    } else {
      // Real teams that can host the locked Pokémon come in from outside.
      const got: Entry[] = [];
      for (let t = 0; t < 60 && got.length < 6; t++) {
        const m = this.rng.weighted(this.world.teams, (x) => x.quality)!.team;
        const locked = this.original.filter((_, i) => pinned(this.c.locks[i]));
        const rest = m.filter((x) => !locked.some((l) => l.item === x.item || this.f.dex.species.get(l.species).num === this.f.dex.species.get(x.species).num));
        const team = [...locked, ...this.rng.shuffle([...rest]).slice(0, this.original.length - locked.length)];
        const h = teamHash(team);
        if (team.length === this.original.length && !this.seen.has(h) && !check(this.original, team, this.c, this.format).length) { this.seen.add(h); got.push(this.entry(team, null, worst, 'core', tx`Real team with the locked Pokémon`)); }
      }
      if (got.length) {
        this.variants += got.length;
        await this.race(got, 2);
        this.islands[worst].pop = got; this.islands[worst].born = this.gen;
        this.db.tx(() => got.forEach((x) => { this.sur.learn(features(this.f, x.team), this.outputs(x), x.score.games); this.record(x, 'dropped'); }));
      }
      this.onEvent('unstick', tx`No progress for ${s} rounds: ${got.length} outside team cores move to the island “${tr(ISLANDS[worst].name)}” and the search gets bolder.`, { stall: s, heat: this.heat });
    }
  }

  private migrate(): void {
    if (this.gen % 6) return;
    this.islands.forEach((isl, i) => {
      const to = this.islands[(i + 1) % this.islands.length], x = isl.pop[0];
      if (x && !to.pop.some((p) => p.hash === x.hash)) to.pop.push({ ...x, island: (i + 1) % this.islands.length });
    });
  }

  // ---- control ---------------------------------------------------------------

  private elapsedNow(): number { return this.elapsed + (this.started ? Date.now() - this.started : 0); }

  /** Runs until `stop`. Resolves after the last checkpoint is written. */
  async run(maxGenerations = Infinity): Promise<void> {
    this.stopFlag = false; this.started = Date.now(); this.rate = [];
    try {
      if (this.draft && !this.filled) await this.fillUp();
      if (!this.best.score.games) { this.phase = 'Measuring the original team'; await this.race([this.best], this.cfg.blocks); this.keep(this.best); this.point(); }
      if (!this.holdout) await this.finalTest();
      for (let k = 0; k < maxGenerations && !this.stopFlag; k++) {
        await this.study();
        await this.generation();
        this.migrate();
        await this.adversaries();
        await this.unstick();
        this.point();
        if (Date.now() - this.saved > 20000) this.save();
      }
    } catch (err) { if (!(err instanceof Stopped)) { this.elapsed = this.elapsedNow(); this.started = 0; this.save(); throw err; } }
    this.elapsed = this.elapsedNow(); this.started = 0;
    this.phase = 'Stopped';
    this.save();
  }

  stop(): void { this.stopFlag = true; for (const j of this.jobs) this.e.cancel(j); }

  private point(): void { this.db.run('INSERT INTO history VALUES(?,?,?,?,?,?,?)', this.runId, Date.now(), this.games, this.best.score.rate, this.origin.score.rate, this.heat, this.variants); }

  private reading(x: Entry): Reading {
    let w = 0, s = 0;
    for (const [id, c] of x.cells) { const o = this.byId.get(id); if (!o || !REAL.includes(o.category as OpponentCategory) || !played(c)) continue; const q = this.weights.get(id) ?? 0; w += q; s += q * rateOf(c); }
    return { rate: x.score.rate, se: x.score.se, games: x.score.games, real: w ? s / w : x.score.rate, worst: tail(x.cells, this.weights, 0.1) };
  }

  cellsOfBest(): Map<number, Cell> { return this.best.cells; }

  summary() {
    return { context: this.context(), filled: this.filled, games: this.games, variants: this.variants, generation: this.gen, promotions: this.promotions, best: this.reading(this.best), original: this.reading(this.origin), holdout: this.holdout, bestTeam: this.best.team, originalTeam: this.original, elapsed: this.elapsedNow() };
  }

  snapshot(state: string): LabSnapshot {
    const [a, b] = [this.rate[0], this.rate[this.rate.length - 1]];
    const names: Record<string, string> = { meta: 'Strong against the meta', robust: 'Most balanced', offmeta: 'Best outsider team', radical: 'Best rebuild' };
    const groups = new Map<string, Cell>();
    for (const [id, c] of this.best.cells) { const o = this.byId.get(id); if (!o) continue; const g = groups.get(o.archetype) ?? { w: 0, l: 0, t: 0, u: 0 }; g.w += c.w; g.l += c.l; g.t += c.t; groups.set(o.archetype, g); }
    const ops = new Map<string, { tries: number; wins: number }>();
    for (const x of this.bandits) for (const [k, v] of Object.entries(x.arms)) { const o = ops.get(k) ?? { tries: 0, wins: 0 }; o.tries += v.tries; o.wins += v.wins; ops.set(k, o); }
    return {
      runId: this.runId, state, phase: this.phase, phases: PHASES, trail: [...this.trail], race: this.racers.map(({ x, text }) => ({ id: x.hash, island: x.island, text: text.slice(0, 140), diff: x.diff, se: x.se, games: x.score.games, in: this.alive.has(x.hash) })), progress: this.planned ? Math.min(1, this.done / this.planned) : 0, generation: this.gen, games: this.games, variants: this.variants, invalid: this.invalid, unfinished: this.unfinished,
      gamesPerSecond: this.started && a && b && b[0] > a[0] ? ((b[1] - a[1]) / (b[0] - a[0])) * 1000 : 0, elapsed: this.elapsedNow(),
      heat: this.heat, stall: this.stall, attempts: this.attempts, promotions: this.promotions, skill: this.sur.skill(),
      original: this.reading(this.origin), best: this.reading(this.best), bestTeam: this.best.team, originalTeam: this.original, bestHash: this.best.hash, change: this.best === this.origin ? '' : describe(this.original, this.best.team), holdout: this.holdout,
      islands: this.islands.map((x, i) => ({ name: ISLANDS[i].name, goal: ISLANDS[i].goal, tried: x.tried, good: x.good, best: x.pop[0]?.score.rate ?? null, size: x.pop.length, age: this.gen - x.born })),
      ops: [...ops].map(([k, v]) => ({ op: k, label: OPS[k] ?? k, ...v })).sort((p, q) => q.wins / Math.max(5, q.tries) - p.wins / Math.max(5, p.tries)),
      weaknesses: this.world.weak.map(({ foeSet, ...x }) => x).slice(0, 24),
      groups: [...groups].map(([name, c]) => { const [lo, hi] = wilson(c.w + c.t / 2, played(c)); return { name, rate: rateOf(c), games: played(c), se: (hi - lo) / 3.92 }; }).filter((g) => g.games >= 8).sort((p, q) => p.rate - q.rate),
      repeats: this.repeats, known: this.memory.size, filled: this.filled, draft: this.draft,
      tactics: (this.cfg.tactics ?? []).map((t, i) => ({ name: t.name, chance: t.chance, ...(this.play[i] ?? { games: 0, wins: 0, force: 0, steps: [] }) })),
      hall: [...this.archive].map(([k, x]) => ({ key: k, label: names[k] ?? k.replace('art:', 'Type '), rate: x.score.rate, se: x.score.se, games: x.score.games, tail: tail(x.cells, this.weights, 0.2), hash: x.hash, team: x.team, why: describe(this.original, x.team) })).sort((p, q) => q.rate - q.se - (p.rate - p.se)).slice(0, 14),
    };
  }
}
