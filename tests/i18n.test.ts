// Every text the interface can show in English must have a German version.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { DE } from '../src/core/de.ts';
import { setLang, share, tr, tx } from '../src/core/i18n.ts';

const root = path.resolve(import.meta.dirname, '..');
const files = [...fs.globSync('src/**/*.ts', { cwd: root }), ...fs.globSync('ui/*.tsx', { cwd: root })].filter((f) => !/de\.ts$|legacy\.ts$/.test(f));

export function keys(): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    const sf = ts.createSourceFile(f, fs.readFileSync(path.join(root, f), 'utf8'), ts.ScriptTarget.Latest, true, f.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const walk = (n: ts.Node): void => {
      if (ts.isTaggedTemplateExpression(n) && n.tag.getText() === 'tx') {
        const q = n.template;
        out.set(ts.isNoSubstitutionTemplateLiteral(q) ? q.text : q.head.text + q.templateSpans.map((s, i) => `{${i}}${s.literal.text}`).join(''), f);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return out;
}

test('every interface text has a German version', () => {
  const missing = [...keys()].filter(([k]) => DE[k] === undefined && /[a-z]{2}/i.test(k.replace(/\{\d\}/g, ''))).map(([k, f]) => `${f}: ${k}`);
  if (process.env.I18N_DUMP) fs.writeFileSync(process.env.I18N_DUMP, missing.join('\n'));
  assert.deepEqual(missing, []);
});

test('placeholders survive the translation', () => {
  for (const [en, de] of Object.entries(DE)) assert.deepEqual([...new Set(de.match(/\{\d\}/g) ?? [])].sort(), [...new Set(en.match(/\{\d\}/g) ?? [])].sort(), en);
});

test('values are filled in once and numbers follow the language', () => {
  assert.equal(tx`Round ${'{0}'}`, 'Round {0}');
  assert.equal(share(0.692, 1), '69.2%');
  setLang('de');
  assert.equal(share(0.692, 1), '69,2 %'); assert.equal(tr('Tailwind + Sun'), 'Rückenwind + Sonne');
  setLang('en');
  assert.equal(tr('Tailwind + Sun'), 'Tailwind + Sun');
});

test('every fixed name has a German version', async () => {
  const [{ ISLANDS, PHASES }, { OPS }, { ROLE_LABEL }, { CATEGORY_LABEL }, { PRESETS }, { PROVIDERS }] = await Promise.all([import('../src/opt/lab.ts'), import('../src/opt/operators.ts'), import('../src/meta/archetype.ts'), import('../src/meta/pool.ts'), import('../src/server/governor.ts'), import('../src/meta/providers.ts')]);
  const tell = [...fs.readFileSync(path.join(root, 'ui/arena.tsx'), 'utf8').matchAll(/^ {2}'[^']+': '([^']+)',$/gm)].map((m) => m[1]);
  assert.equal(tell.length, PHASES.length + 3);
  const names = [...PHASES, ...ISLANDS.flatMap((i) => [i.name, i.goal]), ...Object.values(OPS), ...Object.values(ROLE_LABEL), ...Object.values(CATEGORY_LABEL), ...PRESETS.flatMap((p) => [p.label, p.note]), ...PROVIDERS.map((p) => p.label), ...tell, 'Preparing', 'Measuring the original team', 'Completing your team', 'Stopped'];
  assert.deepEqual(names.filter((x) => !DE[x]), []);
});
