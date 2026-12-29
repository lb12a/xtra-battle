import { MD, REAL_TEAMS, filled, gholdengo } from './helpers.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { loadFormat, megaOf, pointsUsed, statOf } from '../src/core/formats.ts';
import { check, freeLock, fullLock, normalise, violations } from '../src/core/locks.ts';
import { toID } from '../src/core/ps.ts';
import { Rng } from '../src/core/rng.ts';
import { cloneTeam, teamHash } from '../src/core/team.ts';
import { createTeam, getTeam, saveVersion, setConstraints, useVersion } from '../src/core/teams.ts';
import type { Constraints, Team } from '../src/core/types.ts';
import { Engine } from '../src/engine/client.ts';
import { getPrior } from '../src/meta/providers.ts';
import { metaReport, metaTeams, setLibrary } from '../src/meta/stats.ts';
import { OPS, propose, type World } from '../src/opt/operators.ts';

const db = filled(), e = new Engine(), f = loadFormat(MD);
after(() => { e.close(); db.close(); });
const lock = (t: Team, c: Partial<Constraints>) => normalise(c, t);
/** The example from the assignment: Gholdengo fixed except nature and points. */
const example = (t: Team) => lock(t, { locks: t.map((s, i) => (i ? freeLock() : { ...fullLock(s), nature: false, points: false })) });

function world(t: Team, c: Constraints, seed: number): World {
  const teams = metaTeams(db, MD);
  return {
    f, format: MD, original: t, c, rng: new Rng(seed), e, lib: setLibrary(db, MD), prior: getPrior(db, MD), meta: metaReport(db, MD), teams, visits: new Map(), partners: REAL_TEAMS.slice(0, 5).map((x) => x.team),
    speeds: [...new Set(teams.flatMap((x) => x.team.map((s) => statOf(f, s, 'spe', megaOf(f, s) ?? s.species))))].sort((a, b) => a - b), duels: new Map([['kingambit', new Map([['gholdengo', 30]])], ['incineroar', new Map([['kingambit', 25]])]]),
    weak: [{ key: 'x', kind: 'ko', weight: 10, own: 'Gholdengo', foe: 'Kingambit', move: 'Sucker Punch', hpFrom: 1, oneHit: 0.7, foeSet: REAL_TEAMS.flatMap((x) => x.team).find((s) => s.species === 'Kingambit'), text: '' }, { key: 'p', kind: 'passenger', weight: 5, own: 'Milotic', text: '' }],
  };
}

test('no operator ever touches a locked detail or makes an illegal team', async () => {
  const t = gholdengo(), c = example(t);
  let made = 0;
  const used = new Set<string>();
  for (let seed = 1; seed <= 12; seed++) {
    const w = world(t, c, seed);
    let cur = t;
    for (const op of Object.keys(OPS)) {
      const p = await propose(w, cur, op);
      if (!p) continue;
      made++; used.add(op);
      assert.deepEqual(check(t, p.team, c, MD), [], op);
      const g = p.team.find((s) => s.species === 'Gholdengo')!;
      assert.equal(g.item, 'Choice Scarf'); assert.equal(g.ability, 'Good as Gold'); assert.deepEqual([...g.moves].sort(), [...t[0].moves].sort());
      for (const s of p.team) assert.ok(pointsUsed(s.points) <= 66, `${op}: ${s.species}`);
      if (seed % 2) cur = p.team; // also from teams that are already far from the original
    }
  }
  assert.ok(made > 100, `only ${made} proposals`);
  assert.ok(used.size >= 15, `operators that worked: ${[...used].join(', ')}`);
});

test('a fully locked team cannot change at all', async () => {
  const t = gholdengo(), c = lock(t, { locks: t.map(fullLock) }), w = world(t, c, 3);
  for (const op of Object.keys(OPS)) { const p = await propose(w, t, op); assert.ok(!p || teamHash(p.team) === teamHash(t), op); }
});

test('every kind of lock is noticed when broken', () => {
  const t = gholdengo(), all = lock(t, { locks: t.map(fullLock) });
  const broken: [string, (s: Team) => void][] = [['item', (s) => { s[0].item = 'Leftovers'; }], ['ability', (s) => { s[1].ability = 'Blaze'; }], ['nature', (s) => { s[2].nature = 'Adamant'; }], ['points', (s) => { s[3].points.hp = 1; }], ['move', (s) => { s[4].moves[0] = 'Scald'; }], ['species', (s) => { s[5] = { ...s[5], species: 'Volcarona' }; }]];
  for (const [what, f2] of broken) { const s = cloneTeam(t); f2(s); assert.ok(violations(t, s, all).length, what); }
  assert.deepEqual(violations(t, [...t].reverse(), all), [], 'order does not matter');
});

test('rules for the whole team', () => {
  const t = gholdengo(), v = (c: Partial<Constraints>) => violations(t, t, lock(t, c)).length;
  assert.ok(v({ mustInclude: ['Rillaboom'] })); assert.ok(!v({ mustInclude: ['Milotic'] }));
  assert.ok(v({ anyOf: [['Rillaboom', 'Sneasler']] })); assert.ok(!v({ anyOf: [['Rillaboom', 'Milotic']] }));
  assert.ok(v({ mustNotInclude: ['Garchomp'] })); assert.ok(v({ bannedItems: ['Life Orb'] }));
  const s = cloneTeam(t); s[1].species = 'Rillaboom'; s[2].species = 'Sneasler';
  assert.ok(violations(t, s, lock(t, { maxReplaced: 1 })).length); assert.ok(!violations(t, s, lock(t, { maxReplaced: 2 })).length);
});

test('saving and restoring versions respects locks and keeps history', () => {
  const t = gholdengo(), id = createTeam(db, 'Test', MD, t);
  setConstraints(db, id, { locks: t.map((s, i) => (i ? freeLock() : fullLock(s))) });
  const first = getTeam(db, id).current, wrong = cloneTeam(t); wrong[0].item = 'Leftovers'; wrong[4].item = 'Mental Herb';
  assert.throws(() => saveVersion(db, id, wrong, 'forbidden'));
  assert.equal(getTeam(db, id).current, first);
  const ok = cloneTeam(t); ok[1].nature = 'Impish';
  const v = saveVersion(db, id, ok, 'erlaubt');
  assert.equal(getTeam(db, id).current, v); assert.equal(getTeam(db, id).team[1].nature, 'Impish');
  useVersion(db, id, first);
  assert.equal(teamHash(getTeam(db, id).team), teamHash(t));
  assert.ok(db.get('SELECT COUNT(*) n FROM changes WHERE team_id=?', id)!.n >= 3);
  assert.ok(toID('Good as Gold') === 'goodasgold');
});
