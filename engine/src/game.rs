//! Plays one complete battle between two agents and records what happened.

use crate::net::{ActSample, Sample};
use crate::search::{Agent, Belief, Decision, Kind, Plan, Preview, believed_preview, preview, sample_position};
use crate::search::best_plan;
use crate::tactic::{self, Run, Tactic};
use pikapro::event::DamageSource;
use pikapro::state::SideId;
use pikapro::{Battle, BattleEvent, BattleOptions, BattleRng, Choice, Format, Request, Seed, Team};
use pikapro_data::MoveId;
use std::sync::{Arc, OnceLock};

/// Battles longer than this are reported as unfinished, never as a result.
pub const TURN_CAP: u16 = 120;

#[derive(Clone, Copy, Debug)]
pub struct Ko {
    pub victim_side: u8,
    pub victim: u8,
    /// Attacker id and move for a direct hit.
    pub by: Option<(u8, u8, MoveId)>,
    /// HP share the victim had before the hit.
    pub from: f32,
}

#[derive(Default)]
pub struct Outcome {
    /// `Some(0|1)` winner, `None` with `finished` is a tie.
    pub winner: Option<u8>,
    pub finished: bool,
    pub turns: u16,
    pub plans: [Option<Plan>; 2],
    pub kos: Vec<Ko>,
    /// Damage dealt by each Pokémon, in shares of the target's max HP.
    pub dealt: [[f32; 6]; 2],
    /// [faster, slower] counts of side 0's Pokémon against side 1's.
    pub speed: [[[u16; 2]; 6]; 6],
    pub survived: [u8; 2],
    /// By side: tactics in force, tactics that were played, and their steps.
    pub tactics: [(u32, u32, Vec<u32>); 2],
}

#[derive(Default)]
pub struct Record {
    pub positions: Vec<Sample>,
    pub acts: Vec<ActSample>,
}

pub struct Step {
    pub beliefs: [Belief; 2],
    pub turn: u16,
    pub request: [&'static str; 2],
    pub decisions: [Option<Decision>; 2],
    pub before: Battle,
}

pub struct Setup<'a> {
    pub format: &'a Format,
    pub teams: [&'a Team; 2],
    pub agents: [&'a Agent<'a>; 2],
    pub seed: u64,
    pub plans: [Option<Plan>; 2],
    /// Preview solutions computed beforehand (`previews`), by side.
    pub previews: [Option<Arc<Preview>>; 2],
    pub showdown_seed: Option<Seed>,
    pub tactics: [&'a Playbook; 2],
}

/// A side's tactics, with the lead each one leads to in this pairing. The
/// opponent never sees them.
#[derive(Default)]
pub struct Playbook {
    pub list: Arc<Vec<Tactic>>,
    /// Best fitting plan and what it gives away, worked out once per seat, so
    /// the answer never depends on which game happened to ask first.
    pub leads: Vec<[OnceLock<Option<(Plan, f32)>>; 2]>,
}

impl Playbook {
    pub fn new(list: Arc<Vec<Tactic>>) -> Playbook {
        Playbook { leads: list.iter().map(|_| Default::default()).collect(), list }
    }
}

pub enum Observer<'a> {
    None,
    Record(&'a mut Record),
    Steps(&'a mut dyn FnMut(Step), &'a mut Vec<BattleEvent>),
}

fn solve_preview(a: &Agent<'_>, pb: &Battle, side: SideId) -> Option<Arc<Preview>> {
    let Kind::Search(cfg) = a.kind else { return None };
    // A fixed stream: the shared solution never depends on who asked first.
    let mut r = BattleRng::new(Seed::fast(0x5EED + side.index() as u64));
    Some(Arc::new(preview(a, pb, side, &cfg, &mut r)))
}

/// Both players' team-preview solutions for one pairing.
pub fn previews(format: &Format, teams: [&Team; 2], agents: [&Agent<'_>; 2]) -> Result<[Option<Arc<Preview>>; 2], String> {
    let b = Battle::new(format.clone(), [teams[0].clone(), teams[1].clone()], BattleOptions::new(Seed::fast(1))).map_err(|e| e.to_string())?;
    if !matches!(b.request(SideId::P1), Request::TeamPreview { .. }) {
        return Ok([None, None]);
    }
    Ok(SideId::BOTH.map(|side| solve_preview(agents[side.index()], &believed_preview(&b, side).0, side)))
}

/// Finishes a battle from `b` after `first`, for counterfactual playouts.
/// Returns side 0's result, or `None` if it did not finish.
pub fn finish(mut b: Battle, agents: [&Agent<'_>; 2], mut beliefs: [Belief; 2], first: [Option<Choice>; 2], seed: u64) -> Option<f32> {
    b.set_logging(false);
    let mut b = b.fork(Seed::fast(seed));
    let mut rngs = [1u64, 2].map(|k| BattleRng::new(Seed::fast(seed.wrapping_mul(31).wrapping_add(k))));
    let mut first = Some(first);
    for _ in 0..400 {
        if let Some(r) = b.result() {
            return Some(match r.winner {
                Some(SideId::P1) => 1.0,
                Some(SideId::P2) => 0.0,
                None => 0.5,
            });
        }
        if b.turn() > TURN_CAP {
            return None;
        }
        let forced = first.take().unwrap_or([None, None]);
        let ch = SideId::BOTH.map(|side| {
            let i = side.index();
            if b.legal_actions(side).is_waiting() {
                return None;
            }
            beliefs[i].observe(&b, side);
            Some(forced[i].unwrap_or_else(|| agents[i].choose(&b, side, &beliefs[i], &mut rngs[i], false, None).choice))
        });
        for side in SideId::BOTH {
            if let Some(c) = ch[side.index()]
                && b.submit(side, c).is_err()
            {
                let c = b.legal_actions(side).sample(&mut rngs[side.index()]);
                b.submit(side, c).ok()?;
            }
        }
    }
    None
}

pub fn play(s: &Setup<'_>, mut obs: Observer<'_>) -> Result<Outcome, String> {
    let seed = s.showdown_seed.unwrap_or(Seed::fast(s.seed));
    let mut b = Battle::new(s.format.clone(), [s.teams[0].clone(), s.teams[1].clone()], BattleOptions::new(seed)).map_err(|e| e.to_string())?;
    let mut out = Outcome::default();
    let mut rngs = [1u64, 2].map(|k| BattleRng::new(Seed::fast(s.seed.wrapping_mul(0x9E37_79B9).wrapping_add(k * 0x1_0000_0001))));
    let keep = !matches!(obs, Observer::None);
    let mut beliefs: [Option<Belief>; 2] = [None, None];
    let mut runs: [Run; 2] = Default::default();
    let mut lead = [None; 2];
    for side in SideId::BOTH {
        let (i, ts) = (side.index(), &s.tactics[side.index()].list);
        if !ts.is_empty() && matches!(s.agents[i].kind, Kind::Search(_)) {
            let (l, on) = tactic::draw(ts, &b.state().side(side.foe()).team, s.seed);
            (lead[i], runs[i]) = (l, Run::new(ts, on));
        }
    }
    let mut trng = BattleRng::new(Seed::fast(s.seed ^ 0x7AC7));
    if let Request::TeamPreview { .. } = b.request(SideId::P1) {
        let mut chosen = [None; 2];
        for side in SideId::BOTH {
            let i = side.index();
            let (pb, mut belief) = believed_preview(&b, side);
            if matches!(s.agents[i].kind, Kind::Search(_)) {
                belief.preview = s.previews[i].clone().or_else(|| solve_preview(s.agents[i], &pb, side));
            }
            let mut plan = s.plans[i].unwrap_or_else(|| s.agents[i].pick_plan(belief.preview.as_deref(), &b, side, &mut rngs[i]));
            if let (None, Some(t), Some(pv)) = (s.plans[i], lead[i], belief.preview.as_deref()) {
                let book = s.tactics[i];
                let own = || best_plan(s.agents[i], &pb, side, pv, &book.list[t].plans(&b.state().side(side).team, s.format));
                match book.leads[t][i].get_or_init(own) {
                    Some((p, cost)) if book.list[t].margin.is_none_or(|m| *cost <= m) => {
                        plan = *p;
                        runs[i].used |= 1 << t;
                    }
                    // This team can't open that way, or it costs too much.
                    _ => runs[i].on &= !(1 << t),
                }
            }
            chosen[i] = Some(plan);
            beliefs[i] = Some(belief);
        }
        out.plans = chosen;
        for side in SideId::BOTH {
            b.submit(side, Choice::team(chosen[side.index()].unwrap().ids())).map_err(|e| e.to_string())?;
        }
    } else {
        for side in SideId::BOTH {
            beliefs[side.index()] = Some(believed_preview(&b, side).1);
        }
    }
    let mut hp = [[(0u16, 1u16); 6]; 2];
    let mut last: Option<(u8, u8, MoveId)> = None;
    // Registration ids that have come in, also between two decisions.
    let shown = std::cell::Cell::new([0u8; 2]);
    let mut drain = |b: &mut Battle, out: &mut Outcome, obs: &mut Observer<'_>| {
        for e in b.drain_events() {
            match e {
                BattleEvent::Switch { actor, hp: h, max_hp, .. } | BattleEvent::Drag { actor, hp: h, max_hp, .. } => {
                    hp[actor.pos.side.index()][actor.id as usize] = (h, max_hp);
                    let mut x = shown.get();
                    x[actor.pos.side.index()] |= 1 << actor.id;
                    shown.set(x);
                }
                BattleEvent::Move { user, move_id, .. } => last = Some((user.pos.side.index() as u8, user.id, move_id)),
                BattleEvent::Heal { target, hp: h, max_hp, .. } => hp[target.pos.side.index()][target.id as usize] = (h, max_hp),
                BattleEvent::Damage { target, hp: h, max_hp, source, .. } => {
                    let (ts, ti) = (target.pos.side.index(), target.id as usize);
                    let was = hp[ts][ti].0;
                    hp[ts][ti] = (h, max_hp);
                    let direct = matches!(source, DamageSource::Move);
                    let share = was.saturating_sub(h) as f32 / max_hp.max(1) as f32;
                    if direct
                        && let Some((ls, li, _)) = last
                        && ls as usize != ts
                    {
                        out.dealt[ls as usize][li as usize] += share;
                    }
                    if h == 0 {
                        out.kos.push(Ko {
                            victim_side: ts as u8,
                            victim: ti as u8,
                            by: if direct { last } else { None },
                            from: was as f32 / max_hp.max(1) as f32,
                        });
                    }
                }
                _ => {}
            }
            if let Observer::Steps(_, log) = obs {
                log.push(e);
            }
        }
    };
    drain(&mut b, &mut out, &mut obs);
    let mut guard = 0;
    while !b.is_over() {
        guard += 1;
        if b.turn() > TURN_CAP || guard > 1000 {
            break;
        }
        let mut ds: [Option<Decision>; 2] = [None, None];
        let full = SideId::BOTH.iter().all(|&x| matches!(b.request(x), Request::Move));
        if full {
            let st = b.state();
            for x in st.sides[0].active.iter().flatten() {
                for y in st.sides[1].active.iter().flatten() {
                    let (p, q) = (&st.sides[0].team[*x as usize], &st.sides[1].team[*y as usize]);
                    if p.hp > 0 && q.hp > 0 && p.speed != q.speed {
                        out.speed[p.id as usize][q.id as usize][usize::from(p.speed < q.speed)] += 1;
                    }
                }
            }
        }
        for side in SideId::BOTH {
            let i = side.index();
            let belief = beliefs[i].as_mut().unwrap();
            belief.seen |= shown.get()[1 - i];
            belief.observe(&b, side);
            if b.legal_actions(side).is_waiting() {
                continue;
            }
            let guide = if runs[i].on != 0 {
                let w = belief.sample(&b, side, &mut trng);
                runs[i].guide(&s.tactics[i].list, s.agents[i].t, &b, w.state(), side, &belief.tmpl, &mut trng)
            } else {
                None
            };
            let d = s.agents[i].choose(&b, side, belief, &mut rngs[i], keep, guide.as_ref());
            runs[i].played(&d.by, b.turn());
            ds[i] = Some(d);
        }
        let request = SideId::BOTH.map(|x| match b.request(x) {
            Request::Move => "move",
            Request::ForceSwitch { .. } => "switch",
            _ => "wait",
        });
        let choices = [ds[0].as_ref().map(|d| d.choice), ds[1].as_ref().map(|d| d.choice)];
        match &mut obs {
            Observer::Record(rec) => {
                if full {
                    let v = match (ds[0].as_ref().and_then(|d| d.value), ds[1].as_ref().and_then(|d| d.value)) {
                        (Some(p), Some(q)) => (p + 1.0 - q) / 2.0,
                        (Some(p), None) => p,
                        (None, Some(q)) => 1.0 - q,
                        _ => 0.5,
                    };
                    rec.positions.push(sample_position(s.agents[0], &b, v));
                }
                for d in ds.iter_mut().flatten() {
                    if rec.acts.len() < 6 {
                        rec.acts.append(&mut d.acts);
                    }
                }
            }
            Observer::Steps(f, _) => f(Step { beliefs: [beliefs[0].clone().unwrap(), beliefs[1].clone().unwrap()], turn: b.turn(), request, decisions: ds, before: b.clone() }),
            Observer::None => {}
        }
        for side in SideId::BOTH {
            if let Some(c) = choices[side.index()]
                && b.submit(side, c).is_err()
            {
                // A choice refused for a hidden reason (a trap): take any
                // legal one, as a client would after the refusal.
                let c = b.legal_actions(side).sample(&mut rngs[side.index()]);
                b.submit(side, c).map_err(|e| e.to_string())?;
            }
        }
        drain(&mut b, &mut out, &mut obs);
    }
    out.turns = b.turn();
    out.tactics = runs.map(|r| (r.on, r.used, r.steps));
    if let Some(r) = b.result() {
        out.finished = true;
        out.winner = r.winner.map(|w| w.index() as u8);
    }
    for i in 0..2 {
        out.survived[i] = b.state().sides[i].team.iter().filter(|p| p.hp > 0).fold(0, |m, p| m | 1 << p.id);
    }
    if let Observer::Record(rec) = obs {
        let z = match (out.finished, out.winner) {
            (true, Some(0)) => 1.0,
            (true, Some(_)) => 0.0,
            _ => 0.5,
        };
        for p in &mut rec.positions {
            p.z = z;
        }
        if !out.finished {
            rec.positions.clear();
        }
    }
    Ok(out)
}
