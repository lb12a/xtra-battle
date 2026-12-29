// Names stored by early versions, which were German. Used once when an old
// database or checkpoint is opened.
const WORDS: [string, string][] = [
  ['Rückenwind', 'Tailwind'], ['Bizarroraum', 'Trick Room'], ['Sandsturm', 'Sandstorm'], ['Regen', 'Rain'], ['Sonne', 'Sun'], ['Schnee', 'Snow'], ['Grasfeld', 'Grassy Terrain'], ['Psychofeld', 'Psychic Terrain'], ['Elektrofeld', 'Electric Terrain'], ['Nebelfeld', 'Misty Terrain'], ['Abgesang', 'Perish Song'], ['Aufbau', 'Setup'],
];
const ISLANDS: Record<string, string> = { Feinschliff: 'Fine-tuning', Struktur: 'Structure', Kombinationen: 'Combinations', 'Radikaler Umbau': 'Radical rebuild', Außenseiter: 'Outsiders', 'Verlust-Reparatur': 'Loss repair' };
export const englishName = (s: string): string => WORDS.reduce((a, [de, en]) => a.replaceAll(de, en), s);
const nested = (col: string): string => WORDS.reduce((a, [de, en]) => `REPLACE(${a},'${de}','${en}')`, col);
export const RENAME_SQL = `UPDATE opponents SET archetype=${nested('archetype')};
UPDATE sources SET label=CASE id WHEN 'smogon' THEN 'Smogon statistics' WHEN 'limitless' THEN 'Limitless tournaments' ELSE 'Showdown replays' END;`;

export function upgradeCheckpoint(j: any): any {
  if (j.v !== 1) return j;
  const keys = (o: any, f: (k: string) => string) => Object.fromEntries(Object.entries(o).map(([k, v]) => [f(k), v]));
  j.groups = j.groups.map(englishName);
  j.archive = j.archive.map(([k, e]: [string, any]) => [englishName(k), e]);
  if (j.ib) j.ib = j.ib.arms ? { ...j.ib, arms: keys(j.ib.arms, (k) => ISLANDS[k] ?? k) } : keys(j.ib, (k) => ISLANDS[k] ?? k);
  j.weak = (j.weak ?? []).map((w: any) => ({ ...w, key: englishName(w.key), ...(w.archetype ? { archetype: englishName(w.archetype) } : {}) }));
  return { ...j, v: 2 };
}
