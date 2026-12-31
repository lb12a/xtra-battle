// Completes an unfinished team: partners that were really played together,
// sets that were really played, and room for surprises. It only proposes;
// battles decide which completion is used.
import { openIn } from '../core/draft.ts';
import { pointsUsed } from '../core/formats.ts';
import { check } from '../core/locks.ts';
import { toID } from '../core/ps.ts';
import { emptySet } from '../core/tactics.ts';
import { cloneTeam } from '../core/team.ts';
import type { PSet, SetLock, Team } from '../core/types.ts';
import { guessPoints } from '../meta/providers.ts';
import { buildSet, GOOD_ITEMS, pickSpecies, type World } from './operators.ts';

function fillSet(w: World, s: PSet, taken: Set<string>, l: SetLock | null): PSet | null {
  const { f, rng } = w, open = openIn(f, s, l);
  if (!open.length) return s;
  const given = s.moves.map(toID), needsItem = open.includes('item'), id = toID(s.species);
  const fits = (w.lib.get(id) ?? []).filter(({ set: x }) => (needsItem ? !taken.has(x.item) : !s.item || toID(x.item) === toID(s.item)) && (!s.ability || toID(x.ability) === toID(s.ability)) && (!s.nature || x.nature === s.nature) && given.every((m) => x.moves.some((y) => toID(y) === m)));
  const base = (fits.length && rng.chance(0.85) ? rng.weighted(fits, (x) => Math.sqrt(x.weight))?.set : null) ?? buildSet(w, s.species, taken);
  if (!base) return null;
  const item = !needsItem ? s.item : !taken.has(base.item) ? base.item : rng.pick(GOOD_ITEMS.filter((i) => f.itemSet.has(toID(i)) && !taken.has(i))) ?? '';
  const out: PSet = { ...s, item, ability: s.ability || base.ability, nature: s.nature || base.nature, moves: [...s.moves, ...base.moves.filter((m) => !given.includes(toID(m)))].slice(0, 4), points: { ...s.points } };
  // Moves from a set that did not fit whole may be too few.
  const more = f.species.get(id)?.moves ?? [];
  for (let t = 0; out.moves.length < Math.min(4, more.length) && t < 40; t++) { const m = rng.pick(more); if (!out.moves.includes(m)) out.moves.push(m); }
  if (open.includes('points')) out.points = { ...(out.nature === base.nature && pointsUsed(base.points) ? base.points : guessPoints(f, w.prior, out, String(rng.int(1e6)))) };
  return out;
}

/** One legal completion, or null if this attempt did not work out. */
export function fill(w: World, draft: Team): Team | null {
  const { f, rng } = w, out = cloneTeam(draft), size = f.profile.teamSize;
  const num = (sp: string): number => f.dex.species.get(sp).num, has = (sp: string) => out.some((s) => toID(s.species) === toID(sp));
  const add = (sp: string) => { const x = f.species.get(toID(sp)); if (x && !has(sp) && out.length < size) out.push(emptySet(f, x.name)); };
  for (const m of w.c.mustInclude) add(m);
  for (const g of w.c.anyOf) if (!g.some(has)) add(rng.pick(g));
  const banned = new Set(w.c.mustNotInclude.map(toID));
  const hosts = w.teams.map((t) => ({ t, v: t.quality * 3 ** t.team.filter((s) => has(s.species)).length }));
  const host = out.length < size && hosts.length && rng.chance(0.75) ? rng.weighted(hosts, (x) => x.v)?.t.team : null;
  if (host) for (const s of rng.shuffle([...host])) {
    if (out.length >= size) break;
    if (out.some((o) => num(o.species) === num(s.species) || (o.item && o.item === s.item)) || banned.has(toID(s.species))) continue;
    out.push({ ...s, moves: [...s.moves], points: { ...s.points } });
  }
  while (out.length < size) { const sp = pickSpecies(w, out, rng.chance(0.1)); if (!sp) return null; out.push(emptySet(f, sp)); }
  for (let i = 0; i < out.length; i++) {
    const s = fillSet(w, out[i], new Set(out.filter((_, k) => k !== i).map((x) => x.item).filter(Boolean)), draft[i] ? w.c.locks[i] ?? null : null);
    if (!s) return null;
    out[i] = s;
  }
  return check(draft, out, w.c, w.format).length ? null : out;
}
