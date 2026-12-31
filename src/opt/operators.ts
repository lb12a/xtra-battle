// Ways to change a team. Each returns a proposal or null; whether it is any
// good is decided by battles only, and every proposal is checked against the
// locks and the format before it is used.
import { tx } from '../core/i18n.ts';
import { megaOf, pointsUsed, statOf, type FormatData } from '../core/formats.ts';
import { check, match, pinned } from '../core/locks.ts';
import { toID } from '../core/ps.ts';
import { Rng } from '../core/rng.ts';
import { cloneTeam, pack } from '../core/team.ts';
import { STATS, type Constraints, type PSet, type SetLock, type Spread, type StatId, type Team } from '../core/types.ts';
import type { Engine } from '../engine/client.ts';
import { guessPoints, type Prior } from '../meta/providers.ts';
import type { KnownSet, MetaReport, MetaTeam } from '../meta/stats.ts';

export interface Weakness {
  key: string; kind: 'ko' | 'speed' | 'archetype' | 'passenger';
  weight: number; own?: string; foe?: string; move?: string; hpFrom?: number; oneHit?: number; archetype?: string; rate?: number; foeSet?: PSet; text: string;
}
export interface World {
  f: FormatData; format: string; original: Team; c: Constraints; rng: Rng; e: Engine;
  lib: Map<string, KnownSet[]>; prior: Prior | null; meta: MetaReport; teams: MetaTeam[];
  /** Species tried so far in this run. */
  visits: Map<string, number>;
  /** Own species -> foe species -> knock-outs scored, from every analysed battle. */
  duels: Map<string, Map<string, number>>;
  weak: Weakness[]; speeds: number[]; partners: Team[];
}

export const OPS: Record<string, string> = {
  move: 'Swap a move', item: 'Swap an item', nature: 'Change the nature', points: 'Shift stat points', speed: 'Adjust the speed', set: 'Adopt a full set', ability: 'Change the ability',
  swap1: 'Replace one Pokémon', swap2: 'Replace two Pokémon', swap3: 'Replace three Pokémon', core: 'Adopt a core', cross: 'Cross two teams', wild: 'Try an outsider', fill: 'Fill the open spots', memory: 'Strong in an earlier run', megaswap: 'Switch the Mega plan',
  'fix-bulk': 'Survive a close KO', 'fix-speed': 'Get faster', 'fix-resist': 'Add a resist item', 'fix-counter': 'Add a counter', 'fix-hit': 'Add a fitting move', 'fix-passenger': 'Replace the weakest member',
};

/** The lock that applies to each slot of a candidate. */
export function slotLocks(w: World, team: Team): (SetLock | null)[] {
  const at = match(w.original, team, w.c);
  const out: (SetLock | null)[] = team.map(() => null);
  at.forEach((k, i) => { if (k >= 0) out[k] = w.c.locks[i]; });
  return out;
}
const free = (locks: (SetLock | null)[]): number[] => locks.map((l, i) => (l && pinned(l) ? -1 : i)).filter((i) => i >= 0);

function openMoves(s: PSet, l: SetLock | null): number[] { return s.moves.map((m, i) => (l?.moves.some((x) => toID(x) === toID(m)) ? -1 : i)).filter((i) => i >= 0); }

const RESIST: Record<string, string> = { Fire: 'Occa Berry', Water: 'Passho Berry', Electric: 'Wacan Berry', Grass: 'Rindo Berry', Ice: 'Yache Berry', Fighting: 'Chople Berry', Poison: 'Kebia Berry', Ground: 'Shuca Berry', Flying: 'Coba Berry', Psychic: 'Payapa Berry', Bug: 'Tanga Berry', Rock: 'Charti Berry', Ghost: 'Kasib Berry', Dragon: 'Haban Berry', Dark: 'Colbur Berry', Steel: 'Babiri Berry', Normal: 'Chilan Berry', Fairy: 'Roseli Berry' };
const BOOST: Record<string, string> = { Fire: 'Charcoal', Water: 'Mystic Water', Electric: 'Magnet', Grass: 'Miracle Seed', Ice: 'Never-Melt Ice', Fighting: 'Black Belt', Poison: 'Poison Barb', Ground: 'Soft Sand', Flying: 'Sharp Beak', Psychic: 'Twisted Spoon', Bug: 'Silver Powder', Rock: 'Hard Stone', Ghost: 'Spell Tag', Dragon: 'Dragon Fang', Dark: 'Black Glasses', Steel: 'Metal Coat', Normal: 'Silk Scarf', Fairy: 'Fairy Feather' };
export const GOOD_ITEMS = ['Sitrus Berry', 'Focus Sash', 'Life Orb', 'Choice Scarf', 'Assault Vest', 'Leftovers', 'Choice Specs', 'Choice Band', 'Lum Berry', 'Mental Herb', 'Rocky Helmet', 'White Herb', 'Weakness Policy', 'Expert Belt', 'Wide Lens', 'Covert Cloak', 'Safety Goggles', 'Clear Amulet', 'Booster Energy'];
const STATUS_VALUE: Record<string, number> = { protect: 60, detect: 50, fakeout: 75, tailwind: 85, trickroom: 55, followme: 75, ragepowder: 75, willowisp: 45, taunt: 50, encore: 50, partingshot: 65, helpinghand: 45, icywind: 70, nastyplot: 60, swordsdance: 60, calmmind: 55, dragondance: 65, quiverdance: 75, spore: 90, sleeppowder: 65, thunderwave: 40, wideguard: 45, auroraveil: 60, reflect: 35, lightscreen: 35, recover: 40, roost: 40, haze: 25, coaching: 40, lifedew: 35, yawn: 35, snarl: 0 };

function moveValue(f: FormatData, species: string, name: string): number {
  const m = f.dex.moves.get(name), s = f.dex.species.get(species);
  if (m.category === 'Status') return STATUS_VALUE[m.id] ?? 8;
  const off = m.category === 'Physical' ? s.baseStats.atk : s.baseStats.spa;
  const hits = Array.isArray(m.multihit) ? 3 : m.multihit ?? 1;
  let p = (m.basePower || 60) * hits * (m.accuracy === true ? 1 : m.accuracy / 100) * (s.types.includes(m.type) ? 1.5 : 1) * (off / 100);
  if (m.target === 'allAdjacentFoes') p *= 1.35;
  if (m.target === 'allAdjacent') p *= 1.05;
  if (m.priority > 0) p *= 1.35;
  if (m.flags.recharge || m.selfdestruct || m.flags.charge || m.flags.futuremove) p *= 0.35;
  if (m.self?.boosts && Object.values(m.self.boosts).some((x: any) => x < -1)) p *= 0.8;
  return p;
}

/** A sensible set for a Pokémon nobody has a list for: from usage data if
 *  there is any, else from its own moves and stats. */
export function buildSet(w: World, species: string, taken: Set<string>): PSet | null {
  const { f, rng } = w, info = f.species.get(toID(species));
  if (!info) return null;
  const known = (w.lib.get(info.id) ?? []).filter((k) => !taken.has(k.set.item));
  if (known.length && rng.chance(0.8)) { const s = rng.weighted(known, (k) => k.weight + 0.2)!.set; return { ...s, moves: [...s.moves], points: { ...s.points } }; }
  const pr = w.prior?.mons[info.id];
  const legal = new Set(info.moves);
  const moves: string[] = [];
  if (pr && rng.chance(0.85)) {
    const opts = pr.moves.filter((m) => legal.has(m[0]));
    while (moves.length < 4) { const m = rng.weighted(opts.filter((o) => !moves.includes(o[0])), (o) => o[1] ** 1.3); if (!m) break; moves.push(m[0]); }
  }
  if (moves.length < 4) {
    const val = info.moves.map((m) => [m, moveValue(f, info.name, m) * (0.75 + 0.5 * rng.next())] as [string, number]).sort((a, b) => b[1] - a[1]);
    const types = new Set(moves.map((m) => f.dex.moves.get(m)).filter((m) => m.category !== 'Status').map((m) => m.type));
    for (const [m] of val) {
      if (moves.length >= 4) break;
      const x = f.dex.moves.get(m);
      if (moves.includes(m) || (x.category !== 'Status' && types.has(x.type))) continue;
      if (moves.length === 3 && !moves.some((q) => f.dex.moves.get(q).stallingMove) && legal.has('Protect') && f.profile.gameType === 'doubles') { moves.push('Protect'); break; }
      moves.push(m); if (x.category !== 'Status') types.add(x.type);
    }
  }
  if (!moves.length) return null;
  const phys = moves.reduce((s, m) => { const x = f.dex.moves.get(m); return s + (x.category === 'Physical' ? moveValue(f, info.name, m) : x.category === 'Special' ? -moveValue(f, info.name, m) : 0); }, 0) > 0;
  const att = moves.filter((m) => f.dex.moves.get(m).category !== 'Status').length;
  const stones = [...f.megaStones].filter(([n, p]) => p.some((x) => x.user === info.name) && !taken.has(n)).map((x) => x[0]);
  const best = moves.map((m) => f.dex.moves.get(m)).filter((m) => m.category !== 'Status').sort((a, b) => moveValue(f, info.name, b.name) - moveValue(f, info.name, a.name))[0];
  let item = stones.length && rng.chance(0.65) ? rng.pick(stones) : '';
  if (!item && pr) item = rng.weighted(pr.items.filter((i) => f.itemSet.has(toID(i[0])) && !taken.has(i[0]) && !f.megaStones.has(i[0])), (i) => i[1])?.[0] ?? '';
  const status = moves.some((m) => f.dex.moves.get(m).category === 'Status');
  if (!item) item = rng.pick([...GOOD_ITEMS.filter((i) => !(status && /Choice|Assault/.test(i))), ...(best ? [BOOST[best.type]] : [])].filter((i) => i && f.itemSet.has(toID(i)) && !taken.has(i)));
  if (!item) return null;
  const fast = info.base.spe >= 75 && att >= 2;
  const nature = att < 2 ? rng.pick(['Bold', 'Calm', 'Impish', 'Careful'].filter((n) => (phys ? /Impish|Careful/ : /Bold|Calm/).test(n))) : fast ? rng.pick(phys ? ['Jolly', 'Adamant'] : ['Timid', 'Modest']) : phys ? 'Adamant' : 'Modest';
  const s: PSet = { species: info.name, item, ability: pr ? rng.weighted(pr.abilities.filter((a) => info.abilities.includes(a[0])), (a) => a[1])?.[0] ?? rng.pick(info.abilities) : rng.pick(info.abilities), moves, nature, points: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, level: f.profile.level };
  s.points = guessPoints(f, w.prior, s, String(rng.int(1e6)));
  return s;
}

/** Gives `s` an item nobody else holds. */
function freeItem(team: Team, k: number, item: string): boolean { return !item || !team.some((s, i) => i !== k && toID(s.item) === toID(item)); }
const taken = (team: Team, except: number[] = []): Set<string> => new Set(team.filter((_, i) => !except.includes(i)).map((s) => s.item));

export function pickSpecies(w: World, team: Team, wild: boolean): string | null {
  const nums = new Set(team.map((s) => w.f.dex.species.get(s.species).num));
  const ids = new Set(team.map((s) => toID(s.species)));
  const ban = new Set(w.c.mustNotInclude.map(toID));
  const novelty = (id: string) => 1 / Math.sqrt(1 + (w.visits.get(id) ?? 0) / 6);
  if (wild) {
    const known = new Map(w.meta.species.map((s) => [s.id, s.usage]));
    const opts = [...w.f.species.values()].filter((s) => (known.get(s.id) ?? 0) < 0.03 && !nums.has(s.num) && !ban.has(s.id));
    const bst = (s: (typeof opts)[number]) => STATS.reduce((t, k) => t + s.base[k], 0) + (w.f.items.some((i) => w.f.megaStones.get(i)?.some((p) => p.user === s.name)) ? 80 : 0);
    return w.rng.weighted(opts, (s) => Math.max(0.02, (bst(s) - 380) / 200) ** 2 * novelty(s.id))?.name ?? null;
  }
  const opts = w.meta.species.filter((s) => !ids.has(s.id) && !nums.has(w.f.dex.species.get(s.name).num) && !ban.has(s.id));
  return w.rng.weighted(opts, (s) => {
    // Seen often next to what stays on the team, not only popular overall.
    const fit = s.mates.filter((m) => ids.has(toID(m[0]))).reduce((t, m) => t + m[1] * Math.min(3, m[2]), 0);
    return (Math.sqrt(s.usage) * 0.6 + 0.03 + 0.25 * fit) * novelty(s.id) * (s.winrate ? 0.5 + s.winrate : 1);
  })?.name ?? null;
}

function replace(w: World, team: Team, slots: number[], wild = 0): Team | null {
  const out = cloneTeam(team);
  const rest = out.filter((_, i) => !slots.includes(i));
  for (const k of slots) {
    const sp = pickSpecies(w, rest, wild > 0 && w.rng.chance(wild));
    if (!sp) return null;
    const s = buildSet(w, sp, new Set(rest.map((x) => x.item)));
    if (!s) return null;
    out[k] = s; rest.push(s);
  }
  return out;
}

export function speedPoints(f: FormatData, s: PSet, target: number, mega: boolean): number | null {
  const sp = mega ? megaOf(f, s) ?? s.species : s.species;
  for (let p = 0; p <= f.profile.maxPerStat; p += f.profile.statSystem === 'points' ? 1 : 4) if (statOf(f, { ...s, points: { ...s.points, spe: p } }, 'spe', sp) >= target) return p;
  return null;
}

/** Sets one stat's points and keeps the total legal, taking from or giving to
 *  the stats the set needs least. */
function shiftTo(f: FormatData, s: PSet, stat: StatId, value: number, keep: StatId[]): boolean {
  const max = f.profile.maxPerStat, total = f.profile.totalPoints, unit = f.profile.statSystem === 'points' ? 1 : 4;
  s.points[stat] = Math.max(0, Math.min(max, value));
  const phys = s.moves.some((m) => f.dex.moves.get(m).category === 'Physical'), spec = s.moves.some((m) => f.dex.moves.get(m).category === 'Special');
  const order = (['spa', 'atk', 'def', 'spd', 'hp', 'spe'] as StatId[]).sort((a, b) => Number(a === 'spa' ? spec : a === 'atk' ? phys : true) - Number(b === 'spa' ? spec : b === 'atk' ? phys : true));
  for (const k of order) { if (k === stat || keep.includes(k)) continue; while (pointsUsed(s.points) > total && s.points[k] > 0) s.points[k] = Math.max(0, s.points[k] - unit); }
  for (const k of ['hp', 'spd', 'def', phys ? 'atk' : 'spa', 'spe'] as StatId[]) { if (k === stat) continue; while (pointsUsed(s.points) + unit <= total && s.points[k] + unit <= max) s.points[k] += unit; }
  return pointsUsed(s.points) <= total;
}

function tweak(w: World, team: Team, op: string): Team | null {
  const { f, rng } = w, out = cloneTeam(team), locks = slotLocks(w, out);
  const k = rng.int(out.length), s = out[k], l = locks[k], id = toID(s.species), lib = w.lib.get(id) ?? [], info = f.species.get(id);
  if (!info) return null;
  switch (op) {
    case 'move': {
      const open = openMoves(s, l);
      if (!open.length) return null;
      const pool = new Map<string, number>();
      for (const x of lib) for (const m of x.set.moves) pool.set(m, (pool.get(m) ?? 0) + x.weight);
      for (const [m, p] of w.prior?.mons[id]?.moves ?? []) pool.set(m, (pool.get(m) ?? 0) + p * 3);
      if (rng.chance(0.35) || pool.size < 5) for (const m of info.moves) pool.set(m, (pool.get(m) ?? 0) + moveValue(f, s.species, m) / 60);
      const opts = [...pool].filter(([m]) => info.moves.includes(m) && !s.moves.includes(m));
      const m = rng.weighted(opts, (x) => Math.sqrt(x[1]));
      if (!m) return null;
      s.moves[rng.pick(open)] = m[0];
      return out;
    }
    case 'item': {
      if (l?.item) return null;
      const pool = new Map<string, number>();
      for (const x of lib) pool.set(x.set.item, (pool.get(x.set.item) ?? 0) + x.weight);
      for (const [i, p] of w.prior?.mons[id]?.items ?? []) pool.set(i, (pool.get(i) ?? 0) + p * 3);
      for (const i of GOOD_ITEMS) pool.set(i, (pool.get(i) ?? 0) + 0.35);
      const type = f.dex.moves.get(rng.pick(s.moves)).type;
      if (BOOST[type]) pool.set(BOOST[type], (pool.get(BOOST[type]) ?? 0) + 0.35);
      for (const [n, ps] of f.megaStones) if (ps.some((p) => p.user === s.species)) pool.set(n, (pool.get(n) ?? 0) + 0.6);
      const i = rng.weighted([...pool].filter(([n]) => n && n !== s.item && f.itemSet.has(toID(n))), (x) => Math.sqrt(x[1]));
      if (!i) return null;
      const other = out.findIndex((o, j) => j !== k && toID(o.item) === toID(i[0]));
      if (other >= 0) { if (locks[other]?.item || f.megaStones.has(i[0])) return null; out[other].item = f.megaStones.has(s.item) ? 'Sitrus Berry' : s.item; if (!freeItem(out, other, out[other].item) && out[other].item !== s.item) return null; }
      s.item = i[0];
      return out;
    }
    case 'nature': {
      if (l?.nature) return null;
      const opts = lib.map((x) => [x.set.nature, x.weight] as [string, number]);
      const n = rng.chance(0.6) && opts.length ? rng.weighted(opts, (x) => x[1])![0] : rng.pick(f.natures.filter((x) => x.plus && x.plus !== x.minus)).name;
      if (n === s.nature) return null;
      s.nature = n;
      return out;
    }
    case 'ability': {
      if (l?.ability || info.abilities.length < 2) return null;
      s.ability = rng.pick(info.abilities.filter((a) => a !== s.ability));
      return out;
    }
    case 'points': {
      if (l?.points) return null;
      const pr = (w.prior?.mons[id]?.spreads ?? []).filter((x) => x[0] === s.nature);
      if (pr.length && rng.chance(0.3)) { s.points = { ...rng.weighted(pr, (x) => x[2])![1] }; return out; }
      const unit = f.profile.statSystem === 'points' ? 1 : 4, max = f.profile.maxPerStat;
      const from = STATS.filter((x) => s.points[x] > 0), to = STATS.filter((x) => s.points[x] < max);
      if (!from.length) { shiftTo(f, s, 'hp', max, []); return out; }
      for (let r = 0; r < 1 + rng.int(2); r++) {
        const a = rng.pick(from), b = rng.pick(to.filter((x) => x !== a));
        if (!b) return null;
        const n = Math.min(s.points[a], max - s.points[b], unit * (1 + rng.int(14)));
        s.points[a] -= n; s.points[b] += n;
      }
      return out;
    }
    case 'speed': {
      if (l?.points || !w.speeds.length) return null;
      const mega = !!megaOf(f, s), now = statOf(f, s, 'spe', mega ? megaOf(f, s)! : s.species);
      // Either just past a benchmark above, or down to the last one still beaten.
      const above = w.speeds.filter((v) => v >= now).slice(0, 25), below = w.speeds.filter((v) => v < now).slice(-25);
      const target = rng.chance(0.5) && above.length ? rng.pick(above) + 1 : below.length ? rng.pick(below) + 1 : 0;
      const p = speedPoints(f, s, target, mega);
      if (p === null || p === s.points.spe) return null;
      return shiftTo(f, s, 'spe', p, []) ? out : null;
    }
    case 'set': {
      const opts = lib.filter((x) => freeItem(out, k, x.set.item) || l?.item);
      const x = rng.weighted(opts, (q) => Math.sqrt(q.weight))?.set ?? buildSet(w, s.species, taken(out, [k]));
      if (!x) return null;
      const need = l?.moves ?? [];
      out[k] = {
        ...s, item: l?.item ? s.item : x.item, ability: l?.ability ? s.ability : x.ability, nature: l?.nature ? s.nature : x.nature, points: { ...(l?.points ? s.points : x.points) },
        moves: [...need, ...x.moves.filter((m) => !need.includes(m)), ...s.moves.filter((m) => !need.includes(m) && !x.moves.includes(m))].slice(0, 4),
      };
      return out;
    }
  }
  return null;
}

async function fix(w: World, team: Team, op: string): Promise<{ team: Team; why: string } | null> {
  const { f, rng } = w, out = cloneTeam(team), locks = slotLocks(w, out);
  const at = (sp?: string) => out.findIndex((s) => toID(s.species) === toID(sp));
  const kos = w.weak.filter((x) => x.kind === 'ko' && at(x.own) >= 0);
  if (op === 'fix-bulk') {
    const x = rng.weighted(kos.filter((q) => q.foeSet && !locks[at(q.own)]?.points), (q) => q.weight * (q.hpFrom ?? 1));
    if (!x) return null;
    const k = at(x.own), s = out[k], mv = f.dex.moves.get(x.move);
    const r = await w.e.send({ op: 'calc', format: w.format, attacker: pack([x.foeSet!]), defender: pack([s]), move: mv.name, samples: 60, opts: { spread: mv.target?.startsWith('allAdjacent') }, prio: 60 }).catch(() => null);
    const top = r?.rolls?.length ? r.rolls[r.rolls.length - 1][0] : 0;
    if (!top) return null;
    const stat: StatId = mv.category === 'Physical' || mv.overrideDefensiveStat === 'def' ? 'def' : 'spd', max = f.profile.maxPerStat, unit = f.profile.statSystem === 'points' ? 1 : 4;
    const shown = megaOf(f, s) ?? s.species, base = statOf(f, s, stat, shown);
    // The cheapest investment whose HP beats the strongest roll. The estimate
    // only proposes; battles decide.
    let best: { hp: number; d: number; cost: number } | null = null;
    for (let hp = 0; hp <= max; hp += unit) for (let d = 0; d <= max; d += unit) {
      const t = { ...s, points: { ...s.points, hp, [stat]: d } as Spread };
      if (statOf(f, t, 'hp') > (top * base) / statOf(f, t, stat, shown) + 1 && (!best || hp + d < best.cost)) best = { hp, d, cost: hp + d };
    }
    if (!best || best.cost > f.profile.totalPoints || (best.hp <= s.points.hp && best.d <= s.points[stat])) return null;
    s.points[stat] = best.d;
    if (!shiftTo(f, s, 'hp', best.hp, [stat])) return null;
    return { team: out, why: tx`${x.own} should survive ${x.move} from ${x.foe}` };
  }
  if (op === 'fix-resist') {
    const x = rng.weighted(kos.filter((q) => !locks[at(q.own)]?.item), (q) => q.weight * (0.3 + (q.oneHit ?? 0)));
    if (!x) return null;
    const k = at(x.own), mv = f.dex.moves.get(x.move);
    const opts = [RESIST[mv.type], 'Focus Sash', ...(mv.category === 'Special' && !out[k].moves.some((m) => f.dex.moves.get(m).category === 'Status') ? ['Assault Vest'] : [])].filter((i) => i && f.itemSet.has(toID(i)) && freeItem(out, k, i) && i !== out[k].item);
    if (!opts.length) return null;
    out[k].item = rng.pick(opts);
    return { team: out, why: tx`${x.own} gets ${out[k].item} against ${x.move} from ${x.foe}` };
  }
  if (op === 'fix-speed') {
    const x = rng.weighted(w.weak.filter((q) => q.kind === 'speed' && at(q.own) >= 0 && !locks[at(q.own)]?.points && q.foeSet), (q) => q.weight);
    if (!x) return null;
    const k = at(x.own), s = out[k], mega = !!megaOf(f, s);
    const p = speedPoints(f, s, statOf(f, x.foeSet!, 'spe', megaOf(f, x.foeSet!) ?? x.foeSet!.species) + 1, mega);
    if (p === null) {
      if (locks[k]?.item || !freeItem(out, k, 'Choice Scarf') || !f.itemSet.has('choicescarf') || s.moves.some((m) => f.dex.moves.get(m).category === 'Status')) return null;
      s.item = 'Choice Scarf';
      return { team: out, why: tx`${x.own} outspeeds ${x.foe} with Choice Scarf` };
    }
    if (p <= s.points.spe || !shiftTo(f, s, 'spe', p, [])) return null;
    return { team: out, why: tx`${x.own} becomes faster than ${x.foe}` };
  }
  if (op === 'fix-hit') {
    const x = rng.weighted(kos, (q) => q.weight);
    if (!x) return null;
    const foe = f.dex.species.get(megaOf(f, x.foeSet ?? { species: x.foe!, item: '' }) ?? x.foe);
    const k = rng.int(out.length), s = out[k], open = openMoves(s, locks[k]), info = f.species.get(toID(s.species));
    if (!open.length || !info) return null;
    const opts = info.moves.map((m) => f.dex.moves.get(m)).filter((m) => m.category !== 'Status' && !s.moves.includes(m.name) && f.dex.getImmunity(m.type, foe) && f.dex.getEffectiveness(m.type, foe) > 0);
    const m = rng.weighted(opts, (q) => moveValue(f, s.species, q.name) ** 2);
    if (!m) return null;
    s.moves[rng.pick(open)] = m.name;
    return { team: out, why: tx`${s.species} gets ${m.name} against ${x.foe}` };
  }
  const slots = free(locks);
  if (!slots.length) return null;
  const passenger = w.weak.filter((q) => q.kind === 'passenger').sort((a, b) => b.weight - a.weight).map((q) => at(q.own)).filter((k) => slots.includes(k));
  const k = passenger.length && rng.chance(0.65) ? passenger[0] : rng.pick(slots);
  if (op === 'fix-passenger') { const t = replace(w, out, [k], 0.15); return t && { team: t, why: tx`${out[k].species} contributes least to wins and is replaced` }; }
  if (op === 'fix-counter') {
    const x = rng.weighted(w.weak.filter((q) => q.foe), (q) => q.weight);
    if (!x) return null;
    const foe = toID(x.foe), rest = out.filter((_, i) => i !== k), nums = new Set(rest.map((s) => f.dex.species.get(s.species).num)), ban = new Set(w.c.mustNotInclude.map(toID));
    const opts = [...w.duels].map(([a, m]) => { const won = m.get(foe) ?? 0, lost = w.duels.get(foe)?.get(a) ?? 0; return { a, v: (won + 1) / (won + lost + 3), n: won + lost }; })
      .filter((o) => o.n >= 6 && f.species.has(o.a) && !nums.has(f.species.get(o.a)!.num) && !ban.has(o.a));
    const c = rng.weighted(opts, (o) => Math.max(0, o.v - 0.35) ** 2);
    if (!c) return null;
    const s = buildSet(w, f.species.get(c.a)!.name, new Set(rest.map((q) => q.item)));
    if (!s) return null;
    const was = out[k].species;
    out[k] = s;
    return { team: out, why: tx`${s.species} replaces ${was}: good matchup against ${x.foe}` };
  }
  return null;
}

export interface Proposal { team: Team; op: string; why: string }

/** One attempt with one operator. Null if it found nothing legal. */
export async function propose(w: World, parent: Team, op: string): Promise<Proposal | null> {
  const { rng } = w;
  let team: Team | null = null, why = '';
  const slots = free(slotLocks(w, parent));
  const some = (n: number) => (slots.length >= n ? rng.shuffle([...slots]).slice(0, n) : null);
  if (op.startsWith('fix-')) { const r = await fix(w, parent, op); if (r) { team = r.team; why = r.why; } }
  else if (/^swap\d$/.test(op)) { const k = some(Number(op[4])); team = k && replace(w, parent, k, 0.08); }
  else if (op === 'wild') { const k = some(rng.chance(0.7) ? 1 : 2); team = k && replace(w, parent, k, 1); }
  else if (op === 'megaswap') {
    const k = slots.filter((i) => megaOf(w.f, parent[i])), pick = k.length ? rng.pick(k) : some(1)?.[0];
    if (pick !== undefined) {
      const rest = parent.filter((_, i) => i !== pick), nums = new Set(rest.map((s) => w.f.dex.species.get(s.species).num));
      const opts = [...w.lib.values()].flat().filter((x) => megaOf(w.f, x.set) && !nums.has(w.f.dex.species.get(x.set.species).num) && toID(x.set.species) !== toID(parent[pick].species) && freeItem(parent, pick, x.set.item));
      const x = rng.weighted(opts, (q) => Math.sqrt(q.weight) / Math.sqrt(1 + (w.visits.get(toID(q.set.species)) ?? 0) / 6));
      if (x) { team = cloneTeam(parent); team[pick] = { ...x.set, moves: [...x.set.moves], points: { ...x.set.points } }; }
    }
  } else if (op === 'core' || op === 'cross') {
    const n = Math.min(slots.length, 2 + rng.int(2));
    const from = op === 'cross' && w.partners.length ? rng.pick(w.partners) : rng.weighted(w.teams, (t) => t.quality)?.team;
    if (from && n) {
      const gone = rng.shuffle([...slots]).slice(0, n), rest = parent.filter((_, i) => !gone.includes(i));
      const nums = new Set(rest.map((s) => w.f.dex.species.get(s.species).num)), items = new Set(rest.map((s) => s.item));
      const add: Team = [];
      for (const s of rng.shuffle([...from])) { const num = w.f.dex.species.get(s.species).num; if (add.length < n && !nums.has(num) && !items.has(s.item)) { add.push({ ...s, moves: [...s.moves], points: { ...s.points } }); nums.add(num); items.add(s.item); } }
      if (add.length === n) { team = cloneTeam(parent); gone.forEach((g, i) => { team![g] = add[i]; }); why = tx`${add.map((s) => s.species).join(' + ')} adopted together`; }
    }
  } else team = tweak(w, parent, op);
  if (!team || check(w.original, team, w.c, w.format).length) return null;
  return { team, op, why: why || describe(parent, team) };
}

/** What changed, in words. */
export function describe(a: Team, b: Team): string {
  const out: string[] = [];
  const left = b.filter((s) => !a.some((o) => o.species === s.species)), gone = a.filter((s) => !b.some((o) => o.species === s.species));
  if (left.length) out.push(gone.length ? `${gone.map((s) => s.species).join(', ')} → ${left.map((s) => s.species).join(', ')}` : `+ ${left.map((s) => s.species).join(', ')}`);
  for (const s of b) {
    const o = a.find((x) => x.species === s.species);
    if (!o) continue;
    const d: string[] = [];
    const none = tx`None`;
    if (o.item !== s.item) d.push(`${o.item || none} → ${s.item || none}`);
    if (o.ability !== s.ability) d.push(`${o.ability || none} → ${s.ability}`);
    if (o.nature !== s.nature) d.push(`${o.nature || none} → ${s.nature}`);
    const mo = o.moves.filter((m) => !s.moves.includes(m)), mn = s.moves.filter((m) => !o.moves.includes(m));
    if (mn.length) d.push(mo.length ? `${mo.join(', ')} → ${mn.join(', ')}` : `+ ${mn.join(', ')}`);
    if (STATS.some((k) => o.points[k] !== s.points[k])) d.push(STATS.filter((k) => o.points[k] !== s.points[k]).map((k) => `${{ hp: tx`HP`, atk: tx`Atk`, def: tx`Def`, spa: 'SpA', spd: tx`SpD`, spe: tx`Spe` }[k]} ${o.points[k]}→${s.points[k]}`).join(', '));
    if (d.length) out.push(`${s.species}: ${d.join('; ')}`);
  }
  return out.join(' · ') || tx`Unchanged`;
}
