// Local web server for the interface. Listens on this computer only.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ENGINE_EXE, ROOT, SHOWDOWN } from '../core/paths.ts';

const PORT = Number(process.env.XTRA_PORT ?? 4785), HOST = '127.0.0.1', UI = path.join(ROOT, 'ui/dist');
const url = `http://${HOST}:${PORT}/`;

export function openWindow(): void {
  if (process.env.XTRA_NO_WINDOW) return;
  if (process.platform !== 'win32') { console.log(`Öffne ${url}`); return; }
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].map((p) => path.join(p ?? '', 'Microsoft/Edge/Application/msedge.exe')).find((p) => fs.existsSync(p));
  const c = edge ? spawn(edge, [`--app=${url}`, '--window-size=1480,940'], { detached: true, stdio: 'ignore' }) : spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
  c.on('error', () => console.log(`Öffne ${url} im Browser.`));
  c.unref();
}

// Already running? Then only show its window.
const other = await fetch(`${url}api/ping`, { signal: AbortSignal.timeout(1500) }).then((r) => r.json()).catch(() => null);
if (other?.app === 'xtrabattle') { console.log('Das Programm läuft schon. Ich öffne das Fenster.'); openWindow(); process.exit(0); }

for (const [file, what] of [[ENGINE_EXE, 'die Simulationsengine'], [path.join(SHOWDOWN, 'dist/sim/index.js'), 'der Showdown-Simulator'], [path.join(UI, 'index.html'), 'die Oberfläche']]) {
  if (!fs.existsSync(file)) { console.error(`Es fehlt ${what}. Führe „npm run setup“ aus.`); process.exit(1); }
}

const { Store } = await import('../core/db.ts');
const { Engine } = await import('../engine/client.ts');
const { Governor } = await import('./governor.ts');
const { Runs } = await import('./runs.ts');
const { API, defaultFormat } = await import('./api.ts');

const db = new Store(), clients = new Set<http.ServerResponse>();
const send = (kind: string, data: any): void => { const s = `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(s); };
const e = new Engine((why) => send('warn', { text: `Die Simulationsengine wurde neu gestartet (${why}).` }));
const gov = new Governor(db, e), runs = new Runs(db, e, gov);
const app = { db, e, gov, runs, send, started: Date.now() };
runs.onChange = (k, d) => send(k, { ...d, state: runs.state });
gov.start();
// Picks up where the last session ended, without starting to work by itself.
const open = db.get("SELECT id FROM runs WHERE state='paused' AND checkpoint IS NOT NULL ORDER BY updated DESC LIMIT 1");
if (open) { try { runs.open(open.id); } catch (err) { console.error('Letzter Lauf:', (err as Error).message); } }

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.map': 'application/json' };
const hosts = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);

const server = http.createServer(async (req, res) => {
  // Other web pages must not reach this server through the user's browser.
  const origin = req.headers.origin;
  if (!hosts.has(req.headers.host ?? '') || (origin && !hosts.has(origin.replace('http://', '')))) { res.writeHead(403).end(); return; }
  const p = new URL(req.url ?? '/', url).pathname;
  const json = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(v)); };
  if (p === '/api/ping') return json(200, { app: 'xtrabattle' });
  if (p === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': ok\n\n'); clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (p === '/api/rpc') {
    if (req.method !== 'POST' || !String(req.headers['content-type']).startsWith('application/json')) return json(405, { error: 'POST mit JSON erwartet' });
    const parts: Buffer[] = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 50e6) return json(413, { error: 'Die Anfrage ist zu groß.' }); parts.push(c); }
    try {
      const { m, p: args } = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (m === 'app.quit') { json(200, { ok: true }); return void quit(); }
      if (!Object.hasOwn(API, m)) return json(404, { error: 'Unbekannter Aufruf.' });
      return json(200, { ok: true, r: await API[m](app, args ?? {}) });
    } catch (err) { return json(400, { error: (err as Error).message || 'Unbekannter Fehler' }); }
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
  console.log('Speichere und beende …');
  const force = setTimeout(() => process.exit(1), 15000);
  try { await runs.shutdown(); } finally { e.close(); gov.stop(); db.close(); clearTimeout(force); process.exit(0); }
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(s, () => void quit());
process.on('unhandledRejection', (r) => { console.error(r); send('warn', { text: `Interner Fehler: ${(r as Error)?.message ?? r}` }); });

server.on('error', (err: any) => { console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} ist von einem anderen Programm belegt. Setze XTRA_PORT auf einen freien Port.` : err); process.exit(1); });
server.listen(PORT, HOST, () => { console.log(`XtraBattle läuft auf ${url}\nDieses Fenster offen lassen. Zum Beenden: Strg+C oder „Programm beenden“ in den Einstellungen.`); openWindow(); });

setInterval(() => { if (clients.size) send('gov', gov.read()); }, 1500).unref();
setInterval(() => { if (clients.size && runs.lab) send('lab', { state: runs.state, error: runs.error, lab: runs.snapshot() }); }, 2000).unref();

// Data older than a day is refreshed; a failed source keeps its old rows.
async function daily(): Promise<void> {
  const now = Date.now();
  if (now - db.kv('lastBackup', 0) > 864e5) { try { db.backup(); db.setKv('lastBackup', now); } catch (err) { console.error('Sicherung:', (err as Error).message); } }
  const f = defaultFormat(db), last = db.get('SELECT MAX(last_try) t FROM sources WHERE format=?', f)?.t ?? 0;
  if (db.kv('autoUpdate', true) && now - last > 864e5) { try { await API['meta.update'](app, { format: f }); send('meta', {}); } catch (err) { console.error('Metadaten:', (err as Error).message); } }
}
setTimeout(() => void daily(), 4000).unref();
setInterval(() => void daily(), 36e5).unref();
