//! The user's own tactics: leads, sequences and reactions, written as rules.
//! A tactic never plays by itself. It narrows down what the search may choose
//! from, so every action stays legal and open details stay the AI's business.
//! Rules read the same believed state as the search, never hidden facts.

use crate::info::{Role, Tables};
use crate::search::{Plan, plans};
use pikapro::state::{BattleState, PokemonState, SideId, Status, Terrain, Weather};
use pikapro::{Battle, BattleRng, Choice, Format, LegalActions, Request, Seed, SlotAction, Target};
use pikapro_data::{AbilityId, Dex, ItemId, MoveCategory, MoveId, MoveTarget, SpeciesId, Type};
use serde_json::Value;

pub const MAX_TACTICS: usize = 32;
pub const MAX_STEPS: usize = 24;

/// A Pokémon named by what it is. What is asked is public in open sheets.
#[derive(Clone, Copy, Debug)]
pub enum Who {
    Any,
    Species(SpeciesId),
    Type(Type),
    Move(MoveId),
    Ability(AbilityId),
    Item(ItemId),
}

impl Who {
    fn read(v: &Value, dex: &Dex) -> Result<Who, String> {
        let s = v.as_str().unwrap_or("").trim();
        if s.is_empty() || s == "*" {
            return Ok(Who::Any);
        }
        let bad = |what: &str, n: &str| format!("unknown {what} {n}");
        if let Some((k, n)) = s.split_once(':') {
            let n = n.trim();
            match k {
                "type" => return Type::from_name(n).map(Who::Type).ok_or_else(|| bad("type", n)),
                "move" => return dex.move_by_name(n).map(Who::Move).ok_or_else(|| bad("move", n)),
                "ability" => return dex.ability_by_name(n).map(Who::Ability).ok_or_else(|| bad("ability", n)),
                "item" => return dex.item_by_name(n).map(Who::Item).ok_or_else(|| bad("item", n)),
                _ => {} // Type: Null has a colon in its name
            }
        }
        dex.species_by_name(s).map(Who::Species).ok_or_else(|| bad("Pokémon", s))
    }

    pub fn is(self, p: &PokemonState) -> bool {
        match self {
            Who::Any => true,
            Who::Species(x) => p.set_species == x || p.species == x || p.base_species == x,
            Who::Type(t) => p.types.contains(t),
            Who::Move(m) => p.moves.iter().any(|q| q.id == m),
            Who::Ability(a) => p.ability == a,
            Who::Item(i) => p.item == Some(i),
        }
    }
}

fn list(v: &Value, dex: &Dex) -> Result<Vec<Who>, String> {
    v.as_array().into_iter().flatten().map(|x| Who::read(x, dex)).collect()
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Place {
    Field,
    Bench,
    Fainted,
    Team,
}

#[derive(Clone, Copy, Debug)]
enum Ail {
    Any,
    None,
    Burn,
    Freeze,
    Paralysis,
    Poison,
    Sleep,
}

#[derive(Clone, Debug)]
enum Test {
    Turn(u16, u16),
    Mon { own: bool, who: Who, at: Place, hp: (f32, f32), ail: Option<Ail>, boost: Option<(u8, i8, i8)>, fresh: Option<bool>, count: usize },
    Weather(Option<Option<Weather>>),
    Terrain(Option<Option<Terrain>>),
    TrickRoom,
    Tailwind(bool),
    Screen(bool),
    Left { own: bool, min: usize, max: usize },
    Used { own: bool, who: Who, mv: MoveId },
    First { own: Who, foe: Who },
    Gimmick(bool),
    Done { step: usize, turns: u16 },
    Chance(f32),
}

#[derive(Clone, Debug)]
struct Cond {
    not: bool,
    t: Test,
}

#[derive(Clone, Copy, Debug)]
enum Mv {
    Is(MoveId),
    Attack,
    Status,
    Protect,
    Any,
}

#[derive(Clone, Copy, Debug)]
enum Aim {
    Open,
    Ally,
    Slot(u8),
    Foe(Who),
    Weakest,
    Healthiest,
}

#[derive(Clone, Copy, Debug)]
enum Do {
    Move { mv: Mv, aim: Aim, mega: Option<bool> },
    Switch(Who),
    Stay,
    Avoid(Mv),
    /// Who replaces a fainted or pivoting Pokémon.
    Send(Who),
}

#[derive(Clone, Copy, Debug)]
struct Act {
    who: Who,
    act: Do,
}

#[derive(Clone, Debug)]
struct Step {
    any: bool,
    when: Vec<Cond>,
    acts: Vec<Act>,
    once: bool,
}

#[derive(Clone, Debug)]
pub struct Tactic {
    /// Share of the games it applies to in which it is in force.
    pub chance: f32,
    /// Win probability the AI may give up for it by its own estimate;
    /// `None` plays it whatever the estimate says.
    pub margin: Option<f32>,
    all: Vec<Who>,
    any: Vec<Who>,
    none: Vec<Who>,
    pub lead: Vec<Who>,
    pub back: Vec<Who>,
    steps: Vec<Step>,
}

fn num(v: &Value, or: f64) -> f64 {
    v.as_f64().unwrap_or(or)
}

fn read_move(v: &Value, dex: &Dex) -> Result<Mv, String> {
    Ok(match v.as_str().unwrap_or("*") {
        "*" | "" => Mv::Any,
        "attack" => Mv::Attack,
        "status" => Mv::Status,
        "protect" => Mv::Protect,
        n => Mv::Is(dex.move_by_name(n).ok_or_else(|| format!("unknown move {n}"))?),
    })
}

fn read_cond(v: &Value, dex: &Dex, steps: usize) -> Result<Cond, String> {
    let own = v["side"].as_str() != Some("foe");
    let who = || Who::read(&v["mon"], dex);
    let t = match v["k"].as_str().unwrap_or("") {
        "turn" => Test::Turn(num(&v["min"], 1.0) as u16, num(&v["max"], 999.0) as u16),
        "mon" => Test::Mon {
            own,
            who: who()?,
            at: match v["at"].as_str().unwrap_or("field") {
                "bench" => Place::Bench,
                "fainted" => Place::Fainted,
                "team" => Place::Team,
                _ => Place::Field,
            },
            hp: (num(&v["hpMin"], 0.0) as f32 / 100.0, num(&v["hpMax"], 100.0) as f32 / 100.0),
            ail: match v["status"].as_str().unwrap_or("") {
                "any" => Some(Ail::Any),
                "none" => Some(Ail::None),
                "burn" => Some(Ail::Burn),
                "freeze" => Some(Ail::Freeze),
                "paralysis" => Some(Ail::Paralysis),
                "poison" => Some(Ail::Poison),
                "sleep" => Some(Ail::Sleep),
                _ => None,
            },
            boost: match v["stat"].as_str().unwrap_or("") {
                "" => None,
                s => {
                    let k = ["atk", "def", "spa", "spd", "spe"].iter().position(|x| *x == s).ok_or_else(|| format!("unknown stat {s}"))?;
                    Some((k as u8, num(&v["boostMin"], -6.0) as i8, num(&v["boostMax"], 6.0) as i8))
                }
            },
            fresh: v["fresh"].as_bool(),
            count: num(&v["count"], 1.0).max(1.0) as usize,
        },
        "weather" => Test::Weather(match v["v"].as_str().unwrap_or("any") {
            "any" => None,
            "none" => Some(None),
            w => Some(Some(crate::lab::weather(w).ok_or_else(|| format!("unknown weather {w}"))?)),
        }),
        "terrain" => Test::Terrain(match v["v"].as_str().unwrap_or("any") {
            "any" => None,
            "none" => Some(None),
            w => Some(Some(crate::lab::terrain(w).ok_or_else(|| format!("unknown terrain {w}"))?)),
        }),
        "trickroom" => Test::TrickRoom,
        "tailwind" => Test::Tailwind(own),
        "screen" => Test::Screen(own),
        "left" => Test::Left { own, min: num(&v["min"], 0.0) as usize, max: num(&v["max"], 6.0) as usize },
        "used" => Test::Used { own, who: who()?, mv: { let n = v["move"].as_str().unwrap_or(""); dex.move_by_name(n).ok_or_else(|| format!("unknown move {n}"))? } },
        "first" => Test::First { own: who()?, foe: Who::read(&v["foe"], dex)? },
        "mega" => Test::Gimmick(own),
        "done" => {
            let step = num(&v["step"], 1.0) as usize;
            if step == 0 || step > steps {
                return Err(format!("step {step} does not exist"));
            }
            Test::Done { step: step - 1, turns: num(&v["turns"], 0.0) as u16 }
        }
        "chance" => Test::Chance(num(&v["v"], 100.0) as f32 / 100.0),
        k => return Err(format!("unknown condition {k}")),
    };
    Ok(Cond { not: v["not"].as_bool().unwrap_or(false), t })
}

fn read_act(v: &Value, dex: &Dex) -> Result<Act, String> {
    let to = || Who::read(&v["to"], dex);
    let act = match v["do"].as_str().unwrap_or("") {
        "move" => Do::Move {
            mv: read_move(&v["move"], dex)?,
            aim: match v["target"].as_str().unwrap_or("") {
                "" | "auto" => Aim::Open,
                "ally" => Aim::Ally,
                "left" => Aim::Slot(0),
                "right" => Aim::Slot(1),
                "weakest" => Aim::Weakest,
                "healthiest" => Aim::Healthiest,
                "foe" => Aim::Foe(to()?),
                t => return Err(format!("unknown target {t}")),
            },
            mega: v["mega"].as_bool(),
        },
        "switch" => Do::Switch(to()?),
        "send" => Do::Send(to()?),
        "stay" => Do::Stay,
        "avoid" => Do::Avoid(read_move(&v["move"], dex)?),
        k => return Err(format!("unknown action {k}")),
    };
    Ok(Act { who: Who::read(&v["mon"], dex)?, act })
}

pub fn read(v: &Value, f: &Format) -> Result<Vec<Tactic>, String> {
    let Some(a) = v.as_array() else { return Ok(vec![]) };
    if a.len() > MAX_TACTICS {
        return Err("too many tactics".into());
    }
    a.iter()
        .enumerate()
        .map(|(i, t)| {
            let one = || -> Result<Tactic, String> {
                let st: &[Value] = t["steps"].as_array().map_or(&[], |x| x);
                if st.len() > MAX_STEPS {
                    return Err("too many steps".into());
                }
                let steps = st
                    .iter()
                    .map(|s| {
                        Ok(Step {
                            any: s["any"].as_bool().unwrap_or(false),
                            when: s["when"].as_array().into_iter().flatten().map(|c| read_cond(c, f.dex, st.len())).collect::<Result<_, String>>()?,
                            acts: s["do"].as_array().into_iter().flatten().map(|c| read_act(c, f.dex)).collect::<Result<_, String>>()?,
                            once: s["once"].as_bool().unwrap_or(true),
                        })
                    })
                    .collect::<Result<_, String>>()?;
                Ok(Tactic {
                    chance: (num(&t["chance"], 100.0) as f32 / 100.0).clamp(0.0, 1.0),
                    margin: t["margin"].as_f64().map(|x| x as f32 / 100.0),
                    all: list(&t["foeAll"], f.dex)?,
                    any: list(&t["foeAny"], f.dex)?,
                    none: list(&t["foeNone"], f.dex)?,
                    lead: list(&t["lead"], f.dex)?,
                    back: list(&t["back"], f.dex)?,
                    steps,
                })
            };
            one().map_err(|e| format!("tactic {}: {e}", i + 1))
        })
        .collect()
}

impl Tactic {
    /// Is this the kind of opponent it is meant for? Asked at team preview.
    pub fn meant_for(&self, foe: &[PokemonState]) -> bool {
        let has = |w: &Who| foe.iter().any(|p| w.is(p));
        self.all.iter().all(has) && (self.any.is_empty() || self.any.iter().any(has)) && !self.none.iter().any(has)
    }
    pub fn has_lead(&self) -> bool {
        !self.lead.is_empty() || !self.back.is_empty()
    }
    /// All plans of this team that open the way the tactic wants.
    pub fn plans(&self, own: &[PokemonState], f: &Format) -> Vec<Plan> {
        let n = own.len();
        let fits = |want: &[Who], ids: &[u8]| -> bool {
            // Each wish needs a Pokémon of its own.
            fn go(want: &[Who], ids: &[u8], own: &[PokemonState], used: u8) -> bool {
                let Some((w, rest)) = want.split_first() else { return true };
                ids.iter().any(|&k| used >> k & 1 == 0 && w.is(&own[k as usize]) && go(rest, ids, own, used | 1 << k))
            }
            go(want, ids, own, 0)
        };
        plans(n, f.team_preview.brought(n), f.active_per_side()).into_iter().filter(|p| { let (l, b) = p.ids().split_at(p.leads as usize); fits(&self.lead, l) && fits(&self.back, b) }).collect()
    }
}

/// Which tactics are in force this game. Drawn from a stream of its own, by
/// tactic number, so a team and its variants get the same draw and games
/// without a tactic stay exactly as they were. Only one tactic can choose the
/// lead; the others are drawn independently.
pub fn draw(ts: &[Tactic], foe: &[PokemonState], seed: u64) -> (Option<usize>, u32) {
    let mut r = BattleRng::new(Seed::fast(seed.wrapping_mul(0xD1B5_4A32_D192_ED03) ^ 0x7AC7_1C5E));
    let us: Vec<f32> = ts.iter().map(|_| crate::policy::unit(&mut r)).collect();
    let mut u = crate::policy::unit(&mut r);
    let fit: Vec<bool> = ts.iter().map(|t| t.meant_for(foe)).collect();
    let sum: f32 = ts.iter().zip(&fit).filter(|(t, f)| **f && t.has_lead()).map(|(t, _)| t.chance).sum();
    u *= sum.max(1.0);
    let (mut lead, mut on) = (None, 0u32);
    for (i, t) in ts.iter().enumerate().filter(|(i, _)| fit[*i]) {
        if t.has_lead() {
            if lead.is_none() {
                u -= t.chance;
                if u < 0.0 {
                    lead = Some(i);
                    on |= 1 << i;
                }
            }
        } else if us[i] < t.chance {
            on |= 1 << i;
        }
    }
    (lead, on)
}

/// What a decision is narrowed down to.
pub struct Guide {
    pub allow: [Option<Vec<SlotAction>>; 2],
    pub margin: Option<f32>,
    /// Tactic and step behind it.
    pub by: Vec<(u8, u8)>,
}

/// One side's running tactics during a game.
#[derive(Default)]
pub struct Run {
    pub on: u32,
    /// Turn in which each step was last played, by tactic.
    done: Vec<Vec<Option<u16>>>,
    /// Tactics that shaped the game, and the steps played.
    pub used: u32,
    pub steps: Vec<u32>,
}

fn share(p: &PokemonState) -> f32 {
    p.hp as f32 / p.max_hp().max(1) as f32
}

impl Run {
    pub fn new(ts: &[Tactic], on: u32) -> Run {
        Run { on, done: ts.iter().map(|t| vec![None; t.steps.len()]).collect(), used: 0, steps: vec![0; ts.len()] }
    }

    pub fn played(&mut self, by: &[(u8, u8)], turn: u16) {
        for &(t, s) in by {
            self.done[t as usize][s as usize] = Some(turn);
            self.used |= 1 << t;
            self.steps[t as usize] |= 1 << s;
        }
    }

    /// The steps whose moment has come, merged into one restriction. `w` is
    /// the believed state, `foes` the opponent's six as registered.
    pub fn guide(&self, ts: &[Tactic], tb: &Tables, b: &Battle, w: &BattleState, side: SideId, foes: &[PokemonState], rng: &mut BattleRng) -> Option<Guide> {
        if self.on == 0 {
            return None;
        }
        let legal = b.legal_actions(side);
        let force = matches!(legal.request(), Request::ForceSwitch { .. });
        let mut g = Guide { allow: [None, None], margin: None, by: vec![] };
        let mut margins: Vec<Option<f32>> = vec![];
        for (i, t) in ts.iter().enumerate().filter(|(i, _)| self.on >> i & 1 == 1) {
            for (k, s) in t.steps.iter().enumerate() {
                if s.acts.is_empty() || (s.once && self.done[i][k].is_some()) || s.acts.iter().any(|a| matches!(a.act, Do::Send(_)) != force) {
                    continue;
                }
                let mut hit = |c: &Cond| self.holds(c, &self.done[i], w, side, foes, rng) != c.not;
                let ok = if s.any && !s.when.is_empty() { s.when.iter().any(&mut hit) } else { s.when.iter().all(&mut hit) };
                if !ok {
                    continue;
                }
                if let Some(a) = place(&s.acts, &g.allow, tb, legal, w, side) {
                    g.allow = a;
                    g.by.push((i as u8, k as u8));
                    margins.push(t.margin);
                }
            }
        }
        if g.by.is_empty() {
            return None;
        }
        // One step that must be played decides for all of them.
        g.margin = if margins.iter().any(Option::is_none) { None } else { margins.into_iter().flatten().reduce(f32::min) };
        Some(g)
    }

    fn holds(&self, c: &Cond, done: &[Option<u16>], w: &BattleState, side: SideId, foes: &[PokemonState], rng: &mut BattleRng) -> bool {
        let sd = |own: bool| w.side(if own { side } else { side.foe() });
        match &c.t {
            Test::Turn(a, z) => (*a..=*z).contains(&w.turn),
            Test::Mon { own, who, at, hp, ail, boost, fresh, count } => {
                let s = sd(*own);
                let ok = |p: &PokemonState| {
                    let h = share(p);
                    who.is(p)
                        && (*at == Place::Fainted || (h >= hp.0 - 1e-4 && h <= hp.1 + 1e-4))
                        && ail.is_none_or(|a| match a {
                            Ail::Any => p.status != Status::None,
                            Ail::None => p.status == Status::None,
                            Ail::Burn => p.status == Status::Burn,
                            Ail::Freeze => matches!(p.status, Status::Freeze { .. }),
                            Ail::Paralysis => p.status == Status::Paralysis,
                            Ail::Poison => matches!(p.status, Status::Poison | Status::Toxic { .. }),
                            Ail::Sleep => matches!(p.status, Status::Sleep { .. }),
                        })
                        && boost.is_none_or(|(k, lo, hi)| (lo..=hi).contains(&[p.boosts.atk, p.boosts.def, p.boosts.spa, p.boosts.spd, p.boosts.spe][k as usize]))
                        && fresh.is_none_or(|x| (p.active_move_actions == 0) == x)
                };
                let n = match at {
                    // All six are public, whoever was brought.
                    Place::Team if !own => foes.iter().filter(|p| ok(p)).count(),
                    Place::Team => s.team.iter().filter(|p| ok(p)).count(),
                    Place::Field => s.active.iter().flatten().filter(|&&k| s.team[k as usize].hp > 0 && ok(&s.team[k as usize])).count(),
                    Place::Bench => s.team.iter().enumerate().filter(|(k, p)| p.hp > 0 && !s.is_active(*k as u8) && ok(p)).count(),
                    Place::Fainted => s.team.iter().filter(|p| p.hp == 0 && ok(p)).count(),
                };
                n >= *count
            }
            Test::Weather(x) => {
                let now = w.field.weather;
                match x {
                    None => now.is_some(),
                    Some(None) => now.is_none(),
                    Some(Some(Weather::Sun)) => matches!(now, Some(Weather::Sun | Weather::HarshSun)),
                    Some(Some(Weather::Rain)) => matches!(now, Some(Weather::Rain | Weather::HeavyRain)),
                    Some(y) => now == *y,
                }
            }
            Test::Terrain(x) => x.map_or(w.field.terrain.is_some(), |y| w.field.terrain == y),
            Test::TrickRoom => w.field.trick_room_turns > 0,
            Test::Tailwind(own) => sd(*own).conditions.tailwind > 0,
            Test::Screen(own) => { let q = &sd(*own).conditions; q.reflect > 0 || q.light_screen > 0 || q.aurora_veil > 0 }
            Test::Left { own, min, max } => (*min..=*max).contains(&sd(*own).pokemon_left()),
            Test::Used { own, who, mv } => { let s = sd(*own); s.active.iter().flatten().map(|&k| &s.team[k as usize]).any(|p| who.is(p) && p.last_move == Some(*mv)) }
            Test::First { own, foe } => {
                let (s, e) = (sd(true), sd(false));
                let tr = w.field.trick_room_turns > 0;
                s.active.iter().flatten().map(|&k| &s.team[k as usize]).filter(|p| own.is(p)).any(|p| e.active.iter().flatten().map(|&k| &e.team[k as usize]).any(|q| foe.is(q) && if tr { p.speed < q.speed } else { p.speed > q.speed }))
            }
            Test::Gimmick(own) => sd(*own).gimmicks_used.0 != 0,
            Test::Done { step, turns } => done[*step].is_some_and(|t| w.turn >= t + *turns),
            Test::Chance(p) => crate::policy::unit(rng) < *p,
        }
    }
}

/// Puts every action of a step on the Pokémon it is meant for. All or nothing:
/// half a combination is no combination.
fn place(acts: &[Act], taken: &[Option<Vec<SlotAction>>; 2], tb: &Tables, legal: &LegalActions, w: &BattleState, side: SideId) -> Option<[Option<Vec<SlotAction>>; 2]> {
    fn go(acts: &[Act], now: [Option<Vec<SlotAction>>; 2], tb: &Tables, legal: &LegalActions, w: &BattleState, side: SideId) -> Option<[Option<Vec<SlotAction>>; 2]> {
        let Some((a, rest)) = acts.split_first() else { return possible(legal, &now).then_some(now) };
        for slot in 0..2 {
            if now[slot].is_some() {
                continue;
            }
            let v = options(a, slot, tb, legal, w, side);
            if v.is_empty() {
                continue;
            }
            let mut next = now.clone();
            next[slot] = Some(v);
            if let Some(x) = go(rest, next, tb, legal, w, side) {
                return Some(x);
            }
        }
        None
    }
    go(acts, taken.clone(), tb, legal, w, side)
}

fn possible(legal: &LegalActions, allow: &[Option<Vec<SlotAction>>; 2]) -> bool {
    let all = |k: usize| allow[k].as_deref().unwrap_or_else(|| legal.slot(k));
    if legal.slot(1).is_empty() {
        return all(0).iter().any(|&x| legal.is_legal(&Choice::single(x)));
    }
    all(0).iter().any(|&x| all(1).iter().any(|&y| legal.is_legal(&Choice::doubles(x, y))))
}

fn options(a: &Act, slot: usize, tb: &Tables, legal: &LegalActions, w: &BattleState, side: SideId) -> Vec<SlotAction> {
    let (s, e) = (w.side(side), w.side(side.foe()));
    let me = s.active(slot).filter(|p| p.hp > 0);
    // A replacement is not tied to who leaves.
    if !matches!(a.act, Do::Send(_)) && !me.is_some_and(|p| a.who.is(p)) {
        return vec![];
    }
    let kind = |index: u8, mv: Mv| -> bool {
        let Some(p) = me else { return false };
        let Some(m) = p.moves.get(index as usize) else { return matches!(mv, Mv::Any) };
        let i = tb.mv(m.id);
        match mv {
            Mv::Any => true,
            Mv::Is(x) => m.id == x,
            Mv::Attack => i.cat != MoveCategory::Status,
            Mv::Status => i.cat == MoveCategory::Status,
            Mv::Protect => i.role == Role::Protect,
        }
    };
    let foe = |k: u8| e.active(k as usize).filter(|p| p.hp > 0);
    let by_hp = |best: fn(f32, f32) -> bool| -> Option<u8> {
        (0..2u8).filter_map(|k| foe(k).map(|p| (k, share(p)))).reduce(|x, y| if best(y.1, x.1) { y } else { x }).map(|x| x.0)
    };
    let mate = s.active(1 - slot).is_some_and(|p| p.hp > 0);
    // Moves without a choice of target: "at the partner" needs one that
    // reaches it. Aimed at an opponent, a move named by the user stays as it
    // is, but "any attack" must be able to hit that side.
    let reaches = |index: u8, mv: Mv, aim: Aim| -> bool {
        let Some(to) = me.and_then(|p| p.moves.get(index as usize)).map(|m| tb.mv(m.id).target) else { return matches!(aim, Aim::Open) };
        use MoveTarget as T;
        match aim {
            Aim::Open => true,
            Aim::Ally => mate && matches!(to, T::AllAdjacent | T::Allies | T::AllyTeam | T::AdjacentAlly),
            _ if matches!(mv, Mv::Is(_)) => true,
            Aim::Foe(x) => !matches!(to, T::User | T::Allies | T::AllyTeam | T::AllySide | T::AdjacentAlly | T::AdjacentAllyOrSelf | T::All) && (0..2).any(|k| foe(k).is_some_and(|p| x.is(p))),
            _ => !matches!(to, T::User | T::Allies | T::AllyTeam | T::AllySide | T::AdjacentAlly | T::AdjacentAllyOrSelf | T::All),
        }
    };
    let aimed = |index: u8, mv: Mv, t: Option<Target>, aim: Aim| -> bool {
        let Some(t) = t else { return reaches(index, mv, aim) };
        match (aim, t) {
            (Aim::Open, _) => true,
            (Aim::Ally, Target::Ally(k)) => k as usize != slot,
            (Aim::Slot(n), Target::Foe(k)) => k == n,
            (Aim::Foe(x), Target::Foe(k)) => foe(k).is_some_and(|p| x.is(p)),
            (Aim::Weakest, Target::Foe(k)) => by_hp(|a, b| a < b) == Some(k),
            (Aim::Healthiest, Target::Foe(k)) => by_hp(|a, b| a > b) == Some(k),
            _ => false,
        }
    };
    let all = legal.slot(slot).iter().copied();
    match a.act {
        Do::Move { mv, aim, mega } => {
            let v: Vec<SlotAction> = all.filter(|x| matches!(x, SlotAction::Move { index, target, gimmick } if kind(*index, mv) && aimed(*index, mv, *target, aim) && (mega != Some(false) || gimmick.is_none()))).collect();
            // Mega Evolution is a wish: once it is used up, the move remains.
            let up: Vec<SlotAction> = if mega == Some(true) { v.iter().copied().filter(|x| matches!(x, SlotAction::Move { gimmick: Some(_), .. })).collect() } else { vec![] };
            if up.is_empty() { v } else { up }
        }
        Do::Switch(to) | Do::Send(to) => all.filter(|x| matches!(x, SlotAction::Switch(k) if s.team.get(*k as usize).is_some_and(|p| to.is(p)))).collect(),
        Do::Stay => all.filter(|x| matches!(x, SlotAction::Move { .. })).collect(),
        Do::Avoid(mv) => {
            let v: Vec<SlotAction> = all.clone().filter(|x| !matches!(x, SlotAction::Move { index, .. } if kind(*index, mv))).collect();
            // Nothing else left to do: then there is nothing to avoid.
            if v.is_empty() { all.collect() } else { v }
        }
    }
}
