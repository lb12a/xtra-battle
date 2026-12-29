// Some formats have no public team lists, only ladder previews that name six
// Pokémon. This fills in their sets from Smogon usage. Such teams are marked
// with the source "ladder" and are dropped once enough real lists exist.
import { tx } from '../core/i18n.ts';
import type { Store } from '../core/db.ts';
import { loadFormat } from '../core/formats.ts';
import { toID } from '../core/ps.ts';
import { hash32, Rng } from '../core/rng.ts';
import { teamHash } from '../core/team.ts';
import type { PSet, Team } from '../core/types.ts';
import { buildSet, type World } from '../opt/operators.ts';
import { getPrior, guessPoints } from './providers.ts';

export const ENOUGH = 40;

export function completeLadder(db: Store, format: string): number {
  const real = db.get("SELECT COUNT(*) n FROM meta_teams WHERE format=? AND source<>'ladder'", format)!.n as number;
  if (real >= ENOUGH) { db.run("DELETE FROM meta_teams WHERE format=? AND source='ladder'", format); return 0; }
  const f = loadFormat(format), prior = getPrior(db, format);
  if (!prior) return 0;
  const rows = db.all('SELECT species, COUNT(*) n, MAX(date) date, MAX(rating) rating, TOTAL(won=1) w, TOTAL(won=0) l FROM ladder WHERE format=? GROUP BY species ORDER BY species', format);
  const build = (ids: string[], rng: Rng, key: string): Team | null => {
    const team: Team = [];
    for (const id of ids) {
      const info = f.species.get(id), p = prior.mons[id];
      if (!info) return null;
      if (!p) {
        // New in this regulation: no usage yet, so a set from its own stats
        // and moves. Leaving such teams out would hide the newest threats.
        const s = buildSet({ f, rng, prior, lib: new Map() } as unknown as World, info.name, new Set(team.map((x) => x.item)));
        if (!s) return null;
        team.push(s);
        continue;
      }
      const legal = new Set(info.moves), moves: string[] = [];
      const pool = p.moves.filter((m) => legal.has(m[0]));
      while (moves.length < 4) { const m = rng.weighted(pool.filter((x) => !moves.includes(x[0])), (x) => x[1]); if (!m) break; moves.push(m[0]); }
      const item = rng.weighted(p.items.filter((x) => f.itemSet.has(toID(x[0])) && !team.some((s) => s.item === x[0])), (x) => x[1])?.[0];
      const ability = rng.weighted(p.abilities.filter((x) => info.abilities.includes(x[0])), (x) => x[1])?.[0] ?? rng.pick(info.abilities);
      const nature = rng.weighted(p.spreads, (x) => x[2])?.[0];
      if (!moves.length || !item || !nature) return null;
      const s: PSet = { species: info.name, item, ability, moves, nature, points: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, level: f.profile.level };
      s.points = guessPoints(f, prior, s, key);
      team.push(s);
    }
    return f.validate(team).length ? null : team;
  };
  const out: [string, any, Team][] = [];
  for (const r of rows) {
    const ids = r.species.split('+') as string[], rng = new Rng(hash32(`ladder:${r.species}`));
    if (ids.length !== f.profile.teamSize) continue;
    for (let t = 0; t < 12; t++) { const team = build(ids, rng, `${r.species}:${t}`); if (team) { out.push([`ladder:${format}:${r.species}`, r, team]); break; } }
  }
  if (!out.length) return 0;
  db.tx(() => {
    db.run("DELETE FROM meta_teams WHERE format=? AND source='ladder'", format);
    for (const [ref, r, team] of out) {
      const guessed = team.filter((s) => !prior.mons[toID(s.species)]).map((s) => s.species);
      db.run('INSERT INTO meta_teams VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)', ref, format, 'ladder', teamHash(team), r.species, JSON.stringify(team), tx`Showdown ladder, sets filled in from Smogon ${prior.month}${guessed.length ? tx`, ${guessed.join(tx` and `)} estimated` : ''}`, r.date, null, null, r.w, r.l, r.rating);
    }
  });
  return out.length;
}
