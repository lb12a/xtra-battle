import { DIR } from './env.ts';
import { GHOLDENGO_TEXT, MD, REAL_TEAMS, filled } from './helpers.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Store } from '../src/core/db.ts';
import { RETRY, updateMeta } from '../src/meta/providers.ts';
import { Governor } from '../src/server/governor.ts';

const PORT = 4900 + (process.pid % 90), url = `http://127.0.0.1:${PORT}`;
let child: ChildProcess | null = null;
after(() => child?.kill());
async function boot(): Promise<void> {
  child = spawn(process.execPath, ['src/server/main.ts'], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, XTRA_PORT: String(PORT), XTRA_NO_WINDOW: '1', XTRA_DATA: DIR }, stdio: 'ignore' });
  for (let k = 0; k < 100; k++) { if (await fetch(`${url}/api/ping`).then((r) => r.ok).catch(() => false)) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('server did not start');
}
const rpc = async (m: string, p: any = {}) => { const r = await (await fetch(`${url}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ m, p }) })).json(); if (r.error) throw new Error(r.error); return r.r; };
const raw = (headers: any, p = '/api/ping') => new Promise<number>((ok, no) => http.get({ host: '127.0.0.1', port: PORT, path: p, headers }, (r) => { r.resume(); ok(r.statusCode!); }).on('error', no));

test('the program keeps teams, locks and runs over a hard crash', async () => {
  const db = filled(); db.setKv('autoUpdate', false); db.close();
  await boot();
  const parsed = await rpc('teams.parse', { text: GHOLDENGO_TEXT }); assert.deepEqual(parsed.problems, []);
  const { id } = await rpc('teams.create', { name: 'API-Test', team: parsed.team });
  await rpc('teams.locks', { id, constraints: { locks: parsed.team.map((s: any, i: number) => ({ species: !i, item: !i, ability: !i, nature: false, points: false, moves: i ? [] : s.moves })) } });
  const wrong = structuredClone(parsed.team); wrong[0].item = 'Leftovers'; wrong[4].item = 'Mental Herb';
  await assert.rejects(rpc('teams.save', { id, team: wrong }), /is locked/);
  await rpc('run.start', { team: id });
  // This is about keeping data, not speed: on a busy computer the governor rests on purpose.
  let s: any; for (let k = 0; k < 750; k++) { await new Promise((r) => setTimeout(r, 200)); s = await rpc('run.current'); if (s.lab?.games > 300) break; }
  const g = await rpc('gov.get');
  assert.equal(s.state, 'running'); assert.ok(s.lab.games > 300, `${s.lab.games} games, governor ${JSON.stringify({ ...g.now, load: g.history.filter((_: any, i: number) => i % 8 === 0).map((h: any) => [Math.round(h.cpu * 100), h.threads]) })}`);
  await rpc('run.save');
  child!.kill('SIGKILL'); await new Promise((r) => child!.once('exit', r));
  await boot();
  const back = await rpc('run.current');
  assert.equal(back.state, 'paused'); assert.ok(back.lab.games > 0 && back.lab.generation >= 0);
  const t = await rpc('teams.get', { id }); assert.equal(t.constraints.locks[0].item, true); assert.equal(t.constraints.locks[0].nature, false);
  const all = JSON.parse((await rpc('data.export')).json); assert.equal(all.teams.length, 1);
  await rpc('data.import', { json: JSON.stringify(all) }); assert.equal((await rpc('teams.list')).length, 2);
});

test('nobody else can talk to the program', async () => {
  assert.equal(await raw({ host: `127.0.0.1:${PORT}` }), 200);
  assert.equal(await raw({ host: 'example.com' }), 403);
  assert.equal(await raw({ host: `127.0.0.1:${PORT}`, origin: 'https://example.com' }), 403);
  assert.equal(await raw({ host: `127.0.0.1:${PORT}` }, '/..%2f..%2fpackage.json'), 404);
  assert.equal(await raw({ host: `127.0.0.1:${PORT}` }, '/../../package.json'), 404);
  assert.equal((await fetch(`${url}/api/rpc`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"m":"app.quit"}' })).status, 405);
  await assert.rejects(rpc('constructor'), /Unknown call/); await assert.rejects(rpc('teams.get', { id: 'x' }));
});

test('failed or empty downloads never replace good data', async (t) => {
  RETRY.wait = 5;
  const db = filled(path.join(DIR, 'meta.sqlite')), n = () => db.get('SELECT COUNT(*) n FROM meta_teams')!.n;
  assert.equal(n(), REAL_TEAMS.length);
  for (const answer of [() => Promise.reject(new Error('offline')), () => Promise.resolve(new Response('')), () => Promise.resolve(new Response('[]')), () => Promise.resolve(new Response('<html>kaputt', { status: 200 })), () => Promise.resolve(new Response('nein', { status: 503 }))]) {
    t.mock.method(globalThis, 'fetch', answer as any);
    const r = await updateMeta(db, MD);
    assert.ok(r.some((x) => !x.ok), 'the failure is shown'); assert.equal(n(), REAL_TEAMS.length);
    t.mock.restoreAll();
  }
  db.close();
});

test('the governor holds the ceiling and leaves the computer usable', (t) => {
  const db = new Store(path.join(DIR, 'gov.sqlite')), sent: any[] = [], g: any = new Governor(db, { configure: async (c: any) => { sent.push(c); }, pid: 0 } as any);
  g.slow = () => {};
  t.mock.method(os, 'freemem', () => os.totalmem() / 2);
  let all = 0, idle = 0, load = 0.5;
  t.mock.method(os, 'cpus', () => { all += 1000; idle += 1000 * (1 - load); return [{ model: 'Test', times: { user: all - idle, idle } }] as any; });
  const run = (l: number, k: number) => { load = l; for (let i = 0; i < k; i++) g.step(); };
  g.set({ preset: 'balanced' }); g.active = true;
  run(0.5, 40); const high = g.threads; assert.equal(high, g.cfg.maxThreads); assert.ok(high < os.availableParallelism(), 'never all threads by default');
  run(0.99, 3); assert.ok(g.threads <= Math.max(1, high - 5), `drops at once: ${g.threads}`);
  run(0.99, 40); assert.equal(g.threads, 1); assert.ok(g.duty < 0.3, 'and then even rests between games');
  run(0.8, 5); const keep = g.threads; run(0.8, 10); assert.ok(Math.abs(g.threads - keep) <= 1, 'steady at the target');
  assert.equal(g.set({ preset: 'custom', ceiling: 1, target: 1 }).ceiling, 0.95); assert.ok(g.cfg.target < 0.95, '100 % cannot be set');
  g.set({ preset: 'balanced' }); g.battery = { present: true, charging: false, percent: 50 }; run(0.3, 1); assert.equal(g.paused, 'On battery');
  g.battery = { present: true, charging: true, percent: 50 }; run(0.3, 1); assert.equal(g.paused, null);
  assert.equal(g.read().temperature, null, 'no made-up temperature');
  t.mock.restoreAll(); db.close();
});

test('backups are complete, and a newer database is not touched', () => {
  const db = filled(path.join(DIR, 'b.sqlite')), file = db.backup(), copy = new Store(file);
  assert.equal(copy.get('SELECT COUNT(*) n FROM meta_teams')!.n, REAL_TEAMS.length); copy.close();
  assert.throws(() => db.tx(() => { db.setKv('x', 1); throw new Error('Abbruch'); })); assert.equal(db.kv('x', 0), 0, 'a failed step leaves nothing behind');
  db.db.exec('PRAGMA user_version=99'); db.close();
  assert.throws(() => new Store(path.join(DIR, 'b.sqlite')), /newer version/); assert.ok(fs.existsSync(file));
});
