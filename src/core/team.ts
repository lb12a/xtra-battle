// Team text, JSON and the packed form the engines read.
import { tx } from './i18n.ts';
import crypto from 'node:crypto';
import { loadFormat, emptySpread, toPS, type FormatData } from './formats.ts';
import { Teams, toID } from './ps.ts';
import { STATS, type PSet, type Spread, type Team } from './types.ts';

function canonical(f: FormatData, raw: any): PSet {
  const sp = f.dex.species.get(raw.species || raw.name);
  // A Mega written as the species is its base forme holding the stone.
  const isMega = sp.isMega || sp.battleOnly;
  const base = isMega ? f.dex.species.get(typeof sp.battleOnly === 'string' ? sp.battleOnly : sp.baseSpecies) : sp;
  const nature = f.dex.natures.get(raw.nature);
  const points: Spread = emptySpread();
  for (const k of STATS) points[k] = Math.max(0, Math.floor(Number(raw.evs?.[k] ?? raw.points?.[k] ?? 0)));
  const ability = f.dex.abilities.get(raw.ability);
  return {
    species: base.exists ? base.name : String(raw.species ?? raw.name ?? ''),
    item: f.dex.items.get(raw.item).exists ? f.dex.items.get(raw.item).name : isMega && sp.requiredItem ? sp.requiredItem : raw.item ?? '',
    ability: isMega && !Object.values(base.abilities).includes(ability.name) ? (base.abilities[0] as string) : ability.exists ? ability.name : raw.ability ?? '',
    moves: (raw.moves ?? []).map((m: string) => { const x = f.dex.moves.get(m); return x.exists ? x.name : m; }).filter(Boolean).slice(0, 4),
    nature: nature.exists ? nature.name : '',
    points, level: f.profile.level,
    ...(raw.name && toID(raw.name) !== toID(base.name) && toID(raw.name) !== toID(base.baseSpecies) && toID(raw.name) !== toID(sp.name) ? { name: String(raw.name).slice(0, 18) } : {}),
    ...(raw.gender ? { gender: raw.gender } : {}),
    ...(raw.teraType && f.profile.tera ? { tera: raw.teraType } : {}),
    ...(f.profile.statSystem === 'evs' && raw.ivs ? { ivs: { ...raw.ivs } } : {}),
  };
}

/** `problems`: what the format forbids about the text as it stands. A team
 *  with open parts has some; `problemsIn` looks at the entries only. */
export interface ImportResult { team: Team; problems: string[] }

export function importTeam(text: string, formatId: string): ImportResult {
  const f = loadFormat(formatId);
  const t = text.trim();
  let raws: any[];
  if (t.startsWith('[') || t.startsWith('{')) {
    let j: any;
    try { j = JSON.parse(t); } catch { throw new Error(tx`This JSON can't be read.`); }
    raws = Array.isArray(j) ? j : j.team ?? j.pokemon ?? [];
  } else if (t.includes('|') && !t.includes('\n- ') && !/^\s*-/m.test(t)) {
    raws = Teams.unpack(t) ?? [];
  } else {
    raws = Teams.import(t.replace(/^(\s*)(SPs|Stat Points|SP):/gim, '$1EVs:')) ?? [];
  }
  if (!Array.isArray(raws) || !raws.length) throw new Error(tx`No team found in this text.`);
  if (raws.length > 24) throw new Error(tx`That is too many Pokémon for one team.`);
  const team = raws.map((r) => canonical(f, r));
  return { team, problems: f.validate(team) };
}

export function exportTeam(team: Team, formatId: string): string {
  const f = loadFormat(formatId);
  const short: Record<string, string> = { hp: 'HP', atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe' };
  return team.map((s) => {
    const head = `${s.name ? `${s.name} (${s.species})` : s.species}${s.gender && s.gender !== 'N' ? ` (${s.gender})` : ''}${s.item ? ` @ ${s.item}` : ''}`;
    const ev = STATS.filter((k) => s.points[k]).map((k) => `${s.points[k]} ${short[k]}`).join(' / ');
    return [head, ...(s.ability ? [`Ability: ${s.ability}`] : []), `Level: ${f.profile.level}`, ...(s.tera ? [`Tera Type: ${s.tera}`] : []), ...(ev ? [`EVs: ${ev}`] : []), ...(s.nature ? [`${s.nature} Nature`] : []), ...s.moves.map((m) => `- ${m}`)].join('\n');
  }).join('\n\n') + '\n';
}

const packs = new WeakMap<Team, string>();
export function pack(team: Team): string {
  let p = packs.get(team);
  if (!p) {
    p = Teams.pack(team.map((s) => ({ ...toPS(s), name: '', level: s.level, gender: s.gender ?? '' }))) as string;
    packs.set(team, p);
  }
  return p;
}

const setKey = (s: PSet): string => [toID(s.species), toID(s.item), toID(s.ability), s.moves.map(toID).sort().join('.'), toID(s.nature), STATS.map((k) => s.points[k]).join('.'), toID(s.tera)].join('|');

/** Order of Pokémon and moves doesn't change a team's identity. */
export function teamHash(team: Team): string {
  return crypto.createHash('sha256').update(team.map(setKey).sort().join('\n')).digest('hex').slice(0, 20);
}
export const speciesKey = (team: Team): string => team.map((s) => toID(s.species)).sort().join('+');
export const cloneTeam = (t: Team): Team => t.map((s) => ({ ...s, moves: [...s.moves], points: { ...s.points } }));

/** Accepts only pokepast.es links; everything else is refused. */
export async function fetchPokepaste(url: string): Promise<string> {
  const m = /^https?:\/\/pokepast\.es\/([0-9a-f]{8,32})\/?(?:raw|json)?$/i.exec(url.trim());
  if (!m) throw new Error(tx`That is not a pokepast.es link.`);
  const r = await fetch(`https://pokepast.es/${m[1]}/raw`, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!r.ok) throw new Error(tx`Pokepaste answered with status ${r.status}.`);
  return (await r.text()).slice(0, 20000);
}
