// Format registry. Every rule comes from the pinned Showdown build, nothing is
// assumed for a format that isn't loaded.
import { tx } from './i18n.ts';
import { Dex, TeamValidator, toID } from './ps.ts';
import { STATS, type PSet, type Spread, type StatId, type Team } from './types.ts';

export interface FormatProfile {
  id: string;
  name: string;
  mod: string;
  regulation: string | null;
  gameType: 'singles' | 'doubles';
  activePerSide: number;
  teamSize: number;
  pick: number;
  level: number;
  statSystem: 'points' | 'evs';
  totalPoints: number;
  maxPerStat: number;
  openTeamSheets: 'forced' | 'optional' | 'no';
  bestOf: number;
  mega: boolean;
  tera: boolean;
  ruleset: string[];
  banlist: string[];
  clauses: string[];
}

export interface SpeciesInfo {
  name: string;
  id: string;
  num: number;
  types: string[];
  base: Spread;
  abilities: string[];
  requiredItem?: string;
  moves: string[];
  weight: number;
}

export interface FormatData {
  profile: FormatProfile;
  dex: any;
  species: Map<string, SpeciesInfo>;
  items: string[];
  itemSet: Set<string>;
  megaStones: Map<string, { user: string; mega: string }[]>;
  natures: { name: string; plus?: StatId; minus?: StatId }[];
  validate(team: Team): string[];
}

const cache = new Map<string, FormatData>();

export function profileOf(id: string): FormatProfile | null {
  const f = Dex.formats.get(id);
  if (!f.exists) return null;
  const rt = Dex.formats.getRuleTable(f);
  const champions = f.mod.startsWith('champions');
  const doubles = f.gameType === 'doubles';
  const reg = /Reg(?:ulation)? ?([A-Z](?:-[A-Z])?)/.exec(f.name)?.[1] ?? null;
  return {
    id: f.id, name: f.name, mod: f.mod, regulation: reg,
    gameType: doubles ? 'doubles' : 'singles', activePerSide: doubles ? 2 : 1,
    teamSize: rt.maxTeamSize, pick: rt.pickedTeamSize || rt.maxTeamSize,
    level: rt.adjustLevel || rt.adjustLevelDown || rt.defaultLevel || 100,
    statSystem: champions ? 'points' : 'evs',
    totalPoints: rt.evLimit ?? (champions ? 66 : 510), maxPerStat: champions ? 32 : 252,
    openTeamSheets: rt.has('forceopenteamsheets') ? 'forced' : rt.has('openteamsheets') ? 'optional' : 'no',
    bestOf: Number(rt.valueRules?.get('bestof') ?? 1), mega: champions, tera: f.mod === 'gen9' && !rt.has('terastalclause'),
    ruleset: [...f.ruleset], banlist: [...f.banlist],
    clauses: ['speciesclause', 'itemclause', 'nicknameclause'].filter((c) => rt.has(c)),
  };
}

/** Every format this build knows that the app can treat as a team format. */
export function listFormats(): FormatProfile[] {
  return Dex.formats.all()
    .filter((f: any) => f.effectType === 'Format' && !f.team && ['singles', 'doubles'].includes(f.gameType) && /^gen9champions|^gen9vgc|^gen9battlestadium|^gen9ou$/.test(f.id))
    .filter((f: any) => !/custom|draft|random/.test(f.id))
    .map((f: any) => profileOf(f.id)).filter(Boolean) as FormatProfile[];
}

export function emptySpread(): Spread {
  return { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
}

export function toPS(set: PSet, p?: FormatProfile): any {
  return {
    name: set.name ?? '', species: set.species, item: set.item, ability: set.ability, moves: [...set.moves], nature: set.nature || 'Serious',
    evs: { ...set.points }, ivs: set.ivs ?? { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 }, level: p?.level ?? set.level,
    gender: set.gender ?? '', teraType: set.tera,
  };
}

export function loadFormat(id: string): FormatData {
  const key = toID(id);
  const hit = cache.get(key);
  if (hit) return hit;
  const profile = profileOf(key);
  if (!profile) throw new Error(`Format ${id} is not in the pinned Showdown build`);
  const f = Dex.formats.get(key);
  const dex = Dex.forFormat(f);
  const rt = Dex.formats.getRuleTable(f);
  const validator = new TeamValidator(f);
  const species = new Map<string, SpeciesInfo>();
  for (const s of dex.species.all()) {
    if (s.isNonstandard || s.battleOnly || s.isMega || s.isCosmeticForme) continue;
    if (rt.isBannedSpecies(s)) continue;
    const learn = new Set<string>();
    // Champions keeps a complete learnset per forme; older gens inherit.
    for (const l of dex.species.getFullLearnset(s.id)) {
      for (const m in l.learnset) {
        if (l.learnset[m].some((src: string) => src.startsWith('9'))) learn.add(m);
      }
    }
    const moves = [...learn].map((m) => dex.moves.get(m)).filter((m) => m.exists && !m.isNonstandard && !rt.isBanned(`move:${m.id}`)).map((m) => m.name);
    if (!moves.length) continue;
    species.set(s.id, {
      name: s.name, id: s.id, num: s.num, types: [...s.types], base: { ...s.baseStats },
      abilities: [...new Set(Object.values(s.abilities) as string[])].filter((a) => a && !dex.abilities.get(a).isNonstandard && !rt.isBanned(`ability:${toID(a)}`)),
      requiredItem: s.requiredItem ?? s.requiredItems?.[0], moves, weight: s.weightkg,
    });
  }
  const megaStones = new Map<string, { user: string; mega: string }[]>();
  const items: string[] = [];
  for (const i of dex.items.all()) {
    if (i.isNonstandard || rt.isBanned(`item:${i.id}`) || rt.isBanned(`itemtag:${i.id}`)) continue;
    items.push(i.name);
    if (i.megaStone) {
      const pairs = typeof i.megaStone === 'string' ? { [i.megaEvolves]: i.megaStone } : i.megaStone;
      megaStones.set(i.name, Object.entries(pairs).map(([user, mega]) => ({ user, mega: mega as string })));
    }
  }
  const natures = Dex.natures.all().map((n: any) => ({ name: n.name, plus: n.plus, minus: n.minus }));
  const data: FormatData = {
    profile, dex, species, items, itemSet: new Set(items.map(toID)), megaStones, natures,
    validate(team) {
      if (team.length !== profile.teamSize && rt.minTeamSize === profile.teamSize) return [tx`The team needs exactly ${profile.teamSize} Pokémon (it has ${team.length}).`];
      return validator.validateTeam(team.map((s) => toPS(s, profile))) ?? [];
    },
  };
  cache.set(key, data);
  return data;
}

/** Final stat of a set, by the format's own formula. */
export function statOf(f: FormatData, set: Pick<PSet, 'species' | 'nature' | 'points' | 'ivs'>, stat: StatId, speciesName = set.species): number {
  const sp = f.dex.species.get(speciesName);
  const base = (stat === 'hp' ? f.dex.species.get(set.species) : sp).baseStats[stat];
  const L = f.profile.level;
  const v = set.points[stat];
  const term = f.profile.statSystem === 'points' ? Math.max(2 * v - 1, 0) : Math.floor(v / 4);
  const core = Math.floor(((2 * base + (set.ivs?.[stat] ?? 31) + term) * L) / 100);
  if (stat === 'hp') return base === 1 ? 1 : core + L + 10;
  const n = f.natures.find((x) => x.name === set.nature);
  let x = core + 5;
  if (n?.plus === stat && n.minus !== stat) x = Math.floor((x * 110) / 100);
  else if (n?.minus === stat && n.plus !== stat) x = Math.floor((x * 90) / 100);
  return x;
}

export const pointsUsed = (s: Spread): number => STATS.reduce((t, k) => t + s[k], 0);

/** The Mega forme a set can take, if it holds the right stone. */
export function megaOf(f: FormatData, set: Pick<PSet, 'species' | 'item'>): string | null {
  const pairs = f.megaStones.get(set.item);
  if (!pairs) return null;
  const s = f.dex.species.get(set.species);
  return pairs.find((p) => p.user === s.name || p.user === s.baseSpecies)?.mega ?? null;
}
