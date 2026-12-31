// Unfinished teams. Everything the user leaves on "None" is open: the lab
// fills it in. What they did enter still has to be allowed.
import { tx } from './i18n.ts';
import { loadFormat, pointsUsed, type FormatData } from './formats.ts';
import { toID } from './ps.ts';
import type { Constraints, PSet, SetLock, Team } from './types.ts';

export type Part = 'item' | 'ability' | 'moves' | 'nature' | 'points';
export interface Open { slots: number; sets: { species: string; parts: Part[] }[]; parts: number }

/** Parts of a set that are still open. A locked "no item" is a decision. */
export function openIn(f: FormatData, s: PSet, l?: SetLock | null): Part[] {
  const can = f.species.get(toID(s.species))?.moves.length ?? 4, out: Part[] = [];
  if (!s.item && !l?.item) out.push('item');
  if (!s.ability) out.push('ability');
  if (s.moves.length < Math.min(4, can)) out.push('moves');
  if (!s.nature) out.push('nature');
  if (!pointsUsed(s.points) && !l?.points) out.push('points');
  return out;
}

/** Null when nothing is open. */
export function openParts(f: FormatData, team: Team, c?: Constraints): Open | null {
  const slots = Math.max(0, f.profile.teamSize - team.length);
  const sets = team.map((s, i) => ({ species: s.species, parts: openIn(f, s, c?.locks[i]) })).filter((x) => x.parts.length);
  return slots || sets.length ? { slots, sets, parts: sets.reduce((n, x) => n + x.parts.length, 0) } : null;
}

/** Rules broken by what has been entered. Open parts are filled with
 *  something harmless first, so only the user's own entries can fail. */
export function problemsIn(formatId: string, team: Team): string[] {
  const f = loadFormat(formatId);
  if (!team.length) return [tx`The team is empty.`];
  if (!openParts(f, team)) return f.validate(team);
  const full: Team = team.map((s) => {
    const info = f.species.get(toID(s.species));
    return {
      ...s, moves: s.moves.length || !info ? s.moves : [info.moves[0]], ability: s.ability || (info?.abilities[0] ?? ''), nature: s.nature || 'Serious', item: s.item || (info?.requiredItem ?? ''),
      points: pointsUsed(s.points) ? s.points : f.profile.statSystem === 'points' ? { hp: 2, atk: 32, def: 0, spa: 0, spd: 0, spe: 32 } : { hp: 4, atk: 252, def: 0, spa: 0, spd: 0, spe: 252 },
    };
  });
  const nums = new Set(full.map((s) => f.dex.species.get(s.species).num));
  for (const x of f.species.values()) {
    if (full.length >= f.profile.teamSize) break;
    if (nums.has(x.num) || x.requiredItem) continue;
    const s: PSet = { species: x.name, item: '', ability: x.abilities[0], moves: [x.moves[0]], nature: 'Serious', points: f.profile.statSystem === 'points' ? { hp: 2, atk: 32, def: 0, spa: 0, spd: 0, spe: 32 } : { hp: 4, atk: 252, def: 0, spa: 0, spd: 0, spe: 252 }, level: f.profile.level };
    nums.add(x.num); full.push(s);
  }
  return f.validate(full);
}

/** Locks for everything that was entered: the lab only fills the gaps. */
export const locksOfGiven = (team: Team): SetLock[] => team.map((s) => ({ species: true, item: !!s.item, ability: !!s.ability, nature: !!s.nature, points: pointsUsed(s.points) > 0, moves: [...s.moves] }));
