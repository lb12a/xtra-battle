import { GHOLDENGO_TEXT, MD, REAL_TEAMS, gholdengo } from './helpers.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { listFormats, loadFormat, megaOf, statOf, toPS } from '../src/core/formats.ts';
import { Dex, PSBattle } from '../src/core/ps.ts';
import { exportTeam, fetchPokepaste, importTeam, pack, teamHash } from '../src/core/team.ts';
import { STATS } from '../src/core/types.ts';
import { parseReplay } from '../src/report/replay.ts';

test('reads a Showdown team and reports it as legal', () => {
  const r = importTeam(GHOLDENGO_TEXT, MD);
  assert.deepEqual(r.problems, []);
  assert.equal(r.team.length, 6);
  assert.deepEqual(r.team[0], { species: 'Gholdengo', item: 'Choice Scarf', ability: 'Good as Gold', moves: ['Make It Rain', 'Shadow Ball', 'Power Gem', 'Trick'], nature: 'Modest', points: { hp: 2, atk: 0, def: 0, spa: 32, spd: 0, spe: 32 }, level: 50 });
});

test('text, JSON and packed form survive a round trip', () => {
  for (const t of REAL_TEAMS) {
    const h = teamHash(t.team);
    assert.equal(teamHash(importTeam(exportTeam(t.team, MD), MD).team), h);
    assert.equal(teamHash(importTeam(JSON.stringify(t.team), MD).team), h);
    assert.equal(teamHash(importTeam(pack(t.team), MD).team), h);
  }
});

test('the identity of a team ignores order, not content', () => {
  const t = gholdengo(), r = [...t].reverse();
  assert.equal(teamHash(t), teamHash(r));
  r[0] = { ...r[0], nature: 'Bold' };
  assert.notEqual(teamHash(t), teamHash(r));
});

test('Showdown accepts every stored tournament list', () => { for (const t of REAL_TEAMS) assert.deepEqual(loadFormat(MD).validate(t.team), []); });

test('illegal teams are refused with a reason', () => {
  const f = loadFormat(MD), bad = (change: (t: ReturnType<typeof gholdengo>) => void) => { const t = gholdengo(); change(t); return f.validate(t); };
  assert.ok(bad((t) => { t[1].item = 'Choice Scarf'; }).length, 'duplicate item');
  assert.ok(bad((t) => { t[0].moves[0] = 'Spore'; }).length, 'move it cannot learn');
  assert.ok(bad((t) => { t[0].points = { hp: 33, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }; }).length, 'too many points in one stat');
  assert.ok(bad((t) => { t[0].points = { hp: 32, atk: 32, def: 3, spa: 0, spd: 0, spe: 0 }; }).length, 'too many points in total');
  assert.ok(bad((t) => { t[0].ability = 'Levitate'; }).length, 'foreign ability');
  assert.ok(bad((t) => { t[1] = { ...t[0], item: 'Leftovers' }; }).length, 'same Pokémon twice');
  assert.throws(() => importTeam('', MD));
});

test('stats equal those of the reference simulator', () => {
  const f = loadFormat(MD);
  for (const { team } of REAL_TEAMS.slice(0, 30)) {
    const b = new PSBattle({ format: Dex.formats.get(MD), seed: [1, 2, 3, 4], p1: { name: 'A', team: team.map((s) => toPS(s)) }, p2: { name: 'B', team: team.map((s) => toPS(s)) } });
    b.makeChoices('team 1234', 'team 1234');
    for (const p of b.p1.pokemon) {
      const s = team.find((x) => Dex.species.get(x.species).num === p.baseSpecies.num)!;
      for (const k of STATS) assert.equal(statOf(f, s, k), k === 'hp' ? p.baseMaxhp : p.baseStoredStats[k], `${s.species} ${k}`);
    }
    b.destroy();
  }
});

test('Mega stones belong to their Pokémon', () => {
  const f = loadFormat(MD), t = gholdengo();
  assert.equal(megaOf(f, t[2]), 'Garchomp-Mega');
  assert.equal(megaOf(f, { species: 'Gholdengo', item: 'Garchompite' }), null);
});

test('formats carry their exact regulation', () => {
  const md = listFormats().find((x) => x.id === MD)!;
  assert.deepEqual([md.regulation, md.activePerSide, md.teamSize, md.pick, md.level, md.totalPoints, md.maxPerStat, md.mega, md.tera], ['M-D', 2, 6, 4, 50, 66, 32, true, false]);
  assert.ok(listFormats().some((x) => x.activePerSide === 1 && x.statSystem === 'points'), 'a singles format of the same game');
});

test('only pokepast.es links are fetched', async () => { await assert.rejects(fetchPokepaste('https://example.com/abc')); await assert.rejects(fetchPokepaste('file:///etc/passwd')); });

test('a battle log becomes teams, leads and knock-outs', () => {
  const log = ['|player|p1|Anna|1', '|player|p2|Ben|2', '|tier|[Gen 9 Champions] VGC 2026 Reg M-D', '|poke|p1|Gholdengo, L50|', '|poke|p1|Garchomp, L50, M|', '|poke|p2|Kingambit, L50, M|', '|start', '|switch|p1a: G|Gholdengo, L50|100/100', '|switch|p2a: K|Kingambit, L50, M|100/100', '|turn|1', '|move|p2a: K|Sucker Punch|p1a: G', '|-damage|p1a: G|0 fnt', '|faint|p1a: G', '|win|Ben'].join('\n');
  const r = parseReplay(log, MD);
  assert.equal(r.winner, 1); assert.deepEqual(r.sides[0].leads, ['Gholdengo']); assert.deepEqual(r.kos, [{ turn: 1, side: 0, victim: 'Gholdengo', by: 'Kingambit', move: 'Sucker Punch' }]);
  assert.throws(() => parseReplay('nichts', MD));
});
