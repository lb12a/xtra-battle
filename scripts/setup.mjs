// Fetches the two pinned simulators and builds everything. Safe to run again:
// steps that are already done are skipped.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..'), at = (...p) => path.join(ROOT, ...p), win = process.platform === 'win32';
const PIKAPRO = ['https://github.com/spedr/pikapro-engine.git', 'bd86e0728a719207e564e6a3e05baf08c35d5f27', at('vendor/pikapro-engine')];
const SHOWDOWN = ['https://github.com/smogon/pokemon-showdown.git', '7aa073fb2e466ad984fa24619312f87e42543a46', at('vendor/pokemon-showdown')];
const step = (t) => console.log(`\n== ${t}`);
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...o });
const out = (cmd, args, o = {}) => { try { return execFileSync(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], ...o }).toString().trim(); } catch { return ''; } };
const npm = (args, cwd) => (win ? run('cmd', ['/d', '/s', '/c', 'npm', ...args], { cwd }) : run('npm', args, { cwd }));

const [major] = process.versions.node.split('.').map(Number);
if (major < 24) { console.error(`Node.js 24 oder neuer wird gebraucht, installiert ist ${process.version}. Download: https://nodejs.org`); process.exit(1); }
if (!out('git', ['--version'])) { console.error('Git fehlt. Download: https://git-scm.com'); process.exit(1); }

function pin([url, commit, dir]) {
  if (out('git', ['rev-parse', 'HEAD'], { cwd: dir }) === commit && fs.existsSync(path.join(dir, '.git'))) return console.log('schon vorhanden');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, '.git'))) { run('git', ['init', '-q'], { cwd: dir }); run('git', ['remote', 'add', 'origin', url], { cwd: dir }); }
  run('git', ['fetch', '-q', '--depth', '1', 'origin', commit], { cwd: dir });
  run('git', ['checkout', '-q', '--detach', commit], { cwd: dir });
}

step('Pakete der Oberfläche'); npm(['install', '--no-audit', '--no-fund'], ROOT);

step('Showdown (Vergleichssimulator)'); pin(SHOWDOWN);
if (!fs.existsSync(path.join(SHOWDOWN[2], 'dist/sim/index.js'))) { npm(['install', '--no-audit', '--no-fund', '--ignore-scripts'], SHOWDOWN[2]); run(process.execPath, ['build'], { cwd: SHOWDOWN[2] }); }

step('PikaPro (schnelle Engine)'); pin(PIKAPRO);
const patch = at('engine/patches/pikapro-edit-state.patch');
if (!out('git', ['grep', '-l', 'pub fn edit_state'], { cwd: PIKAPRO[2] })) run('git', ['apply', '--ignore-whitespace', patch], { cwd: PIKAPRO[2] });
else console.log('Anpassung schon eingespielt');

step('Rust');
const env = { ...process.env }, exe = (n) => at('.toolchain/cargo/bin', win ? `${n}.exe` : n);
if (fs.existsSync(exe('cargo'))) Object.assign(env, { RUSTUP_HOME: at('.toolchain/rustup'), CARGO_HOME: at('.toolchain/cargo'), PATH: `${at('.toolchain/cargo/bin')}${path.delimiter}${process.env.PATH}` });
else if (!out('cargo', ['--version'])) { console.error('Rust fehlt. Installiere es von https://rustup.rs und starte das Setup erneut.'); process.exit(1); }
step('Engine bauen');
run(fs.existsSync(exe('cargo')) ? exe('cargo') : 'cargo', ['build', '--release'], { cwd: at('engine'), env });

step('Oberfläche bauen'); run(process.execPath, ['scripts/build-ui.mjs']);
console.log('\nFertig. Start: „XtraBattle starten.cmd“ doppelklicken oder „npm start“.');
