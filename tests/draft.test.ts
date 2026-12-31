// Unfinished teams are fine, broken ones are not; and nothing is tested twice.
import { DIR } from './env.ts';
import { MD, filled, gholdengo } from './helpers.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import test, { after } from 'node:test';
import { locksOfGiven, openParts, problemsIn } from '../src/core/draft.ts';
import { loadFormat } from '../src/core/formats.ts';
import { check, freeLock, fullLock, normalise } from '../src/core/locks.ts';
import { exportTeam, importTeam, teamHash } from '../src/core/team.ts';
import { createTeam, getTeam, setConstraints } from '../src/core/teams.ts';
import type { Team } from '../src/core/types.ts';
import { Engine } from '../src/engine/client.ts';
import { Lab, LAB_DEFAULTS } from '../src/opt/lab.ts';
import { Governor } from '../src/server/governor.ts';
import { Runs } from '../src/server/runs.ts';

const e = new Engine();
await e.configure({ op: 'config', threads: 6, duty: 1 });
await e.send({ op: 'model', name: 'hand' });
after(() => e.close());
const f = loadFormat(MD), text = 'Gholdengo @ Choice Scarf\n- Make It Rain\n- Shadow Ball\n\nGarchomp\n- Earthquake\n\nWhimsicott\nAbility: Prankster', draft = importTeam(text, MD).team;
// Simple players: these tests are about bookkeeping, not strength.
const quick = { ...LAB_DEFAULTS, agent: 'greedy' as const, checkAgent: 'greedy' as const, finalAgent: 'greedy' as const, perGeneration: 24, seed: 3 };

test('open parts are named and are not an error', () => {
  const o = openParts(f, draft)!;
  assert.equal(o.slots, 3); assert.deepEqual(o.sets.find((s) => s.species === 'Gholdengo')!.parts, ['ability', 'moves', 'nature', 'points']);
  assert.deepEqual(problemsIn(MD, draft), []); assert.deepEqual(problemsIn(MD, importTeam('Kingambit', MD).team), []);
  assert.equal(openParts(f, gholdengo()), null);
  assert.deepEqual(importTeam(exportTeam(draft, MD), MD).team, draft, 'open parts survive export and import');
});

test('what was entered still has to be allowed', () => {
  const bad = (change: (t: Team) => void) => { const t: Team = structuredClone(draft); change(t); return problemsIn(MD, t).length; };
  assert.ok(bad((t) => { t[1].item = 'Choice Scarf'; }), 'item twice'); assert.ok(bad((t) => { t[0].moves = ['Spore']; }), 'foreign move'); assert.ok(bad((t) => { t[2].ability = 'Levitate'; }), 'foreign ability');
  assert.ok(bad((t) => { t[1] = { ...t[0] }; }), 'same Pokémon twice'); assert.ok(bad((t) => { t[0].points = { ...t[0].points, hp: 60 }; }), 'too many points');
  assert.ok(problemsIn(MD, []).length);
});

test('a locked empty item is a decision, not a gap', () => {
  const t = gholdengo(); t[0].item = '';
  assert.ok(openParts(f, t)); assert.equal(openParts(f, t, normalise({ locks: t.map((s, i) => (i ? freeLock() : fullLock(s))) }, t)), null);
});

const run = (db: any, id: number, team: Team, c: any, cfg = quick) => { const l = new Lab(db, e, id, MD, team, c, cfg); db.run("INSERT INTO runs(id,team_id,format,state,config,created,updated) VALUES(?,1,?,'running','{}',0,0)", id, MD); return l; };

test('the lab completes a team, keeps what was given, and can be resumed', async () => {
  const db = filled(path.join(DIR, 'd1.sqlite')), c = normalise({ locks: locksOfGiven(draft) }, draft), lab = run(db, 1, draft, c), seen: string[] = [];
  lab.onEvent = (k) => seen.push(k);
  lab.init(); await lab.run(2);
  const s = lab.snapshot('paused'), all = db.all('SELECT team, op, games FROM candidates WHERE run_id=1');
  assert.ok(seen.includes('filled')); assert.ok(s.filled!.tried > 20 && s.filled!.games > 1000); assert.equal(s.generation, 2); assert.equal(s.unfinished, 0);
  assert.equal(openParts(f, s.originalTeam), null); assert.ok(all.filter((x) => x.op === 'fill').length > 20);
  for (const x of all) assert.deepEqual(check(draft, JSON.parse(x.team), c, MD), [], x.op);
  for (const g of draft) { const m = s.bestTeam.find((x) => x.species === g.species)!; assert.ok(m && g.moves.every((x) => m.moves.includes(x)) && (!g.item || m.item === g.item)); }
  const again = new Lab(db, e, 1, MD, draft, c, quick);
  lab.save(); again.restore(db.get('SELECT checkpoint FROM runs WHERE id=1')!.checkpoint);
  assert.equal(again.snapshot('paused').bestHash, s.bestHash); assert.deepEqual(again.snapshot('paused').originalTeam, s.originalTeam);
  await again.run(1); assert.equal(again.snapshot('paused').generation, 3);
  db.close();
});

test('a second run remembers the first and does not repeat it', async () => {
  const db = filled(path.join(DIR, 'd2.sqlite')), team = gholdengo(), locks = normalise({ locks: team.map((s, i) => (i ? { ...fullLock(s), nature: false, moves: s.moves.slice(0, 3) } : fullLock(s))) }, team);
  const a = run(db, 1, team, locks); a.init(); await a.run(3); a.save();
  db.run('UPDATE runs SET summary=? WHERE id=1', JSON.stringify(a.summary()));
  const b = run(db, 2, team, locks, { ...quick, seed: 4 }); b.init();
  const known = b.snapshot('paused').known; assert.equal(known, db.get('SELECT COUNT(*) n FROM candidates WHERE run_id=1 AND games>0')!.n); assert.ok(known > 15, String(known));
  await b.run(3);
  const s = b.snapshot('paused'), first = new Map(db.all('SELECT hash, score, se FROM candidates WHERE run_id=1').map((x) => [x.hash, x])), twice = db.all("SELECT hash, op FROM candidates WHERE run_id=2 AND op<>'start'").filter((x) => first.has(x.hash));
  assert.ok(s.repeats > 0, 'something was skipped');
  assert.deepEqual([...new Set(twice.map((x) => x.op))], ['memory'], 'only the strongest come back, on purpose'); assert.ok(twice.length <= 8);
  assert.equal(new Set(db.all('SELECT hash FROM candidates WHERE run_id=2').map((x) => x.hash)).size, db.get('SELECT COUNT(*) n FROM candidates WHERE run_id=2')!.n);
  db.close();
});

test('a run can start from an unfinished team and its tactics', () => {
  const db = filled(path.join(DIR, 'd3.sqlite')), gov = new Governor(db, e), runs = new Runs(db, e, gov);
  const tactics = [{ name: 'Rain', steps: [{ when: [], do: [{ mon: 'Pelipper', do: 'move', move: 'Protect' }, { mon: 'Garchomp', do: 'move', move: 'Protect' }] }] }];
  const id = createTeam(db, 'Draft', MD, draft, 'import', undefined, tactics), t = getTeam(db, id);
  assert.deepEqual(t.problems, []); assert.equal(t.open!.slots, 3); assert.deepEqual(t.tactics[0].gaps, [], 'the lab adds what the tactic needs');
  const hold = runs.plan(id), loose = runs.plan(id, false), at = (p: typeof hold, n: string) => p.team.findIndex((s) => s.species === n);
  assert.ok(at(hold, 'Pelipper') >= 0, 'the tactic brings its Pokémon'); assert.ok(hold.team[at(hold, 'Garchomp')].moves.includes('Protect'));
  assert.ok(hold.c.locks[at(hold, 'Gholdengo')].item); assert.equal(loose.c.locks[at(loose, 'Gholdengo')].item, false);
  setConstraints(db, id, { mustNotInclude: ['Incineroar'] }); assert.deepEqual(runs.plan(id).c.mustNotInclude, ['Incineroar']);
  assert.notEqual(teamHash(hold.team), teamHash(draft));
  db.close();
});
