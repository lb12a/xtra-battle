//! Action candidates: per-slot features, a linear prior over them, joint
//! choices with pair terms, and the fast policies built on it.

use crate::ctx::{Ctx, MonCtx};
use crate::info::Role;
use pikapro::state::{SideId, Status, Volatiles};
use pikapro::{Battle, BattleRng, Choice, LegalActions, Request, SlotAction, Target};
use pikapro_data::gen9::{abilities as a, items as i, moves as m};
use pikapro_data::{MoveCategory, MoveFlags, MoveTarget, Type};

pub const N_ACT: usize = 40;

/// Starting weights, set by hand. Self-play refines them (`train_prior`).
pub const HAND_WEIGHTS: [f32; N_ACT] = [
    0.0,  // 0 attack
    2.2,  // 1 damage share of remaining HP (sum over foes)
    1.6,  // 2 knocks out
    1.6,  // 3 knocks out before the target acts
    -1.2, // 4 miss chance
    -3.0, // 5 damage to own ally
    0.3,  // 6 hits both foes
    0.5,  // 7 target is dangerous
    -5.0, // 8 no effect
    0.3,  // 9 priority move
    -0.4, // 10 lowers own stats
    -0.3, // 11 target may protect
    1.5,  // 12 Fake Out that flinches
    -0.2, // 13 protect
    1.8,  // 14 protect while in danger
    -4.0, // 15 protect right after protecting
    0.6,  // 16 protect while the foe's speed control runs
    1.8,  // 17 Tailwind that turns speed around
    -4.0, // 18 speed control already up
    2.4,  // 19 Trick Room for a slower team
    -3.0, // 20 Trick Room for a faster team
    0.9,  // 21 redirection with a threatened ally
    0.9,  // 22 Helping Hand for an attacking ally
    2.2,  // 23 sleep move that works
    0.9,  // 24 crippling move that works
    -4.0, // 25 status move that fails
    1.3,  // 26 setup while safe
    -1.2, // 27 setup while in danger
    1.8,  // 28 healing by missing HP
    0.7,  // 29 disruption
    0.5,  // 30 weather or terrain not up yet
    1.2,  // 31 screen not up yet
    -1.0, // 32 switch
    1.8,  // 33 switch: better defensive matchup
    0.9,  // 34 switch while in danger
    -1.2, // 35 switch throws away boosts
    0.2,  // 36 pivot move
    1.0,  // 37 Mega Evolution
    0.0,  // 38 other status move
    0.0,  // 39 pass
];

#[derive(Clone, Copy)]
pub struct SlotCand {
    pub act: SlotAction,
    pub phi: [f32; N_ACT],
    pub score: f32,
    /// Share of each active foe's remaining HP this action removes.
    pub hit: [f32; 2],
    pub protect: bool,
    pub switch: Option<u8>,
    pub attack: bool,
    pub helping: bool,
}

impl Default for SlotCand {
    fn default() -> Self {
        SlotCand { act: SlotAction::Pass, phi: [0.0; N_ACT], score: 0.0, hit: [0.0; 2], protect: false, switch: None, attack: false, helping: false }
    }
}

pub fn dot(w: &[f32; N_ACT], f: &[f32; N_ACT]) -> f32 {
    w.iter().zip(f).map(|(x, y)| x * y).sum()
}

fn status_immune(d: &MonCtx, mi: &crate::info::MoveInfo, id: pikapro_data::MoveId, prankster: bool) -> bool {
    if prankster && d.types.contains(&Some(Type::Dark)) {
        return true;
    }
    if d.ability == a::GOOD_AS_GOLD {
        return true;
    }
    if mi.flags.contains(MoveFlags::POWDER) && (d.types.contains(&Some(Type::Grass)) || d.item == Some(i::SAFETY_GOGGLES) || d.ability == a::OVERCOAT) {
        return true;
    }
    match id {
        m::THUNDER_WAVE | m::NUZZLE => d.types.contains(&Some(Type::Electric)) || d.types.contains(&Some(Type::Ground)) || d.ability == a::LIMBER,
        m::WILL_O_WISP => d.types.contains(&Some(Type::Fire)) || matches!(d.ability, a::WATER_VEIL | a::WATER_BUBBLE | a::THERMAL_EXCHANGE | a::FLASH_FIRE),
        m::TOXIC | m::POISON_GAS | m::POISON_POWDER => d.types.contains(&Some(Type::Poison)) || d.types.contains(&Some(Type::Steel)),
        m::SPORE | m::SLEEP_POWDER | m::HYPNOSIS | m::YAWN | m::DARK_VOID => matches!(d.ability, a::INSOMNIA | a::VITAL_SPIRIT | a::SWEET_VEIL | a::PURIFYING_SALT),
        _ => false,
    }
}

/// Scores every legal action of one slot into `out`.
pub fn slot_cands(cx: &Ctx<'_>, w: &[f32; N_ACT], side: SideId, legal: &LegalActions, slot: usize, force: bool, out: &mut Vec<SlotCand>) {
    out.clear();
    let (s, e) = (side.index(), side.foe().index());
    let st = &cx.st.sides[s];
    let foe = &cx.st.sides[e];
    let me = st.active[slot].map(|k| k as usize);
    let act = |q: usize, k: usize| cx.st.sides[q].active[k].map(|x| x as usize).filter(|&x| cx.mons[q][x].alive);
    let foes = [act(e, 0), if cx.doubles { act(e, 1) } else { None }];
    let ally = if cx.doubles { act(s, 1 - slot) } else { None };
    let danger = |x: usize| {
        let u = &cx.mons[s][x];
        foes.iter().flatten().map(|&y| cx.best[e][y][x]).sum::<f32>() / u.hp.max(0.02)
    };
    let my_danger = me.map_or(0.0, |x| danger(x).min(1.5));
    for &act in legal.slot(slot) {
        let mut c = SlotCand { act, ..SlotCand::default() };
        let f = &mut c.phi;
        match act {
            SlotAction::Pass => f[39] = 1.0,
            SlotAction::Switch(k) => {
                let k = k as usize;
                c.switch = Some(k as u8);
                let mine = &cx.mons[s][k];
                f[32] = if force { 0.0 } else { 1.0 };
                let offence = foes.iter().flatten().map(|&y| (cx.best[s][k][y] / cx.mons[e][y].hp.max(0.02)).min(1.0)).fold(0.0, f32::max);
                let into = danger(k).min(1.5);
                if force || me.is_none() {
                    f[33] = 0.7 * offence - 0.6 * into + 0.3 * mine.hp;
                } else {
                    let x = me.unwrap();
                    let now = foes.iter().flatten().map(|&y| (cx.best[s][x][y] / cx.mons[e][y].hp.max(0.02)).min(1.0)).fold(0.0, f32::max);
                    f[33] = (my_danger - into) * 0.7 + (offence - now) * 0.4;
                    f[34] = (my_danger - 0.6).clamp(0.0, 1.0);
                    let b = &st.team[x].boosts;
                    f[35] = ((b.atk + b.spa + b.spe + b.def + b.spd) as f32 / 2.0).clamp(-1.0, 2.0);
                }
            }
            SlotAction::Move { index, target, gimmick } => {
                let Some(x) = me else { continue };
                let u = &cx.mons[s][x];
                let p = &st.team[x];
                // A locked or forced move has its own slot index.
                let mc = u.moves[(index as usize).min(u.n.saturating_sub(1))];
                let mi = cx.t.mv(mc.id);
                let power = if gimmick.is_some() { 1.12 } else { 1.0 };
                f[37] = gimmick.is_some() as u8 as f32;
                let prio = mi.priority > 0
                    || (mc.id == m::GRASSY_GLIDE && cx.terrain == Some(pikapro::state::Terrain::Grassy))
                    || (u.ability == a::GALE_WINGS && mc.ty == Type::Flying && u.hp > 0.99);
                let to_ally = matches!(target, Some(Target::Ally(q)) if q as usize != slot);
                if mi.cat != MoveCategory::Status {
                    c.attack = true;
                    f[0] = 1.0;
                    f[4] = 1.0 - mi.acc;
                    f[9] = prio as u8 as f32;
                    f[10] = mi.self_drop as u8 as f32;
                    let spread = mi.spread && cx.doubles;
                    let mut any = false;
                    for (k, y) in foes.iter().enumerate() {
                        let Some(y) = *y else { continue };
                        let aimed = match (mi.target, target) {
                            (MoveTarget::AllAdjacent | MoveTarget::AllAdjacentFoes, _) => 1.0,
                            (_, Some(Target::Foe(q))) => (q as usize == k) as u8 as f32,
                            (_, None) => 1.0 / foes.iter().flatten().count() as f32,
                            _ => 0.0,
                        };
                        if aimed == 0.0 {
                            continue;
                        }
                        let d = &cx.mons[e][y];
                        let mut v = (power * cx.dmg(u, &mc, d, e, spread) / d.hp.max(0.02)).min(1.4);
                        if mi.role == Role::FakeOut && p.active_move_actions > 0 {
                            v = 0.0;
                        }
                        if prio && foes.iter().flatten().any(|&z| matches!(cx.mons[e][z].ability, a::ARMOR_TAIL | a::QUEENLY_MAJESTY | a::DAZZLING)) {
                            v = 0.0;
                        }
                        any |= v > 0.0;
                        c.hit[k] = v * aimed;
                        f[1] += v.min(1.0) * aimed;
                        let sash = d.hp > 0.99 && (d.item == Some(i::FOCUS_SASH) || d.ability == a::STURDY);
                        let ko = if sash { 0.0 } else { ((v - 0.82) * 5.0).clamp(0.0, 1.0) * aimed };
                        f[2] += ko;
                        if prio || cx.faster(u, d) {
                            f[3] += ko;
                        }
                        let threat = cx.best[e][y][x].max(ally.map_or(0.0, |z| cx.best[e][y][z]));
                        f[7] += aimed * threat.min(1.2) * v.min(1.0);
                        let dv = &foe.team[y].volatiles;
                        if foe.team[y].stall_turns == 0 && !dv.has(Volatiles::STALL) && foe.team[y].moves.iter().any(|q| cx.t.mv(q.id).role == Role::Protect) {
                            f[11] += aimed * v.min(1.0);
                        }
                        if mi.role == Role::FakeOut && v > 0.0 && d.ability != a::INNER_FOCUS && d.item != Some(i::COVERT_CLOAK) {
                            f[12] += 1.0;
                        }
                    }
                    if spread && c.hit[0] > 0.0 && c.hit[1] > 0.0 {
                        f[6] = 1.0;
                    }
                    if let Some(z) = ally
                        && (mi.target == MoveTarget::AllAdjacent || to_ally)
                    {
                        let d = &cx.mons[s][z];
                        if d.ability != a::TELEPATHY {
                            f[5] = (cx.dmg(u, &mc, d, s, spread) / d.hp.max(0.02)).min(1.5);
                        }
                    }
                    if !any {
                        f[8] = 1.0;
                    }
                } else {
                    let tgt = match target {
                        Some(Target::Foe(q)) => foes[q as usize],
                        _ => foes[0].or(foes[1]),
                    };
                    let slower = |x: usize| foes.iter().flatten().filter(|&&y| cx.mons[s][x].spe < cx.mons[e][y].spe).count() as f32;
                    let own: f32 = slower(x) + ally.map_or(0.0, slower);
                    let pairs = (foes.iter().flatten().count() * (1 + ally.is_some() as usize)).max(1) as f32;
                    match mi.role {
                        Role::Protect => {
                            c.protect = true;
                            f[13] = 1.0;
                            f[14] = my_danger.min(1.2);
                            f[15] = (p.stall_turns > 0 || p.volatiles.has(Volatiles::STALL)) as u8 as f32;
                            f[16] = (foe.conditions.tailwind > 0) as u8 as f32;
                        }
                        Role::Tailwind => {
                            if st.conditions.tailwind > 0 {
                                f[18] = 1.0
                            } else {
                                f[17] = if cx.tr { -0.5 } else { 0.4 + 0.6 * own / pairs }
                            }
                        }
                        Role::TrickRoom => {
                            let share = own / pairs;
                            if cx.tr {
                                f[18] = if share > 0.5 { 1.0 } else { -0.3 }
                            } else if share > 0.5 {
                                f[19] = share
                            } else {
                                f[20] = 1.0 - share
                            }
                        }
                        Role::Redirect => f[21] = ally.map_or(-1.0, |z| danger(z).min(1.2)),
                        Role::HelpingHand => {
                            c.helping = true;
                            f[22] = if ally.is_some() { 1.0 } else { -3.0 };
                        }
                        Role::Sleep | Role::Cripple | Role::Disrupt => {
                            let side_wide = !matches!(mi.target, MoveTarget::Normal | MoveTarget::Any | MoveTarget::AdjacentFoe);
                            let bad = to_ally
                                || tgt.is_none_or(|y| {
                                    let d = &cx.mons[e][y];
                                    let done = match mi.role {
                                        Role::Disrupt => foe.team[y].volatiles.has(Volatiles::TAUNT | Volatiles::ENCORE | Volatiles::DISABLE),
                                        Role::Cripple if cx.dex.move_(mc.id).status.is_none() => false,
                                        _ => foe.team[y].status != Status::None,
                                    };
                                    done || status_immune(d, mi, mc.id, u.ability == a::PRANKSTER)
                                });
                            if bad && !side_wide {
                                f[25] = 1.0;
                            } else {
                                let k = match mi.role {
                                    Role::Sleep => 23,
                                    Role::Cripple => 24,
                                    _ => 29,
                                };
                                f[k] = mi.acc;
                            }
                        }
                        Role::Setup => {
                            let b = &p.boosts;
                            let up = (b.atk + b.spa + b.spe).max(0) as f32;
                            if my_danger > 0.75 {
                                f[27] = my_danger
                            } else {
                                f[26] = (1.0 - my_danger) / (1.0 + 0.5 * up)
                            }
                        }
                        Role::Heal => f[28] = if to_ally { ally.map_or(0.0, |z| 1.0 - cx.mons[s][z].hp) } else { 1.0 - u.hp } - 0.3,
                        Role::Weather | Role::Terrain => {
                            let d = cx.dex.move_(mc.id);
                            let up = (d.weather.is_some() && cx.weather.is_some()) || (d.terrain.is_some() && cx.terrain.is_some());
                            f[30] = if up { 0.0 } else { 1.0 };
                        }
                        Role::Screen => {
                            let o = &st.conditions;
                            let up = match mc.id {
                                m::REFLECT => o.reflect > 0,
                                m::LIGHT_SCREEN => o.light_screen > 0,
                                _ => o.aurora_veil > 0,
                            };
                            f[31] = if up { -3.0 } else { 1.0 };
                        }
                        Role::Pivot => f[36] = 1.0,
                        _ => f[38] = 1.0,
                    }
                }
            }
        }
        c.score = dot(w, &c.phi);
        out.push(c);
    }
    if out.is_empty() {
        out.push(SlotCand::default());
    }
}

#[derive(Clone, Copy)]
pub struct Joint {
    pub choice: Choice,
    pub score: f32,
    pub idx: [u8; 2],
}

fn pair_term(x: &SlotCand, y: &SlotCand) -> f32 {
    let mut t = 0.0;
    if x.attack && y.attack {
        for k in 0..2 {
            let (p, q) = (x.hit[k], y.hit[k]);
            if p >= 0.95 && q >= 0.95 {
                t -= 1.6;
            } else if p < 0.95 && q < 0.95 && p > 0.05 && q > 0.05 && p + q >= 0.95 {
                t += 1.4;
            }
        }
    }
    if x.protect && y.protect {
        t -= 1.6;
    }
    if x.switch.is_some() && y.switch.is_some() {
        t -= 1.2;
    }
    if (x.helping && !y.attack) || (y.helping && !x.attack) {
        t -= 3.0;
    }
    t
}

/// The `keep` best joint choices by prior score, best first. `only` limits the
/// actions of a slot to a list.
pub fn joint_cands(cx: &Ctx<'_>, w: &[f32; N_ACT], side: SideId, legal: &LegalActions, force: bool, keep: usize, slots: &mut [Vec<SlotCand>; 2], only: Option<&[Option<Vec<SlotAction>>; 2]>) -> Vec<Joint> {
    let active = if cx.doubles { 2 } else { 1 };
    for k in 0..active {
        slot_cands(cx, w, side, legal, k, force, &mut slots[k]);
        if let Some(l) = only.and_then(|o| o[k].as_ref()) {
            slots[k].retain(|c| l.contains(&c.act));
        }
        slots[k].sort_unstable_by(|p, q| q.score.total_cmp(&p.score));
    }
    if active == 1 {
        return slots[0]
            .iter()
            .enumerate()
            .filter(|(_, c)| legal.is_legal(&Choice::single(c.act)))
            .take(keep)
            .map(|(k, c)| Joint { choice: Choice::single(c.act), score: c.score, idx: [k as u8, 0] })
            .collect();
    }
    let wide = (keep + 4).min(14);
    let mut out: Vec<Joint> = Vec::with_capacity(wide * wide);
    let mut full = false;
    loop {
        let lim = if full { usize::MAX } else { wide };
        for (p, x) in slots[0].iter().enumerate().take(lim) {
            for (q, y) in slots[1].iter().enumerate().take(lim) {
                let choice = Choice::doubles(x.act, y.act);
                if legal.is_legal(&choice) {
                    out.push(Joint { choice, score: x.score + y.score + pair_term(x, y), idx: [p as u8, q as u8] });
                }
            }
        }
        if !out.is_empty() || full {
            break;
        }
        full = true;
    }
    out.sort_unstable_by(|p, q| q.score.total_cmp(&p.score));
    out.truncate(keep);
    out
}

pub fn sample_softmax(js: &[Joint], temp: f32, rng: &mut BattleRng) -> usize {
    if js.len() <= 1 || temp <= 0.0 {
        return 0;
    }
    let top = js[0].score;
    let ws: Vec<f32> = js.iter().map(|j| ((j.score - top) / temp).exp()).collect();
    let sum: f32 = ws.iter().sum();
    let mut r = unit(rng) * sum;
    for (k, x) in ws.iter().enumerate() {
        r -= x;
        if r <= 0.0 {
            return k;
        }
    }
    0
}

pub fn unit(rng: &mut BattleRng) -> f32 {
    rng.random(1 << 20) as f32 / (1 << 20) as f32
}

/// The prior's own move: argmax for `temp` 0, softmax otherwise.
pub fn quick_choice(t: &crate::info::Tables, w: &[f32; N_ACT], b: &Battle, side: SideId, temp: f32, rng: &mut BattleRng) -> Choice {
    let legal = b.legal_actions(side);
    let force = matches!(legal.request(), Request::ForceSwitch { .. });
    let cx = Ctx::new(t, b.format(), b.state());
    let mut slots = [Vec::with_capacity(24), Vec::with_capacity(24)];
    let js = joint_cands(&cx, w, side, legal, force, if temp > 0.0 { 6 } else { 1 }, &mut slots, None);
    match js.get(sample_softmax(&js, temp, rng)) {
        Some(j) => j.choice,
        None => legal.sample(rng),
    }
}
