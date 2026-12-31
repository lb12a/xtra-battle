//! The battle agent: beliefs about hidden facts, simultaneous-move search over
//! real simulator turns, and team preview solved as a matrix game.

use crate::ctx::{Ctx, MAXM, N_GLOB, N_MON};
use crate::info::Tables;
use crate::net::{ActSample, Model, Sample, sigmoid};
use crate::policy::{self, Joint, SlotCand, joint_cands, quick_choice, unit};
use crate::tactic::Guide;
use pikapro::state::{PokemonState, SideId, Status, Volatiles};
use pikapro::stats::calc_stat;
use pikapro::{Battle, BattleRng, Choice, Format, Investment, Request, Seed, StatSystem};
use pikapro_data::{MoveCategory, Nature, Stat, Stats};

#[derive(Clone, Copy, Debug, Hash)]
pub struct SearchCfg {
    pub own: usize,
    pub foe: usize,
    pub first: u32,
    pub refine: u32,
    pub depth: u32,
    pub preview: usize,
    /// Shared answers in the first look at all team-preview plans.
    pub screen: usize,
    /// How often plans left out may come back as a better answer.
    pub oracle: usize,
    /// Turns played ahead for each pairing of the remaining plans, and how
    /// many times.
    pub ahead: u16,
    pub reps: u32,
}

#[derive(Clone, Copy, Debug, Hash)]
pub enum Kind {
    Random,
    Greedy,
    Heuristic,
    Search(SearchCfg),
}

pub struct Agent<'a> {
    pub kind: Kind,
    pub model: &'a Model,
    pub t: &'a Tables,
}

pub fn kind_by_name(name: &str) -> Option<Kind> {
    if let Some((base, x)) = name.split_once('+') {
        let (a, r) = x.split_once('x')?;
        let Kind::Search(mut c) = kind_by_name(base)? else { return None };
        (c.ahead, c.reps) = (a.parse().ok()?, r.parse().ok()?);
        return Some(Kind::Search(c));
    }
    // Playing the remaining plans out to the end twice is worth about five
    // points; racing many variants does without, decisions do not.
    let s = |own, foe, first, refine, depth, preview, screen, oracle, reps| Kind::Search(SearchCfg { own, foe, first, refine, depth, preview, screen, oracle, ahead: 99, reps });
    Some(match name {
        "random" => Kind::Random,
        "greedy" => Kind::Greedy,
        "heuristic" => Kind::Heuristic,
        "search-fast" => s(5, 5, 1, 0, 0, 8, 4, 3, 0),
        "search-check" => s(5, 5, 1, 0, 0, 8, 4, 3, 2),
        "search" => s(7, 7, 1, 1, 0, 12, 6, 5, 2),
        "search-deep" => s(9, 9, 1, 3, 1, 16, 8, 8, 6),
        _ => return None,
    })
}

/// Rows maximise, columns minimise. Regret matching+ with linear averaging.
pub fn solve(m: &[f32], n: usize, k: usize, iters: usize) -> (Vec<f32>, Vec<f32>, f32) {
    let (mut rx, mut ry) = (vec![0.0f32; n], vec![0.0f32; k]);
    let (mut sx, mut sy) = (vec![0.0f32; n], vec![0.0f32; k]);
    let norm = |r: &[f32], o: &mut [f32]| {
        let s: f32 = r.iter().sum();
        if s > 1e-9 {
            for (a, b) in o.iter_mut().zip(r) {
                *a = b / s;
            }
        } else {
            o.fill(1.0 / r.len() as f32);
        }
    };
    let (mut x, mut y) = (vec![0.0f32; n], vec![0.0f32; k]);
    let (mut ux, mut uy) = (vec![0.0f32; n], vec![0.0f32; k]);
    for it in 0..iters {
        norm(&rx, &mut x);
        norm(&ry, &mut y);
        uy.fill(0.0);
        for i in 0..n {
            let row = &m[i * k..(i + 1) * k];
            ux[i] = row.iter().zip(&y).map(|(a, b)| a * b).sum();
            for (u, a) in uy.iter_mut().zip(row) {
                *u += a * x[i];
            }
        }
        let v: f32 = ux.iter().zip(&x).map(|(a, b)| a * b).sum();
        let w = (it + 1) as f32;
        for i in 0..n {
            rx[i] = (rx[i] + ux[i] - v).max(0.0);
            sx[i] += w * x[i];
        }
        for j in 0..k {
            ry[j] = (ry[j] + v - uy[j]).max(0.0);
            sy[j] += w * y[j];
        }
    }
    norm(&sx.clone(), &mut sx);
    norm(&sy.clone(), &mut sy);
    let v = (0..n).map(|i| sx[i] * m[i * k..(i + 1) * k].iter().zip(&sy).map(|(a, b)| a * b).sum::<f32>()).sum();
    (sx, sy, v)
}

/// Win probability of P1 at this state.
pub fn eval_state(a: &Agent<'_>, b: &Battle) -> f32 {
    if let Some(r) = b.result() {
        return match r.winner {
            Some(SideId::P1) => 1.0,
            Some(SideId::P2) => 0.0,
            None => 0.5,
        };
    }
    let cx = Ctx::new(a.t, b.format(), b.state());
    let (mut mon, mut glob) = ([[[0.0; N_MON]; MAXM]; 2], [[0.0; N_GLOB]; 2]);
    cx.features(&mut mon, &mut glob);
    value_of(a.model, &cx, &mon, &glob)
}

fn active_bits(cx: &Ctx<'_>) -> [u8; 2] {
    [0, 1].map(|s| (0..cx.n[s]).filter(|&x| cx.mons[s][x].active).fold(0, |m, x| m | 1 << x))
}

fn value_of(m: &Model, cx: &Ctx<'_>, mon: &[[[f32; N_MON]; MAXM]; 2], glob: &[[f32; N_GLOB]; 2]) -> f32 {
    if m.trained {
        return m.value(cx.n, active_bits(cx), mon, glob);
    }
    let side = |s: usize| {
        let mut v = 0.0;
        for x in 0..cx.n[s] {
            let f = &mon[s][x];
            if f[1] == 0.0 {
                continue;
            }
            v += 0.5 + 0.5 * f[0] + 0.2 * (f[37] - f[43]) + 0.15 * f[40] - 0.15 * f[5] - 0.06 * (f[3] + f[4] + f[6]);
            if f[2] > 0.0 {
                v += 0.15 * (f[34] - f[41]) + 0.2 * f[38] * f[39] + 0.06 * (f[7] + f[9] + f[11]);
            }
        }
        v + 0.15 * glob[s][0]
    };
    sigmoid(1.7 * (side(0) - side(1)))
}

/// A plausible Stat Point spread for a set whose spread isn't known, from its
/// (public) nature, moves and base stats.
pub fn guess_investment(format: &Format, p: &PokemonState) -> Investment {
    let dex = format.dex;
    let base = dex.species(p.set_species).base_stats;
    let (mut phys, mut spec) = (0.0f32, 0.0f32);
    for mv in p.moves.iter() {
        let d = dex.move_(mv.id);
        match d.category {
            MoveCategory::Physical => phys += d.base_power.max(40) as f32,
            MoveCategory::Special => spec += d.base_power.max(40) as f32,
            MoveCategory::Status => {}
        }
    }
    let atk = if phys >= spec { Stat::Atk } else { Stat::SpA };
    let plus = p.nature.modifiers().map(|m| m.0);
    let (x, y) = match plus {
        Some(Stat::Spe) => (atk, Stat::Spe),
        Some(Stat::Def) => (Stat::Hp, Stat::Def),
        Some(Stat::SpD) => (Stat::Hp, Stat::SpD),
        Some(s @ (Stat::Atk | Stat::SpA)) if base[Stat::Spe] >= 78 => (s, Stat::Spe),
        Some(s @ (Stat::Atk | Stat::SpA)) => (Stat::Hp, s),
        _ if phys + spec < 90.0 => (Stat::Hp, if base[Stat::Def] < base[Stat::SpD] { Stat::Def } else { Stat::SpD }),
        _ => (Stat::Hp, atk),
    };
    let rest = if x == Stat::Hp || y == Stat::Hp { if y == Stat::Def { Stat::SpD } else { Stat::Def } } else { Stat::Hp };
    match format.stat_system {
        StatSystem::StatPoints => {
            let mut sp = Stats::splat(0u8);
            sp[x] = 32;
            sp[y] = 32;
            sp[rest] = 2;
            Investment::StatPoints(sp)
        }
        StatSystem::EffortValues => {
            let mut evs = Stats::splat(0u8);
            evs[x] = 252;
            evs[y] = 252;
            evs[rest] = 4;
            Investment::Evs { evs, ivs: Stats::splat(31) }
        }
    }
}

fn respread(format: &Format, p: &mut PokemonState, inv: &Investment, nature: Nature) {
    let (evs, ivs) = inv.effective();
    let old = p.stats[Stat::Hp].max(1) as u32;
    let plain = !p.volatiles.has(Volatiles::TRANSFORMED | Volatiles::POWER_TRICK | Volatiles::POWER_SHIFT);
    for s in Stat::ALL {
        p.set_stats[s] = calc_stat(s, format.dex.species(p.set_species).base_stats[s], ivs[s], evs[s], p.level, nature);
        if plain {
            let sp = if s == Stat::Hp { p.set_species } else { p.species };
            p.stats[s] = calc_stat(s, format.dex.species(sp).base_stats[s], ivs[s], evs[s], p.level, nature);
        }
    }
    p.evs = evs;
    p.ivs = ivs;
    let new = p.stats[Stat::Hp].max(1) as u32;
    if p.hp > 0 {
        p.hp = ((p.hp as u32 * new).div_ceil(old)).clamp(1, new) as u16;
    }
    if plain {
        p.speed = p.stats[Stat::Spe] as i32;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Plan {
    pub order: [u8; 6],
    pub n: u8,
    pub leads: u8,
}

impl Plan {
    pub fn ids(&self) -> &[u8] {
        &self.order[..self.n as usize]
    }
    pub fn mask(&self) -> u8 {
        self.ids().iter().fold(0, |m, &x| m | 1 << x)
    }
    pub fn lead_mask(&self) -> u8 {
        self.order[..self.leads as usize].iter().fold(0, |m, &x| m | 1 << x)
    }
    pub fn from_ids(ids: &[u8], leads: usize) -> Option<Plan> {
        if ids.is_empty() || ids.len() > 6 || ids.iter().any(|&x| x > 5) {
            return None;
        }
        let mut order = [0; 6];
        order[..ids.len()].copy_from_slice(ids);
        let p = Plan { order, n: ids.len() as u8, leads: leads as u8 };
        (p.mask().count_ones() as usize == ids.len()).then_some(p)
    }
}

/// Every bring/lead plan, up to the order of the back.
pub fn plans(team: usize, bring: usize, leads: usize) -> Vec<Plan> {
    let mut out = vec![];
    for lead in 0u32..1 << team {
        if lead.count_ones() as usize != leads {
            continue;
        }
        for back in 0u32..1 << team {
            if back & lead != 0 || back.count_ones() as usize != bring - leads {
                continue;
            }
            let mut ids: Vec<u8> = (0..team as u8).filter(|x| lead >> x & 1 == 1).collect();
            ids.extend((0..team as u8).filter(|x| back >> x & 1 == 1));
            out.push(Plan::from_ids(&ids, leads).unwrap());
        }
    }
    out
}

pub struct Preview {
    pub own: Vec<(Plan, f32)>,
    pub foe: Vec<(Plan, f32)>,
    pub value: f32,
}

#[derive(Clone)]
/// What one player assumes about the other: the public sheet with guessed
/// spreads, and which four it will bring.
pub struct Belief {
    pub tmpl: Vec<PokemonState>,
    pub spread: Vec<Investment>,
    pub seen: u8,
    pub preview: Option<std::sync::Arc<Preview>>,
}

/// `battle` must still be at team preview.
pub fn believed_preview(battle: &Battle, side: SideId) -> (Battle, Belief) {
    let mut b = battle.clone();
    b.set_logging(false);
    let foe = side.foe();
    let f = b.format().clone();
    let spread: Vec<Investment> = b.state().side(foe).team.iter().map(|p| guess_investment(&f, p)).collect();
    b.edit_state(|st| {
        for (p, inv) in st.side_mut(foe).team.iter_mut().zip(&spread) {
            let n = p.nature;
            respread(&f, p, inv, n);
        }
    });
    let tmpl = b.state().side(foe).team.iter().copied().collect();
    (b, Belief { tmpl, spread, seen: 0, preview: None })
}

impl Belief {
    /// Everything that has been on the field is known from then on. Damage,
    /// a status or a faint also prove it: a Pokémon can come in and leave
    /// (or faint) within one turn, between two decisions.
    pub fn observe(&mut self, b: &Battle, side: SideId) {
        let s = b.state().side(side.foe());
        for k in s.active.iter().flatten() {
            self.seen |= 1 << s.team[*k as usize].id;
        }
        for p in s.team.iter() {
            if p.hp < p.max_hp() || p.status != Status::None {
                self.seen |= 1 << p.id;
            }
        }
    }

    /// A battle consistent with what `side` has seen.
    pub fn sample(&self, b: &Battle, side: SideId, rng: &mut BattleRng) -> Battle {
        let foe = side.foe();
        let mut w = b.fork(Seed::fast(rng.next_u32() as u64));
        w.set_logging(false);
        let f = b.format().clone();
        let team = &b.state().side(foe).team;
        let unseen = team.iter().filter(|p| self.seen >> p.id & 1 == 0).count();
        let mut pool: Vec<u8> = vec![];
        if unseen > 0 {
            if let Some(pv) = &self.preview {
                let fit: Vec<_> = pv.foe.iter().filter(|(p, q)| *q > 0.0 && p.mask() & self.seen == self.seen).collect();
                let sum: f32 = fit.iter().map(|x| x.1).sum();
                if sum > 0.0 && unit(rng) > 0.15 {
                    let mut r = unit(rng) * sum;
                    for (p, q) in fit {
                        r -= q;
                        if r <= 0.0 {
                            pool = p.ids().iter().copied().filter(|x| self.seen >> x & 1 == 0).collect();
                            break;
                        }
                    }
                }
            }
            if pool.len() < unseen {
                pool = (0..self.tmpl.len() as u8).filter(|x| self.seen >> x & 1 == 0).collect();
            }
            rng.shuffle(&mut pool);
        }
        w.edit_state(|st| {
            for p in st.side_mut(foe).team.iter_mut() {
                if self.seen >> p.id & 1 == 0 {
                    if let Some(x) = pool.pop() {
                        *p = self.tmpl[x as usize];
                    }
                } else {
                    let (inv, n) = (self.spread[p.id as usize], p.nature);
                    respread(&f, p, &inv, n);
                }
            }
        });
        w
    }
}

/// Answers forced switches (and anything else that isn't a full turn) with the
/// prior until both sides choose moves again.
fn settle(a: &Agent<'_>, b: &mut Battle, rng: &mut BattleRng) {
    for _ in 0..12 {
        if b.is_over() {
            return;
        }
        let forced = SideId::BOTH.iter().any(|&s| matches!(b.legal_actions(s).request(), Request::ForceSwitch { .. }));
        if !forced {
            return;
        }
        step_quick(a, b, 0.0, rng);
    }
}

fn step_quick(a: &Agent<'_>, b: &mut Battle, temp: f32, rng: &mut BattleRng) {
    let ch = SideId::BOTH.map(|s| (!b.legal_actions(s).is_waiting()).then(|| quick_choice(a.t, &a.model.pol, b, s, temp, rng)));
    for s in SideId::BOTH {
        if let Some(c) = ch[s.index()] {
            let _ = b.submit(s, c);
        }
    }
}

pub fn preview(a: &Agent<'_>, pb: &Battle, side: SideId, cfg: &SearchCfg, rng: &mut BattleRng) -> Preview {
    let f = pb.format();
    let leads = f.active_per_side();
    let dims = SideId::BOTH.map(|s| {
        let n = pb.state().side(s).team.len();
        let bring = f.team_preview.brought(n);
        plans(n, bring, leads)
    });
    let (own, foe) = (&dims[side.index()], &dims[side.foe().index()]);
    // Own plans are rows, the foe's are columns; every pairing is looked at
    // once and remembered.
    let (nr, nc) = (own.len(), foe.len());
    let mut seen = vec![f32::NAN; nr * nc];
    let mut at = |x: usize, y: usize, rng: &mut BattleRng| -> f32 {
        let k = x * nc + y;
        if seen[k].is_nan() {
            let mut b = pb.fork(Seed::fast(rng.next_u32() as u64));
            let _ = b.submit(side, Choice::team(own[x].ids()));
            let _ = b.submit(side.foe(), Choice::team(foe[y].ids()));
            settle(a, &mut b, rng);
            let v = eval_state(a, &b);
            seen[k] = if side == SideId::P1 { v } else { 1.0 - v };
        }
        seen[k]
    };
    let draw = |n: usize, k: usize, rng: &mut BattleRng| -> Vec<usize> {
        let mut ix: Vec<usize> = (0..n).collect();
        rng.shuffle(&mut ix);
        ix.truncate(k);
        ix
    };
    let top = |v: &[f32], k: usize| {
        let mut ix: Vec<usize> = (0..v.len()).collect();
        ix.sort_by(|&p, &q| v[q].total_cmp(&v[p]));
        ix.truncate(k);
        ix
    };
    // First look: all plans of a side against the same few answers, so what
    // separates two plans is the plans and not who they happened to meet.
    let (ys, xs) = (draw(nc, cfg.screen, rng), draw(nr, cfg.screen, rng));
    let so: Vec<f32> = (0..nr).map(|x| ys.iter().map(|&y| at(x, y, rng)).sum()).collect();
    let sf: Vec<f32> = (0..nc).map(|y| xs.iter().map(|&x| -at(x, y, rng)).sum()).collect();
    let (mut rows, mut cols) = (top(&so, cfg.preview), top(&sf, cfg.preview));
    let (mut px, mut py, mut value) = (vec![], vec![], 0.5);
    for round in 0..=cfg.oracle {
        let mut m = Vec::with_capacity(rows.len() * cols.len());
        for &x in &rows {
            for &y in &cols {
                m.push(at(x, y, rng));
            }
        }
        (px, py, value) = solve(&m, rows.len(), cols.len(), 300);
        if round == cfg.oracle {
            break;
        }
        // Does any plan left out do better against this answer? Then it joins.
        let main = |ix: &[usize], p: &[f32]| ix.iter().copied().zip(p.iter().copied()).filter(|q| q.1 > 0.05).collect::<Vec<_>>();
        let (mx, my) = (main(&rows, &px), main(&cols, &py));
        let (wx, wy): (f32, f32) = (mx.iter().map(|q| q.1).sum(), my.iter().map(|q| q.1).sum());
        let vo: Vec<f32> = (0..nr).map(|x| my.iter().map(|&(y, q)| q * at(x, y, rng)).sum::<f32>() / wy).collect();
        let vf: Vec<f32> = (0..nc).map(|y| -mx.iter().map(|&(x, q)| q * at(x, y, rng)).sum::<f32>() / wx).collect();
        let (gx, gy): (Vec<usize>, Vec<usize>) = (
            top(&vo, 3).into_iter().filter(|x| vo[*x] > value + 0.004 && !rows.contains(x)).collect(),
            top(&vf, 3).into_iter().filter(|y| -vf[*y] < value - 0.004 && !cols.contains(y)).collect(),
        );
        if gx.is_empty() && gy.is_empty() {
            break;
        }
        rows.extend(gx);
        cols.extend(gy);
    }
    if cfg.reps > 0 {
        let mut m = Vec::with_capacity(rows.len() * cols.len());
        for &x in &rows {
            for &y in &cols {
                let mut sum = at(x, y, rng);
                for _ in 0..cfg.reps {
                    let mut b = pb.fork(Seed::fast(rng.next_u32() as u64));
                    let _ = b.submit(side, Choice::team(own[x].ids()));
                    let _ = b.submit(side.foe(), Choice::team(foe[y].ids()));
                    let mut guard = 0;
                    while !b.is_over() && b.turn() <= cfg.ahead && guard < 400 {
                        step_quick(a, &mut b, 0.3, rng);
                        guard += 1;
                    }
                    settle(a, &mut b, rng);
                    let v = eval_state(a, &b);
                    sum += if side == SideId::P1 { v } else { 1.0 - v };
                }
                m.push(sum / (1 + cfg.reps) as f32);
            }
        }
        (px, py, value) = solve(&m, rows.len(), cols.len(), 300);
    }
    let pick = |ix: &[usize], pl: &[Plan], p: &[f32]| ix.iter().zip(p).map(|(&i, &q)| (pl[i], q)).filter(|x| x.1 > 0.02).collect::<Vec<_>>();
    Preview { own: pick(&rows, own, &px), foe: pick(&cols, foe, &py), value }
}

/// The best of `own` against the mix the foe is expected to bring, and how much
/// it gives away against the plan the search would play, by its own estimate.
pub fn best_plan(a: &Agent<'_>, pb: &Battle, side: SideId, pv: &Preview, own: &[Plan]) -> Option<(Plan, f32)> {
    let Kind::Search(cfg) = a.kind else { return own.first().map(|p| (*p, 0.0)) };
    let mut rng = BattleRng::new(Seed::fast(0x1EAD + side.index() as u64));
    let sum: f32 = pv.foe.iter().map(|x| x.1).sum();
    let mut value = |p: &Plan, reps: u32| -> f32 {
        let mut s = 0.0;
        for (q, share) in &pv.foe {
            for r in 0..reps {
                let mut b = pb.fork(Seed::fast(rng.next_u32() as u64));
                let _ = b.submit(side, Choice::team(p.ids()));
                let _ = b.submit(side.foe(), Choice::team(q.ids()));
                // The first look is the network's, the others are played out.
                let mut guard = 0;
                while r > 0 && !b.is_over() && b.turn() <= cfg.ahead && guard < 400 {
                    step_quick(a, &mut b, 0.3, &mut rng);
                    guard += 1;
                }
                settle(a, &mut b, &mut rng);
                let v = eval_state(a, &b);
                s += share / sum.max(1e-6) * if side == SideId::P1 { v } else { 1.0 - v } / reps as f32;
            }
        }
        s
    };
    let reps = 1 + cfg.reps;
    let mut best: Option<(Plan, f32)> = None;
    for p in own {
        let v = value(p, reps);
        if best.is_none_or(|b| v > b.1) {
            best = Some((*p, v));
        }
    }
    let free = pv.own.iter().max_by(|x, y| x.1.total_cmp(&y.1)).map_or(pv.value, |p| value(&p.0, reps));
    best.map(|(p, v)| (p, free - v))
}

pub struct Decision {
    pub choice: Choice,
    pub value: Option<f32>,
    /// Own candidates with probability and value against the foe's mix.
    pub own: Vec<(Choice, f32, f32)>,
    pub foe: Vec<(Choice, f32)>,
    pub acts: Vec<ActSample>,
    /// Tactic steps this choice carries out.
    pub by: Vec<(u8, u8)>,
}

impl Decision {
    fn plain(choice: Choice) -> Decision {
        Decision { choice, value: None, own: vec![], foe: vec![], acts: vec![], by: vec![] }
    }
}

const GREEDY: [f32; policy::N_ACT] = {
    let mut w = [0.0; policy::N_ACT];
    w[1] = 3.0;
    w[2] = 1.0;
    w[4] = -1.0;
    w[5] = -2.0;
    w[8] = -4.0;
    w[13] = -2.0;
    w[32] = -3.0;
    w[33] = 1.0;
    w[37] = 0.5;
    w[38] = -1.0;
    w
};

impl Agent<'_> {
    /// `guide` is what a tactic asks for: without a margin the only options,
    /// with one a wish that is granted if it costs no more than that.
    pub fn choose(&self, b: &Battle, side: SideId, belief: &Belief, rng: &mut BattleRng, keep: bool, guide: Option<&Guide>) -> Decision {
        let legal = b.legal_actions(side);
        let cfg = match self.kind {
            Kind::Random => return Decision::plain(legal.sample(rng)),
            // Baselines see the same believed state as the search does.
            Kind::Greedy | Kind::Heuristic => {
                let w = belief.sample(b, side, rng);
                let (pol, temp) = if matches!(self.kind, Kind::Greedy) { (&GREEDY, 0.0) } else { (&self.model.pol, 0.35) };
                let c = quick_choice(self.t, pol, &w, side, temp, rng);
                return Decision::plain(if legal.is_legal(&c) { c } else { legal.sample(rng) });
            }
            Kind::Search(c) => c,
        };
        let worlds: Vec<Battle> = (0..(cfg.first + cfg.refine).clamp(1, 3)).map(|_| belief.sample(b, side, rng)).collect();
        let foe = side.foe();
        let force = |s: SideId| matches!(b.legal_actions(s).request(), Request::ForceSwitch { .. });
        let mut slots: [Vec<SlotCand>; 2] = Default::default();
        let mut fslots: [Vec<SlotCand>; 2] = Default::default();
        let cx = Ctx::new(self.t, worlds[0].format(), worlds[0].state());
        let must = guide.filter(|g| g.margin.is_none()).map(|g| &g.allow);
        let mut own = joint_cands(&cx, &self.model.pol, side, legal, force(side), cfg.own, &mut slots, must);
        let fits = |c: &Choice| guide.is_some_and(|g| matches!(c, Choice::Actions(a) if g.allow.iter().zip(a).all(|(x, y)| x.as_ref().is_none_or(|x| x.contains(y)))));
        if let Some(g) = guide
            && g.margin.is_some()
        {
            // The slots' lists must keep their order, so this one has its own.
            let mut t: [Vec<SlotCand>; 2] = Default::default();
            for mut j in joint_cands(&cx, &self.model.pol, side, legal, force(side), 3, &mut t, Some(&g.allow)) {
                if own.iter().all(|o| o.choice != j.choice) {
                    for k in 0..2 {
                        if let Some(c) = t[k].get(j.idx[k] as usize) {
                            j.idx[k] = slots[k].iter().position(|x| x.act == c.act).unwrap_or(0) as u8;
                        }
                    }
                    own.push(j);
                }
            }
        }
        if own.is_empty() {
            return Decision::plain(legal.sample(rng));
        }
        let fl = worlds[0].legal_actions(foe);
        let mut fj: Vec<Option<Joint>> = if fl.is_waiting() {
            vec![None]
        } else {
            joint_cands(&cx, &self.model.pol, foe, fl, force(foe), cfg.foe, &mut fslots, None).into_iter().map(Some).collect()
        };
        if fj.is_empty() {
            fj.push(None);
        }
        let by = |c: &Choice| if fits(c) { guide.map(|g| g.by.clone()).unwrap_or_default() } else { vec![] };
        if own.len() == 1 && !keep {
            return Decision { by: by(&own[0].choice), ..Decision::plain(own[0].choice) };
        }
        let (mut n, k) = (own.len(), fj.len());
        let mut sum = vec![0.0f32; n * k];
        let mut cnt = vec![0.0f32; n * k];
        let run = |i: usize, j: usize, r: u32, own: &[Joint], rng: &mut BattleRng, salt: u32| -> f32 {
            let mut w = worlds[r as usize % worlds.len()].fork(Seed::fast((salt as u64) << 8 | r as u64));
            if w.submit(side, own[i].choice).is_err() {
                return 0.5;
            }
            if let Some(f) = &fj[j]
                && !w.legal_actions(foe).is_waiting()
                && w.submit(foe, f.choice).is_err()
            {
                let c = quick_choice(self.t, &self.model.pol, &w, foe, 0.0, rng);
                let _ = w.submit(foe, c);
            }
            settle(self, &mut w, rng);
            for _ in 0..cfg.depth {
                if w.is_over() {
                    break;
                }
                step_quick(self, &mut w, 0.4, rng);
                settle(self, &mut w, rng);
            }
            let v = eval_state(self, &w);
            if side == SideId::P1 { v } else { 1.0 - v }
        };
        let salt = rng.next_u32();
        for r in 0..cfg.first {
            for i in 0..n {
                for j in 0..k {
                    sum[i * k + j] += run(i, j, r, &own, rng, salt);
                    cnt[i * k + j] += 1.0;
                }
            }
        }
        let mean = |sum: &[f32], cnt: &[f32]| -> Vec<f32> { sum.iter().zip(cnt).map(|(a, b)| a / b.max(1.0)).collect() };
        if cfg.refine > 0 && n > 1 {
            // Spend the remaining samples on the rows still in contention.
            let m = mean(&sum, &cnt);
            let (_, y, v) = solve(&m, n, k, 120);
            let row = |i: usize| -> f32 { (0..k).map(|j| m[i * k + j] * y[j]).sum() };
            let live: Vec<usize> = (0..n).filter(|&i| row(i) > v - 0.12 || fits(&own[i].choice)).collect();
            let cols: Vec<usize> = (0..k).filter(|&j| y[j] > 0.02 || k <= 3).collect();
            for r in cfg.first..cfg.first + cfg.refine {
                for &i in &live {
                    for &j in &cols {
                        sum[i * k + j] += run(i, j, r, &own, rng, salt);
                        cnt[i * k + j] += 1.0;
                    }
                }
            }
            if live.len() < n {
                let mut o = vec![];
                let (mut s2, mut c2) = (vec![], vec![]);
                for &i in &live {
                    o.push(own[i]);
                    s2.extend_from_slice(&sum[i * k..(i + 1) * k]);
                    c2.extend_from_slice(&cnt[i * k..(i + 1) * k]);
                }
                if !o.is_empty() {
                    (own, sum, cnt) = (o, s2, c2);
                    n = own.len();
                }
            }
        }
        let m = mean(&sum, &cnt);
        let (x, y, v) = solve(&m, n, k, 250);
        // Drop noise strategies, then sample the mix.
        let best = x.iter().copied().fold(0.0, f32::max);
        let px: Vec<f32> = x.iter().map(|&p| if p < 0.12 * best { 0.0 } else { p }).collect();
        let s: f32 = px.iter().sum();
        let mut r = unit(rng) * s;
        let mut pick = 0;
        for (i, p) in px.iter().enumerate() {
            if *p > 0.0 {
                pick = i;
                r -= p;
                if r <= 0.0 {
                    break;
                }
            }
        }
        if let Some(max) = guide.and_then(|g| g.margin) {
            let row = |i: usize| -> f32 { (0..k).map(|j| m[i * k + j] * y[j]).sum() };
            if let Some(i) = (0..n).filter(|&i| fits(&own[i].choice)).max_by(|&p, &q| row(p).total_cmp(&row(q)))
                && row(i) >= v - max
            {
                pick = i;
            }
        }
        let mut d = Decision { choice: own[pick].choice, value: Some(v), own: vec![], foe: vec![], acts: vec![], by: by(&own[pick].choice) };
        if keep {
            d.own = (0..n).map(|i| (own[i].choice, x[i], (0..k).map(|j| m[i * k + j] * y[j]).sum())).collect();
            d.foe = fj.iter().zip(&y).filter_map(|(f, p)| f.map(|f| (f.choice, *p))).collect();
            for (q, sc) in slots.iter().enumerate() {
                if sc.len() < 2 {
                    continue;
                }
                let mut p = vec![0.0; sc.len()];
                for (i, o) in own.iter().enumerate() {
                    p[o.idx[q] as usize] += x[i];
                }
                let upto = p.iter().rposition(|&z| z > 0.0).map_or(0, |z| z + 1).max(6).min(sc.len());
                d.acts.push(ActSample { phi: sc[..upto].iter().map(|c| c.phi).collect(), p: p[..upto].to_vec() });
            }
        }
        d
    }

    pub fn pick_plan(&self, pv: Option<&Preview>, b: &Battle, side: SideId, rng: &mut BattleRng) -> Plan {
        let n = b.state().side(side).team.len();
        let all = || plans(n, b.format().team_preview.brought(n), b.format().active_per_side());
        if let Some(pv) = pv
            && !pv.own.is_empty()
        {
            let s: f32 = pv.own.iter().map(|x| x.1).sum();
            let mut r = unit(rng) * s;
            for (p, q) in &pv.own {
                r -= q;
                if r <= 0.0 {
                    return *p;
                }
            }
            return pv.own[0].0;
        }
        let a = all();
        a[rng.random(a.len() as u32) as usize]
    }
}

pub fn sample_position(a: &Agent<'_>, b: &Battle, v: f32) -> Sample {
    let cx = Ctx::new(a.t, b.format(), b.state());
    let (mut mon, mut glob) = ([[[0.0; N_MON]; MAXM]; 2], [[0.0; N_GLOB]; 2]);
    cx.features(&mut mon, &mut glob);
    Sample::new(cx.n, active_bits(&cx), &mon, &glob, v)
}

