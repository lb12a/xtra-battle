// Reads a Showdown battle log into a summary: teams, leads, knock-outs, turns.
import { tx } from '../core/i18n.ts';
import { loadFormat } from '../core/formats.ts';
import { toID } from '../core/ps.ts';
import { importTeam } from '../core/team.ts';
import type { PSet, Team } from '../core/types.ts';

export interface ReplaySide { name: string; team: string[]; sheet: Team | null; seen: Partial<PSet>[]; leads: string[]; brought: string[]; kos: number }
export interface ReplaySummary { format: string; turns: number; winner: 0 | 1 | null; sides: [ReplaySide, ReplaySide]; kos: { turn: number; side: 0 | 1; victim: string; by: string | null; move: string | null }[]; turnsText: { turn: number; lines: string[] }[] }

export function parseReplay(log: string, fallback: string): ReplaySummary {
  const lines = log.split('\n');
  if (!lines.some((l) => l.startsWith('|turn|'))) throw new Error(tx`This is not a complete battle log.`);
  const tier = lines.find((l) => l.startsWith('|tier|'))?.slice(6) ?? '';
  let format = fallback;
  try { const id = toID(tier.replace(/\(Bo3\)/i, '')); if (id) { loadFormat(id); format = id; } } catch { /* unknown tier: keep the chosen format */ }
  const f = loadFormat(format);
  const side = (): ReplaySide => ({ name: '', team: [], sheet: null, seen: [], leads: [], brought: [], kos: 0 });
  const s: [ReplaySide, ReplaySide] = [side(), side()];
  const nick: Record<string, string> = {};
  const base = (n: string) => { const x = f.dex.species.get(n.split(',')[0].replace(/-\*$/, '')); return x.exists ? (x.battleOnly || x.isMega ? x.baseSpecies : x.name) as string : n; };
  const who = (p: string): [0 | 1, string] => { const i = p.startsWith('p1') ? 0 : 1; return [i, nick[p.slice(0, 2) + p.slice(p.indexOf(':'))] ?? p.slice(p.indexOf(':') + 2)]; };
  let turn = 0, winner: 0 | 1 | null = null, last: { side: 0 | 1; name: string; move: string } | null = null;
  const kos: ReplaySummary['kos'] = [], text: ReplaySummary['turnsText'] = [{ turn: 0, lines: [] }];
  const note = (t: string) => text[text.length - 1].lines.push(t);
  const know = (i: 0 | 1, name: string) => { let x = s[i].seen.find((q) => q.species === name); if (!x) s[i].seen.push((x = { species: name, moves: [] })); return x; };
  for (const l of lines) {
    const p = l.split('|');
    switch (p[1]) {
      case 'player': if (p[3]) s[p[2] === 'p1' ? 0 : 1].name ||= p[3]; break;
      case 'poke': s[p[2] === 'p1' ? 0 : 1].team.push(base(p[3])); break;
      case 'showteam': try { s[p[2] === 'p1' ? 0 : 1].sheet = importTeam(p.slice(3).join('|'), format).team; } catch { /* unreadable sheet */ } break;
      case 'turn': turn = Number(p[2]); text.push({ turn, lines: [] }); break;
      case 'switch': case 'drag': {
        const i = p[2].startsWith('p1') ? 0 : 1, n = base(p[3]);
        nick[p[2].slice(0, 2) + p[2].slice(p[2].indexOf(':'))] = n;
        if (!s[i].brought.includes(n)) s[i].brought.push(n);
        if (turn === 0) s[i].leads.push(n);
        know(i, n); note(tx`${n} enters the field`);
        break;
      }
      case 'move': { const [i, n] = who(p[2]); last = { side: i, name: n, move: p[3] }; const k = know(i, n); if (!l.includes('[from]') && !k.moves!.includes(p[3]) && k.moves!.length < 4 && p[3] !== 'Struggle') k.moves!.push(p[3]); note(tx`${n} uses ${p[3]}${p[4] && p[4] !== p[2] && p[4].includes(':') ? tx` against ${who(p[4])[1]}` : ''}`); break; }
      case '-mega': { const [i, n] = who(p[2]); if (p[4]) know(i, n).item = p[4]; note(tx`${n} Mega Evolves`); break; }
      case '-item': case '-enditem': { const [i, n] = who(p[2]); if (!/Trick|Switcheroo|Thief|Covet/.test(l)) know(i, n).item ??= p[3]; break; }
      case '-ability': { const [i, n] = who(p[2]); know(i, n).ability ??= p[3]; break; }
      case 'faint': { const [i, n] = who(p[2]); const by = last && last.side !== i ? last : null; kos.push({ turn, side: i, victim: n, by: by?.name ?? null, move: by?.move ?? null }); s[i === 0 ? 1 : 0].kos++; note(tx`${n} faints`); break; }
      case 'win': winner = s[0].name === p[2] ? 0 : s[1].name === p[2] ? 1 : null; break;
    }
  }
  return { format, turns: turn, winner, sides: s, kos, turnsText: text.filter((t) => t.lines.length) };
}
