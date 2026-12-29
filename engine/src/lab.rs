//! Exact damage by experiment: a two-turn battle in the real simulator with a
//! defender that has practically endless HP, so no roll is ever cut short.

use pikapro::event::DamageSource;
use pikapro::format::{Clauses, TeamPreview};
use pikapro::state::{MoveSlot, PokemonState, SideId, Status, Terrain, Volatiles, Weather};
use pikapro::{Battle, BattleEvent, BattleOptions, Choice, Format, GameType, Gimmick, PokemonSet, Seed, SlotAction, Target, Team};
use pikapro_data::gen9::abilities::NO_ABILITY;
use pikapro_data::gen9::moves as m;
use pikapro_data::{MoveId, Stat};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const POOL: u16 = 40000;

pub fn lab_format(f: &Format) -> Format {
    Format { team_preview: TeamPreview::None, team_size: (1, 6), clauses: Clauses::default(), ..f.clone() }
}

fn boosts(v: &Value, p: &mut PokemonState) {
    let g = |k: &str| v[k].as_i64().unwrap_or(0).clamp(-6, 6) as i8;
    p.boosts = Default::default();
    (p.boosts.atk, p.boosts.def, p.boosts.spa, p.boosts.spd, p.boosts.spe) = (g("atk"), g("def"), g("spa"), g("spd"), g("spe"));
}

pub fn weather(s: &str) -> Option<Weather> {
    Some(match s {
        "sun" => Weather::Sun,
        "rain" => Weather::Rain,
        "sand" => Weather::Sand,
        "snow" => Weather::Snow,
        _ => return None,
    })
}

pub fn terrain(s: &str) -> Option<Terrain> {
    Some(match s {
        "electric" => Terrain::Electric,
        "grassy" => Terrain::Grassy,
        "misty" => Terrain::Misty,
        "psychic" => Terrain::Psychic,
        _ => return None,
    })
}

pub fn calc(format: &Format, a: &PokemonSet, d: &PokemonSet, mv: MoveId, o: &Value, samples: u32) -> Result<Value, String> {
    let f = lab_format(format);
    let spread = o["spread"].as_bool().unwrap_or(false) && f.game_type == GameType::Doubles;
    let foes = if spread { vec![d.clone(), d.clone()] } else { vec![d.clone()] };
    let mut b = Battle::new(f.clone(), [Team::new(vec![a.clone()]), Team::new(foes)], BattleOptions::new(Seed::fast(9))).map_err(|e| e.to_string())?;
    // The defender flinches, so nothing it does changes the damage. Its choice
    // still counts for moves that ask whether an attack is coming.
    let answer = if mv == m::UPPER_HAND { m::QUICK_ATTACK } else { m::DREAM_EATER };
    let slot = |id| MoveSlot { id, pp: 20, max_pp: 20, disabled: false, target: None };
    b.edit_state(|st| {
        for (s, ids) in [(0usize, vec![m::SPLASH, mv]), (1, vec![m::SPLASH, answer])] {
            for p in st.sides[s].team.iter_mut() {
                p.moves.clear();
                for id in &ids {
                    p.moves.push(slot(*id));
                }
                (p.stats[Stat::Hp], p.hp) = (POOL, POOL);
                // The first turn only brings out Mega forms; other items wait,
                // or a Choice item would lock its holder into Splash.
                if p.can_mega_evo.is_none() {
                    p.item = None;
                }
                // Nobody moves on that turn: Libero or Protean would be spent.
                p.volatiles.set(Volatiles::FLINCH);
            }
        }
    });
    let real: Vec<u16> = {
        let c = Battle::new(f.clone(), [Team::new(vec![a.clone()]), Team::new(vec![d.clone()])], BattleOptions::new(Seed::fast(9)).without_events())
            .map_err(|e| e.to_string())?;
        c.state().sides.iter().map(|s| s.team[0].stats[Stat::Hp]).collect()
    };
    let active = f.active_per_side();
    let go = |b: &mut Battle, side: SideId, index: u8, mega: bool, aim: bool| -> Result<(), String> {
        let mut acts = [SlotAction::Pass; 2];
        for (k, act) in acts.iter_mut().enumerate().take(active) {
            let opts = b.legal_actions(side).slot(k);
            let hit = opts.iter().copied().find(|x| {
                matches!(x, SlotAction::Move { index: i, target, gimmick }
                    if *i == index && (*gimmick == Some(Gimmick::MegaEvolve)) == (mega && k == 0) && (!aim || !matches!(target, Some(Target::Foe(1) | Target::Ally(_)))))
            });
            *act = hit.or_else(|| opts.iter().copied().find(|x| matches!(x, SlotAction::Move { index: i, .. } if *i == index))).or(opts.first().copied()).unwrap_or(SlotAction::Pass);
        }
        b.submit(side, Choice::Actions(acts)).map(|_| ()).map_err(|e| e.to_string())
    };
    let mega = |k: &str| o[k].as_bool().unwrap_or(true);
    go(&mut b, SideId::P1, 0, mega("megaA"), false)?;
    go(&mut b, SideId::P2, 0, mega("megaD"), false)?;
    let shown: Vec<Value> = [0, 1]
        .iter()
        .map(|&s| {
            let p = &b.state().sides[s].team[0];
            json!({"species": f.dex.species(p.species).name, "ability": f.dex.ability(p.ability).name, "hp": real[s],
                   "stats": [real[s], p.stats[Stat::Atk], p.stats[Stat::Def], p.stats[Stat::SpA], p.stats[Stat::SpD], p.stats[Stat::Spe]]})
        })
        .collect();
    let full = o["full"].as_bool().unwrap_or(true);
    let ahp = o["attackerHp"].as_f64().unwrap_or(1.0).clamp(0.01, 1.0);
    b.edit_state(|st| {
        for s in 0..2 {
            for (k, p) in st.sides[s].team.iter_mut().enumerate() {
                boosts(&o[if s == 0 { "boostsA" } else { "boostsD" }], p);
                p.active_move_actions = 0;
                p.active_turns = 0;
                let (item, ab) = if s == 0 { (a.item, p.ability) } else { (d.item, p.ability) };
                p.item = item;
                // The second target only stands there for the spread penalty.
                p.ability = if k == 1 { NO_ABILITY } else { ab };
                p.volatile_counters.ability_state.choice_lock = None;
                p.volatile_counters.move_last_turn = Default::default();
                for q in p.moves.iter_mut() {
                    q.disabled = false;
                }
                if s == 1 {
                    p.volatiles.set(Volatiles::FLINCH);
                }
                (p.stats[Stat::Hp], p.hp) = (POOL, if s == 0 { (POOL as f64 * ahp) as u16 } else if full { POOL } else { POOL - 1 });
            }
        }
        if o["burn"].as_bool().unwrap_or(false) {
            st.sides[0].team[0].status = Status::Burn;
        }
        if o["helping"].as_bool().unwrap_or(false) {
            // Set again below for each sample: it lasts one turn.
            st.sides[0].team[0].volatiles.set(Volatiles::HELPING_HAND);
            st.sides[0].team[0].volatile_counters.helping_hand = 1;
        }
        if let Some(w) = o["weather"].as_str() {
            st.field.weather = weather(w);
            st.field.weather_turns = if st.field.weather.is_some() { 5 } else { 0 };
        }
        if let Some(t) = o["terrain"].as_str() {
            st.field.terrain = terrain(t);
            st.field.terrain_turns = if st.field.terrain.is_some() { 5 } else { 0 };
        }
        let c = &mut st.sides[1].conditions;
        for (k, sc) in [("reflect", pikapro::state::SideCondition::Reflect), ("lightScreen", pikapro::state::SideCondition::LightScreen)] {
            if o[k].as_bool().unwrap_or(false) && c.turns(sc) == 0 {
                *c.turns_mut(sc) = 5;
                c.order.push(sc);
            }
        }
        st.sides[0].total_fainted = o["fainted"].as_u64().unwrap_or(0).min(5) as u8;
    });
    b.drain_events();
    let (mut norm, mut crit) = (BTreeMap::<u32, u32>::new(), BTreeMap::<u32, u32>::new());
    let mut miss = 0;
    for k in 0..samples {
        let mut w = b.fork(Seed::fast(0xCA1C_0000 + k as u64));
        go(&mut w, SideId::P1, 1, false, true)?;
        go(&mut w, SideId::P2, 1, false, false)?;
        let (mut hp, mut sum, mut c, mut hit) = (if full { POOL } else { POOL - 1 }, 0u32, false, false);
        for e in w.events() {
            match e {
                BattleEvent::Crit { target } if target.pos.side == SideId::P2 && target.pos.slot == 0 => c = true,
                BattleEvent::Damage { target, hp: h, source: DamageSource::Move, .. } if target.pos.side == SideId::P2 && target.pos.slot == 0 => {
                    sum += hp.saturating_sub(*h) as u32;
                    hp = *h;
                    hit = true;
                }
                BattleEvent::Damage { target, hp: h, .. } | BattleEvent::Heal { target, hp: h, .. } if target.pos.side == SideId::P2 && target.pos.slot == 0 => hp = *h,
                _ => {}
            }
        }
        if !hit {
            miss += 1;
        } else {
            *(if c { &mut crit } else { &mut norm }).entry(sum).or_default() += 1;
        }
    }
    let rolls = |m: &BTreeMap<u32, u32>| m.iter().map(|(d, n)| json!([d, n])).collect::<Vec<_>>();
    let ko = |need: u32, with: bool| {
        let t: u32 = norm.values().chain(crit.values().filter(|_| with)).sum();
        let k: u32 = norm.iter().chain(crit.iter().filter(|_| with)).filter(|(d, _)| **d >= need).map(|x| x.1).sum();
        if t == 0 { 0.0 } else { k as f64 / t as f64 }
    };
    Ok(json!({"attacker": shown[0], "defender": shown[1], "samples": samples, "missed": miss, "rolls": rolls(&norm), "crits": rolls(&crit),
        "koChance": ko(real[1] as u32, false), "koChanceWithCrits": ko(real[1] as u32, true)}))
}
