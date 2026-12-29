// Differential test: the fast engine plays a battle in Showdown's random
// stream, the reference simulator replays the same choices, and both battle
// logs must agree line by line.
import { BattleStream } from '../core/ps.ts';
import type { Engine } from './client.ts';

export interface Divergence { a: string; b: string; seed: number; psSeed: number[]; line: number; fast: string; reference: string; before: string[] }
export interface VerifyReport { format: string; battles: number; identical: number; turns: number; diverged: Divergence[]; failed: string[]; ms: number }

const skip = /^\|(?:t:|debug|player|teamsize|gametype|gen|tier|rule|rated|raw|html|uhtml|inactive|-?message|request|c\||poke|clearpoke|teampreview|showteam|start|j|n|l|name|)(?:\||$)/;

/** What must be equal: everything a player can see happen, HP included. */
export function comparable(lines: string[]): string[] {
  const out: string[] = [];
  let go = false;
  for (const raw of lines) {
    const l = raw.trimEnd();
    if (l === '|start' || l.startsWith('|start|')) { go = true; continue; }
    if (!go || !l || l === '|' || skip.test(l)) continue;
    out.push(l.replace(/(p[12][ab]?): [^|\]]*/g, '$1').replace(/, shiny/g, ''));
  }
  return out;
}

export async function referenceLog(format: string, seed: string, teams: [string, string], inputs: [number, string][]): Promise<{ log: string[]; errors: string[] }> {
  const s = new BattleStream({ debug: false, noCatch: true, keepAlive: true });
  const log: string[] = [], errors: string[] = [];
  const reader = (async () => {
    for await (const chunk of s) {
      const [type, ...rest] = String(chunk).split('\n');
      if (type === 'update') {
        // A split block carries the exact line for its owner, then the public one.
        for (let i = 0; i < rest.length; i++) {
          if (rest[i].startsWith('|split|')) { log.push(rest[i + 1]); i += 2; } else log.push(rest[i]);
        }
      } else if (type === 'sideupdate' && rest[1]?.startsWith('|error|')) errors.push(rest.join(' '));
    }
  })();
  s.write(`>start ${JSON.stringify({ formatid: format, seed })}`);
  s.write(`>player p1 ${JSON.stringify({ name: 'p1', team: teams[0] })}`);
  s.write(`>player p2 ${JSON.stringify({ name: 'p2', team: teams[1] })}`);
  try {
    for (const [side, c] of inputs) s.write(`>p${side} ${c}`);
  } catch (e) { errors.push(`Showdown threw: ${(e as Error).message}`); s.battle?.sendUpdates(); }
  await new Promise((r) => setImmediate(r));
  s.writeEnd();
  await reader;
  return { log, errors };
}

export async function verifyEngine(e: Engine, format: string, teams: string[], battles: number, agents: string[], seed = 1, tick?: (done: number) => void): Promise<VerifyReport> {
  const t0 = Date.now();
  const rep: VerifyReport = { format, battles: 0, identical: 0, turns: 0, diverged: [], failed: [], ms: 0 };
  const one = async (k: number) => {
    let x = (seed * 2654435761 + k * 40503) >>> 0;
    const r = () => { x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0; return x; };
    const psSeed = [r() & 0xffff, r() & 0xffff, r() & 0xffff, r() & 0xffff];
    const a = teams[r() % teams.length], b = teams[r() % teams.length];
    try {
      const f = await e.send({ op: 'trace', format, a, b, agent: agents[k % agents.length], psSeed, seed: seed + k });
      if (!f.finished) throw new Error('battle passed the turn limit');
      const ref = await referenceLog(format, `gen5,${psSeed.map((n) => n.toString(16).padStart(4, '0')).join('')}`, [a, b], f.inputs);
      const [p, q] = [comparable(f.log), comparable(ref.log)];
      rep.battles++;
      rep.turns += f.turns;
      let i = 0;
      while (i < Math.max(p.length, q.length) && p[i] === q[i]) i++;
      if (i === p.length && i === q.length && !ref.errors.length) rep.identical++;
      else rep.diverged.push({ a, b, seed: seed + k, psSeed, line: i, fast: p[i] ?? '(end)', reference: q[i] ?? `(end) ${ref.errors[0] ?? ''}`, before: q.slice(Math.max(0, i - 6), i) });
    } catch (err) { rep.failed.push((err as Error).message); }
    tick?.(rep.battles + rep.failed.length);
  };
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => { while (next < battles) await one(next++); }));
  rep.ms = Date.now() - t0;
  return rep;
}
