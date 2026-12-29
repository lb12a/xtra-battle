// Collects everything the installed program needs into build/stage: the
// bundled server, the interface, the engine and the trimmed Showdown build.
import esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..'), at = (...p) => path.join(ROOT, ...p), out = (...p) => at('build/stage', ...p);
const exe = process.platform === 'win32' ? 'xtra-engine.exe' : 'xtra-engine', sd = 'vendor/pokemon-showdown';
const engine = process.env.XTRA_ENGINE_BUILD ?? at('engine/target/release', exe);
fs.rmSync(at('build/stage'), { recursive: true, force: true });
execFileSync(process.execPath, [at('scripts/build-ui.mjs')], { stdio: 'inherit' });
await esbuild.build({ entryPoints: [at('src/server/main.ts')], outfile: out('server.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24', legalComments: 'none', logLevel: 'warning' });

const copy = (from, to, keep = () => true) => fs.cpSync(at(from), out(to), { recursive: true, filter: (f) => !f.endsWith('.map') && keep(f.replaceAll('\\', '/')) });
copy('ui/dist', 'ui/dist'); copy('engine/models', 'engine/models');
fs.mkdirSync(out('engine/target/release'), { recursive: true }); fs.copyFileSync(engine, out('engine/target/release', exe)); fs.chmodSync(out('engine/target/release', exe), 0o755);
for (const d of ['sim', 'lib', 'config', 'data']) copy(`${sd}/dist/${d}`, `${sd}/dist/${d}`, (f) => !f.includes('/random-battles'));
fs.copyFileSync(at(sd, 'LICENSE'), out(sd, 'LICENSE')); fs.copyFileSync(at(sd, 'package.json'), out(sd, 'package.json'));
// The one package its random numbers need lies next to it, outside node_modules.
copy(`${sd}/node_modules/ts-chacha20`, `${sd}/dist/ts-chacha20`);
const prng = out(sd, 'dist/sim/prng.js'), code = fs.readFileSync(prng, 'utf8');
if (!code.includes('require("ts-chacha20")')) throw new Error('prng.js looks different than expected');
fs.writeFileSync(prng, code.replace('require("ts-chacha20")', 'require("../ts-chacha20/build/src/chacha20.js")'));
fs.copyFileSync(at('build/icon.png'), out('icon.png'));
for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) fs.copyFileSync(at(f), out(f));
const size = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((a, x) => a + (x.isDirectory() ? size(path.join(d, x.name)) : fs.statSync(path.join(d, x.name)).size), 0);
console.log(`build/stage: ${(size(at('build/stage')) / 1e6).toFixed(0)} MB`);
