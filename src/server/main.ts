// Local web server for the interface. Listens on this computer only.
import { getLang, setLang, tr, tx } from '../core/i18n.ts';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ENGINE_EXE, ROOT, SHOWDOWN } from '../core/paths.ts';

const PORT = Number(process.env.XTRA_PORT ?? 4785), HOST = '127.0.0.1', UI = path.join(ROOT, 'ui/dist');
const url = `http://${HOST}:${PORT}/`;

export function openWindow(): void {
  if (process.env.XTRA_NO_WINDOW) return;
  if (process.platform !== 'win32') { spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => console.log(tx`Open ${url} in your browser.`)).unref(); return; }
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].map((p) => path.join(p ?? '', 'Microsoft/Edge/Application/msedge.exe')).find((p) => fs.existsSync(p));
  const c = edge ? spawn(edge, [`--app=${url}`, '--window-size=1480,940'], { detached: true, stdio: 'ignore' }) : spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
  c.on('error', () => console.log(tx`Open ${url} in your browser.`));
  c.unref();
}

// Already running? Then only show its window.
const other = await fetch(`${url}api/ping`, { signal: AbortSignal.timeout(1500) }).then((r) => r.json()).catch(() => null);
if (other?.app === 'xtrabattle') { console.log('The program is already running. Opening its window.'); openWindow(); process.exit(0); }

for (const [file, what] of [[ENGINE_EXE, 'the simulation engine'], [path.join(SHOWDOWN, 'dist/sim/index.js'), 'the Showdown simulator'], [path.join(UI, 'index.html'), 'the interface']]) {
  if (!fs.existsSync(file)) { console.error(tx`Missing: ${tr(what)}. Run “npm run setup”.`); process.exit(1); }
}

/** Progress of long jobs, as last reported to the interface. */
const jobs = new Map<string, { p: number; what: string }>();
const clients = new Set<http.ServerResponse>();
const send = (kind: string, data: any): void => { if (kind === 'job') jobs.set(data.id, data); const s = `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(s); };
/** What the loading screen shows: every entry is something really happening. */
const boot: { p: number; what: string; done: boolean; saved: boolean; error: string } = { p: 0.02, what: 'Starting the simulator', done: false, saved: false, error: '' };
const progress = (p: number, what: string): void => { boot.p = p; boot.what = what; };

type Loaded = Awaited<ReturnType<typeof load>>;
let loaded: Loaded | null = null, ready: (l: Loaded) => void = () => {}, failed: (e: Error) => void = () => {};
const up = new Promise<Loaded>((a, b) => { ready = a; failed = b; });
up.catch(() => {});

async function load() {
  const { Store } = await import('../core/db.ts');
  progress(0.1, 'Loading rules and Pokémon');
  const { Engine } = await import('../engine/client.ts');
  const { Governor } = await import('./governor.ts');
  const { Runs } = await import('./runs.ts');
  const { API, defaultFormat } = await import('./api.ts');
  progress(0.25, 'Opening your teams');
  const db = new Store();
  setLang(db.kv('lang', 'en'));
  const e = new Engine((why) => send('warn', { text: tx`The simulation engine was restarted (${why}).` }));
  const gov = new Governor(db, e), runs = new Runs(db, e, gov);
  const app = { db, e, gov, runs, send, started: Date.now() };
  runs.onChange = (k, d) => send(k, { ...d, state: runs.state });
  gov.start();
  // Picks up where the last session ended, without starting to work by itself.
  const open = db.get("SELECT id FROM runs WHERE state='paused' AND checkpoint IS NOT NULL ORDER BY updated DESC LIMIT 1");
  if (open) { try { runs.open(open.id); } catch (err) { console.error('Last run:', (err as Error).message); } }
  progress(0.35, 'Checking for new data');
  return { db, e, gov, runs, app, API, defaultFormat };
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.map': 'application/json' };
const hosts = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);

const server = http.createServer(async (req, res) => {
  // Other web pages must not reach this server through the user's browser.
  const origin = req.headers.origin;
  if (!hosts.has(req.headers.host ?? '') || (origin && !hosts.has(origin.replace('http://', '')))) { res.writeHead(403).end(); return; }
  const p = new URL(req.url ?? '/', url).pathname;
  const json = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(v)); };
  if (p === '/api/ping') return json(200, { app: 'xtrabattle' });
  if (p === '/api/boot') return json(200, { ...boot, what: tr(boot.what), lang: getLang(), theme: loaded?.db.kv('theme', 'dark') ?? null, skip: tx`Start with saved data` });
  if (p === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': ok\n\n'); clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (p === '/api/rpc') {
    if (req.method !== 'POST' || !String(req.headers['content-type']).startsWith('application/json')) return json(405, { error: tx`POST with JSON expected` });
    const parts: Buffer[] = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 50e6) return json(413, { error: tx`The request is too large.` }); parts.push(c); }
    try {
      const { m, p: args } = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (m === 'app.quit') { json(200, { ok: true }); return void quit(); }
      const { API, app } = await up;
      if (!Object.hasOwn(API, m)) return json(404, { error: tx`Unknown call.` });
      return json(200, { ok: true, r: await API[m](app, args ?? {}) });
    } catch (err) { return json(400, { error: (err as Error).message || tx`Unknown error` }); }
  }
  const file = path.join(UI, p === '/' ? 'index.html' : path.normalize(p));
  if (!file.startsWith(UI) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:", 'x-content-type-options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
});

let ending = false;
async function quit(): Promise<void> {
  if (ending) return;
  ending = true;
  console.log(tx`Saving and closing …`);
  const force = setTimeout(() => process.exit(1), 15000);
  const l = loaded;
  if (!l) process.exit(0);
  try { await l.runs.shutdown(); } finally { l.e.close(); l.gov.stop(); l.db.close(); clearTimeout(force); process.exit(0); }
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(s, () => void quit());
process.on('unhandledRejection', (r) => { console.error(r); send('warn', { text: tx`Internal error: ${(r as Error)?.message ?? r}` }); });

server.on('error', (err: any) => { console.error(err.code === 'EADDRINUSE' ? tx`Port ${PORT} is used by another program. Set XTRA_PORT to a free port.` : err); process.exit(1); });
server.listen(PORT, HOST, async () => {
  console.log(tx`Xtra Battle is running at ${url}`);
  openWindow();
  try { loaded = await load(); ready(loaded); } catch (err) { console.error(err); boot.error = (err as Error).message; failed(err as Error); return; }
  const { db, gov, runs } = loaded;
  setInterval(() => { if (clients.size) send('gov', gov.read()); }, 1500).unref();
  setInterval(() => { if (clients.size && runs.lab) send('lab', { state: runs.state, error: runs.error, lab: runs.snapshot() }); }, 1000).unref();
  await daily(true);
  progress(1, 'Ready'); boot.done = true;
  setInterval(() => void daily(false), 36e5).unref();
  if (now() - db.kv('lastBackup', 0) > 864e5) { try { db.backup(); db.setKv('lastBackup', now()); } catch (err) { console.error('Backup:', (err as Error).message); } }
});
const now = (): number => Date.now();

// Data older than a day is refreshed; a failed source keeps its old rows.
async function daily(first: boolean): Promise<void> {
  const { db, app, API, defaultFormat } = loaded!, f = defaultFormat(db), last = db.get('SELECT MAX(last_try) t FROM sources WHERE format=?', f)?.t ?? 0;
  const empty = !db.get('SELECT 1 FROM meta_teams WHERE format=? LIMIT 1', f);
  if (!empty && !(db.kv('autoUpdate', true) && now() - last > 864e5)) return;
  boot.saved = !empty;
  const watch = first ? setInterval(() => { const j = jobs.get('meta'); if (j) progress(Math.max(boot.p, 0.35 + 0.6 * j.p), j.what); }, 150) : null;
  try { await API['meta.update'](app, { format: f }); send('meta', {}); } catch (err) { console.error('Metagame data:', (err as Error).message); }
  if (watch) clearInterval(watch);
}
