import { DIR } from './env.ts';
import { MD, REAL_TEAMS, filled, gholdengo } from './helpers.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import test, { after } from 'node:test';
import { loadFormat } from '../src/core/formats.ts';
import { check, freeLock, fullLock, normalise } from '../src/core/locks.ts';
import { Rng } from '../src/core/rng.ts';
import { Engine } from '../src/engine/client.ts';
import { loadPool } from '../src/meta/pool.ts';
import { Lab, LAB_DEFAULTS } from '../src/opt/lab.ts';
import { paired, promotionZ, score, wilson, type Cell } from '../src/opt/stats.ts';
import { DIM, Bandit, Surrogate, features } from '../src/opt/surrogate.ts';

const e = new Engine();
await e.configure({ op: 'config', threads: 7, duty: 1 });
await e.send({ op: 'model', name: 'hand' });
after(() => e.close());
const team = gholdengo(), locks = normalise({ locks: team.map((s, i) => (i ? freeLock() : { ...fullLock(s), nature: false, points: false })) }, team);
const cfg = { ...LAB_DEFAULTS, perGeneration: 24, seed: 7 };

test('without a real difference, promotions stay rare', () => {
  const rng = new Rng(5), trials = 2000, alpha = 0.1;
  let wrong = 0;
  for (let k = 0; k < trials; k++) {
    const a = new Map<number, Cell>(), b = new Map<number, Cell>(), w = new Map<number, number>();
    for (let o = 0; o < 80; o++) { const p = 0.2 + 0.6 * rng.next(), play = () => { let x = 0; for (let g = 0; g < 24; g++) if (rng.next() < p) x++; return { w: x, l: 24 - x, t: 0, u: 0 }; }; a.set(o, play()); b.set(o, play()); w.set(o, 0.5 + rng.next()); }
    if (paired(a, b, w).z >= promotionZ(1, alpha)) wrong++;
  }
  const spent = (alpha * 6) / Math.PI ** 2 / 2; // the other half belongs to the second look
  assert.ok(wrong / trials < spent * 1.35, `${wrong / trials} wrong, allowed ${spent}`);
  assert.ok(promotionZ(10) > promotionZ(1), 'the next attempts need stronger proof');
  assert.equal(promotionZ(50), promotionZ(500), 'but the bar does not rise for ever'); assert.ok(promotionZ(500) > 2.3);
});

test('unfinished games are reported and never counted as a result', () => {
  const s = score(new Map([[1, { w: 6, l: 2, t: 0, u: 9 }], [2, { w: 0, l: 0, t: 0, u: 5 }]]), new Map([[1, 1], [2, 1]]));
  assert.equal(s.rate, 0.75); assert.equal(s.games, 8); assert.equal(s.unfinished, 14);
  const [lo, hi] = wilson(8, 10); assert.ok(lo < 0.8 && hi > 0.8 && lo > 0.4);
});

test('the learning parts really learn', () => {
  const f = loadFormat(MD), s = new Surrogate(1), rng = new Rng(2), value = (t: typeof team) => 0.4 + 0.2 * Number(t.some((x) => x.species === 'Kingambit'));
  assert.equal(features(f, team).length, DIM);
  for (let k = 0; k < 4; k++) for (const { team: t } of REAL_TEAMS.slice(0, 60)) s.learn(features(f, t), [value(t) + 0.02 * (rng.next() - 0.5)], 200);
  const rest = REAL_TEAMS.slice(60), guess = (yes: boolean) => { const x = rest.filter((r) => r.team.some((m) => m.species === 'Kingambit') === yes).map((r) => s.predict(features(f, r.team))[0]); return x.reduce((a, b) => a + b, 0) / x.length; };
  assert.ok(guess(true) > guess(false) + 0.05, 'predicts teams it has not seen');
  const b = new Bandit(); for (let k = 0; k < 60; k++) { b.reward('gut', 1); b.reward('schlecht', 0); }
  let good = 0; for (let k = 0; k < 200; k++) if (b.draw(rng, [['gut', 1], ['schlecht', 1]]) === 'gut') good++;
  assert.ok(good > 160 && good < 200 + 1, `${good}`);
});

test('opponents stay in their group, and groups do not share teams', () => {
  const db = filled(path.join(DIR, 'pool.sqlite')), pool = loadPool(db, MD), by = (s: string) => new Set(pool.filter((o) => o.split === s).map((o) => [...o.team.map((m) => m.species)].sort().join()));
  const [a, b, c] = ['train', 'select', 'holdout'].map(by);
  assert.ok(a.size > 10 && b.size > 5 && c.size > 5, `${a.size} ${b.size} ${c.size}`);
  for (const k of c) assert.ok(!a.has(k) && !b.has(k), 'the final test has teams nobody trained on');
  db.close();
});

let first: any;
const file = path.join(DIR, 'lab1.sqlite');
test('the laboratory plays, learns, keeps every lock and explains itself', async () => {
  const db = filled(file), lab = new Lab(db, e, 1, MD, team, locks, cfg), events: string[] = [];
  db.run("INSERT INTO runs(id,team_id,format,state,config,created,updated) VALUES(1,1,?,'running','{}',0,0)", MD);
  lab.onEvent = (k) => events.push(k);
  lab.init(); await lab.run(2);
  const s = lab.snapshot('paused'), all = db.all('SELECT * FROM candidates WHERE run_id=1');
  assert.ok(s.games > 2000 && s.variants >= 24, `${s.games} games, ${s.variants} variants`); assert.equal(s.unfinished, 0); assert.equal(s.generation, 2);
  assert.ok(all.length > 24); for (const c of all) assert.deepEqual(check(team, JSON.parse(c.team), locks, MD), [], c.op);
  assert.ok(new Set(all.map((c) => c.island)).size === 6, 'all six branches work'); assert.ok(new Set(all.map((c) => c.op)).size >= 6, 'many kinds of change');
  const swaps = all.map((c) => (JSON.parse(c.team) as typeof team).filter((x) => !team.some((o) => o.species === x.species)).length);
  assert.ok(swaps.includes(1) && swaps.some((n) => n >= 2), 'one and several replacements at once');
  assert.equal(new Set(all.map((c) => c.hash)).size, all.length, 'nothing is tested twice');
  assert.equal(events.filter((k) => k === 'best').length - events.filter((k) => k === 'rollback').length, s.promotions);
  assert.ok(s.weaknesses.length > 0, 'losses were analysed'); assert.ok(s.best.games >= s.original.games || s.promotions);
  first = { games: s.games, variants: s.variants, best: s.bestHash, rate: s.best.rate, original: s.original.rate, hashes: all.map((c) => c.hash).sort() };
  db.close();
});

test('the same start gives the same run', async () => {
  const db = filled(path.join(DIR, 'lab2.sqlite')), lab = new Lab(db, e, 1, MD, team, locks, cfg);
  lab.init(); await lab.run(2);
  const s = lab.snapshot('paused');
  assert.deepEqual({ games: s.games, variants: s.variants, best: s.bestHash, rate: s.best.rate, original: s.original.rate, hashes: db.all('SELECT hash FROM candidates WHERE run_id=1').map((c) => c.hash).sort() }, first);
  db.close();
});

test('a checkpoint brings everything back and work goes on', async () => {
  const db = filled(file), lab = new Lab(db, e, 1, MD, team, locks, cfg);
  lab.restore(db.get('SELECT checkpoint FROM runs WHERE id=1')!.checkpoint);
  const a = lab.snapshot('paused');
  assert.deepEqual([a.games, a.variants, a.bestHash, a.best.rate, a.original.rate, a.generation], [first.games, first.variants, first.best, first.rate, first.original, 2]);
  await lab.run(1);
  const b = lab.snapshot('paused');
  assert.equal(b.generation, 3); assert.ok(b.games > a.games && b.variants > a.variants);
  db.close();
});
