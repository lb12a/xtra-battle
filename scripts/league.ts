// Plays agents against each other on the same teams, seats swapped every game.
// usage: node scripts/league.ts <teams.json> <games per pairing> <a:b> [<a:b> ...]
import fs from 'node:fs';
import { Engine } from '../src/engine/client.ts';

const [file, games, ...pairs] = process.argv.slice(2);
const { format, teams } = JSON.parse(fs.readFileSync(file, 'utf8'));
const e = new Engine((w) => console.error('engine exit', w));
await e.configure({ op: 'config', threads: Number(process.env.THREADS ?? 12), duty: 1 });
for (const m of (process.env.MODELS ?? '').split(',').filter(Boolean)) {
  const [name, path] = m.split('=');
  await e.configure({ op: 'model', name, path });
}
const spec = (s: string) => { const [kind, model] = s.split('@'); return { kind, model: model ?? 'current' }; };
for (const p of pairs) {
  const [a, b] = p.split(':');
  const n = Number(games);
  const ms = Array.from({ length: Math.ceil(n / 2) }, (_, k) => ({ a: (k * 7) % teams.length, b: (k * 7 + 1 + Math.floor(k / teams.length) * 3) % teams.length, n: 2, seed: 1000 + k * 17 }));
  const r = await e.eval({ format, teams, matchups: ms, agents: [spec(a), spec(b)] });
  const t = r.matchups.reduce((s, m) => ({ w: s.w + m.w, l: s.l + m.l, t: s.t + m.t, u: s.u + m.unfinished, e: s.e + m.errors, turns: s.turns + m.turns }), { w: 0, l: 0, t: 0, u: 0, e: 0, turns: 0 });
  const d = t.w + t.l + t.t, x = (t.w + t.t / 2) / d;
  console.log(`${p.padEnd(34)} ${(100 * x).toFixed(1)}% ±${(196 * Math.sqrt((x * (1 - x)) / d)).toFixed(1)}  n=${d} unfinished=${t.u} errors=${t.e} turns/game=${(t.turns / d).toFixed(1)} ${(d / r.ms * 1000).toFixed(1)} games/s`);
}
if (e.lastError) console.log('stderr:', e.lastError);
e.close();
