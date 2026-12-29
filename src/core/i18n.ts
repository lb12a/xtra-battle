// Texts are written in English in the code; German comes from the dictionary.
import { DE } from './de.ts';

export type Lang = 'en' | 'de';
let lang: Lang = typeof document !== 'undefined' && localStorage.getItem('lang') === 'de' ? 'de' : 'en';
export const setLang = (l: unknown): void => { lang = l === 'de' ? 'de' : 'en'; };
export const getLang = (): Lang => lang;
export const locale = (): string => (lang === 'de' ? 'de-DE' : 'en-US');

/** tx`Round ${n}` looks up "Round {0}" and fills in the values. */
export function tx(s: TemplateStringsArray, ...v: unknown[]): string {
  const key = s.reduce((a, x, i) => (i ? `${a}{${i - 1}}${x}` : x), '');
  return (lang === 'de' ? DE[key] ?? key : key).replace(/\{(\d)\}/g, (_, i) => String(v[Number(i)]));
}
/** A fixed name that is stored in English: team types, islands, phases, labels. */
export function tr(s: string): string {
  if (lang === 'en') return s;
  if (DE[s]) return DE[s];
  if (s.startsWith('Type ')) return `Typ ${tr(s.slice(5))}`;
  return s.includes(' + ') ? s.split(' + ').map(tr).join(' + ') : s;
}
export const num = (x: number, d = 0): string => x.toLocaleString(locale(), { minimumFractionDigits: d, maximumFractionDigits: d });
/** 0.692 as "69%" or "69 %". */
export const share = (x: number, d = 0): string => `${num(100 * x, d)}${lang === 'de' ? ' %' : '%'}`;
