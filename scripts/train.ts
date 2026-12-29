// usage: node scripts/train.ts [format] [steps] [games per step]
import { Store } from '../src/core/db.ts';
import { Engine } from '../src/engine/client.ts';
import { Trainer } from '../src/opt/trainer.ts';
const [format = 'gen9championsvgc2026regmd', steps = '6', games = '8000'] = process.argv.slice(2);
const db = new Store(), e = new Engine((w) => console.error('engine exit', w));
await e.configure({ op: 'config', threads: Number(process.env.THREADS ?? 11), duty: 1 });
const t = new Trainer(db, e, format);
console.log('current:', await t.load());
const base = db.get('SELECT COUNT(*) n FROM models')!.n * 1_000_003 + 11;
for (let k = 0; k < Number(steps); k++) {
  const r = await t.step(Number(games), base + k * 7_919_000);
  console.log(`${r.name} ${r.promoted ? 'PROMOTED' : 'rejected'} league ${(100 * r.league.rate).toFixed(1)}% ±${(196 * r.league.se).toFixed(1)} loss ${r.lossBefore.toFixed(4)}->${r.lossAfter.toFixed(4)} acc ${(100 * r.accAfter).toFixed(1)}% pos ${r.positions} ${(r.ms / 1000).toFixed(0)}s`);
}
e.close(); db.close();
