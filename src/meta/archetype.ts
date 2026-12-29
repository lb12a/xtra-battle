// What a team is trying to do, read from its sets.
import { toID } from '../core/ps.ts';
import type { FormatData } from '../core/formats.ts';
import { megaOf, statOf } from '../core/formats.ts';
import type { Team } from '../core/types.ts';

export type Role = 'tailwind' | 'trickroom' | 'fakeout' | 'redirect' | 'intimidate' | 'protect' | 'priority' | 'spread' | 'pivot' | 'speeddrop' | 'setup' | 'weather' | 'terrain' | 'screens' | 'heal' | 'sleep' | 'taunt' | 'guard';
export const ROLE_LABEL: Record<Role, string> = {
  tailwind: 'Tailwind', trickroom: 'Trick Room', fakeout: 'Fake Out', redirect: 'Redirection', intimidate: 'Intimidate', protect: 'Protect', priority: 'Priority',
  spread: 'Spread damage', pivot: 'Pivoting', speeddrop: 'Speed drops', setup: 'Setup', weather: 'Weather', terrain: 'Terrain', screens: 'Screens', heal: 'Healing', sleep: 'Sleep', taunt: 'Taunt', guard: 'Team protection',
};
const WEATHER: Record<string, string> = { drizzle: 'Rain', drought: 'Sun', sandstream: 'Sandstorm', snowwarning: 'Snow', orichalcumpulse: 'Sun', sandspit: 'Sandstorm', megasol: 'Sun' };
const TERRAIN: Record<string, string> = { grassysurge: 'Grassy Terrain', psychicsurge: 'Psychic Terrain', electricsurge: 'Electric Terrain', mistysurge: 'Misty Terrain', hadronengine: 'Electric Terrain' };
const BY_MOVE: Record<string, Role> = {
  tailwind: 'tailwind', trickroom: 'trickroom', fakeout: 'fakeout', followme: 'redirect', ragepowder: 'redirect', icywind: 'speeddrop', electroweb: 'speeddrop', bulldoze: 'speeddrop', scaryface: 'speeddrop', thunderwave: 'speeddrop', nuzzle: 'speeddrop',
  uturn: 'pivot', voltswitch: 'pivot', flipturn: 'pivot', partingshot: 'pivot', teleport: 'pivot', chillyreception: 'pivot', reflect: 'screens', lightscreen: 'screens', auroraveil: 'screens',
  spore: 'sleep', sleeppowder: 'sleep', hypnosis: 'sleep', yawn: 'sleep', sing: 'sleep', darkvoid: 'sleep', taunt: 'taunt', encore: 'taunt', wideguard: 'guard', quickguard: 'guard',
  raindance: 'weather', sunnyday: 'weather', snowscape: 'weather', sandstorm: 'weather', lifedew: 'heal', healpulse: 'heal', pollenpuff: 'heal', recover: 'heal', roost: 'heal',
};

export function setRoles(f: FormatData, s: Team[number]): Set<Role> {
  const out = new Set<Role>();
  const ab = toID(s.ability);
  const mega = megaOf(f, s);
  const mab = mega ? toID(f.dex.species.get(mega).abilities[0]) : '';
  for (const a of [ab, mab]) {
    if (a === 'intimidate') out.add('intimidate');
    if (WEATHER[a]) out.add('weather');
    if (TERRAIN[a]) out.add('terrain');
  }
  for (const n of s.moves) {
    const m = f.dex.moves.get(n);
    const r = BY_MOVE[m.id];
    if (r) out.add(r);
    if (m.stallingMove) out.add('protect');
    if (m.category !== 'Status' && m.priority > 0 && m.id !== 'fakeout') out.add('priority');
    if (m.category !== 'Status' && (m.target === 'allAdjacentFoes' || m.target === 'allAdjacent')) out.add('spread');
    if (m.category === 'Status' && m.boosts && m.target === 'self' && Object.values(m.boosts).some((x: any) => x >= 1) && !m.stallingMove) out.add('setup');
  }
  return out;
}

export function archetype(f: FormatData, team: Team): string {
  let tr = 0, tw = 0, setup = 0, slow = 0, perish = 0;
  const tags: string[] = [];
  for (const s of team) {
    const ab = toID(s.ability), mega = megaOf(f, s), mab = mega ? toID(f.dex.species.get(mega).abilities[0]) : '';
    const w = WEATHER[ab] ?? WEATHER[mab], t = TERRAIN[ab] ?? TERRAIN[mab];
    if (w && !tags.includes(w)) tags.push(w);
    if (t && t !== 'Grassy Terrain' && !tags.includes(t)) tags.push(t);
    const ids = s.moves.map(toID);
    if (ids.includes('trickroom')) tr++;
    if (ids.includes('tailwind')) tw++;
    if (ids.includes('perishsong')) perish++;
    if (setRoles(f, s).has('setup')) setup++;
    if (statOf(f, s, 'spe') < 90) slow++;
  }
  const ids = new Set(team.map((s) => toID(s.species)));
  if ([...ids].some((x) => x === 'dondozo') && [...ids].some((x) => x.startsWith('tatsugiri'))) tags.unshift('Dondozo');
  if (perish) tags.push('Perish Song');
  if (tr && slow >= 3) tags.push('Trick Room'); else if (tw) tags.push('Tailwind');
  if (!tags.length) tags.push(setup >= 3 ? 'Setup' : tr ? 'Trick Room' : 'Balance');
  return tags.slice(0, 2).join(' + ');
}
