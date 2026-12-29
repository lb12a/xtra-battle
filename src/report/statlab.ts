// Speed and survival benchmarks for one set, from exact stats and real damage.
import { tx } from '../core/i18n.ts';
import { loadFormat, megaOf, pointsUsed, statOf } from '../core/formats.ts';
import { pack } from '../core/team.ts';
import type { PSet, StatId } from '../core/types.ts';
import type { Engine } from '../engine/client.ts';
import type { MetaTeam } from '../meta/stats.ts';

export interface SpeedLine { speed: number; species: string; share: number; beaten: boolean }
export function speedTable(format: string, set: PSet, teams: MetaTeam[]): { own: number; megaOwn: number | null; lines: SpeedLine[]; steps: { points: number; speed: number; ahead: number }[] } {
  const f = loadFormat(format), form = megaOf(f, set), at = (s: PSet) => statOf(f, s, 'spe', megaOf(f, s) ?? s.species);
  const m = new Map<string, { speed: number; species: string; n: number }>();
  let all = 0;
  for (const t of teams) for (const s of t.team) { const v = at(s) * (s.item === 'Choice Scarf' ? 1.5 : 1) | 0, k = `${s.species}|${v}`; const x = m.get(k) ?? { speed: v, species: `${s.species}${megaOf(f, s) ? ' (Mega)' : ''}${s.item === 'Choice Scarf' ? ' (Scarf)' : ''}`, n: 0 }; x.n += t.quality; all += t.quality; m.set(k, x); }
  const own = at(set), ahead = (v: number) => [...m.values()].filter((x) => x.speed < v).reduce((s, x) => s + x.n, 0) / (all || 1);
  const unit = f.profile.statSystem === 'points' ? 1 : 4, steps = [];
  for (let p = 0; p <= f.profile.maxPerStat; p += unit) { const v = at({ ...set, points: { ...set.points, spe: p } }); steps.push({ points: p, speed: v, ahead: ahead(v) }); }
  return { own, megaOwn: form ? statOf(f, set, 'spe', form) : null, steps, lines: [...m.values()].filter((x) => x.n / all > 0.0012).sort((a, b) => b.speed - a.speed).map((x) => ({ speed: x.speed, species: x.species, share: x.n / all, beaten: x.speed < own })).slice(0, 90) };
}

export interface Survival { now: number; move: string; stat: StatId; options: { hp: number; def: number; total: number; survive: number }[]; tested: number }
/** Cheapest HP and defence points that live through a hit, each one checked
 *  in the simulator. */
export async function survival(e: Engine, format: string, attacker: PSet, defender: PSet, move: string, opts: any, goal = 0.99): Promise<Survival> {
  const f = loadFormat(format), mv = f.dex.moves.get(move);
  if (!mv.exists || mv.category === 'Status') throw new Error(tx`Choose a move that deals damage.`);
  const stat: StatId = mv.overrideDefensiveStat === 'def' || (mv.category === 'Physical' && mv.overrideDefensiveStat !== 'spd') ? 'def' : 'spd';
  const unit = f.profile.statSystem === 'points' ? 1 : 4, max = f.profile.maxPerStat;
  const others = pointsUsed(defender.points) - defender.points.hp - defender.points[stat], room = f.profile.totalPoints - others;
  const calc = (hp: number, d: number, samples: number) => e.send({ op: 'calc', format, attacker: pack([attacker]), defender: pack([{ ...defender, points: { ...defender.points, hp, [stat]: d } }]), move, samples, opts });
  const now = await calc(defender.points.hp, defender.points[stat], 600);
  const ds: number[] = [];
  for (let d = 0; d <= Math.min(max, room); d += unit) ds.push(d);
  // Damage does not depend on HP, so one run per defence value is enough.
  const rows = await Promise.all(ds.map(async (d) => {
    const r = await calc(0, d, 240), n = r.rolls.reduce((s: number, x: number[]) => s + x[1], 0);
    if (!n) return null;
    for (let hp = 0; hp <= max && hp + d <= room; hp += unit) {
      const v = statOf(f, { ...defender, points: { ...defender.points, hp } }, 'hp'), live = r.rolls.filter((x: number[]) => x[0] < v).reduce((s: number, x: number[]) => s + x[1], 0) / n;
      if (live >= goal) return { hp, def: d, total: hp + d, survive: live };
    }
    return null;
  }));
  // More defence only counts if it saves HP points.
  let least = Infinity;
  const useful = rows.filter((x) => x !== null).filter((x) => x.hp < least && ((least = x.hp), true));
  return { now: 1 - now.koChance, move: mv.name, stat, tested: ds.length * 240 + 600, options: useful.sort((a, b) => a.total - b.total).slice(0, 6) };
}
