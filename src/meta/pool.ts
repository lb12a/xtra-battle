// The opponents a team is measured against, in three groups that never mix:
// "train" steers the search, "select" decides promotions, "holdout" only
// measures and is never used to choose anything.
import { tx } from '../core/i18n.ts';
import type { Store } from '../core/db.ts';
import { loadFormat } from '../core/formats.ts';
import { hash32, Rng } from '../core/rng.ts';
import { toID } from '../core/ps.ts';
import { speciesKey, teamHash } from '../core/team.ts';
import type { OpponentCategory, Team } from '../core/types.ts';
import { archetype } from './archetype.ts';
import { completeLadder } from './complete.ts';
import { metaTeams, setLibrary, type MetaTeam } from './stats.ts';

export type Split = 'train' | 'select' | 'holdout';
export interface Opponent { id: number; hash: string; team: Team; category: OpponentCategory; split: Split; weight: number; label: string; archetype: string; origin: string; runId: number | null }

/** Share of the training score each category gets. Real teams dominate. */
export const SHARE: Record<OpponentCategory, number> = { meta: 0.5, tournament: 0.25, offmeta: 0.08, ai: 0.07, adversarial: 0.06, random: 0.04 };
export const REAL: OpponentCategory[] = ['meta', 'tournament', 'offmeta'];
export const CATEGORY_LABEL: Record<OpponentCategory, string> = { meta: 'Meta', tournament: 'Tournament', ai: 'AI teams', adversarial: 'Counter teams', offmeta: 'Outsiders', random: 'Realistic mixes' };

const nice = (t: Team): string => t.slice(0, 3).map((s) => s.species).join(', ');

function realistic(db: Store, format: string, n: number, seed: number): Team[] {
  const f = loadFormat(format), rng = new Rng(seed), list = metaTeams(db, format), lib = setLibrary(db, format), out: Team[] = [];
  for (let tries = 0; out.length < n && tries < n * 30 && list.length; tries++) {
    const team: Team = [];
    const items = new Set<string>(), nums = new Set<number>();
    const seedTeam = rng.weighted(list, (t) => t.quality)!;
    const want = rng.shuffle([...seedTeam.team]).slice(0, 2).map((s) => toID(s.species));
    while (team.length < f.profile.teamSize) {
      const id = want.pop() ?? toID(rng.pick(rng.weighted(list.filter((t) => team.some((s) => t.species.includes(toID(s.species)))), (t) => t.quality)?.team ?? seedTeam.team).species);
      const num = f.dex.species.get(id).num;
      const set = rng.weighted((lib.get(id) ?? []).filter((k) => !items.has(k.set.item)), (k) => k.weight)?.set;
      if (!set || nums.has(num)) { if (rng.chance(0.04)) break; continue; }
      team.push({ ...set, moves: [...set.moves], points: { ...set.points } });
      items.add(set.item); nums.add(num);
    }
    if (team.length === f.profile.teamSize && !f.validate(team).length) out.push(team);
  }
  return out;
}

/** Rebuilds the real-team part of the pool from stored team lists. AI-made
 *  and adversarial teams stay. */
export function rebuildPool(db: Store, format: string): { total: number; train: number; select: number; holdout: number } {
  const f = loadFormat(format);
  completeLadder(db, format);
  const list = metaTeams(db, format);
  if (list.length < 20) throw new Error(tx`Too few real teams are stored for this format. Update the metagame data first.`);
  const usage = new Map<string, number>();
  for (const t of list) for (const s of t.team) usage.set(toID(s.species), (usage.get(toID(s.species)) ?? 0) + 1 / list.length);
  const groups = new Map<string, MetaTeam[]>();
  for (const t of list) groups.set(t.species, [...(groups.get(t.species) ?? []), t]);
  // Teams that share five of six Pokémon stay in one split, so a holdout
  // team is never a near copy of a training team.
  const keys = [...groups].sort((a, b) => b[1].reduce((s, t) => s + t.quality, 0) - a[1].reduce((s, t) => s + t.quality, 0));
  const families: { sp: Set<string>; split: Split }[] = [];
  // A group once given is kept: new data must never move a team that runs
  // have trained on into the final test.
  const before = new Map(db.all("SELECT team, split FROM opponents WHERE format=? AND category NOT IN ('ai','adversarial','random') ORDER BY id DESC", format).map((r) => [speciesKey(JSON.parse(r.team)), r.split as Split]));
  const rows: any[] = [];
  for (const [key, ts] of keys) {
    const sp = key.split('+');
    let fam = families.find((x) => sp.filter((s) => x.sp.has(s)).length >= f.profile.teamSize - 1);
    // Decisions need many different opponents more than many games against each:
    // measured, the spread between opponents is twice the noise of the games.
    const h = hash32(`split:${key}`) % 100;
    if (!fam) families.push((fam = { sp: new Set(sp), split: before.get(key) ?? (h < 42 ? 'train' : h < 78 ? 'select' : 'holdout') }));
    const split = fam.split;
    const best = [...ts].sort((a, b) => b.quality - a.quality);
    const weight = ts.reduce((s, t) => s + t.quality, 0);
    const rare = sp.filter((s) => (usage.get(s) ?? 0) < 0.03).length;
    const category: OpponentCategory = rare >= 3 ? 'offmeta' : best[0].source === 'ladder' || ts.length >= 2 || best[0].placing !== null && best[0].placing <= 8 || (best[0].rating ?? 0) >= 1600 ? 'meta' : 'tournament';
    // Up to three versions of a common team keep its real variety.
    const pick = best.filter((t, i) => best.findIndex((x) => x.hash === t.hash) === i).slice(0, Math.min(3, Math.ceil(ts.length / 4)));
    for (const t of pick) rows.push([format, t.hash, JSON.stringify(t.team), category, split, weight / pick.length, nice(t.team), t.archetype, t.source === 'ladder' ? tx`${t.event}, rating ${t.rating ?? tx`unknown`}` : t.source === 'replay' ? tx`Ladder, rating ${t.rating ?? tx`unknown`}` : `${t.event}${t.placing ? tx`, place ${t.placing}` : ''}`]);
  }
  const rnd = realistic(db, format, 60, 77);
  rnd.forEach((t, i) => rows.push([format, teamHash(t), JSON.stringify(t), 'random', i % 9 < 5 ? 'train' : i % 9 < 7 ? 'select' : 'holdout', 1, nice(t), archetype(f, t), tx`Mixed from real sets and common partners`]));
  db.tx(() => {
    db.run("UPDATE opponents SET active=0 WHERE format=? AND category NOT IN ('ai','adversarial')", format);
    for (const r of rows) db.run(`INSERT INTO opponents(format,hash,team,category,split,weight,label,archetype,origin,created) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(format,hash) DO UPDATE SET category=excluded.category, split=excluded.split, weight=excluded.weight, origin=excluded.origin, active=1`, ...r, Date.now());
  });
  const c = (s: string) => db.get('SELECT COUNT(*) n FROM opponents WHERE format=? AND active=1 AND split=?', format, s)!.n as number;
  return { total: c('train') + c('select') + c('holdout'), train: c('train'), select: c('select'), holdout: c('holdout') };
}

export function loadPool(db: Store, format: string, runId: number | null = null): Opponent[] {
  return db.all('SELECT * FROM opponents WHERE format=? AND active=1 AND (run_id IS NULL OR run_id=?)', format, runId).map((r) => ({
    id: r.id, hash: r.hash, team: JSON.parse(r.team), category: r.category, split: r.split, weight: r.weight, label: r.label, archetype: r.archetype, origin: r.origin, runId: r.run_id }));
}

/** Weights that sum to one, with every category at its share. */
export function weigh(ops: Opponent[], shares = SHARE): Map<number, number> {
  const sum = new Map<string, number>();
  for (const o of ops) sum.set(o.category, (sum.get(o.category) ?? 0) + Math.sqrt(o.weight));
  const total = [...sum.keys()].reduce((a, c) => a + shares[c as OpponentCategory], 0) || 1;
  // Square root: the most copied team matters most without drowning the rest.
  return new Map(ops.map((o) => [o.id, (shares[o.category] / total) * (Math.sqrt(o.weight) / sum.get(o.category)!)]));
}

export const poolSummary = (db: Store, format: string) => db.all('SELECT category, split, COUNT(*) n FROM opponents WHERE format=? AND active=1 GROUP BY 1,2', format);
export { speciesKey };
