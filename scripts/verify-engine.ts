// usage: node scripts/verify-engine.ts <teams.json> [battles] [seed] [agents,comma]
import fs from 'node:fs';
import { Engine } from '../src/engine/client.ts';
import { verifyEngine } from '../src/engine/verify.ts';
const [file, n = '300', seed = '1', agents = 'random,greedy,heuristic,search-fast'] = process.argv.slice(2);
const { format, teams } = JSON.parse(fs.readFileSync(file, 'utf8'));
const e = new Engine((w) => console.error('engine exit', w));
await e.configure({ op: 'config', threads: Number(process.env.THREADS ?? 3), duty: 1 });
const r = await verifyEngine(e, format, teams, Number(n), agents.split(','), Number(seed));
console.log(JSON.stringify({ format: r.format, battles: r.battles, identical: r.identical, diverged: r.diverged.length, failed: r.failed.length, turns: r.turns, ms: r.ms }));
for (const d of r.diverged.slice(0, 4)) console.log(d.before.join('\n'), `\n  line ${d.line}\n  fast:      ${d.fast}\n  reference: ${d.reference}\n`);
for (const f of new Set(r.failed)) console.log('failed:', f);
e.close();
process.exitCode = r.diverged.length || r.failed.length ? 1 : 0;
