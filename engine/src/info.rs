//! Static move facts the fast heuristics read, built once per dex.

use pikapro_data::gen9::moves as m;
use pikapro_data::{Dex, MoveCategory, MoveFlags, MoveId, MoveTarget, Type};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Attack,
    Protect,
    FakeOut,
    Tailwind,
    TrickRoom,
    Redirect,
    HelpingHand,
    Setup,
    Heal,
    Sleep,
    Cripple,
    Disrupt,
    Weather,
    Terrain,
    Screen,
    GuardSide,
    Pivot,
    Hazard,
    Other,
}

#[derive(Clone, Copy, Debug)]
pub struct MoveInfo {
    pub ty: Type,
    pub cat: MoveCategory,
    pub bp: f32,
    pub acc: f32,
    pub priority: i8,
    pub target: MoveTarget,
    pub flags: MoveFlags,
    pub role: Role,
    pub spread: bool,
    pub secondary: bool,
    pub self_drop: bool,
    pub flinch: f32,
    pub recoil: bool,
    pub self_destruct: bool,
}

pub struct Tables {
    pub moves: Vec<MoveInfo>,
}

fn role(id: MoveId, d: &pikapro_data::MoveData) -> Role {
    match id {
        m::FAKE_OUT => return Role::FakeOut,
        m::TAILWIND => return Role::Tailwind,
        m::TRICK_ROOM => return Role::TrickRoom,
        m::FOLLOW_ME | m::RAGE_POWDER => return Role::Redirect,
        m::HELPING_HAND => return Role::HelpingHand,
        m::WIDE_GUARD | m::QUICK_GUARD => return Role::GuardSide,
        m::PROTECT
        | m::DETECT
        | m::SPIKY_SHIELD
        | m::BANEFUL_BUNKER
        | m::BURNING_BULWARK
        | m::KINGS_SHIELD
        | m::SILK_TRAP
        | m::OBSTRUCT
        | m::ENDURE => return Role::Protect,
        m::TAUNT | m::ENCORE | m::DISABLE | m::QUASH | m::IMPRISON => return Role::Disrupt,
        m::REFLECT | m::LIGHT_SCREEN | m::AURORA_VEIL => return Role::Screen,
        m::STEALTH_ROCK | m::SPIKES | m::TOXIC_SPIKES | m::STICKY_WEB => return Role::Hazard,
        m::STRENGTH_SAP | m::REST => return Role::Heal,
        _ => {}
    }
    if d.category != MoveCategory::Status {
        return Role::Attack;
    }
    if d.weather.is_some() {
        return Role::Weather;
    }
    if d.terrain.is_some() {
        return Role::Terrain;
    }
    if d.heal.is_some() || d.flags.contains(MoveFlags::HEAL) {
        return Role::Heal;
    }
    if d.self_switch.is_some() {
        return Role::Pivot;
    }
    match d.status {
        Some(pikapro_data::StatusId::Sleep) => return Role::Sleep,
        Some(_) => return Role::Cripple,
        None => {}
    }
    if d.volatile_status == Some("yawn") {
        return Role::Sleep;
    }
    if let Some(b) = d.self_boosts.or(d.boosts) {
        let up: i32 = b.stages.iter().map(|&x| x as i32).sum();
        if up > 0 && d.target == MoveTarget::User {
            return Role::Setup;
        }
        if up < 0 {
            return Role::Cripple;
        }
    }
    if matches!(id, m::BELLY_DRUM | m::CLANGOROUS_SOUL | m::NO_RETREAT | m::SHELL_SMASH) {
        return Role::Setup;
    }
    Role::Other
}

impl Tables {
    pub fn build(dex: &Dex) -> Tables {
        let moves = (0..dex.moves.len())
            .map(|i| {
                let id = MoveId(i as u16);
                let d = dex.move_(id);
                let hits = match d.multihit {
                    Some((2, 5)) => 3.1,
                    Some((a, b)) => (a as f32 + b as f32) / 2.0,
                    None => 1.0,
                };
                let hits = if id == m::POPULATION_BOMB { 7.0 } else { hits };
                MoveInfo {
                    ty: d.ty,
                    cat: d.category,
                    bp: d.base_power as f32 * hits,
                    acc: d.accuracy.map_or(1.0, |a| a as f32 / 100.0),
                    priority: d.priority,
                    target: d.target,
                    flags: d.flags,
                    role: role(id, d),
                    spread: matches!(d.target, MoveTarget::AllAdjacent | MoveTarget::AllAdjacentFoes),
                    secondary: !d.secondaries.is_empty(),
                    self_drop: d.self_boosts.is_some_and(|b| b.stages.iter().any(|&x| x < 0)),
                    flinch: d
                        .secondaries
                        .iter()
                        .filter(|s| s.volatile_status == Some("flinch"))
                        .map(|s| s.chance as f32 / 100.0)
                        .fold(0.0, f32::max),
                    recoil: d.recoil.is_some(),
                    self_destruct: d.self_destruct,
                }
            })
            .collect();
        Tables { moves }
    }

    #[inline]
    pub fn mv(&self, id: MoveId) -> &MoveInfo {
        &self.moves[id.index()]
    }
}
