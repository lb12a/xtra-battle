import { DIR } from './env.ts';
import { MD, filled, gholdengo } from './helpers.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import test, { after } from 'node:test';
import { freeLock, fullLock, noConstraints, normalise } from '../src/core/locks.ts';
import { createTeam, setConstraints } from '../src/core/teams.ts';
import { Engine } from '../src/engine/client.ts';
import { Governor } from '../src/server/governor.ts';
import { Runs } from '../src/server/runs.ts';

const e = new Engine();
await e.configure({ op: 'config', threads: 4, duty: 1 });
after(() => e.close());
const team = gholdengo(), locks = normalise({ locks: team.map((s, i) => (i ? freeLock() : { ...fullLock(s), nature: false, points: false })) }, team);

test('pause, resume, crash and finish', async () => {
  const db = filled(path.join(DIR, 'runs.sqlite')), gov = new Governor(db, e), runs = new Runs(db, e, gov), id = createTeam(db, 'Lauf', MD, team);
  setConstraints(db, id, locks);
  const run = runs.start(id, { perGeneration: 18 });
  assert.throws(() => runs.start(id), /läuft bereits/);
  await new Promise((r) => setTimeout(r, 2500));
  await runs.pause();
  const s = runs.snapshot()!; assert.equal(runs.state, 'paused'); assert.equal(runs.error, ''); assert.ok(s.games > 0);
  await new Promise((r) => setTimeout(r, 300)); assert.equal(runs.snapshot()!.games, s.games, 'paused means no more games');
  await runs.resume(run); await new Promise((r) => setTimeout(r, 1500));
  // As if the power went out: a second program start on the same file.
  db.run("UPDATE runs SET state='running'"); await runs.pause();
  const again = new Runs(db, e, gov); again.open(run);
  assert.equal(db.get('SELECT state FROM runs WHERE id=?', run)!.state, 'paused'); assert.ok(again.snapshot()!.games >= s.games);
  await again.finish(run);
  assert.equal(db.get('SELECT state FROM runs WHERE id=?', run)!.state, 'done'); assert.ok(db.get('SELECT COUNT(*) n FROM candidates WHERE run_id=?', run)!.n > 0, 'results stay');
  const t = createTeam(db, 'Verboten', MD, team);
  setConstraints(db, t, { ...noConstraints(6), mustNotInclude: ['Gholdengo'] });
  assert.throws(() => runs.start(t), /nicht erlaubt/);
  db.close();
});
