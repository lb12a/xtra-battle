//! A compact, derived view of a battle state for the heuristics and the value
//! network. Everything here is an estimate used to *rank* options. Real
//! outcomes always come from the simulator itself.

use crate::info::{MoveInfo, Role, Tables};
use pikapro::state::{BattleState, PokemonState, SideId, Status, Terrain, Volatiles, Weather};
use pikapro::{Format, GameType};
use pikapro_data::gen9::{abilities as a, items as i, moves as m};
use pikapro_data::{AbilityId, Dex, Effectiveness, ItemId, MoveCategory, MoveFlags, MoveId, Stat, Type};

pub const N_MON: usize = 48;
pub const N_GLOB: usize = 20;
pub const MAXM: usize = 6;

#[derive(Clone, Copy)]
pub struct MoveCtx {
    pub id: MoveId,
    pub ty: Type,
    pub bp: f32,
    pub usable: bool,
}

#[derive(Clone, Copy)]
pub struct MonCtx {
    pub alive: bool,
    pub active: bool,
    pub hp: f32,
    pub cur: f32,
    pub max: f32,
    pub types: [Option<Type>; 3],
    pub atk: f32,
    pub def: f32,
    pub spa: f32,
    pub spd: f32,
    pub spe: f32,
    pub ability: AbilityId,
    pub item: Option<ItemId>,
    pub statused: bool,
    pub burned: bool,
    pub grounded: bool,
    pub weight: f32,
    pub n: usize,
    pub moves: [MoveCtx; 4],
}

impl Default for MonCtx {
    fn default() -> Self {
        MonCtx {
            alive: false,
            active: false,
            hp: 0.0,
            cur: 0.0,
            max: 1.0,
            types: [None; 3],
            atk: 1.0,
            def: 1.0,
            spa: 1.0,
            spd: 1.0,
            spe: 1.0,
            ability: AbilityId(0),
            item: None,
            statused: false,
            burned: false,
            grounded: true,
            weight: 100.0,
            n: 0,
            moves: [MoveCtx { id: MoveId(0), ty: Type::Normal, bp: 0.0, usable: false }; 4],
        }
    }
}

pub struct Ctx<'a> {
    pub t: &'a Tables,
    pub dex: &'static Dex,
    pub st: &'a BattleState,
    pub doubles: bool,
    pub mons: [[MonCtx; MAXM]; 2],
    pub n: [usize; 2],
    pub weather: Option<Weather>,
    pub terrain: Option<Terrain>,
    pub tr: bool,
    /// Best estimated damage of mon `i` of side `s` on foe `j` (share of max HP).
    pub best: [[[f32; MAXM]; MAXM]; 2],
    pub best_prio: [[[f32; MAXM]; MAXM]; 2],
}

fn stage(x: i8) -> f32 {
    if x >= 0 { (2 + x) as f32 / 2.0 } else { 2.0 / (2 - x) as f32 }
}

fn type_item(item: ItemId) -> Option<Type> {
    Some(match item {
        i::CHARCOAL => Type::Fire,
        i::MYSTIC_WATER => Type::Water,
        i::MIRACLE_SEED => Type::Grass,
        i::MAGNET => Type::Electric,
        i::NEVER_MELT_ICE => Type::Ice,
        i::BLACK_BELT => Type::Fighting,
        i::POISON_BARB => Type::Poison,
        i::SOFT_SAND => Type::Ground,
        i::SHARP_BEAK => Type::Flying,
        i::TWISTED_SPOON => Type::Psychic,
        i::SILVER_POWDER => Type::Bug,
        i::HARD_STONE => Type::Rock,
        i::SPELL_TAG => Type::Ghost,
        i::DRAGON_FANG => Type::Dragon,
        i::BLACK_GLASSES => Type::Dark,
        i::METAL_COAT => Type::Steel,
        i::FAIRY_FEATHER => Type::Fairy,
        i::SILK_SCARF => Type::Normal,
        _ => return None,
    })
}

fn resist_berry(item: ItemId) -> Option<Type> {
    Some(match item {
        i::OCCA_BERRY => Type::Fire,
        i::PASSHO_BERRY => Type::Water,
        i::WACAN_BERRY => Type::Electric,
        i::RINDO_BERRY => Type::Grass,
        i::YACHE_BERRY => Type::Ice,
        i::CHOPLE_BERRY => Type::Fighting,
        i::KEBIA_BERRY => Type::Poison,
        i::SHUCA_BERRY => Type::Ground,
        i::COBA_BERRY => Type::Flying,
        i::PAYAPA_BERRY => Type::Psychic,
        i::TANGA_BERRY => Type::Bug,
        i::CHARTI_BERRY => Type::Rock,
        i::KASIB_BERRY => Type::Ghost,
        i::HABAN_BERRY => Type::Dragon,
        i::COLBUR_BERRY => Type::Dark,
        i::BABIRI_BERRY => Type::Steel,
        i::ROSELI_BERRY => Type::Fairy,
        _ => return None,
    })
}

impl<'a> Ctx<'a> {
    pub fn new(t: &'a Tables, format: &Format, st: &'a BattleState) -> Ctx<'a> {
        let mut c = Ctx {
            t,
            dex: format.dex,
            st,
            doubles: format.game_type == GameType::Doubles,
            mons: [[MonCtx::default(); MAXM]; 2],
            n: [0; 2],
            weather: st.field.weather,
            terrain: st.field.terrain,
            tr: st.field.trick_room_turns > 0,
            best: [[[0.0; MAXM]; MAXM]; 2],
            best_prio: [[[0.0; MAXM]; MAXM]; 2],
        };
        for s in SideId::BOTH {
            let side = st.side(s);
            c.n[s.index()] = side.team.len();
            for k in 0..side.team.len() {
                let mon = &side.team[k];
                c.mons[s.index()][k] = c.mon(s, k, mon);
            }
        }
        c.fill_best();
        c
    }

    fn mon(&self, s: SideId, k: usize, p: &PokemonState) -> MonCtx {
        let side = self.st.side(s);
        let active = side.is_active(k as u8);
        let max = p.stats[Stat::Hp].max(1) as f32;
        let types = if let Some(t) = p.volatile_counters.types { t } else { p.types };
        let ty = [Some(types.primary), types.secondary, p.volatile_counters.added_type];
        let b = &p.boosts;
        let item = p.item;
        let ab = p.ability;
        let statused = p.status != Status::None;
        let mut spe = p.stats[Stat::Spe] as f32 * stage(b.spe);
        if item == Some(i::CHOICE_SCARF) {
            spe *= 1.5;
        }
        if p.status == Status::Paralysis && ab != a::QUICK_FEET {
            spe *= 0.5;
        }
        if side.conditions.tailwind > 0 {
            spe *= 2.0;
        }
        let w = self.weather;
        let fast = match ab {
            a::CHLOROPHYLL => matches!(w, Some(Weather::Sun | Weather::HarshSun)),
            a::SWIFT_SWIM => matches!(w, Some(Weather::Rain | Weather::HeavyRain)),
            a::SAND_RUSH => w == Some(Weather::Sand),
            a::SLUSH_RUSH => w == Some(Weather::Snow),
            a::SURGE_SURFER => self.terrain == Some(Terrain::Electric),
            a::UNBURDEN => p.volatiles.has(Volatiles::UNBURDEN),
            _ => false,
        };
        if fast {
            spe *= 2.0;
        }
        let mut atk = p.stats[Stat::Atk] as f32 * stage(b.atk);
        let mut spa = p.stats[Stat::SpA] as f32 * stage(b.spa);
        let mut def = p.stats[Stat::Def] as f32 * stage(b.def);
        let mut spd = p.stats[Stat::SpD] as f32 * stage(b.spd);
        match ab {
            a::HUGE_POWER | a::PURE_POWER => atk *= 2.0,
            a::HUSTLE | a::GORILLA_TACTICS => atk *= 1.5,
            a::GUTS if statused => atk *= 1.5,
            a::SOLAR_POWER if matches!(w, Some(Weather::Sun)) => spa *= 1.5,
            a::FUR_COAT => def *= 2.0,
            a::ICE_SCALES => spd *= 2.0,
            _ => {}
        }
        match item {
            Some(i::CHOICE_BAND) => atk *= 1.5,
            Some(i::CHOICE_SPECS) => spa *= 1.5,
            Some(i::ASSAULT_VEST) => spd *= 1.5,
            Some(i::EVIOLITE) if self.dex.species(p.species).nfe => {
                def *= 1.5;
                spd *= 1.5;
            }
            _ => {}
        }
        if w == Some(Weather::Snow) && ty.contains(&Some(Type::Ice)) {
            def *= 1.5;
        }
        if w == Some(Weather::Sand) && ty.contains(&Some(Type::Rock)) {
            spd *= 1.5;
        }
        let grounded = !(ty.contains(&Some(Type::Flying))
            || ab == a::LEVITATE
            || item == Some(i::AIR_BALLOON)
            || p.volatiles.has(Volatiles::MAGNET_RISE))
            || self.st.field.gravity_turns > 0;
        let mut out = MonCtx {
            alive: p.hp > 0,
            active,
            hp: p.hp as f32 / max,
            cur: p.hp as f32,
            max,
            types: ty,
            atk,
            def,
            spa,
            spd,
            spe,
            ability: ab,
            item,
            statused,
            burned: p.status == Status::Burn,
            grounded,
            weight: self.dex.species(p.species).weight_hg as f32 / 10.0,
            n: p.moves.len(),
            moves: MonCtx::default().moves,
        };
        for (j, slot) in p.moves.iter().enumerate().take(4) {
            let mi = self.t.mv(slot.id);
            let (mut mty, mut bp) = (mi.ty, mi.bp);
            match slot.id {
                m::LAST_RESPECTS => bp = 50.0 + 50.0 * side.total_fainted as f32,
                m::ERUPTION | m::WATER_SPOUT | m::DRAGON_ENERGY => bp = 150.0 * out.hp,
                m::FACADE if statused => bp *= 2.0,
                m::ACROBATICS if item.is_none() => bp *= 2.0,
                m::RAGE_FIST => bp = (50.0 + 50.0 * p.record.times_attacked as f32).min(350.0),
                m::STORED_POWER | m::POWER_TRIP => {
                    let up = [b.atk, b.def, b.spa, b.spd, b.spe].iter().filter(|x| **x > 0).map(|x| *x as f32).sum::<f32>();
                    bp = 20.0 + 20.0 * up;
                }
                m::GYRO_BALL => bp = 80.0,
                m::ELECTRO_BALL => bp = 70.0,
                m::WEATHER_BALL => {
                    if let Some(w) = w {
                        bp = 100.0;
                        mty = match w {
                            Weather::Sun | Weather::HarshSun => Type::Fire,
                            Weather::Rain | Weather::HeavyRain => Type::Water,
                            Weather::Sand => Type::Rock,
                            Weather::Snow => Type::Ice,
                            _ => mty,
                        };
                    }
                }
                m::EXPANDING_FORCE if self.terrain == Some(Terrain::Psychic) && grounded => bp *= 1.5,
                _ => {}
            }
            if mty == Type::Normal && mi.cat != MoveCategory::Status {
                let to = match ab {
                    a::PIXILATE => Some(Type::Fairy),
                    a::AERILATE => Some(Type::Flying),
                    a::REFRIGERATE => Some(Type::Ice),
                    a::GALVANIZE => Some(Type::Electric),
                    _ => None,
                };
                if let Some(to) = to {
                    mty = to;
                    bp *= 1.2;
                }
            }
            if ab == a::LIQUID_VOICE && mi.flags.contains(MoveFlags::SOUND) {
                mty = Type::Water;
            }
            out.moves[j] = MoveCtx { id: slot.id, ty: mty, bp, usable: slot.pp > 0 && !slot.disabled };
        }
        out
    }

    /// Expected damage as a share of the defender's max HP, before accuracy.
    pub fn dmg(&self, u: &MonCtx, mc: &MoveCtx, d: &MonCtx, def_side: usize, spread: bool) -> f32 {
        let mi: &MoveInfo = self.t.mv(mc.id);
        if mi.cat == MoveCategory::Status {
            return 0.0;
        }
        let breaks = matches!(u.ability, a::MOLD_BREAKER | a::TERAVOLT | a::TURBOBLAZE);
        let eff = match pikapro::typing::effectiveness(mc.id, mc.ty, d.types, false) {
            Effectiveness::Immune => {
                let hits_ghost = matches!(u.ability, a::SCRAPPY | a::MINDS_EYE)
                    && matches!(mc.ty, Type::Normal | Type::Fighting)
                    && d.types.contains(&Some(Type::Ghost));
                if !hits_ghost {
                    return 0.0;
                }
                1.0
            }
            Effectiveness::Exp(n) => 2f32.powi(n as i32),
        };
        if mc.ty == Type::Ground && !d.grounded && mc.id != m::THOUSAND_ARROWS {
            return 0.0;
        }
        let mut k = 1.0f32;
        if !breaks {
            match d.ability {
                a::FLASH_FIRE | a::WELL_BAKED_BODY if mc.ty == Type::Fire => return 0.0,
                a::WATER_ABSORB | a::STORM_DRAIN | a::DRY_SKIN if mc.ty == Type::Water => return 0.0,
                a::VOLT_ABSORB | a::LIGHTNING_ROD | a::MOTOR_DRIVE if mc.ty == Type::Electric => return 0.0,
                a::SAP_SIPPER if mc.ty == Type::Grass => return 0.0,
                a::EARTH_EATER if mc.ty == Type::Ground => return 0.0,
                a::SOUNDPROOF if mi.flags.contains(MoveFlags::SOUND) => return 0.0,
                a::BULLETPROOF if mi.flags.contains(MoveFlags::BULLET) => return 0.0,
                a::WIND_RIDER if mi.flags.contains(MoveFlags::WIND) => return 0.0,
                a::THICK_FAT if matches!(mc.ty, Type::Fire | Type::Ice) => k *= 0.5,
                a::HEATPROOF | a::WATER_BUBBLE if mc.ty == Type::Fire => k *= 0.5,
                a::PURIFYING_SALT if mc.ty == Type::Ghost => k *= 0.5,
                a::MULTISCALE | a::SHADOW_SHIELD if d.hp >= 0.999 => k *= 0.5,
                a::FILTER | a::SOLID_ROCK | a::PRISM_ARMOR if eff > 1.0 => k *= 0.75,
                a::FLUFFY if mi.flags.contains(MoveFlags::CONTACT) => k *= 0.5,
                a::PUNK_ROCK if mi.flags.contains(MoveFlags::SOUND) => k *= 0.5,
                _ => {}
            }
        }
        match mc.id {
            m::SUPER_FANG | m::RUINATION | m::NATURES_MADNESS => return 0.5 * d.hp,
            m::SEISMIC_TOSS | m::NIGHT_SHADE => return 50.0 / d.max,
            _ => {}
        }
        if self.terrain == Some(Terrain::Psychic) && mi.priority > 0 && d.grounded {
            return 0.0;
        }
        let mut bp = mc.bp;
        match mc.id {
            m::LOW_KICK | m::GRASS_KNOT => {
                bp = match d.weight {
                    w if w >= 200.0 => 120.0,
                    w if w >= 100.0 => 100.0,
                    w if w >= 50.0 => 80.0,
                    w if w >= 25.0 => 60.0,
                    w if w >= 10.0 => 40.0,
                    _ => 20.0,
                }
            }
            m::HEAVY_SLAM | m::HEAT_CRASH => {
                let r = u.weight / d.weight.max(0.1);
                bp = if r >= 5.0 { 120.0 } else if r >= 4.0 { 100.0 } else if r >= 3.0 { 80.0 } else if r >= 2.0 { 60.0 } else { 40.0 }
            }
            m::KNOCK_OFF if d.item.is_some() => bp *= 1.5,
            m::HEX | m::INFERNAL_PARADE if d.statused => bp *= 2.0,
            m::RISING_VOLTAGE if self.terrain == Some(Terrain::Electric) && d.grounded => bp *= 2.0,
            m::BRINE if d.hp <= 0.5 => bp *= 2.0,
            _ => {}
        }
        if bp <= 0.0 {
            bp = 60.0;
        }
        let phys = mi.cat == MoveCategory::Physical;
        let (mut at, mut df) = if phys { (u.atk, d.def) } else { (u.spa, d.spd) };
        match mc.id {
            m::BODY_PRESS => at = u.def,
            m::FOUL_PLAY => at = d.atk,
            m::PSYSHOCK | m::PSYSTRIKE | m::SECRET_SWORD => df = d.def,
            _ => {}
        }
        if u.item == Some(i::LIGHT_BALL) {
            at *= 2.0;
        }
        match u.ability {
            a::TECHNICIAN if mi.bp <= 60.0 => k *= 1.5,
            a::SHEER_FORCE if mi.secondary => k *= 1.3,
            a::TOUGH_CLAWS if mi.flags.contains(MoveFlags::CONTACT) => k *= 1.3,
            a::IRON_FIST if mi.flags.contains(MoveFlags::PUNCH) => k *= 1.2,
            a::STRONG_JAW if mi.flags.contains(MoveFlags::BITE) => k *= 1.5,
            a::SHARPNESS if mi.flags.contains(MoveFlags::SLICING) => k *= 1.5,
            a::MEGA_LAUNCHER if mi.flags.contains(MoveFlags::PULSE) => k *= 1.5,
            a::PUNK_ROCK if mi.flags.contains(MoveFlags::SOUND) => k *= 1.3,
            a::RECKLESS if mi.recoil => k *= 1.2,
            a::WATER_BUBBLE if mc.ty == Type::Water => k *= 2.0,
            a::TRANSISTOR if mc.ty == Type::Electric => k *= 1.3,
            a::DRAGONS_MAW | a::ROCKY_PAYLOAD | a::STEELWORKER
                if matches!((u.ability, mc.ty), (a::DRAGONS_MAW, Type::Dragon) | (a::ROCKY_PAYLOAD, Type::Rock) | (a::STEELWORKER, Type::Steel)) =>
            {
                k *= 1.5
            }
            a::FAIRY_AURA if mc.ty == Type::Fairy => k *= 1.33,
            a::DARK_AURA if mc.ty == Type::Dark => k *= 1.33,
            a::BLAZE if mc.ty == Type::Fire && u.hp <= 0.34 => k *= 1.5,
            a::TORRENT if mc.ty == Type::Water && u.hp <= 0.34 => k *= 1.5,
            a::OVERGROW if mc.ty == Type::Grass && u.hp <= 0.34 => k *= 1.5,
            a::SWARM if mc.ty == Type::Bug && u.hp <= 0.34 => k *= 1.5,
            a::TINTED_LENS if eff < 1.0 => k *= 2.0,
            a::PARENTAL_BOND => k *= 1.25,
            _ => {}
        }
        match u.item {
            Some(i::LIFE_ORB) => k *= 1.3,
            Some(i::EXPERT_BELT) if eff > 1.0 => k *= 1.2,
            Some(i::MUSCLE_BAND) if phys => k *= 1.1,
            Some(i::WISE_GLASSES) if !phys => k *= 1.1,
            Some(it) if type_item(it) == Some(mc.ty) => k *= 1.2,
            _ => {}
        }
        if let Some(it) = d.item
            && resist_berry(it) == Some(mc.ty)
            && (eff > 1.0 || mc.ty == Type::Normal)
        {
            k *= 0.5;
        }
        if u.types.contains(&Some(mc.ty)) {
            k *= if u.ability == a::ADAPTABILITY { 2.0 } else { 1.5 };
        } else if matches!(u.ability, a::PROTEAN | a::LIBERO) {
            k *= 1.5;
        }
        match (self.weather, mc.ty) {
            (Some(Weather::Sun | Weather::HarshSun), Type::Fire) | (Some(Weather::Rain | Weather::HeavyRain), Type::Water) => k *= 1.5,
            (Some(Weather::Sun), Type::Water) | (Some(Weather::Rain), Type::Fire) => k *= 0.5,
            _ => {}
        }
        match (self.terrain, mc.ty) {
            (Some(Terrain::Electric), Type::Electric) | (Some(Terrain::Grassy), Type::Grass) | (Some(Terrain::Psychic), Type::Psychic)
                if u.grounded =>
            {
                k *= 1.3
            }
            (Some(Terrain::Misty), Type::Dragon) if d.grounded => k *= 0.5,
            _ => {}
        }
        if u.burned && phys && u.ability != a::GUTS && mc.id != m::FACADE {
            k *= 0.5;
        }
        if spread {
            k *= 0.75;
        }
        let cond = &self.st.sides[def_side].conditions;
        if (phys && (cond.reflect > 0 || cond.aurora_veil > 0)) || (!phys && (cond.light_screen > 0 || cond.aurora_veil > 0)) {
            k *= if self.doubles { 0.667 } else { 0.5 };
        }
        (22.0 * bp * at / df.max(1.0) / 50.0 + 2.0) * k * eff * 0.925 / d.max
    }

    fn fill_best(&mut self) {
        for s in 0..2 {
            for x in 0..self.n[s] {
                let u = self.mons[s][x];
                if !u.alive {
                    continue;
                }
                for y in 0..self.n[1 - s] {
                    let d = self.mons[1 - s][y];
                    if !d.alive {
                        continue;
                    }
                    let (mut best, mut prio) = (0.0f32, 0.0f32);
                    for mc in &u.moves[..u.n] {
                        if !mc.usable && u.active {
                            continue;
                        }
                        let mi = self.t.mv(mc.id);
                        if mi.cat == MoveCategory::Status {
                            continue;
                        }
                        if mi.role == Role::FakeOut {
                            continue;
                        }
                        let v = self.dmg(&u, mc, &d, 1 - s, mi.spread && self.doubles) * (0.35 + 0.65 * mi.acc);
                        best = best.max(v);
                        if mi.priority > 0 || (mc.id == m::GRASSY_GLIDE && self.terrain == Some(Terrain::Grassy)) {
                            prio = prio.max(v);
                        }
                    }
                    self.best[s][x][y] = best;
                    self.best_prio[s][x][y] = prio;
                }
            }
        }
    }

    /// Whether `u` acts before `d` at equal priority under the current field.
    #[inline]
    pub fn faster(&self, u: &MonCtx, d: &MonCtx) -> bool {
        if self.tr { u.spe < d.spe } else { u.spe > d.spe }
    }

    pub fn features(&self, mon: &mut [[[f32; N_MON]; MAXM]; 2], glob: &mut [[f32; N_GLOB]; 2]) {
        for s in 0..2 {
            let side = &self.st.sides[s];
            for x in 0..self.n[s] {
                let f = &mut mon[s][x];
                *f = [0.0; N_MON];
                let u = &self.mons[s][x];
                if !u.alive {
                    continue;
                }
                let p = &side.team[x];
                f[0] = u.hp;
                f[1] = 1.0;
                f[2] = u.active as u8 as f32;
                match p.status {
                    Status::Burn => f[3] = 1.0,
                    Status::Paralysis => f[4] = 1.0,
                    Status::Sleep { .. } | Status::Freeze { .. } => f[5] = 1.0,
                    Status::Poison | Status::Toxic { .. } => f[6] = 1.0,
                    Status::None => {}
                }
                let b = &p.boosts;
                for (q, v) in [b.atk, b.def, b.spa, b.spd, b.spe].into_iter().enumerate() {
                    f[7 + q] = (v as f32 / 3.0).clamp(-1.9, 1.9);
                }
                f[12] = u.max / 200.0;
                for (q, st) in [Stat::Atk, Stat::Def, Stat::SpA, Stat::SpD, Stat::Spe].into_iter().enumerate() {
                    f[13 + q] = p.stats[st] as f32 / 200.0;
                }
                f[18] = u.item.is_some() as u8 as f32;
                f[19] = (p.can_mega_evo.is_some() && !side.gimmicks_used.contains(pikapro::Gimmick::MegaEvolve)) as u8 as f32;
                f[20] = self.dex.species(p.species).battle_only as u8 as f32;
                let v = &p.volatiles;
                for mc in &u.moves[..u.n] {
                    let mi = self.t.mv(mc.id);
                    match mi.role {
                        Role::Protect => f[21] = if p.stall_turns > 0 || v.has(Volatiles::STALL) { 0.3 } else { 1.0 },
                        Role::FakeOut => f[22] = (!u.active || p.active_move_actions == 0) as u8 as f32,
                        Role::Tailwind => f[23] = 1.0,
                        Role::TrickRoom => f[24] = 1.0,
                        Role::Redirect => f[25] = 1.0,
                        Role::Heal => f[27] = 1.0,
                        Role::Setup => f[28] = 1.0,
                        Role::Sleep => f[29] = 1.0,
                        Role::Disrupt | Role::Cripple => f[30] = 1.0,
                        _ => {}
                    }
                    if mi.spread {
                        f[26] = 1.0;
                    }
                }
                f[31] = v.has(Volatiles::SUBSTITUTE) as u8 as f32;
                f[32] = (v.has(Volatiles::CONFUSION) as u8 + v.has(Volatiles::YAWN) as u8 + v.has(Volatiles::PERISH_SONG) as u8 + v.has(Volatiles::LEECH_SEED) as u8) as f32;
                f[33] = (v.has(Volatiles::TAUNT) as u8 + v.has(Volatiles::ENCORE) as u8 + v.has(Volatiles::DISABLE) as u8 + v.has(Volatiles::CHOICE_LOCK) as u8) as f32;
                let (mut na, mut nall) = (0.0f32, 0.0f32);
                let foes = &self.mons[1 - s];
                for y in 0..self.n[1 - s] {
                    let d = &foes[y];
                    if !d.alive {
                        continue;
                    }
                    let out = (self.best[s][x][y] / d.hp.max(0.02)).min(1.3);
                    let inc = (self.best[1 - s][y][x] / u.hp.max(0.02)).min(1.3);
                    let fast = self.faster(u, d);
                    let ko = ((out - 0.75) * 4.0).clamp(0.0, 1.0);
                    let kod = ((inc - 0.75) * 4.0).clamp(0.0, 1.0);
                    nall += 1.0;
                    f[36] = f[36].max(out);
                    f[37] += out;
                    f[40] += fast as u8 as f32;
                    f[43] += inc;
                    f[45] += (kod > 0.5 && !fast) as u8 as f32;
                    f[46] += (ko > 0.5 && fast) as u8 as f32;
                    if d.active {
                        na += 1.0;
                        f[34] = f[34].max(out);
                        f[35] += out;
                        f[38] += ko;
                        f[39] += fast as u8 as f32;
                        f[41] = f[41].max(inc);
                        f[42] += inc;
                        f[44] += kod;
                        f[47] = f[47].max((self.best_prio[s][x][y] / d.hp.max(0.02)).min(1.3));
                    }
                }
                let (na, nall) = (na.max(1.0), nall.max(1.0));
                for q in [35, 38, 39, 44] {
                    f[q] /= na;
                }
                f[42] = (f[42]).min(2.0) / 2.0;
                for q in [37, 40, 43, 45, 46] {
                    f[q] /= nall;
                }
            }
        }
        for s in 0..2 {
            let g = &mut glob[s];
            *g = [0.0; N_GLOB];
            let (o, e) = (&self.st.sides[s].conditions, &self.st.sides[1 - s].conditions);
            g[0] = o.tailwind as f32 / 4.0;
            g[1] = e.tailwind as f32 / 4.0;
            g[2] = (o.reflect.max(o.aurora_veil)) as f32 / 5.0;
            g[3] = (o.light_screen.max(o.aurora_veil)) as f32 / 5.0;
            g[4] = (e.reflect.max(e.aurora_veil)) as f32 / 5.0;
            g[5] = (e.light_screen.max(e.aurora_veil)) as f32 / 5.0;
            g[6] = self.st.field.trick_room_turns as f32 / 5.0;
            match self.weather {
                Some(Weather::Sun | Weather::HarshSun) => g[7] = 1.0,
                Some(Weather::Rain | Weather::HeavyRain) => g[8] = 1.0,
                Some(Weather::Sand) => g[9] = 1.0,
                Some(Weather::Snow) => g[10] = 1.0,
                _ => {}
            }
            if let Some(t) = self.terrain {
                g[11 + t as usize] = 1.0;
            }
            g[15] = (self.st.turn as f32 / 10.0).min(1.5);
            let cnt = |q: usize| (0..self.n[q]).filter(|&x| self.mons[q][x].alive).count() as f32;
            let hp = |q: usize| (0..self.n[q]).map(|x| self.mons[q][x].hp).sum::<f32>();
            g[16] = (cnt(s) - cnt(1 - s)) / 2.0;
            g[17] = (hp(s) - hp(1 - s)) / 2.0;
            g[18] = (e.stealth_rock + e.spikes + e.sticky_web) as f32 / 2.0;
            g[19] = 1.0;
        }
    }
}
