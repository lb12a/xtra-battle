// The rules engine for protected properties. Every candidate passes through
// `violations` before it is simulated, stored or exported.
import { tx } from './i18n.ts';
import { loadFormat, pointsUsed } from './formats.ts';
import { toID } from './ps.ts';
import { STATS, type Constraints, type PSet, type SetLock, type Team } from './types.ts';

export const freeLock = (): SetLock => ({ species: false, item: false, ability: false, nature: false, points: false, moves: [] });
export const fullLock = (s: PSet): SetLock => ({ species: true, item: true, ability: true, nature: true, points: true, moves: [...s.moves] });
export const noConstraints = (n: number): Constraints => ({ locks: Array.from({ length: n }, freeLock), mustInclude: [], anyOf: [], mustNotInclude: [], bannedItems: [], maxReplaced: null });

/** Any locked detail pins the Pokémon it belongs to. */
export const pinned = (l: SetLock): boolean => l.species || l.item || l.ability || l.nature || l.points || l.moves.length > 0;

export function normalise(c: Partial<Constraints> | null | undefined, team: Team): Constraints {
  const base = noConstraints(team.length);
  const strings = (x: unknown): string[] => (Array.isArray(x) ? x.map(String).filter(Boolean) : []);
  return {
    locks: base.locks.map((_, i) => {
      const l = c?.locks?.[i];
      if (!l) return freeLock();
      const moves = strings(l.moves);
      const out = { species: !!l.species, item: !!l.item, ability: !!l.ability, nature: !!l.nature, points: !!l.points, moves: team[i].moves.filter((m) => moves.some((x) => toID(x) === toID(m))) };
      return { ...out, species: pinned(out) };
    }),
    mustInclude: strings(c?.mustInclude), mustNotInclude: strings(c?.mustNotInclude), bannedItems: strings(c?.bannedItems),
    anyOf: (c?.anyOf ?? []).map(strings).filter((g) => g.length),
    maxReplaced: typeof c?.maxReplaced === 'number' ? Math.max(0, c.maxReplaced) : null,
  };
}

/** Slot of `team` that satisfies each pinned original slot, or -1. */
export function match(original: Team, team: Team, c: Constraints): number[] {
  const used = new Set<number>();
  return original.map((o, i) => {
    if (!pinned(c.locks[i])) return -1;
    const k = team.findIndex((s, j) => !used.has(j) && toID(s.species) === toID(o.species));
    if (k >= 0) used.add(k);
    return k;
  });
}

export function violations(original: Team, team: Team, c: Constraints): string[] {
  const out: string[] = [];
  const at = match(original, team, c);
  original.forEach((o, i) => {
    const l = c.locks[i];
    if (!pinned(l)) return;
    const s = team[at[i]];
    if (!s) { out.push(tx`${o.species} is missing but locked.`); return; }
    if (l.item && toID(s.item) !== toID(o.item)) out.push(tx`${o.species}: the item is locked (${o.item}).`);
    if (l.ability && toID(s.ability) !== toID(o.ability)) out.push(tx`${o.species}: the ability is locked (${o.ability}).`);
    if (l.nature && toID(s.nature) !== toID(o.nature)) out.push(tx`${o.species}: the nature is locked (${o.nature}).`);
    if (l.points && STATS.some((k) => s.points[k] !== o.points[k])) out.push(tx`${o.species}: the stat spread is locked.`);
    for (const m of l.moves) if (!s.moves.some((x) => toID(x) === toID(m))) out.push(tx`${o.species}: the move ${m} is locked.`);
  });
  const has = (sp: string) => team.some((s) => toID(s.species) === toID(sp));
  for (const m of c.mustInclude) if (!has(m)) out.push(tx`${m} must be on the team.`);
  for (const g of c.anyOf) if (!g.some(has)) out.push(tx`One of ${g.join(', ')} must be on the team.`);
  for (const m of c.mustNotInclude) if (has(m)) out.push(tx`${m} is excluded.`);
  for (const it of c.bannedItems) if (team.some((s) => toID(s.item) === toID(it))) out.push(tx`The item ${it} is excluded.`);
  if (c.maxReplaced !== null) {
    const kept = original.filter((o) => has(o.species)).length;
    if (original.length - kept > c.maxReplaced) out.push(tx`At most ${c.maxReplaced} Pokémon may be replaced.`);
  }
  return out;
}

/** Locks, then format legality. Empty means the team may be used. */
export function check(original: Team, team: Team, c: Constraints, formatId: string): string[] {
  const v = violations(original, team, c);
  if (v.length) return v;
  const f = loadFormat(formatId);
  for (const s of team) {
    if (pointsUsed(s.points) > f.profile.totalPoints) return [tx`${s.species}: too many points spent.`];
  }
  return f.validate(team);
}
