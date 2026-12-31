//! A worker process: reads one JSON request per line on stdin, writes one JSON
//! answer per line on stdout. Games run on a pool whose size and duty cycle
//! the resource governor changes while it runs.

mod ctx;
mod game;
mod info;
mod lab;
mod net;
mod policy;
mod pool;
mod search;
mod tactic;

use game::{Observer, Outcome, Playbook, Record, Setup, Step};
use net::{ActSample, Model, Sample};
use pikapro::state::SideId;
use pikapro::{Battle, Choice, Format, Seed, SlotAction, Target, Team};
use pikapro_protocol::{Perspective, Renderer};
use pool::{Job, Pool};
use search::{Agent, Kind, Plan, Preview};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

fn emit(v: &Value) {
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{v}");
    let _ = o.flush();
}

fn fail(id: &Value, e: impl std::fmt::Display) {
    emit(&json!({"id": id, "error": e.to_string()}));
}

/// Team-preview solutions by everything they depend on. Emptied when full.
type PreviewCache = Arc<Mutex<HashMap<u128, Option<Arc<Preview>>>>>;

struct Shared {
    models: RwLock<HashMap<String, Arc<Model>>>,
    tables: RwLock<HashMap<usize, Arc<info::Tables>>>,
    replay: Mutex<Vec<Sample>>,
    previews: PreviewCache,
    threads: AtomicUsize,
}

impl Shared {
    fn tables(&self, f: &Format) -> Arc<info::Tables> {
        let k = std::ptr::from_ref(f.dex) as usize;
        if let Some(t) = self.tables.read().unwrap().get(&k) {
            return t.clone();
        }
        self.tables.write().unwrap().entry(k).or_insert_with(|| Arc::new(info::Tables::build(f.dex))).clone()
    }

    fn agent(&self, v: &Value) -> Result<(Kind, Arc<Model>), String> {
        let (kind, model) = match v {
            Value::String(s) => (s.as_str(), "current"),
            _ => (v["kind"].as_str().unwrap_or("search"), v["model"].as_str().unwrap_or("current")),
        };
        let kind = search::kind_by_name(kind).ok_or_else(|| format!("unknown agent {kind}"))?;
        let m = self.models.read().unwrap().get(model).cloned().ok_or_else(|| format!("unknown model {model}"))?;
        Ok((kind, m))
    }
}

fn format_of(v: &Value) -> Result<Format, String> {
    let id = v["format"].as_str().ok_or("format missing")?;
    Format::by_id(id).ok_or_else(|| format!("the fast engine does not support {id}"))
}

fn team_of(text: &str, f: &Format) -> Result<Team, String> {
    let s = pikapro_protocol::unpack_team(text, f).map_err(|e| e.to_string())?;
    Ok(s.team)
}

fn teams_of(v: &Value, f: &Format) -> Result<Vec<Team>, String> {
    v["teams"].as_array().ok_or("teams missing")?.iter().enumerate().map(|(i, t)| team_of(t.as_str().unwrap_or(""), f).map_err(|e| format!("team {i}: {e}"))).collect()
}

fn validate(f: &Format, text: &str) -> Vec<String> {
    let s = match pikapro_protocol::unpack_team(text, f) {
        Ok(s) => s,
        Err(e) => return vec![e.to_string()],
    };
    let info: Vec<_> = s.team.sets.iter().zip(&s.extras).map(|(set, x)| pikapro_validate::SetInfo::new(set, &x.name, x.shiny)).collect();
    pikapro_validate::check_preset(f, &s.team, &info).messages
}

#[derive(Default)]
struct Tally {
    w: u32,
    l: u32,
    t: u32,
    unfinished: u32,
    errors: u32,
    turns: u64,
    own_plans: HashMap<(u8, u8), [u32; 2]>,
    foe_plans: HashMap<(u8, u8), [u32; 2]>,
    leads: HashMap<(u8, u8), [u32; 2]>,
    /// (foe id, move, own id) -> count, HP share sum, from full HP
    lost: HashMap<(u8, u16, u8), (u32, f32, u32)>,
    /// (own id, move, foe id) -> count
    won: HashMap<(u8, u16, u8), u32>,
    dealt: [f64; 6],
    brought: [[u32; 2]; 6],
    alive: [u32; 6],
    speed: [[[u32; 2]; 6]; 6],
    lost_seeds: Vec<u32>,
    /// By tactic: games in force, then wins, losses and ties of the games in
    /// which it was played, and in how many of them each step came up.
    tactics: Vec<([u32; 4], Vec<u32>)>,
}

fn hash64(v: &impl Hash) -> u64 {
    let mut h = std::hash::DefaultHasher::new();
    v.hash(&mut h);
    h.finish()
}

fn hash128(v: &impl Hash) -> u128 {
    u128::from(hash64(&(1u8, v))) << 64 | u128::from(hash64(&(2u8, v)))
}

struct Matchup {
    a: usize,
    b: usize,
    n: u32,
    seed: u64,
    plan: Option<Plan>,
    foe_plan: Option<Plan>,
    previews: OnceLock<Result<[Option<Arc<Preview>>; 2], String>>,
    /// The tactics of side `a`; `b` never has any.
    book: Playbook,
    tally: Mutex<Tally>,
}

struct EvalJob {
    id: Value,
    prio: i64,
    detail: bool,
    format: Format,
    teams: Vec<Team>,
    /// Hash of each team's text, and what the rest of a preview depends on.
    keys: Vec<u64>,
    base: [u64; 2],
    cache: PreviewCache,
    matchups: Vec<Matchup>,
    /// Matchup and game number of every piece of work: the first game of each
    /// matchup, then the second. Threads would otherwise all wait for the
    /// preview of one matchup, and a cancelled job would be lopsided.
    order: Vec<(u32, u32)>,
    total: u32,
    agents: [(Kind, Arc<Model>); 2],
    tables: Arc<info::Tables>,
    empty: Playbook,
    next: AtomicUsize,
    done: AtomicUsize,
    cancelled: AtomicBool,
    started: std::time::Instant,
}

impl EvalJob {
    fn game(&self, mi: usize, k: u32) -> Result<(Outcome, bool), String> {
        let m = &self.matchups[mi];
        let ag = [0, 1].map(|i| Agent { kind: self.agents[i].0, model: &self.agents[i].1, t: &self.tables });
        let (ta, tb) = (&self.teams[m.a], &self.teams[m.b]);
        let pv = m
            .previews
            .get_or_init(|| {
                let key = |i: usize| hash128(&(self.base[i], self.keys[m.a], self.keys[m.b], i));
                let known = [0, 1].map(|i| self.cache.lock().unwrap().get(&key(i)).cloned());
                if let [Some(x), Some(y)] = known {
                    return Ok([x, y]);
                }
                let r = game::previews(&self.format, [ta, tb], [&ag[0], &ag[1]])?;
                let mut c = self.cache.lock().unwrap();
                if c.len() > 60_000 {
                    c.clear();
                }
                for (i, p) in r.iter().enumerate() {
                    c.insert(key(i), p.clone());
                }
                Ok(r)
            })
            .as_ref()
            .map_err(Clone::clone)?;
        let swap = k % 2 == 1;
        let pick = |x: [Option<Plan>; 2]| if swap { [x[1], x[0]] } else { x };
        let s = Setup {
            format: &self.format,
            teams: if swap { [tb, ta] } else { [ta, tb] },
            agents: if swap { [&ag[1], &ag[0]] } else { [&ag[0], &ag[1]] },
            seed: m.seed.wrapping_add(k as u64),
            plans: pick([m.plan, m.foe_plan]),
            previews: if swap { [pv[1].clone(), pv[0].clone()] } else { pv.clone() },
            showdown_seed: None,
            tactics: if swap { [&self.empty, &m.book] } else { [&m.book, &self.empty] },
        };
        game::play(&s, Observer::None).map(|o| (o, swap))
    }

    fn report(&self) -> Value {
        let ms: Vec<Value> = self
            .matchups
            .iter()
            .map(|m| {
                let t = m.tally.lock().unwrap();
                let mut o = json!({"a": m.a, "b": m.b, "w": t.w, "l": t.l, "t": t.t, "unfinished": t.unfinished, "errors": t.errors, "turns": t.turns});
                if !m.book.list.is_empty() {
                    o["tactics"] = t.tactics.iter().map(|(g, st)| json!([g[0], g[1], g[2], g[3], st])).collect::<Vec<_>>().into();
                }
                if self.detail {
                    let ids = |mask: u8| (0..6).filter(|x| mask >> x & 1 == 1).collect::<Vec<u8>>();
                    let plans = |h: &HashMap<(u8, u8), [u32; 2]>| h.iter().map(|((l, all), g)| json!([ids(*l), ids(all & !l), g[0], g[1]])).collect::<Vec<_>>();
                    let mv = |x: u16| self.format.dex.move_(pikapro_data::MoveId(x)).name;
                    o["ownPlans"] = plans(&t.own_plans).into();
                    o["foePlans"] = plans(&t.foe_plans).into();
                    o["leads"] = t.leads.iter().map(|((x, y), g)| json!([ids(*x), ids(*y), g[0], g[1]])).collect::<Vec<_>>().into();
                    o["lost"] = t.lost.iter().map(|((f, m, o), v)| json!([f, mv(*m), o, v.0, v.1 / v.0 as f32, v.2])).collect::<Vec<_>>().into();
                    o["won"] = t.won.iter().map(|((x, m, f), n)| json!([x, mv(*m), f, n])).collect::<Vec<_>>().into();
                    o["dealt"] = json!(t.dealt);
                    o["brought"] = json!(t.brought);
                    o["alive"] = json!(t.alive);
                    o["speed"] = json!(t.speed);
                    o["lostSeeds"] = json!(t.lost_seeds);
                    if let Some(Ok(p)) = m.previews.get() {
                        o["preview"] = p.iter().map(|p| p.as_ref().map_or(Value::Null, |p| json!({"value": p.value, "own": p.own.iter().map(|(x, q)| json!([x.ids(), q])).collect::<Vec<_>>(), "foe": p.foe.iter().map(|(x, q)| json!([x.ids(), q])).collect::<Vec<_>>()}))).collect::<Vec<_>>().into();
                    }
                }
                o
            })
            .collect();
        json!({"id": self.id, "ok": true, "cancelled": self.cancelled.load(Ordering::Relaxed), "ms": self.started.elapsed().as_millis() as u64, "matchups": ms})
    }
}

impl Job for EvalJob {
    fn id(&self) -> &Value {
        &self.id
    }
    fn prio(&self) -> i64 {
        self.prio
    }
    fn take(&self) -> Option<usize> {
        let k = self.next.fetch_add(1, Ordering::Relaxed);
        (k < self.total as usize).then_some(k)
    }
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
    fn run(&self, k: usize) {
        if !self.cancelled.load(Ordering::Relaxed) {
            let (mi, g) = (self.order[k].0 as usize, self.order[k].1);
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.game(mi, g)));
            let mut t = self.matchups[mi].tally.lock().unwrap();
            match r {
                Ok(Ok((o, swap))) => tally(&mut t, &o, swap, g, self.detail),
                _ => t.errors += 1,
            }
        }
        if self.done.fetch_add(1, Ordering::AcqRel) + 1 == self.total as usize {
            emit(&self.report());
        }
    }
}

fn tally(t: &mut Tally, o: &Outcome, swap: bool, k: u32, detail: bool) {
    if !o.finished {
        t.unfinished += 1;
        return;
    }
    let me = swap as usize;
    let won = o.winner.map(|w| w as usize == me);
    match won {
        Some(true) => t.w += 1,
        Some(false) => t.l += 1,
        None => t.t += 1,
    }
    t.turns += o.turns as u64;
    let (on, used, steps) = &o.tactics[me];
    if t.tactics.len() < steps.len() {
        t.tactics.resize(steps.len(), Default::default());
    }
    for (i, st) in steps.iter().enumerate() {
        let (g, n) = &mut t.tactics[i];
        g[0] += (on >> i & 1).max(used >> i & 1);
        if used >> i & 1 == 1 {
            g[match won {
                Some(true) => 1,
                Some(false) => 2,
                None => 3,
            }] += 1;
            n.resize(tactic::MAX_STEPS, 0);
            for (k, c) in n.iter_mut().enumerate() {
                *c += st >> k & 1;
            }
        }
    }
    if !detail {
        return;
    }
    let w = (won == Some(true)) as u32;
    let mut lm = [0u8; 2];
    for (q, s) in [me, 1 - me].into_iter().enumerate() {
        if let Some(p) = &o.plans[s] {
            let h = if q == 0 { &mut t.own_plans } else { &mut t.foe_plans };
            let e = h.entry((p.lead_mask(), p.mask())).or_default();
            e[0] += 1;
            e[1] += w;
            lm[q] = p.lead_mask();
            if q == 0 {
                for &x in p.ids() {
                    t.brought[x as usize][0] += 1;
                    t.brought[x as usize][1] += w;
                    t.alive[x as usize] += (o.survived[s] >> x & 1) as u32;
                }
            }
        }
    }
    let e = t.leads.entry((lm[0], lm[1])).or_default();
    e[0] += 1;
    e[1] += w;
    for x in 0..6 {
        t.dealt[x] += o.dealt[me][x] as f64;
        for y in 0..6 {
            let v = if swap { o.speed[y][x] } else { o.speed[x][y] };
            t.speed[x][y][0] += v[swap as usize] as u32;
            t.speed[x][y][1] += v[1 - swap as usize] as u32;
        }
    }
    for ko in &o.kos {
        let Some((s, id, mv)) = ko.by else { continue };
        if ko.victim_side as usize == me && s as usize != me {
            let e = t.lost.entry((id, mv.0, ko.victim)).or_default();
            e.0 += 1;
            e.1 += ko.from;
            e.2 += (ko.from > 0.99) as u32;
        } else if ko.victim_side as usize != me && s as usize == me {
            *t.won.entry((id, mv.0, ko.victim)).or_default() += 1;
        }
    }
    if won == Some(false) && t.lost_seeds.len() < 4 {
        t.lost_seeds.push(k);
    }
}

fn plan_of(v: &Value, f: &Format) -> Option<Plan> {
    let ids: Vec<u8> = v.as_array()?.iter().filter_map(|x| x.as_u64().map(|x| x as u8)).collect();
    Plan::from_ids(&ids, f.active_per_side())
}

fn eval_job(sh: &Shared, v: &Value) -> Result<Option<EvalJob>, String> {
    let format = format_of(v)?;
    let teams = teams_of(v, &format)?;
    for (i, t) in teams.iter().enumerate() {
        t.validate(&format).map_err(|e| format!("team {i}: {e}"))?;
    }
    let list = Arc::new(tactic::read(&v["tactics"], &format)?);
    let mut total = 0;
    let mut matchups: Vec<Matchup> = vec![];
    for m in v["matchups"].as_array().ok_or("matchups missing")? {
        let g = |k: &str| m[k].as_u64().unwrap_or(0);
        let (a, b, n) = (g("a") as usize, g("b") as usize, g("n") as u32);
        if a >= teams.len() || b >= teams.len() {
            return Err("matchup names a team that isn't there".into());
        }
        if n == 0 {
            continue;
        }
        total += n;
        matchups.push(Matchup { a, b, n, seed: g("seed"), plan: plan_of(&m["planA"], &format), foe_plan: plan_of(&m["planB"], &format), previews: OnceLock::new(), book: Playbook::new(list.clone()), tally: Mutex::default() });
    }
    let ag = v["agents"].as_array().ok_or("agents missing")?;
    let agents = [sh.agent(ag.first().unwrap_or(&Value::Null))?, sh.agent(ag.get(1).or(ag.first()).unwrap_or(&Value::Null))?];
    debug_assert_eq!(matchups.iter().map(|m| m.n).sum::<u32>(), total);
    if total == 0 {
        return Ok(None);
    }
    let most = matchups.iter().map(|m| m.n).max().unwrap_or(0);
    let order = (0..most).flat_map(|g| matchups.iter().enumerate().filter(move |(_, m)| g < m.n).map(move |(i, _)| (i as u32, g))).collect();
    Ok(Some(EvalJob {
        id: v["id"].clone(),
        prio: v["prio"].as_i64().unwrap_or(0),
        detail: v["detail"].as_bool().unwrap_or(false),
        tables: sh.tables(&format),
        keys: v["teams"].as_array().into_iter().flatten().map(|t| hash64(&t.as_str())).collect(),
        base: [0, 1].map(|i| hash64(&(v["format"].as_str(), agents[i].0, agents[i].1.fingerprint()))),
        cache: sh.previews.clone(),
        format,
        teams,
        matchups,
        order,
        total,
        agents,
        empty: Playbook::default(),
        next: AtomicUsize::new(0),
        done: AtomicUsize::new(0),
        cancelled: AtomicBool::new(false),
        started: std::time::Instant::now(),
    }))
}

/// Self-play for training, then the training itself on the last worker.
struct TrainJob {
    id: Value,
    sh: Arc<Shared>,
    format: Format,
    teams: Vec<Team>,
    games: usize,
    kind: Kind,
    model: Arc<Model>,
    /// Where learning continues from; the games come from `model`.
    init: Arc<Model>,
    tables: Arc<info::Tables>,
    seed: u64,
    out: String,
    epochs: usize,
    mix: f32,
    next: AtomicUsize,
    done: AtomicUsize,
    cancelled: AtomicBool,
    rec: Mutex<(Vec<Vec<Sample>>, Vec<ActSample>, u32)>,
    /// Four games in a row share a pairing and this solution.
    previews: Vec<OnceLock<[Option<Arc<Preview>>; 2]>>,
}

const REPLAY_CAP: usize = 700_000;

impl TrainJob {
    fn train(&self) {
        let (games, acts, finished) = std::mem::take(&mut *self.rec.lock().unwrap());
        if self.cancelled.load(Ordering::Relaxed) || games.len() < 20 {
            return emit(&json!({"id": self.id, "ok": true, "cancelled": true}));
        }
        // Whole games are held out, never single positions of one.
        let cut = games.len() / 10;
        let hold: Vec<Sample> = games[..cut].iter().flatten().cloned().collect();
        let fresh: Vec<Sample> = games[cut..].iter().flatten().cloned().collect();
        let mut m = (*self.init).clone();
        let mut buf = self.sh.replay.lock().unwrap();
        let positions = fresh.len();
        buf.extend(fresh);
        if buf.len() > REPLAY_CAP {
            let d = buf.len() - REPLAY_CAP;
            buf.drain(..d);
        }
        let h: Vec<&Sample> = hold.iter().collect();
        let before = if m.trained { net::loss(&m, &h) } else { (core::f32::consts::LN_2, 0.5) };
        let threads = self.sh.threads.load(Ordering::Relaxed).max(1);
        net::train(&mut m, &buf, &net::TrainOpts { epochs: self.epochs, batch: 512, lr: if self.init.trained { 6e-4 } else { 1.5e-3 }, mix: if self.model.trained { self.mix } else { 0.0 }, threads, seed: self.seed });
        let after = net::loss(&m, &h);
        let ce = net::train_prior(&mut m.pol, &acts, 3, 0.02);
        let ok = m.w.iter().chain(&m.pol).all(|x| x.is_finite());
        if !ok {
            return fail(&self.id, "training diverged; model discarded");
        }
        if let Err(e) = m.save(&self.out) {
            return fail(&self.id, e);
        }
        emit(&json!({"id": self.id, "ok": true, "games": finished, "positions": positions, "buffer": buf.len(), "holdout": hold.len(),
            "lossBefore": before.0, "lossAfter": after.0, "accBefore": before.1, "accAfter": after.1, "priorBefore": ce.0, "priorAfter": ce.1, "path": self.out}));
    }
}

impl Job for TrainJob {
    fn id(&self) -> &Value {
        &self.id
    }
    fn prio(&self) -> i64 {
        0
    }
    fn take(&self) -> Option<usize> {
        let k = self.next.fetch_add(1, Ordering::Relaxed);
        (k < self.games).then_some(k)
    }
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
    fn run(&self, k: usize) {
        if !self.cancelled.load(Ordering::Relaxed) {
            // Neighbouring pieces of work belong to different pairings, so no
            // thread waits for another one's preview.
            let groups = self.games / 4;
            let k = (k % groups) * 4 + k / groups;
            let (group, n) = (k / 4, self.teams.len() as u32);
            let mut r = pikapro::BattleRng::new(Seed::fast(self.seed.wrapping_add(group as u64 * 7919)));
            let (x, y) = (r.random(n) as usize, r.random(n) as usize);
            let a = Agent { kind: self.kind, model: &self.model, t: &self.tables };
            let mut rec = Record::default();
            // Random plans in a quarter of the games keep the data broad.
            let plan = |r: &mut pikapro::BattleRng, t: &Team| {
                let f = &self.format;
                let p = search::plans(t.sets.len(), f.team_preview.brought(t.sets.len()), f.active_per_side());
                Some(p[r.random(p.len() as u32) as usize])
            };
            let teams = [&self.teams[x], &self.teams[y]];
            let previews = self.previews[group].get_or_init(|| game::previews(&self.format, teams, [&a, &a]).unwrap_or_default()).clone();
            let plans = if k % 4 == 0 { [plan(&mut r, teams[0]), plan(&mut r, teams[1])] } else { [None, None] };
            let none = Playbook::default();
            let s = Setup { format: &self.format, teams, agents: [&a, &a], seed: self.seed.wrapping_add(k as u64), plans, previews, showdown_seed: None, tactics: [&none, &none] };
            let o = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| game::play(&s, Observer::Record(&mut rec))));
            if matches!(&o, Ok(Ok(o)) if o.finished) {
                let mut g = self.rec.lock().unwrap();
                g.0.push(rec.positions);
                if k % 3 == 1 {
                    g.1.append(&mut rec.acts);
                }
                g.2 += 1;
            }
        }
        if self.done.fetch_add(1, Ordering::AcqRel) + 1 == self.games {
            self.train();
        }
    }
}

/// One-off work that should not block the reader.
struct Task {
    id: Value,
    f: Mutex<Option<Box<dyn FnOnce() -> Result<Value, String> + Send>>>,
}

impl Job for Task {
    fn id(&self) -> &Value {
        &self.id
    }
    fn prio(&self) -> i64 {
        100
    }
    fn take(&self) -> Option<usize> {
        self.f.lock().unwrap().is_some().then_some(0)
    }
    fn cancel(&self) {}
    fn run(&self, _: usize) {
        let Some(f) = self.f.lock().unwrap().take() else { return };
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
            Ok(Ok(mut v)) => {
                v["id"] = self.id.clone();
                v["ok"] = true.into();
                emit(&v);
            }
            Ok(Err(e)) => fail(&self.id, e),
            Err(_) => fail(&self.id, "internal error in the engine"),
        }
    }
}

fn describe(b: &Battle, side: SideId, c: &Choice) -> Value {
    let dex = b.format().dex;
    let name = |s: SideId, k: usize| b.state().side(s).team.get(k).map_or("?", |p| dex.species(p.species).name);
    let Choice::Actions(acts) = c else { return Value::Null };
    acts.iter()
        .take(b.format().active_per_side())
        .enumerate()
        .map(|(slot, a)| {
            let user = b.state().side(side).active[slot].map(|k| name(side, k as usize));
            match a {
                SlotAction::Pass => json!({"t": "pass"}),
                SlotAction::Switch(k) => json!({"t": "switch", "user": user, "to": name(side, *k as usize)}),
                SlotAction::Move { index, target, gimmick } => {
                    let mv = b.state().side(side).active(slot).and_then(|p| p.moves.get(*index as usize)).map(|m| dex.move_(m.id).name);
                    let to = target.and_then(|t| match t {
                        Target::Foe(q) => b.state().side(side.foe()).active[q as usize].map(|k| json!({"foe": true, "name": name(side.foe(), k as usize)})),
                        Target::Ally(q) => b.state().side(side).active[q as usize].map(|k| json!({"foe": false, "name": name(side, k as usize)})),
                    });
                    json!({"t": "move", "user": user, "move": mv, "target": to, "mega": gimmick.is_some()})
                }
            }
        })
        .collect::<Vec<_>>()
        .into()
}

fn board(b: &Battle) -> Value {
    let dex = b.format().dex;
    b.state()
        .sides
        .iter()
        .map(|s| {
            s.team
                .iter()
                .enumerate()
                .map(|(k, p)| {
                    json!({"id": p.id, "name": dex.species(p.species).name, "hp": p.hp as f32 / p.max_hp().max(1) as f32, "active": s.is_active(k as u8),
                    "status": format!("{:?}", p.status).split([' ', '{']).next().unwrap_or(""), "item": p.item.map(|i| dex.item(i).name),
                    "boosts": [p.boosts.atk, p.boosts.def, p.boosts.spa, p.boosts.spd, p.boosts.spe], "speed": p.speed})
                })
                .collect::<Vec<_>>()
        })
        .collect::<Vec<_>>()
        .into()
}

fn analyze(sh: &Shared, v: &Value) -> Result<Value, String> {
    let f = format_of(v)?;
    let (ta, tb) = (team_of(v["a"].as_str().unwrap_or(""), &f)?, team_of(v["b"].as_str().unwrap_or(""), &f)?);
    let (kind, model) = sh.agent(&v["agent"])?;
    let t = sh.tables(&f);
    let ag = Agent { kind, model: &model, t: &t };
    let fast = Agent { kind: search::kind_by_name("search-fast").unwrap(), model: &model, t: &t };
    let k = v["game"].as_u64().unwrap_or(0);
    let swap = k % 2 == 1;
    let me = if swap { SideId::P2 } else { SideId::P1 };
    let pv = game::previews(&f, [&ta, &tb], [&ag, &ag])?;
    let mut pl = [plan_of(&v["planA"], &f), plan_of(&v["planB"], &f)];
    let mut pv = pv;
    if swap {
        pv.swap(0, 1);
        pl.swap(0, 1);
    }
    let teams = if swap { [&tb, &ta] } else { [&ta, &tb] };
    let (book, none) = (Playbook::new(Arc::new(tactic::read(&v["tactics"], &f)?)), Playbook::default());
    let s = Setup { format: &f, teams, agents: [&ag, &ag], seed: v["seed"].as_u64().unwrap_or(0).wrapping_add(k), plans: pl, previews: pv, showdown_seed: None, tactics: if swap { [&none, &book] } else { [&book, &none] } };
    let mut steps: Vec<Step> = vec![];
    let mut events = vec![];
    let o = game::play(&s, Observer::Steps(&mut |x| steps.push(x), &mut events))?;
    let mine = |d: &Step| -> Option<f32> {
        match (&d.decisions[me.index()], &d.decisions[me.foe().index()]) {
            (Some(a), _) if a.value.is_some() => a.value,
            (_, Some(b)) => b.value.map(|x| 1.0 - x),
            _ => None,
        }
    };
    let end = match o.winner {
        Some(w) => (w as usize == me.index()) as u8 as f32,
        None => 0.5,
    };
    let vals: Vec<Option<f32>> = steps.iter().map(&mine).collect();
    let after = |i: usize| vals[i + 1..].iter().flatten().next().copied().unwrap_or(end);
    // The turns that cost the most, replayed to the end with other choices.
    let mut worst: Vec<(usize, f32)> = (0..steps.len()).filter(|&i| steps[i].decisions[me.index()].is_some()).filter_map(|i| vals[i].map(|x| (i, x - after(i)))).collect();
    worst.sort_by(|p, q| q.1.total_cmp(&p.1));
    worst.truncate(v["critical"].as_u64().unwrap_or(2) as usize);
    let reps = v["playouts"].as_u64().unwrap_or(24);
    let mut critical = vec![];
    for (i, drop) in worst {
        if drop < 0.04 {
            continue;
        }
        let st = &steps[i];
        let d = st.decisions[me.index()].as_ref().unwrap();
        let mut opts: Vec<_> = d.own.iter().collect();
        opts.sort_by(|p, q| q.2.total_cmp(&p.2));
        let mut list: Vec<Choice> = opts.iter().take(4).map(|x| x.0).collect();
        if !list.contains(&d.choice) {
            list.push(d.choice);
        }
        let alts: Vec<Value> = list
            .iter()
            .map(|c| {
                let (mut w, mut n) = (0.0, 0);
                for r in 0..reps {
                    let mut first = [None, None];
                    first[me.index()] = Some(*c);
                    if let Some(z) = game::finish(st.before.clone(), [&fast, &fast], st.beliefs.clone(), first, 0xC0F + r) {
                        w += if me == SideId::P1 { z } else { 1.0 - z };
                        n += 1;
                    }
                }
                json!({"action": describe(&st.before, me, c), "played": *c == d.choice, "wins": w, "n": n})
            })
            .collect();
        critical.push(json!({"step": i, "turn": st.turn, "drop": drop, "alternatives": alts}));
    }
    let js: Vec<Value> = steps
        .iter()
        .enumerate()
        .map(|(i, st)| {
            let side = |x: SideId| {
                st.decisions[x.index()].as_ref().map_or(Value::Null, |d| {
                    let mut o: Vec<_> = d.own.iter().collect();
                    o.sort_by(|p, q| q.1.total_cmp(&p.1));
                    json!({"action": describe(&st.before, x, &d.choice), "by": d.by, "options": o.iter().take(4).map(|z| json!({"action": describe(&st.before, x, &z.0), "p": z.1, "v": z.2})).collect::<Vec<_>>()})
                })
            };
            let b = board(&st.before);
            json!({"turn": st.turn, "kind": st.request[me.index()], "value": vals[i], "me": side(me), "foe": side(me.foe()), "mine": b[me.index()], "theirs": b[me.foe().index()]})
        })
        .collect();
    let log = Renderer::new(&f, Perspective::Omniscient).log(&events);
    Ok(json!({"tactics": o.tactics[me.index()].1, "steps": js, "critical": critical, "winner": o.winner.map(|w| if w as usize == me.index() { "me" } else { "foe" }), "turns": o.turns, "mySide": me.index(), "log": log,
        "plans": [o.plans[me.index()].map(|p| p.ids().to_vec()), o.plans[me.foe().index()].map(|p| p.ids().to_vec())]}))
}

/// What to do on turn one with both plans given: the search's mix, averaged
/// over many guesses about what can't be seen.
fn opening(sh: &Shared, v: &Value) -> Result<Value, String> {
    let f = format_of(v)?;
    let teams = [team_of(v["a"].as_str().unwrap_or(""), &f)?, team_of(v["b"].as_str().unwrap_or(""), &f)?];
    let (kind, model) = sh.agent(&v["agent"])?;
    let t = sh.tables(&f);
    let ag = Agent { kind, model: &model, t: &t };
    let pv = game::previews(&f, [&teams[0], &teams[1]], [&ag, &ag])?;
    let plans = [plan_of(&v["planA"], &f).ok_or("planA missing")?, plan_of(&v["planB"], &f).ok_or("planB missing")?];
    let n = v["samples"].as_u64().unwrap_or(24).clamp(1, 400);
    let mut acc: [Vec<(Choice, f32, f32, Value)>; 2] = [vec![], vec![]];
    let (mut value, mut cnt) = (0.0, 0.0f32);
    for k in 0..n {
        let mut b = Battle::new(f.clone(), [teams[0].clone(), teams[1].clone()], pikapro::BattleOptions::new(Seed::fast(0x09E7 + k)).without_events()).map_err(|e| e.to_string())?;
        let mut bel = SideId::BOTH.map(|s| search::believed_preview(&b, s).1);
        for s in SideId::BOTH {
            bel[s.index()].preview = pv[s.index()].clone();
        }
        for s in SideId::BOTH {
            b.submit(s, Choice::team(plans[s.index()].ids())).map_err(|e| e.to_string())?;
        }
        if !matches!(b.request(SideId::P1), pikapro::Request::Move) || !matches!(b.request(SideId::P2), pikapro::Request::Move) {
            continue;
        }
        let mut r = pikapro::BattleRng::new(Seed::fast(0xAB + k));
        for s in SideId::BOTH {
            bel[s.index()].observe(&b, s);
            let d = ag.choose(&b, s, &bel[s.index()], &mut r, true, None);
            if s == SideId::P1 {
                value += d.value.unwrap_or(0.5);
                cnt += 1.0;
            }
            for (c, p, x) in &d.own {
                let a = &mut acc[s.index()];
                match a.iter_mut().find(|q| q.0 == *c) {
                    Some(q) => (q.1, q.2) = (q.1 + p, q.2 + p * x),
                    None => a.push((*c, *p, p * x, describe(&b, s, c))),
                }
            }
        }
    }
    let out = |a: &mut Vec<(Choice, f32, f32, Value)>| {
        a.sort_by(|p, q| q.1.total_cmp(&p.1));
        a.iter().take(6).filter(|q| q.1 > 0.0).map(|q| json!({"p": q.1 / cnt.max(1.0), "v": q.2 / q.1, "action": q.3})).collect::<Vec<_>>()
    };
    let [mut x, mut y] = acc;
    Ok(json!({"value": value / cnt.max(1.0), "samples": cnt, "me": out(&mut x), "foe": out(&mut y)}))
}

/// The input log of one battle in Showdown's random stream, so the reference
/// simulator can replay it.
fn trace(sh: &Shared, v: &Value) -> Result<Value, String> {
    let f = format_of(v)?;
    let teams = [team_of(v["a"].as_str().unwrap_or(""), &f)?, team_of(v["b"].as_str().unwrap_or(""), &f)?];
    let (kind, model) = sh.agent(&v["agent"])?;
    let t = sh.tables(&f);
    let ag = Agent { kind, model: &model, t: &t };
    let sd: Vec<u16> = v["psSeed"].as_array().ok_or("psSeed missing")?.iter().filter_map(|x| x.as_u64().map(|x| x as u16)).collect();
    let sd: [u16; 4] = sd.try_into().map_err(|_| "psSeed needs four numbers")?;
    let (book, none) = (Playbook::new(Arc::new(tactic::read(&v["tactics"], &f)?)), Playbook::default());
    let s = Setup { format: &f, teams: [&teams[0], &teams[1]], agents: [&ag, &ag], seed: v["seed"].as_u64().unwrap_or(1), plans: [None, None], previews: [None, None], showdown_seed: Some(Seed::ShowdownGen5(sd)), tactics: [&book, &none] };
    let mut inputs: Vec<Value> = vec![];
    let mut events = vec![];
    let n = f.active_per_side();
    let o = game::play(&s, Observer::Steps(
        &mut |x| {
            for side in SideId::BOTH {
                if let Some(d) = &x.decisions[side.index()] {
                    inputs.push(json!([side.index() + 1, pikapro_protocol::format_choice(&d.choice, n)]));
                }
            }
        },
        &mut events,
    ))?;
    let plan = |i: usize| o.plans[i].map(|p| json!([i + 1, pikapro_protocol::format_choice(&Choice::team(p.ids()), n)]));
    let mut all: Vec<Value> = [plan(0), plan(1)].into_iter().flatten().collect();
    all.extend(inputs);
    let log = Renderer::new(&f, Perspective::Omniscient).log(&events);
    Ok(json!({"inputs": all, "log": log, "winner": o.winner, "turns": o.turns, "finished": o.finished}))
}

fn handle(sh: &Arc<Shared>, pool: &Arc<Pool>, v: Value) -> Result<(), String> {
    let id = v["id"].clone();
    let task = |f: Box<dyn FnOnce() -> Result<Value, String> + Send>| pool.push(Arc::new(Task { id: id.clone(), f: Mutex::new(Some(f)) }));
    match v["op"].as_str().unwrap_or("") {
        "hello" => emit(&json!({"id": id, "ok": true, "engine": "pikapro 0.3.0 (bd86e07) + edit_state", "showdown": "7aa073fb2e466ad984fa24619312f87e42543a46",
            "formats": Format::presets().iter().map(|f| f.id).collect::<Vec<_>>(), "params": net::N_PARAMS})),
        "supports" => {
            let list: Vec<bool> = v["formats"].as_array().map(|a| a.iter().map(|f| f.as_str().is_some_and(|f| Format::by_id(f).is_some())).collect()).unwrap_or_default();
            emit(&json!({"id": id, "ok": true, "supported": list}));
        }
        "config" => {
            let (t, d) = (v["threads"].as_u64().unwrap_or(1) as usize, v["duty"].as_f64().unwrap_or(1.0));
            sh.threads.store(t.max(1), Ordering::Relaxed);
            pool.config(t, d);
            emit(&json!({"id": id, "ok": true, "threads": pool.limit(), "busy": pool.busy(), "games": pool.finished()}));
        }
        "status" => emit(&json!({"id": id, "ok": true, "threads": pool.limit(), "busy": pool.busy(), "games": pool.finished()})),
        "model" => {
            let name = v["name"].as_str().unwrap_or("current").to_string();
            let m = match v["path"].as_str() {
                Some(p) => Model::load(p)?,
                None => Model::hand(),
            };
            let t = m.trained;
            sh.models.write().unwrap().insert(name, Arc::new(m));
            emit(&json!({"id": id, "ok": true, "trained": t}));
        }
        "validate" => {
            let sh = v.clone();
            task(Box::new(move || {
                let f = format_of(&sh)?;
                let r: Vec<Vec<String>> = sh["teams"].as_array().ok_or("teams missing")?.iter().map(|t| validate(&f, t.as_str().unwrap_or(""))).collect();
                Ok(json!({"problems": r}))
            }));
        }
        "tactics" => {
            let f = format_of(&v)?;
            let bad = v["tactics"].as_array().into_iter().flatten().map(|t| tactic::read(&json!([t]), &f).err()).collect::<Vec<_>>();
            emit(&json!({"id": id, "ok": true, "problems": bad}));
        }
        "eval" => match eval_job(sh, &v)? {
            Some(j) => pool.push(Arc::new(j)),
            None => emit(&json!({"id": id, "ok": true, "ms": 0, "matchups": []})),
        },
        "train" => {
            let format = format_of(&v)?;
            let teams = teams_of(&v, &format)?;
            if teams.is_empty() {
                return Err("no teams to train on".into());
            }
            for t in &teams {
                t.validate(&format).map_err(|e| e.to_string())?;
            }
            let (kind, model) = sh.agent(&v["agent"])?;
            let init = match v["init"].as_str() {
                Some(n) => sh.models.read().unwrap().get(n).cloned().ok_or_else(|| format!("unknown model {n}"))?,
                None => model.clone(),
            };
            pool.push(Arc::new(TrainJob {
                id,
                init,
                sh: sh.clone(),
                tables: sh.tables(&format),
                format,
                teams,
                games: (v["games"].as_u64().unwrap_or(1000).max(1) as usize).next_multiple_of(4),
                kind,
                model,
                seed: v["seed"].as_u64().unwrap_or(1),
                out: v["out"].as_str().ok_or("out missing")?.to_string(),
                epochs: v["epochs"].as_u64().unwrap_or(2) as usize,
                mix: v["mix"].as_f64().unwrap_or(0.3) as f32,
                next: AtomicUsize::new(0),
                done: AtomicUsize::new(0),
                cancelled: AtomicBool::new(false),
                rec: Mutex::default(),
                previews: (0..v["games"].as_u64().unwrap_or(1000) / 4 + 1).map(|_| OnceLock::new()).collect(),
            }));
        }
        "calc" => task(Box::new(move || {
            let f = format_of(&v)?;
            let g = lab::lab_format(&f);
            let (a, d) = (team_of(v["attacker"].as_str().unwrap_or(""), &g)?, team_of(v["defender"].as_str().unwrap_or(""), &g)?);
            let mv = f.dex.move_by_name(v["move"].as_str().unwrap_or("")).ok_or("unknown move")?;
            let (a, d) = (a.sets.first().ok_or("attacker missing")?, d.sets.first().ok_or("defender missing")?);
            let n = v["samples"].as_u64().unwrap_or(400).clamp(16, 20000) as u32;
            lab::calc(&f, a, d, mv, &v["opts"], n)
        })),
        "analyze" => {
            let sh = sh.clone();
            task(Box::new(move || analyze(&sh, &v)));
        }
        "opening" => {
            let sh = sh.clone();
            task(Box::new(move || opening(&sh, &v)));
        }
        "trace" => {
            let sh = sh.clone();
            task(Box::new(move || trace(&sh, &v)));
        }
        "cancel" => {
            pool.cancel(&v["job"]);
            emit(&json!({"id": id, "ok": true}));
        }
        op => return Err(format!("unknown op {op}")),
    }
    Ok(())
}

fn main() {
    std::panic::set_hook(Box::new(|i| {
        let place = i.location().map_or(String::new(), |l| format!("{}:{}", l.file().rsplit(['/', '\\']).next().unwrap_or(""), l.line()));
        eprintln!("panic at {place}: {}", i.payload_as_str().unwrap_or(""));
        if std::env::var_os("RUST_BACKTRACE").is_some() {
            eprintln!("{}", std::backtrace::Backtrace::force_capture());
        }
    }));
    let sh = Arc::new(Shared { models: RwLock::default(), tables: RwLock::default(), replay: Mutex::default(), previews: PreviewCache::default(), threads: AtomicUsize::new(1) });
    for n in ["current", "hand"] {
        sh.models.write().unwrap().insert(n.into(), Arc::new(Model::hand()));
    }
    let max = std::thread::available_parallelism().map_or(4, |n| n.get());
    let pool = Pool::start(max);
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(&line) {
            Ok(v) => {
                let id = v["id"].clone();
                if let Err(e) = handle(&sh, &pool, v) {
                    fail(&id, e);
                }
            }
            Err(e) => fail(&Value::Null, e),
        }
    }
    // The parent closed our input: it is gone, so stop at once.
    std::process::exit(0);
}
