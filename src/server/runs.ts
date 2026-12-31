// Starts, pauses, resumes and restores laboratory runs. One run works at a
// time; its state is always on disk.
import { tx } from '../core/i18n.ts';
import type { Store } from '../core/db.ts';
import { locksOfGiven, openParts, problemsIn } from '../core/draft.ts';
import { loadFormat } from '../core/formats.ts';
import { check, freeLock, normalise } from '../core/locks.ts';
import { addNeeds, withTactics, type Tactic } from '../core/tactics.ts';
import { teamHash } from '../core/team.ts';
import type { Constraints, Team } from '../core/types.ts';
import type { Engine } from '../engine/client.ts';
import { rebuildPool } from '../meta/pool.ts';
import { Lab, LAB_DEFAULTS, type LabConfig, type LabSnapshot } from '../opt/lab.ts';
import type { Governor } from './governor.ts';

export class Runs {
  private db: Store; private e: Engine; private gov: Governor;
  lab: Lab | null = null;
  state: 'idle' | 'running' | 'pausing' | 'paused' = 'idle';
  private work: Promise<void> | null = null;
  private auto = false;
  error = '';
  onChange: (kind: string, data?: any) => void = () => {};

  constructor(db: Store, e: Engine, gov: Governor) {
    this.db = db; this.e = e; this.gov = gov;
    // A run that was working when the program ended is simply paused.
    db.run("UPDATE runs SET state='paused' WHERE state IN ('running','pausing')");
    setInterval(() => this.watch(), 2000).unref();
  }

  private watch(): void {
    if (this.gov.paused && this.state === 'running') { this.auto = true; this.log(this.lab!.runId, 'pause', tx`Paused automatically: ${this.gov.paused}.`); void this.pause(); }
    else if (!this.gov.paused && this.auto && this.state === 'paused' && this.lab) { this.auto = false; this.log(this.lab.runId, 'resume', tx`Resumed automatically.`); void this.resume(this.lab.runId); }
  }

  log(run: number, kind: string, text: string, data: any = {}): void {
    this.db.run('INSERT INTO run_events(run_id,ts,kind,text,data) VALUES(?,?,?,?,?)', run, Date.now(), kind, text, JSON.stringify(data));
    this.onChange('event', { run, kind, text });
  }

  private wire(lab: Lab, teamId: number): void {
    lab.onEvent = (kind, text, data) => {
      this.log(lab.runId, kind, text, data);
      if (kind === 'best') this.store(teamId, lab.runId, data.team, text, data);
      // The completed team becomes a version too, and the run's original.
      if (kind === 'filled') {
        this.keep(teamId, lab.runId, data.team, tx`Completed (run ${lab.runId})`, null);
        const r = JSON.parse(this.db.get('SELECT config FROM runs WHERE id=?', lab.runId)!.config);
        this.db.run('UPDATE runs SET config=? WHERE id=?', JSON.stringify({ ...r, original: data.team }), lab.runId);
      }
      // A version that failed its final test goes, unless it is in use already.
      if (kind === 'rollback') this.db.run('DELETE FROM versions WHERE team_id=? AND run_id=? AND hash=? AND id NOT IN (SELECT current FROM teams)', teamId, lab.runId, data.hash);
    };
  }

  /** The new best becomes a version of the team; the user's current version
   *  stays selected until they choose otherwise. */
  private store(teamId: number, runId: number, team: Team, text: string, data: any): void {
    const t = this.db.get('SELECT * FROM teams WHERE id=?', teamId);
    if (!t) return;
    const orig = JSON.parse(this.db.get('SELECT team FROM versions WHERE id=?', t.current)!.team) as Team;
    if (check(orig, team, normalise(JSON.parse(t.constraints), orig), t.format).length) { this.log(runId, 'warn', tx`A result no longer matches the current locks and was not saved as a version.`); return; }
    this.keep(teamId, runId, team, tx`Optimized (run ${runId})`, { diff: data.diff, se: data.se, games: data.games, rate: data.rate, change: data.change });
    this.onChange('version', { teamId, text });
  }

  private keep(teamId: number, runId: number, team: Team, label: string, stats: object | null): void {
    const t = this.db.get('SELECT current FROM teams WHERE id=?', teamId), h = teamHash(team);
    if (!t || this.db.get('SELECT 1 FROM versions WHERE team_id=? AND hash=?', teamId, h)) return;
    this.db.run('INSERT INTO versions(team_id,parent,hash,team,label,source,run_id,stats,created) VALUES(?,?,?,?,?,?,?,?,?)', teamId, t.current, h, JSON.stringify(team), label, 'lab', runId, stats && JSON.stringify(stats), Date.now());
  }

  /** Team, locks and tactics a run would start with. `hold`: what an
   *  unfinished team already names stays fixed. */
  plan(teamId: number, hold = true): { format: string; team: Team; c: Constraints; tactics: Tactic[] } {
    const t = this.db.get('SELECT * FROM teams WHERE id=?', teamId);
    if (!t) throw new Error(tx`Team not found.`);
    const f = loadFormat(t.format), tactics = (JSON.parse(t.tactics) as Tactic[]).filter((x) => x.on);
    let team = JSON.parse(this.db.get('SELECT team FROM versions WHERE id=?', t.current)!.team) as Team;
    let c: Constraints = normalise(JSON.parse(t.constraints), team);
    if (openParts(f, team, c)) {
      const bad = problemsIn(t.format, team);
      if (bad.length) throw new Error(tx`What you entered breaks a rule: ${bad[0]}`);
      const more = addNeeds(f, team, tactics), given = locksOfGiven(more);
      const locks = more.map((_, i) => c.locks[i] ?? freeLock());
      c = normalise({ ...c, locks: hold ? locks.map((l, i) => ({ species: true, item: l.item || given[i].item, ability: l.ability || given[i].ability, nature: l.nature || given[i].nature, points: l.points || given[i].points, moves: given[i].moves })) : locks }, more);
      team = more;
    }
    return { format: t.format, team, c: withTactics(c, team, tactics), tactics };
  }

  start(teamId: number, cfg: Partial<LabConfig> = {}, hold = true): number {
    if (this.state === 'running' || this.state === 'pausing') throw new Error(tx`An optimization is already running. Pause it first.`);
    const { format, team, c, tactics } = this.plan(teamId, hold), f = loadFormat(format);
    if (!this.db.get('SELECT 1 FROM opponents WHERE format=? AND active=1', format)) rebuildPool(this.db, format);
    const config: LabConfig = { ...LAB_DEFAULTS, ...cfg, seed: Date.now() % 1e9, ...(tactics.length ? { tactics } : {}) };
    const id = this.db.run("INSERT INTO runs(team_id,format,state,config,created,updated) VALUES(?,?,'running',?,?,?)", teamId, format, JSON.stringify({ config, original: team, constraints: c, ...(openParts(f, team, c) ? { draft: team } : {}) }), Date.now(), Date.now());
    const lab = new Lab(this.db, this.e, id, format, team, c, config);
    this.wire(lab, teamId);
    try { lab.init(); } catch (err) { this.db.run('DELETE FROM runs WHERE id=?', id); this.db.run('DELETE FROM candidates WHERE run_id=?', id); throw err; }
    this.lab = lab;
    this.log(id, 'start', tx`Optimization started.`);
    this.go();
    return id;
  }

  private load(id: number): Lab {
    const r = this.db.get('SELECT * FROM runs WHERE id=?', id);
    if (!r) throw new Error(tx`Run not found.`);
    const j = JSON.parse(r.config);
    const lab = new Lab(this.db, this.e, id, r.format, j.draft ?? j.original, j.constraints, { ...LAB_DEFAULTS, ...j.config });
    this.wire(lab, r.team_id);
    if (r.checkpoint) lab.restore(r.checkpoint); else lab.init();
    return lab;
  }

  /** Makes a stored run visible again without starting it. */
  open(id: number): void { if (this.state === 'running' || this.state === 'pausing') return; if (this.lab?.runId !== id) { this.lab = this.load(id); this.state = 'paused'; } }

  async resume(id: number): Promise<void> {
    if (this.state === 'running') return;
    await this.work;
    this.open(id);
    this.log(id, 'resume', tx`Resumed.`);
    this.go();
  }

  private go(): void {
    const lab = this.lab!;
    this.state = 'running'; this.error = ''; this.gov.active = true;
    this.db.run("UPDATE runs SET state='running' WHERE id=?", lab.runId);
    this.work = lab.run().catch((err) => { this.error = (err as Error).message; this.log(lab.runId, 'error', tx`Stopped because of an error: ${this.error}`); }).then(() => {
      this.state = 'paused'; this.gov.active = false;
      this.db.run("UPDATE runs SET state='paused', updated=? WHERE id=?", Date.now(), lab.runId);
      this.onChange('state');
    });
    this.onChange('state');
  }

  async pause(): Promise<void> {
    if (this.state !== 'running') return;
    this.state = 'pausing'; this.onChange('state');
    this.lab!.stop();
    await this.work;
  }

  /** Ends a run for good. Everything it found stays stored. */
  async finish(id: number): Promise<void> {
    if (this.lab?.runId === id) { await this.pause(); this.lab = null; this.state = 'idle'; }
    this.auto = false;
    this.db.run("UPDATE runs SET state='done', updated=? WHERE id=?", Date.now(), id);
    this.log(id, 'stop', tx`Finished.`);
  }

  snapshot(): LabSnapshot | null { return this.lab ? this.lab.snapshot(this.state) : null; }
  async shutdown(): Promise<void> { this.auto = false; await this.pause(); }
}
