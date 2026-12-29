import './env.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/core/db.ts';
import { loadFormat } from '../src/core/formats.ts';
import { zip } from '../src/core/db.ts';
import { completeLadder, ENOUGH } from '../src/meta/complete.ts';
import { guessPoints, parseChaos, refillPoints, type Prior } from '../src/meta/providers.ts';
import { MD } from './helpers.ts';

const f = loadFormat(MD);
const mon = (w: number, item: string, ability: string, spread: string) => ({ 'Raw count': 100 * w, usage: w / 100, Abilities: { [ability]: w }, Items: { [item]: w }, Spreads: { [spread]: w }, Moves: { earthquake: w, protect: w / 2, dragonclaw: w, rockslide: w }, Teammates: {} });
const CHAOS = { data: { Garchomp: mon(30, 'lifeorb', 'roughskin', 'Jolly:2/32/0/0/0/32'), 'Garchomp-Mega': mon(10, 'garchompite', 'sandforce', 'Jolly:32/32/0/0/0/2') } };
const prior = (mons: Prior['mons']): Prior => ({ format: MD, month: '2026-11', regulation: 'M-D', mons });

test('a Pokémon and its Mega form are added up, not overwritten', () => {
  for (const data of [CHAOS.data, Object.fromEntries(Object.entries(CHAOS.data).reverse())]) {
    const g = parseChaos(f, { data }).garchomp;
    assert.deepEqual(g.items.map(([n, v]) => [n, v]), [['Life Orb', 0.75], ['Garchompite', 0.25]]);
    assert.deepEqual(g.abilities, [['Rough Skin', 1]]);
    assert.equal(g.raw, 4000);
    assert.ok(Math.abs(g.moves.find((m) => m[0] === 'Protect')![1] - 0.5) < 1e-9);
  }
});

test('guessed Stat Points follow the form the item makes', () => {
  const p = prior(parseChaos(f, CHAOS)), set = { species: 'Garchomp', nature: 'Jolly', moves: ['Earthquake'] };
  assert.equal(guessPoints(f, p, { ...set, item: 'Life Orb' }, 'k').hp, 2);
  assert.equal(guessPoints(f, p, { ...set, item: 'Garchompite' }, 'k').hp, 32);
});

test('new statistics update guessed points and leave published ones alone', () => {
  const db = new Store(), next = prior(parseChaos(f, CHAOS)), ref = 'limitless:t:1';
  const base = { species: 'Garchomp', item: 'Garchompite', ability: 'Rough Skin', nature: 'Jolly', moves: ['Earthquake', 'Protect', 'Dragon Claw', 'Rock Slide'], level: 50 };
  const guess = guessPoints(f, null, base, ref), own = { hp: 11, atk: 32, def: 0, spa: 0, spd: 0, spe: 23 };
  const put = (r: string, points: any) => db.run('INSERT INTO meta_teams VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)', r, MD, 'limitless', r, 'garchomp', JSON.stringify([{ ...base, points }]), 'x', 1, 1, 8, 1, 0, null);
  put(ref, guess); put('limitless:t:2', own);
  // One Pokémon is no legal team; the rule check is not what is tested here.
  refillPoints(db, { ...f, validate: () => [] }, MD, null, next);
  const points = (r: string) => JSON.parse(db.get('SELECT team FROM meta_teams WHERE ref=?', r)!.team)[0].points;
  assert.equal(points(ref).hp, 32); assert.deepEqual(points('limitless:t:2'), own);
  db.close();
});

test('ladder previews are completed only while real lists are missing', () => {
  const db = new Store(), id = 'gen9championsbssregmd', b = loadFormat(id);
  db.run('DELETE FROM meta_teams');
  const six = ['garchomp', 'gholdengo', 'primarina', 'kingambit', 'dragonite', 'corviknight'].sort(), nat = 'Hardy';
  const mons = Object.fromEntries(six.map((s, i) => { const x = b.species.get(s)!; return [s, { usage: 0.1, raw: 100, spreads: [[nat, { hp: 32, atk: 32, def: 2, spa: 0, spd: 0, spe: 0 }, 1]], items: [[['Life Orb', 'Leftovers', 'Focus Sash', 'Sitrus Berry', 'Choice Scarf', 'Lum Berry'][i], 1]], abilities: [], moves: x.moves.slice(0, 6).map((m) => [m, 1]), mates: [] }]; }));
  db.run('INSERT INTO usage_prior VALUES(?,?,?,?,?)', id, id, '2026-11', zip({ format: id, month: '2026-11', regulation: 'M-D', mons }), 1);
  db.run('INSERT INTO ladder VALUES(?,?,?,?,?,?)', 'g:p1', id, 1, 1500, six.join('+'), 1);
  db.run('INSERT INTO ladder VALUES(?,?,?,?,?,?)', 'g:p2', id, 1, 1500, ['unknownmon', ...six.slice(1)].join('+'), 0);
  assert.equal(completeLadder(db, id), 1);
  const t = db.get('SELECT * FROM meta_teams')!;
  assert.equal(t.source, 'ladder'); assert.match(t.event, /filled in/); assert.equal(b.validate(JSON.parse(t.team)).length, 0);
  for (let k = 0; k < ENOUGH; k++) db.run('INSERT INTO meta_teams VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)', `r${k}`, id, 'replay', `h${k}`, t.species, t.team, 'x', 1, null, null, 0, 0, null);
  assert.equal(completeLadder(db, id), 0);
  assert.equal(db.get("SELECT COUNT(*) n FROM meta_teams WHERE source='ladder'")!.n, 0);
  db.close();
});
