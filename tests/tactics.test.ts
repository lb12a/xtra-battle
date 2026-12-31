// The user's own tactics: read safely, really played, and only by the user's side.
import { DIR } from './env.ts';
import { MD, REAL_TEAMS, filled, gholdengo } from './helpers.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import test, { after } from 'node:test';
import { loadFormat } from '../src/core/formats.ts';
import { noConstraints } from '../src/core/locks.ts';
import { forEngine, gapsOf, needs, readTactics, withTactics, type Tactic } from '../src/core/tactics.ts';
import { pack } from '../src/core/team.ts';
import { createTeam, getTeam, setTactics } from '../src/core/teams.ts';
import { Engine } from '../src/engine/client.ts';
import { engineProblems, payoff, showcase } from '../src/report/tactics.ts';

const e = new Engine();
await e.configure({ op: 'config', threads: 6, duty: 1 });
await e.send({ op: 'model', name: 'hand' });
after(() => e.close());
const f = loadFormat(MD), team = gholdengo(), foes = REAL_TEAMS.slice(0, 12).map((t) => t.team);
const one = (t: object): Tactic => readTactics([t])[0];
const turn1 = { k: 'turn', min: 1, max: 1 };
const wind = { name: 'Wind', chance: 100, lead: ['Whimsicott', 'Gholdengo'], steps: [{ when: [turn1], do: [{ mon: 'Whimsicott', do: 'move', move: 'Tailwind' }] }, { when: [{ k: 'done', step: 1, turns: 1 }], do: [{ mon: 'Gholdengo', do: 'move', move: 'attack', target: 'weakest' }] }] };
const play = (ts: Tactic[] | null, n = 8, seed = 11, mine = team) => e.eval({ format: MD, teams: [pack(mine), ...foes.map(pack)], agents: ['search-fast', 'search-fast'], matchups: foes.map((_, i) => ({ a: 0, b: i + 1, n, seed: seed + 7919 * i })), ...(ts ? { tactics: forEngine(ts) } : {}) });
const sum = (r: any, i = 0) => r.matchups.reduce((s: any, m: any) => { const x = m.tactics[i]; return { force: s.force + x[0], games: s.games + x[1] + x[2] + x[3], step: x[4].map((v: number, k: number) => v + (s.step[k] ?? 0)) }; }, { force: 0, games: 0, step: [] as number[] });

test('anything can be read, and unknown parts are dropped', () => {
  assert.deepEqual(readTactics(null), []); assert.deepEqual(readTactics('x'), []);
  const t = one({ chance: 900, margin: -4, steps: [{ when: [{ k: 'rm -rf' }, { k: 'turn', min: 'a' }], do: [{ do: 'win' }, { do: 'move', move: 'Tailwind' }] }, 7] });
  assert.equal(t.chance, 100); assert.equal(t.margin, 0); assert.equal(t.steps[0].when.length, 1); assert.equal(t.steps[0].do.length, 1); assert.equal(t.steps[0].do[0].mon, '*'); assert.equal(t.steps.length, 2);
  assert.deepEqual(readTactics(JSON.parse(JSON.stringify([t])))[0], t, 'reading twice changes nothing');
});

test('what a tactic needs is locked, and what is missing is named', () => {
  const t = one(wind), c = withTactics(noConstraints(6), team, [t]), at = (n: string) => c.locks[team.findIndex((s) => s.species === n)];
  assert.deepEqual(needs(t).map((x) => x.species), ['Whimsicott', 'Gholdengo']);
  assert.ok(at('Whimsicott').species && at('Whimsicott').moves.includes('Tailwind')); assert.ok(at('Gholdengo').species); assert.equal(at('Gholdengo').item, false);
  assert.equal(withTactics(noConstraints(6), team, [{ ...t, keep: false }]).locks.some((l) => l.species), false);
  assert.deepEqual(gapsOf(f, team, t), []);
  assert.equal(gapsOf(f, team, one({ lead: ['Pikachu'], steps: [{ when: [], do: [{ mon: 'Gholdengo', do: 'move', move: 'Protect' }] }] })).length, 2);
});

test('tactics are stored with their team', () => {
  const db = filled(path.join(DIR, 't1.sqlite')), id = createTeam(db, 'A', MD, team);
  assert.deepEqual(getTeam(db, id).tactics, []);
  setTactics(db, id, [wind]);
  const back = getTeam(db, id).tactics[0]; assert.equal(back.name, 'Wind'); assert.equal(back.steps.length, 2); assert.deepEqual(back.gaps, []);
  assert.throws(() => setTactics(db, 999, []));
  db.close();
});

test('unknown names are reported by tactic', async () => {
  const r = await engineProblems(e, MD, [one(wind), one({ foeAny: ['Blubb'] }), one({ steps: [{ when: [{ k: 'mon', mon: 'type:Fire', side: 'foe' }], do: [{ mon: '*', do: 'switch', to: 'item:Leftovers' }] }] })]);
  assert.equal(r[0], null); assert.match(r[1]!, /Blubb/); assert.equal(r[2], null);
});

test('no tactics, no change; the same start gives the same games', async () => {
  const strip = (r: any) => r.matchups.map((m: any) => [m.w, m.l, m.t]);
  const [a, b, c, d] = await Promise.all([play(null), play([]), play([one({ ...wind, chance: 40 })]), play([one({ ...wind, chance: 40 })])]);
  assert.deepEqual(strip(a), strip(b)); assert.deepEqual(c.matchups.map((m) => [m.w, m.l, m.t, m.tactics]), d.matchups.map((m) => [m.w, m.l, m.t, m.tactics]));
});

test('leads and steps are really played, as often as asked', async () => {
  const [always, some] = await Promise.all([play([one(wind)], 12), play([one({ ...wind, chance: 25 })], 40)]);
  const x = sum(always), y = sum(some);
  assert.equal(x.force, 144); assert.equal(x.games, 144); assert.equal(x.step[0], 144, 'Tailwind on turn one of every game'); assert.ok(x.step[1] > 60);
  assert.ok(y.force > 480 * 0.17 && y.force < 480 * 0.33, `${y.force} of 480`); assert.equal(y.games, y.force);
  for (const r of [always, some]) assert.equal(r.matchups.reduce((s, m) => s + m.errors + m.unfinished, 0), 0);
});

test('attacks on the own partner happen and are paid for', async () => {
  const hit = one({ chance: 100, steps: [{ once: false, when: [], do: [{ mon: '*', do: 'move', move: 'attack', target: 'ally' }] }] });
  const [a, b] = await Promise.all([play([hit], 12), play(null, 12)]), won = (r: any) => r.matchups.reduce((s: number, m: any) => s + m.w, 0);
  assert.ok(sum(a).games > 130); assert.ok(won(a) < won(b), `${won(a)} < ${won(b)}`);
});

test('only moves that reach the partner count as aimed at it', async () => {
  const at = (move: string) => one({ chance: 100, steps: [{ once: false, when: [], do: [{ mon: 'Garchomp', do: 'move', move, target: 'ally' }] }] });
  const chomp = [{ ...team[0] }, ...team.slice(1)], g = { ...team.find((s) => s.species === 'Garchomp')! };
  assert.ok(g.species, 'the test team has Garchomp');
  chomp[team.findIndex((s) => s.species === 'Garchomp')] = { ...g, moves: ['Rock Slide', 'Earthquake', 'Protect', 'Swords Dance'] };
  const run = (t: any) => e.eval({ format: MD, teams: [chomp, ...foes].map(pack), agents: ['search-fast', 'search-fast'], tactics: forEngine([t]), matchups: foes.map((_, i) => ({ a: 0, b: i + 1, n: 6, seed: 50 + 7919 * i })) } as any);
  const [slide, quake, guard] = await Promise.all([run(at('Rock Slide')), run(at('Earthquake')), run(at('Protect'))]);
  assert.equal(sum(slide).games, 0, 'Rock Slide only hits opponents'); assert.equal(sum(guard).games, 0); assert.ok(sum(quake).games > 0, 'Earthquake hits the partner');
  assert.ok(gapsOf(loadFormat(MD), chomp, at('Rock Slide')).some((x) => /Rock Slide/.test(x))); assert.deepEqual(gapsOf(loadFormat(MD), chomp, at('Earthquake')), []);
});

test('conditions decide: against whom, when, and never when impossible', async () => {
  const has = (sp: string) => foes.filter((t) => t.some((s) => s.species === sp)).length, sp = [...new Set(foes.flat().map((s) => s.species))].find((s) => has(s) > 1 && has(s) < 10)!;
  const ts = [one({ chance: 100, foeAll: [sp], lead: ['Whimsicott', 'Gholdengo'] }), one({ chance: 100, steps: [{ when: [{ k: 'turn', min: 90, max: 99 }], do: [{ mon: '*', do: 'stay' }] }] }), one({ chance: 100, steps: [{ when: [turn1], do: [{ mon: 'Gholdengo', do: 'move', move: 'Protect' }] }] }), one({ chance: 100, steps: [{ when: [{ ...turn1, not: true }], do: [{ mon: '*', do: 'stay' }] }] })];
  const r = await play(ts, 6);
  r.matchups.forEach((m, i) => assert.equal(m.tactics![0][0], foes[i].some((s) => s.species === sp) ? 6 : 0, 'only against teams with it'));
  assert.equal(sum(r, 1).games, 0, 'turn 90 never came'); assert.equal(sum(r, 2).games, 0, 'a move it does not have'); assert.ok(sum(r, 3).games > 60);
});

test('a margin lets the AI say no', async () => {
  const silly = { chance: 100, steps: [{ once: false, when: [], do: [{ mon: '*', do: 'move', move: 'attack', target: 'ally' }] }] };
  const [a, b] = await Promise.all([play([one(silly)], 8), play([one({ ...silly, margin: 1 })], 8)]);
  assert.ok(sum(b).games < sum(a).games, `${sum(b).games} < ${sum(a).games}`);
});

test('the comparison plays the same games twice and shows one of them', async () => {
  const db = filled(path.join(DIR, 't2.sqlite')), r = await payoff(db, e, MD, team, one(wind), () => {}, 1, 60, 4);
  assert.equal(r.withIt.games, r.without.games); assert.equal(r.used, r.force); assert.equal(r.opponents, r.of); assert.ok(r.diff.se > 0);
  const none = await payoff(db, e, MD, team, one({ ...wind, foeAll: ['Gholdengo', 'Pikachu', 'Raichu', 'Garchomp'] }), () => {}, 1, 60, 2);
  assert.equal(none.opponents, 0); assert.equal(none.used, 0);
  const g: any = await showcase(db, e, MD, team, one(wind), 1);
  assert.ok(g.played); assert.deepEqual(g.plans[0].slice(0, 2).map((i: number) => team[i].species).sort(), ['Gholdengo', 'Whimsicott']);
  assert.ok(g.steps[0].me.action.some((x: any) => x.move === 'Tailwind')); assert.deepEqual(g.steps[0].me.by, [[0, 0]]);
  db.close();
});
