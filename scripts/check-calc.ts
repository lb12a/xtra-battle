// Compares the damage calculator with Showdown itself: the same sets, the
// same move, every damage value both simulators can roll.
// Usage: node scripts/check-calc.ts [pairs] [format] [seed]
import { createRequire } from 'node:module';
import path from 'node:path';
import { Store } from '../src/core/db.ts';
import { loadFormat, megaOf, toPS } from '../src/core/formats.ts';
import { SHOWDOWN } from '../src/core/paths.ts';
import { Rng } from '../src/core/rng.ts';
import { pack } from '../src/core/team.ts';
import type { PSet } from '../src/core/types.ts';
import { Engine } from '../src/engine/client.ts';
import { loadPool } from '../src/meta/pool.ts';

const { Battle } = createRequire(import.meta.url)(path.join(SHOWDOWN, 'dist/sim/battle.js'));
const { Dex } = createRequire(import.meta.url)(path.join(SHOWDOWN, 'dist/sim/dex.js'));
const N = Number(process.argv[2] ?? 400), format = process.argv[3] ?? 'gen9championsvgc2026regmd', HP = 40000;
const f = loadFormat(format), db = new Store(), e = new Engine(), rng = new Rng(Number(process.argv[4] ?? 4));
await e.configure({ op: 'config', threads: 8, duty: 1 });
const sets = loadPool(db, format).flatMap((o) => o.team);

// Doubles needs a second Pokémon on each side; this one changes nothing.
const filler = { name: 'Magikarp', species: 'Magikarp', item: '', ability: 'Rattled', moves: ['splash'], nature: 'Serious', gender: '', level: 50, evs: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 } };

function reference(a: PSet, d: PSet, move: string, samples: number): { normal: Set<number>; crit: Set<number> } {
  const normal = new Set<number>(), crit = new Set<number>();
  const b = new Battle({ format: Dex.formats.get(format), seed: [1, 2, 3, 4], p1: { name: 'A', team: [toPS(a), filler] }, p2: { name: 'B', team: [toPS(d), filler] } });
  if (b.requestState === 'teampreview') b.makeChoices('team 12', 'team 12');
  const [x, y] = [b.p1.active[0], b.p2.active[0]];
  for (const [p, s] of [[x, a], [y, d]] as [any, PSet][]) { const m = megaOf(f, s); if (m) { p.formeChange(m, null, true); p.canMegaEvo = null; p.setAbility(p.species.abilities[0]); } p.maxhp = p.hp = HP; }
  // The lab leaves the field to its options; so does this side.
  b.field.clearWeather(); b.field.clearTerrain();
  for (const p of [x, y]) { if (!p.item) p.setItem(p.set.item); p.boosts = { atk: 0, def: 0, spa: 0, spd: 0, spe: 0, accuracy: 0, evasion: 0 }; }
  const json = JSON.stringify(b.toJSON());
  for (let k = 0; k < samples; k++) {
    const w = Battle.fromJSON(json);
    w.resetRNG([k + 1, 7 * k + 3, 11, 13]);
    const [p, q] = [w.p1.active[0], w.p2.active[0]], m = w.dex.getActiveMove(move);
    q.addVolatile('flinch');
    w.queue.clear(); w.log.length = 0;
    // Sucker Punch and the like look at what the target is about to do.
    w.queue.addChoice({ choice: 'move', pokemon: q, moveid: move === 'Upper Hand' ? 'quickattack' : 'dreameater', targetLoc: 1 });
    w.actions.runMove(m, p, w.gameType === 'doubles' ? 1 : 0);
    const lost = w.log.filter((l: string) => l.startsWith('|-damage|p2a') && !l.includes('[from]')).length ? HP - q.hp : 0;
    if (lost) (w.log.some((l: string) => l.startsWith('|-crit|p2a')) ? crit : normal).add(lost);
  }
  return { normal, crit };
}

let same = 0, skipped = 0, zero = 0;
const bad: string[] = [];
for (let k = 0; k < N; k++) {
  const a = rng.pick(sets), d = rng.pick(sets), moves = a.moves.filter((m) => f.dex.moves.get(m).category !== 'Status');
  // Beat Up counts the whole party, which differs between the two setups.
  if (!moves.length || moves.includes('Beat Up')) { skipped++; continue; }
  const move = rng.pick(moves), mv = f.dex.moves.get(move);
  const r = await e.send({ op: 'calc', format, attacker: pack([a]), defender: pack([d]), move, samples: 500, opts: { weather: 'none', terrain: 'none', spread: String(mv.target).startsWith('allAdjacent') } });
  let ref: ReturnType<typeof reference>;
  try { ref = reference(a, d, move, 160); } catch (err) { skipped++; bad.push(`(übersprungen) ${a.species} ${move}: ${(err as Error).message}`); continue; }
  const mine = new Map<number, number>(r.rolls), name = `${a.species} (${a.item}, ${a.ability}) ${move} -> ${d.species} (${d.item}, ${d.ability})`;
  // Multi-hit moves have too many sums to see all of them; compare ranges.
  const lo = Math.min(...mine.keys()), hi = Math.max(...mine.keys()), out = [...ref.normal].filter((v) => (mv.multihit ? v < lo * 0.9 || v > hi * 1.1 : !mine.has(v)));
  if (!mine.size && !ref.normal.size) { zero++; same++; } else if (!!mine.size !== !!ref.normal.size || out.length) bad.push(`${name}: eigen ${[...mine.keys()].join(',')} | Showdown ${[...ref.normal].sort((p, q) => p - q).join(',')}`); else same++;
}
console.log(`${same} von ${N - skipped} gleich (${zero} davon ohne Schaden auf beiden Seiten), ${skipped} übersprungen`);
for (const b of bad.slice(0, 40)) console.log(' ', b.slice(0, 300));
e.close(); db.close();
