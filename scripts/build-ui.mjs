import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..'), out = path.join(root, 'ui/dist');
fs.mkdirSync(out, { recursive: true });
const opts = { entryPoints: [path.join(root, 'ui/app.tsx'), path.join(root, 'ui/app.css')], outdir: out, bundle: true, minify: !process.argv.includes('--dev'), format: 'esm', target: 'es2022', jsx: 'automatic', jsxImportSource: 'preact', logLevel: 'warning', legalComments: 'none' };
if (process.argv.includes('--watch')) { const c = await esbuild.context(opts); await c.watch(); } else await esbuild.build(opts);
fs.copyFileSync(path.join(root, 'ui/index.html'), path.join(out, 'index.html'));
fs.copyFileSync(path.join(root, 'ui/icon.svg'), path.join(out, 'icon.svg'));
