// Fills in what isn't known about an opponent from teams that were really
// played, and says which parts are a guess.
import { tx } from '../core/i18n.ts';
import type { Store } from '../core/db.ts';
import { loadFormat } from '../core/formats.ts';
import { toID } from '../core/ps.ts';
import { Rng } from '../core/rng.ts';
import type { PSet, Team } from '../core/types.ts';
import { buildSet, type World } from '../opt/operators.ts';
import { getPrior } from '../meta/providers.ts';
import { metaReport, metaTeams, setLibrary } from '../meta/stats.ts';

export interface Guess { field: string; share: number }
export interface Scouted { team: Team; guesses: { species: string; known: string[]; guessed: Guess[]; alternatives: { set: PSet; share: number }[] }[]; similar: { species: string[]; shared: number; event: string; placing: number | null; date: number; ref: string }[]; added: string[] }

export function scout(db: Store, format: string, partial: Partial<PSet>[]): Scouted {
  const f = loadFormat(format), lib = setLibrary(db, format), meta = metaReport(db, format), rng = new Rng(7);
  const teams = metaTeams(db, format);
  const world = { f, format, lib, prior: getPrior(db, format), meta, rng, visits: new Map() } as unknown as World;
  const want = partial.filter((p) => p.species).map((p) => ({ ...p, species: f.dex.species.get(p.species).name as string }));
  if (!want.length) throw new Error(tx`Name at least one Pokémon.`);
  for (const p of want) if (!f.species.has(toID(p.species))) throw new Error(tx`${p.species} is not allowed in this format.`);
  const ids = want.map((p) => toID(p.species));
  const near = teams.map((t) => ({ t, shared: ids.filter((i) => t.species.split('+').includes(i)).length })).filter((x) => x.shared > 0).sort((a, b) => b.shared - a.shared || b.t.quality - a.t.quality);
  const added: string[] = [];
  // Missing members: the usual company of the ones we know.
  while (want.length < f.profile.teamSize) {
    const have = new Set(want.map((p) => toID(p.species))), nums = new Set(want.map((p) => f.dex.species.get(p.species).num)), v = new Map<string, number>();
    for (const x of near.slice(0, 80)) for (const s of x.t.team) if (!have.has(toID(s.species)) && !nums.has(f.dex.species.get(s.species).num)) v.set(s.species, (v.get(s.species) ?? 0) + x.t.quality * 3 ** x.shared);
    const top = [...v].sort((a, b) => b[1] - a[1])[0]?.[0] ?? meta.species.find((s) => !have.has(s.id) && !nums.has(f.dex.species.get(s.name).num))?.name;
    if (!top) break;
    want.push({ species: top }); added.push(top);
  }
  const used = new Set(want.map((p) => p.item).filter(Boolean) as string[]);
  const guesses: Scouted['guesses'] = [];
  const team = want.map((p) => {
    const id = toID(p.species), all = lib.get(id) ?? [];
    const W = all.reduce((s, x) => s + x.weight, 0) || 1;
    const fits = all.filter((x) => (!p.item || toID(x.set.item) === toID(p.item)) && (!p.ability || toID(x.set.ability) === toID(p.ability)) && (p.moves ?? []).every((m) => x.set.moves.some((y) => toID(y) === toID(m))) && (p.item || !used.has(x.set.item)));
    // Weigh sets by how alike the rest of their team is.
    const best = fits[0]?.set ?? buildSet(world, p.species!, used);
    if (!best) throw new Error(tx`No set could be found for ${p.species}.`);
    const moves = [...new Set([...(p.moves ?? []), ...best.moves])].slice(0, 4);
    const hasPoints = p.points && Object.values(p.points).some((x) => x > 0);
    const s: PSet = { ...best, species: p.species!, item: p.item || best.item, ability: p.ability || best.ability, nature: p.nature && p.nature !== 'Serious' ? p.nature : best.nature, moves, points: { ...(hasPoints ? p.points! : best.points) }, level: f.profile.level };
    used.add(s.item);
    const share = (test: (x: PSet) => boolean) => all.filter((x) => test(x.set)).reduce((a, x) => a + x.weight, 0) / W;
    guesses.push({
      species: s.species, known: [...(p.item ? [p.item] : []), ...(p.ability ? [p.ability] : []), ...(p.moves ?? [])],
      guessed: [...(!p.item ? [{ field: s.item, share: share((x) => x.item === s.item) }] : []), ...(!p.ability ? [{ field: s.ability, share: share((x) => x.ability === s.ability) }] : []), ...moves.filter((m) => !(p.moves ?? []).some((q) => toID(q) === toID(m))).map((m) => ({ field: m, share: share((x) => x.moves.includes(m)) })), ...(hasPoints ? [] : [{ field: tx`Stat spread`, share: 0 }])],
      alternatives: fits.slice(1, 4).map((x) => ({ set: x.set, share: x.weight / W })),
    });
    return s;
  });
  return { team, guesses, added, similar: near.filter((x) => x.shared >= Math.min(3, ids.length)).slice(0, 8).map((x) => ({ species: x.t.team.map((s) => s.species), shared: x.shared, event: x.t.event, placing: x.t.placing, date: x.t.date, ref: x.t.ref })) };
}
