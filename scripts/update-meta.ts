import { Store } from '../src/core/db.ts';
import { updateMeta } from '../src/meta/providers.ts';
const db = new Store();
for (const f of process.argv.slice(2).length ? process.argv.slice(2) : ['gen9championsvgc2026regmd']) { const t = Date.now(); console.log(f, await updateMeta(db, f), Date.now() - t, 'ms'); }
console.log(db.all('SELECT format, source, COUNT(*) n, COUNT(DISTINCT species) uniq, SUM(wins) w, SUM(losses) l FROM meta_teams GROUP BY 1,2'));
db.close();
