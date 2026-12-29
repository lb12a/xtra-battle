import { MD, REAL_TEAMS, gholdengo } from './helpers.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { statOf, loadFormat } from '../src/core/formats.ts';
import { pack } from '../src/core/team.ts';
import { Engine } from '../src/engine/client.ts';
import { comparable, verifyEngine } from '../src/engine/verify.ts';
import { gameplan } from '../src/report/gameplan.ts';
import { survival } from '../src/report/statlab.ts';

const e = new Engine(), teams = REAL_TEAMS.map((t) => pack(t.team)), f = loadFormat(MD);
await e.configure({ op: 'config', threads: 6, duty: 1 });
await e.send({ op: 'model', name: 'hand' });
after(() => e.close());
const rate = async (a: string, b: string, games: number) => { const r = await e.eval({ format: MD, teams, agents: [a, b], matchups: teams.map((_, i) => ({ a: i, b: (i * 7 + 3) % teams.length, n: Math.ceil(games / teams.length), seed: i * 1000 })) }); const s = r.matchups.reduce((x, m) => ({ w: x.w + m.w, l: x.l + m.l, bad: x.bad + m.unfinished + m.errors }), { w: 0, l: 0, bad: 0 }); assert.equal(s.bad, 0, 'every game ends and every choice is legal'); return s.w / (s.w + s.l); };

test('the fast engine plays line for line what Showdown plays', async () => {
  const r = await verifyEngine(e, MD, teams, 80, ['random', 'greedy', 'heuristic', 'search-fast'], 99);
  assert.equal(r.failed.length, 0, JSON.stringify(r.failed[0])); assert.equal(r.battles, 80); assert.equal(r.identical, 80, JSON.stringify(r.diverged[0])); assert.ok(r.turns > 300);
});

test('the comparison would notice a different result', () => { const a = ['|start', '|move|p1a: X|Tackle|p2a: Y', '|-damage|p2a: Y|50/100']; assert.notDeepEqual(comparable(a), comparable([a[0], a[1], '|-damage|p2a: Y|49/100'])); });

test('the same seed gives the same games on any number of threads', async () => {
  const q = { format: MD, teams, agents: ['search-fast', 'search-fast'], matchups: [0, 1, 2, 3, 4, 5].map((i) => ({ a: i, b: i + 10, n: 6, seed: 5 + i })) };
  const strip = (r: any) => r.matchups.map((m: any) => [m.w, m.l, m.t, m.turns]);
  const one = strip(await e.eval(q));
  await e.configure({ op: 'config', threads: 1, duty: 1 });
  const two = strip(await e.eval(q));
  await e.configure({ op: 'config', threads: 6, duty: 1 });
  assert.deepEqual(one, two);
  assert.notDeepEqual(one, strip(await e.eval({ ...q, matchups: q.matchups.map((m) => ({ ...m, seed: m.seed + 1000 })) })));
});

test('each level of the AI beats the simpler one', async () => {
  const [g, h, s] = await Promise.all([rate('greedy', 'random', 420), rate('heuristic', 'random', 420), rate('search-fast', 'greedy', 420)]);
  assert.ok(g > 0.9, `greedy ${g}`); assert.ok(h > 0.9, `heuristic ${h}`); assert.ok(s > 0.65, `search ${s}`);
});

test('no seat has an advantage, also not at team preview', async () => {
  const r = await e.eval({ format: MD, teams, agents: ['search-fast', 'search-fast'], matchups: teams.map((_, i) => ({ a: i, b: i, n: 24, seed: i * 1000 })) });
  const p = r.matchups.map((m) => (m.w + m.t / 2) / 24), mean = p.reduce((a, b) => a + b) / p.length, spread = Math.sqrt(p.reduce((a, b) => a + (b - mean) ** 2, 0) / p.length);
  assert.ok(Math.abs(mean - 0.5) < 0.04, `mean ${mean}`); assert.ok(spread < 0.13, `spread ${spread}, pure luck would be 0.10`);
});

test('illegal teams never reach a battle', async () => { const r = await e.send({ op: 'validate', format: MD, teams: ['Gholdengo||choicescarf|goodasgold|spore|Modest|||||50|'] }).catch((x) => ({ error: x.message })); assert.ok(JSON.stringify(r).length > 10 && (r.error || r.results?.[0] !== null)); });

test('damage: Choice items, spread, screens and Mega forms', async () => {
  const g = gholdengo(), rilla = REAL_TEAMS.flatMap((t) => t.team).find((s) => s.species === 'Rillaboom')!;
  const calc = async (o: any = {}, a = g[0], move = 'Make It Rain') => { const r = await e.send({ op: 'calc', format: MD, attacker: pack([a]), defender: pack([rilla]), move, samples: 400, opts: { terrain: 'none', ...o } }); return { min: r.rolls[0][0], max: r.rolls.at(-1)[0], hp: r.defender.hp }; };
  const base = await calc();
  assert.ok(base.min > 0 && base.max / base.min < 1.25); assert.equal(base.hp, statOf(f, rilla, 'hp'));
  const near = (x: number, y: number) => assert.ok(Math.abs(x / y - 1) < 0.04, `${x} ${y}`);
  near((await calc({ spread: true })).max, base.max * 0.75); near((await calc({ lightScreen: true })).max, base.max * 2 / 3); near((await calc({ boostsA: { spa: 2 } })).max, base.max * 2);
  const chomp = await calc({}, g[2], 'Dragon Claw'), plain = await calc({ megaA: false }, g[2], 'Dragon Claw');
  assert.ok(chomp.max > plain.max, 'Mega Garchomp hits harder');
});

test('the stat lab stays inside the point budget and its answers hold', async () => {
  const king = REAL_TEAMS.flatMap((t) => t.team).find((s) => s.species === 'Kingambit' && s.moves.includes('Kowtow Cleave'))!, d = REAL_TEAMS.flatMap((t) => t.team).find((s) => s.species === 'Incineroar')!;
  const r = await survival(e, MD, king, { ...d, points: { hp: 0, atk: 10, def: 0, spa: 0, spd: 0, spe: 0 } }, 'Kowtow Cleave', {}, 0.9);
  assert.ok(r.options.length > 0);
  for (const o of r.options) { assert.ok(o.hp + o.def + 10 <= 66 && o.hp <= 32 && o.def <= 32); assert.ok(o.survive >= 0.9); }
});

test('a matchup plan names a legal selection and backs it with games', async () => {
  const mine = gholdengo(), foe = REAL_TEAMS[0].team, p = await gameplan(e, MD, mine, foe);
  assert.equal(new Set(p.best.ids).size, 4); assert.equal(p.best.lead.length, 2); assert.equal(p.best.back.length, 2);
  for (const n of [...p.best.lead, ...p.best.back]) assert.ok(mine.some((s) => s.species === n));
  assert.ok(p.games > 1000 && p.overall.games === 240 && p.overall.lo <= p.overall.rate && p.overall.rate <= p.overall.hi);
  assert.ok(p.rules.length >= 3 && p.openings.length >= 1 && p.damage.length >= 1 && p.alternatives.length >= 1);
  for (const o of p.openings) { const s = o.me.reduce((x, y) => x + y.p, 0); assert.ok(s > 0 && s <= 1.001); }
});

test('a stopped engine comes back and unfinished work is reported, not counted', async () => {
  const x = new Engine();
  const p = x.eval({ format: MD, teams, agents: ['search', 'search'], matchups: [{ a: 0, b: 1, n: 5000, seed: 1 }] });
  setTimeout(() => process.kill(x.pid!), 250);
  await assert.rejects(p);
  await new Promise((r) => setTimeout(r, 1500));
  const r = await x.eval({ format: MD, teams, agents: ['greedy', 'greedy'], matchups: [{ a: 0, b: 1, n: 4, seed: 1 }] });
  assert.equal(r.matchups[0].w + r.matchups[0].l + r.matchups[0].t, 4); assert.equal(x.restarts, 1);
  x.close();
});
