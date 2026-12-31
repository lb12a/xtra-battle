// The user's own tactics: leads, sequences and reactions for a team. They are
// stored as plain rules; the engine carries them out (engine/src/tactic.rs).
import { tx } from './i18n.ts';
import { emptySpread, type FormatData } from './formats.ts';
import { normalise } from './locks.ts';
import { toID } from './ps.ts';
import type { Constraints, PSet, Team } from './types.ts';

/** A Pokémon: a species, "*" for any, or "type:", "move:", "ability:", "item:". */
export type Who = string;
export interface Cond {
  k: 'turn' | 'mon' | 'weather' | 'terrain' | 'trickroom' | 'tailwind' | 'screen' | 'left' | 'used' | 'first' | 'mega' | 'done' | 'chance';
  not?: boolean; side?: 'own' | 'foe'; mon?: Who; foe?: Who; at?: 'field' | 'bench' | 'fainted' | 'team';
  min?: number; max?: number; hpMin?: number; hpMax?: number; status?: string; stat?: string; boostMin?: number; boostMax?: number; fresh?: boolean; count?: number;
  v?: string | number; move?: string; step?: number; turns?: number;
}
export interface Act { mon: Who; do: 'move' | 'switch' | 'send' | 'stay' | 'avoid'; move?: string; target?: 'auto' | 'ally' | 'left' | 'right' | 'weakest' | 'healthiest' | 'foe'; to?: Who; mega?: boolean }
export interface Step { when: Cond[]; any?: boolean; do: Act[]; once?: boolean }
export interface Tactic {
  id: string; name: string; on: boolean;
  /** Percent of the games it fits in which it is in force. */
  chance: number;
  /** Win probability in points the AI may give up for it; null = always. */
  margin: number | null;
  /** The lab must keep what the tactic needs. */
  keep: boolean;
  foeAll: Who[]; foeAny: Who[]; foeNone: Who[];
  lead: Who[]; back: Who[]; steps: Step[];
}

export const MAX_TACTICS = 32, MAX_STEPS = 24;
const KINDS = ['turn', 'mon', 'weather', 'terrain', 'trickroom', 'tailwind', 'screen', 'left', 'used', 'first', 'mega', 'done', 'chance'], ACTS = ['move', 'switch', 'send', 'stay', 'avoid'];
const text = (x: unknown, n = 60): string => (typeof x === 'string' ? x.trim().slice(0, n) : '');
const list = (x: unknown): string[] => (Array.isArray(x) ? x.map((v) => text(v)).filter(Boolean).slice(0, 12) : []);
const within = (x: unknown, lo: number, hi: number, or: number): number => { const n = Number(x); return x === null || x === undefined || x === '' || !Number.isFinite(n) ? or : Math.min(hi, Math.max(lo, Math.round(n))); };

function cond(c: any): Cond | null {
  if (!KINDS.includes(c?.k)) return null;
  const out: Cond = { k: c.k };
  if (c.not === true) out.not = true;
  if (['mon', 'tailwind', 'screen', 'left', 'used', 'mega'].includes(c.k)) out.side = c.side === 'foe' ? 'foe' : 'own';
  if (['mon', 'used', 'first'].includes(c.k)) out.mon = text(c.mon) || '*';
  switch (c.k) {
    case 'turn': out.min = within(c.min, 1, 120, 1); out.max = Math.max(out.min, within(c.max, 1, 999, 999)); break;
    case 'mon':
      out.at = ['bench', 'fainted', 'team'].includes(c.at) ? c.at : 'field';
      if (c.hpMin !== undefined) out.hpMin = within(c.hpMin, 0, 100, 0);
      if (c.hpMax !== undefined) out.hpMax = within(c.hpMax, 0, 100, 100);
      if (text(c.status)) out.status = text(c.status);
      if (text(c.stat)) { out.stat = text(c.stat); out.boostMin = within(c.boostMin, -6, 6, -6); out.boostMax = within(c.boostMax, -6, 6, 6); }
      if (typeof c.fresh === 'boolean') out.fresh = c.fresh;
      if (within(c.count, 1, 6, 1) > 1) out.count = within(c.count, 1, 6, 1);
      break;
    case 'weather': case 'terrain': out.v = text(c.v) || 'any'; break;
    case 'left': out.min = within(c.min, 0, 6, 0); out.max = within(c.max, 0, 6, 6); break;
    case 'used': out.move = text(c.move); break;
    case 'first': out.foe = text(c.foe) || '*'; break;
    case 'done': out.step = within(c.step, 1, MAX_STEPS, 1); out.turns = within(c.turns, 0, 99, 0); break;
    case 'chance': out.v = within(c.v, 1, 100, 50); break;
  }
  return out;
}

function action(a: any): Act | null {
  if (!ACTS.includes(a?.do)) return null;
  const out: Act = { mon: text(a.mon) || '*', do: a.do };
  if (a.do === 'move' || a.do === 'avoid') out.move = text(a.move) || '*';
  if (a.do === 'move') {
    out.target = ['ally', 'left', 'right', 'weakest', 'healthiest', 'foe'].includes(a.target) ? a.target : 'auto';
    if (typeof a.mega === 'boolean') out.mega = a.mega;
  }
  if (a.do === 'switch' || a.do === 'send' || out.target === 'foe') out.to = text(a.to) || '*';
  return out;
}

/** Rebuilds tactics from anything: unknown parts are dropped, never guessed. */
export function readTactics(x: unknown): Tactic[] {
  return (Array.isArray(x) ? x : []).slice(0, MAX_TACTICS).map((t: any, i) => ({
    id: text(t?.id, 40) || `t${i + 1}`, name: text(t?.name, 80) || tx`Tactic ${i + 1}`, on: t?.on !== false,
    chance: within(t?.chance, 1, 100, 25), margin: t?.margin === null || t?.margin === undefined ? null : within(t.margin, 0, 100, 5), keep: t?.keep !== false,
    foeAll: list(t?.foeAll), foeAny: list(t?.foeAny), foeNone: list(t?.foeNone), lead: list(t?.lead), back: list(t?.back),
    steps: (Array.isArray(t?.steps) ? t.steps : []).slice(0, MAX_STEPS).map((s: any) => ({ when: (Array.isArray(s?.when) ? s.when : []).map(cond).filter(Boolean).slice(0, 12), any: s?.any === true, do: (Array.isArray(s?.do) ? s.do : []).map(action).filter(Boolean).slice(0, 2), once: s?.once !== false })),
  }));
}

/** What the engine reads. */
export const forEngine = (ts: Tactic[]): object[] => ts.map(({ chance, margin, foeAll, foeAny, foeNone, lead, back, steps }) => ({ chance, margin, foeAll, foeAny, foeNone, lead, back, steps }));

const named = (w?: Who): boolean => !!w && w !== '*' && !/^(type|move|ability|item):/.test(w);
const isMove = (m?: string): m is string => !!m && !['*', 'attack', 'status', 'protect'].includes(m);

/** The own Pokémon and moves a tactic cannot do without. */
export function needs(t: Tactic): { species: string; moves: string[] }[] {
  const out = new Map<string, { species: string; moves: string[] }>();
  const add = (w?: Who, m?: string) => { if (!named(w)) return; const k = toID(w), x = out.get(k) ?? { species: w!, moves: [] }; if (isMove(m) && !x.moves.some((q) => toID(q) === toID(m))) x.moves.push(m); out.set(k, x); };
  for (const w of [...t.lead, ...t.back]) add(w);
  for (const s of t.steps) for (const a of s.do) { if (a.do !== 'send') add(a.mon, a.do === 'move' ? a.move : undefined); if (a.do === 'switch' || a.do === 'send') add(a.to); }
  return [...out.values()];
}

/** The locks a run obeys: the user's own and what their tactics need. */
export function withTactics(c: Constraints, team: Team, ts: Tactic[]): Constraints {
  const locks = c.locks.map((l) => ({ ...l, moves: [...l.moves] }));
  for (const t of ts) if (t.on && t.keep) for (const n of needs(t)) {
    const i = team.findIndex((s) => toID(s.species) === toID(n.species));
    if (i < 0) continue;
    locks[i].species = true;
    for (const m of n.moves) { const has = team[i].moves.find((x) => toID(x) === toID(m)); if (has && !locks[i].moves.includes(has)) locks[i].moves.push(has); }
  }
  return normalise({ ...c, locks }, team);
}

/** An unfinished team also gets what its tactics ask for, where there is room. */
export function addNeeds(f: FormatData, team: Team, ts: Tactic[]): Team {
  const out = team.map((s) => ({ ...s, moves: [...s.moves] }));
  for (const t of ts) if (t.on && t.keep) for (const n of needs(t)) {
    let s = out.find((x) => toID(x.species) === toID(n.species));
    if (!s && out.length < f.profile.teamSize && f.species.has(toID(n.species))) out.push((s = emptySet(f, f.species.get(toID(n.species))!.name)));
    if (s) for (const m of n.moves) if (s.moves.length < 4 && !s.moves.some((x) => toID(x) === toID(m)) && f.species.get(toID(s.species))?.moves.some((x) => toID(x) === toID(m))) s.moves.push(f.dex.moves.get(m).name);
  }
  return out;
}
export const emptySet = (f: FormatData, species: string): PSet => ({ species, item: '', ability: '', moves: [], nature: '', points: emptySpread(), level: f.profile.level });

/** Gaps of every tactic. Open spots count as filled with what is needed. */
export const gapsOfAll = (f: FormatData, team: Team, ts: Tactic[]): string[][] => { const full = addNeeds(f, team, ts); return ts.map((t) => gapsOf(f, full, t)); };

/** What keeps a tactic from ever being played with this team, in words. */
/** Showdown's names for targets that can be the user's partner. */
const AT_PARTNER = new Set(['normal', 'any', 'adjacentAlly', 'adjacentAllyOrSelf', 'allAdjacent', 'allies', 'allyTeam']);

export function gapsOf(f: FormatData, team: Team, t: Tactic): string[] {
  const out: string[] = [];
  for (const n of needs(t)) {
    const s = team.find((x) => toID(x.species) === toID(n.species));
    if (!s) { out.push(tx`${n.species} is not on the team.`); continue; }
    for (const m of n.moves) if (!s.moves.some((x) => toID(x) === toID(m))) out.push(tx`${s.species} doesn't have ${m}.`);
  }
  const self = new Set<string>();
  for (const s of t.steps) for (const a of s.do) if (a.do === 'move' && a.target === 'ally') { const m = f.dex.moves.get(a.move ?? ''); if (m.exists && !AT_PARTNER.has(m.target)) self.add(m.name); }
  for (const m of self) out.push(tx`${m} can't hit your own partner.`);
  if (t.lead.length > f.profile.activePerSide) out.push(tx`Only ${f.profile.activePerSide} Pokémon can lead.`);
  if (t.back.length > f.profile.pick - f.profile.activePerSide) out.push(tx`Only ${f.profile.pick - f.profile.activePerSide} Pokémon fit in the back.`);
  if (!t.lead.length && !t.back.length && !t.steps.some((s) => s.do.length)) out.push(tx`Nothing is set yet: choose a lead or add a step.`);
  t.steps.forEach((s, i) => { if (!s.do.length) out.push(tx`Step ${i + 1} has no action.`); if (s.do.some((a) => a.do === 'send') && s.do.some((a) => a.do !== 'send')) out.push(tx`Step ${i + 1} mixes a replacement with normal actions. Use two steps.`); });
  return out;
}
