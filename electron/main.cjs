// The desktop window. All work happens in the server process, which is the same
// program that "npm start" runs; this file only starts, shows and ends it.
const { app, BrowserWindow, Menu, Tray, Notification, dialog, nativeImage, powerSaveBlocker, shell, utilityProcess } = require('electron');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const SMOKE = process.argv.includes('--smoke');
const ROOT = app.isPackaged ? path.join(process.resourcesPath, 'root') : path.join(__dirname, '..', 'build', 'stage');
const ICON = path.join(ROOT, 'icon.png');
if (SMOKE) app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'xtra-smoke-')));
if (!app.requestSingleInstanceLock()) app.quit(); else app.whenReady().then(start);

let win = null, tray = null, server = null, url = '', leaving = false, told = false, awake = null, last = '';

const free = (port) => new Promise((ok) => { const s = net.createServer(); s.once('error', () => ok(port ? free(0) : 0)); s.listen(port, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rpc = async (m, p = {}) => { const j = await (await fetch(`${url}api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ m, p }) })).json(); if (j.error) throw new Error(j.error); return j.r; };

async function start() {
  const port = await free(4785);
  url = `http://127.0.0.1:${port}/`;
  const data = process.env.XTRA_DATA ?? path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(data, { recursive: true });
  server = utilityProcess.fork(path.join(ROOT, 'server.mjs'), [], { serviceName: 'Xtra Battle server', stdio: 'pipe', cwd: data, env: { ...process.env, XTRA_ROOT: ROOT, XTRA_DATA: data, XTRA_PORT: String(port), XTRA_NO_WINDOW: '1' } });
  for (const s of [server.stdout, server.stderr]) s?.on('data', (d) => { last = (last + d).slice(-4000); if (SMOKE) process.stdout.write(d); });
  server.on('exit', (code) => { server = null; if (code && !leaving) { if (SMOKE) { console.error('server ended', code); app.exit(1); return; } dialog.showErrorBox('Xtra Battle stopped working', `Your teams and results are saved. Please start the program again.\n\n${last.trim().split('\n').slice(-6).join('\n')}`); } app.exit(leaving ? 0 : code ? 1 : 0); });
  if (SMOKE) return smoke();

  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);
  open();
  app.on('second-instance', open); app.on('activate', open);
  app.on('window-all-closed', () => {});
  app.on('before-quit', (e) => { if (server) { e.preventDefault(); void quit(); } });
  // An overnight run must not end because the computer falls asleep. The
  // screen may still turn off, and on battery the lab pauses by itself.
  setInterval(async () => {
    const on = await busy();
    if (on && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension');
    if (!on && awake !== null) { powerSaveBlocker.stop(awake); awake = null; }
  }, 15000);
}

const busy = async () => { try { return (await rpc('run.current')).state === 'running'; } catch { return false; } };

async function open() {
  if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return; }
  win = new BrowserWindow({ width: 1460, height: 940, minWidth: 900, minHeight: 620, backgroundColor: '#14181a', title: 'Xtra Battle', icon: ICON, autoHideMenuBar: true, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
  const w = win, own = (u) => u.startsWith(url);
  w.webContents.setWindowOpenHandler(({ url: u }) => { if (u.startsWith('https://')) void shell.openExternal(u); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e, u) => { if (!own(u)) { e.preventDefault(); if (u.startsWith('https://')) void shell.openExternal(u); } });
  w.webContents.session.setPermissionRequestHandler((_, what, ok) => ok(what === 'clipboard-sanitized-write'));
  w.on('close', (e) => { if (leaving || !server) return; e.preventDefault(); void close(); });
  w.on('closed', () => { win = null; });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${url}api/ping`)).ok) break; } catch { await wait(100); } }
  if (!w.isDestroyed()) await w.loadURL(url).catch(() => {});
}

/** A running lab keeps working in the background; otherwise closing quits. */
async function close() {
  if (!(await busy())) return quit();
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: process.platform === 'darwin' ? 18 : 24 }));
    tray.setToolTip('Xtra Battle');
    tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open Xtra Battle', click: open }, { type: 'separator' }, { label: 'Save and quit', click: () => void quit() }]));
    tray.on('click', open);
  }
  win?.hide();
  if (!told && Notification.isSupported()) { told = true; const n = new Notification({ title: 'The lab keeps running', body: 'Xtra Battle is still searching in the background. Open or quit it from the tray icon.', icon: ICON }); n.on('click', open); n.show(); }
}

async function quit() {
  if (leaving) return;
  leaving = true; win?.hide();
  try { await rpc('app.quit'); } catch { server?.kill(); }
  setTimeout(() => { server?.kill(); app.exit(0); }, 17000);
}

/** Used by the build: proves that the packaged program really plays battles. */
async function smoke() {
  const fail = (e) => { console.error('SMOKE FAILED:', e); app.exit(1); };
  try {
    const t0 = Date.now(); let b = null;
    while (!b?.done) { if (b?.error) return fail(b.error); if (Date.now() - t0 > 300000) return fail(`still loading: ${JSON.stringify(b)}`); await wait(500); b = await fetch(`${url}api/boot`).then((r) => r.json()).catch(() => b); }
    console.log(`ready after ${Date.now() - t0} ms`);
    const page = await fetch(url).then((r) => r.text()); if (!page.includes('XTRA BATTLE')) return fail('no interface');
    const info = await rpc('app.info'); console.log(`version ${info.version}, ${info.format}, ${info.model}`);
    const teams = await rpc('meta.teams'); if (!teams.length) return fail('no metagame data');
    const { id } = await rpc('teams.create', { name: 'Smoke', team: teams[0].team });
    const check = await rpc('formats.verify', { format: info.format, battles: 40 }); console.log(`engine and Showdown: ${check.identical} of ${check.battles} battles identical`);
    if (check.identical !== check.battles || check.failed) return fail('the engine differs from Showdown');
    await rpc('run.start', { team: id });
    let r; const t1 = Date.now();
    do { await wait(1000); r = await rpc('run.current'); if (r.error) return fail(r.error); if (Date.now() - t1 > 300000) return fail(`only ${r.lab?.games ?? 0} battles`); } while ((r.lab?.games ?? 0) < 300);
    console.log(`${r.lab.games} battles, ${Math.round(r.lab.gamesPerSecond)} per second`);
    const w = new BrowserWindow({ show: false, width: 1400, height: 900 }); const errors = [];
    w.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
    await w.loadURL(`${url}#/labor`); await wait(6000);
    const text = await w.webContents.executeJavaScript('document.getElementById("app").innerText'); if (!text.includes('battles played')) return fail(`interface shows: ${text.slice(0, 200)}`);
    if (errors.length) return fail(errors.join('; '));
    console.log('SMOKE OK'); leaving = true; await rpc('app.quit');
  } catch (e) { fail(e); }
}
