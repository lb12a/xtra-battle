# Architecture

One Node.js process runs everything except the battles. Battles run in a native worker that the Node process starts, watches and restarts.

```
Window (Electron, electron/main.cjs) or browser, showing the interface (Preact, ui/)
      |  JSON RPC + server-sent events, 127.0.0.1 only
Node 24 process (TypeScript run natively, no build step)
      |-- src/server   HTTP, API, run control, resource governor
      |-- src/opt      laboratory: islands, operators, surrogate, statistics, trainer
      |-- src/meta     data providers, usage report, opponent pool
      |-- src/report   scout, matchup plan, stat lab, replay analysis
      |-- src/core     formats, team text, locks, SQLite
      |-- Showdown (vendor/), used in-process as the rules reference
      |  JSON lines over stdin/stdout
xtra-engine (Rust, engine/)   PikaPro + search AI + value network + training
```

## Rules of the game

* **Reference:** Pokémon Showdown, pinned commit `7aa073fb`. It owns format lists, legality, team text and data. `src/core/ps.ts` is the only file that loads it.
* **Fast engine:** PikaPro 0.3.0 (MIT, Rust), pinned commit `bd86e072`, plus one small patch (`engine/patches/`) that lets the AI replace hidden information in a battle copy.
* **Proof:** `src/engine/verify.ts` replays every choice and the same random seed in Showdown and compares the battle logs line by line. Run it in the app under *Settings > Formats*, or with `npm run verify`. Results are stored in the `checks` table and shown next to each format. A game the engine cannot finish is counted as unfinished, never as a win or loss.

## Formats

`src/core/formats.ts` reads each format from Showdown and adds a profile: team size, pick, level, stat system (Stat Points or EVs), Mega, Tera. Nothing else in the code knows a regulation by name, apart from the usage-data fallback list in `src/meta/providers.ts`. A new regulation needs a newer Showdown commit and an engine that supports it. *Settings > Formats > Check for new regulations* compares the pinned list with Showdown's current one.

## Battle AI (engine/src)

| Level | Turns | Team preview |
|---|---|---|
| random, greedy, heuristic | no search | random legal selection |
| search-fast | 5x5 simultaneous-move matrix, one sample per cell | matrix over plans, network only |
| search-check | as search-fast | adds two playouts per remaining plan pair |
| search | 7x7, one refinement | adds two playouts |
| search-deep | 9x9, three refinements, one more turn | adds six playouts |

Measured on 2026-12-29 with the shipped network, win rate of the first against the second: greedy/random 97.7 %, heuristic/greedy 54.7 % ± 1.5, search-fast/heuristic 79.0 % ± 1.8, search/search-fast 57.1 % ± 2.2, learned evaluation/hand-written 57.9 % ± 1.8. For search-deep/search 51.2 % ± 4.0 no difference is proven.

* Each turn is a matrix game solved with regret matching+. The result is a mixed strategy, so the AI does not become predictable.
* Preview: every plan meets the same few answers, the best form a matrix, and plans left out may join when they beat the current answer (double oracle). Solutions are cached by teams, level and network.
* Hidden information: the AI knows species, moves, items and abilities (open team sheets) but guesses Stat Points and the unseen bench (`Belief`). Known gap: it sees through Illusion.
* `net.rs` is a small value network trained on the CPU from self-play. A new network replaces the old one only if it wins a league match with statistical confidence (`src/opt/trainer.ts`).

### The user's tactics (engine/src/tactic.rs, src/core/tactics.ts)

A tactic belongs to a team: how often it is in force, against whom, a lead and back line, and steps made of conditions and actions. It never plays by itself. It narrows the choices of the search to those that fit, so every action stays legal and open details stay with the AI. "Into its own partner" only counts moves that can reach the partner. Only the search levels follow tactics; every team run uses those. With a margin the AI may decline when its own estimate says the tactic costs more than that. Conditions read the same believed state as the search, never hidden facts. Whether a tactic is in force comes from its own seeded stream, so games without tactics are unchanged. Only the user's team has tactics; the opponent's AI does not know about them. The engine reports how often each tactic and step came up.

The comparison on the tactics page plays the same games with and without the tactic against *training* opponents (`src/report/tactics.ts`). The holdout group stays out because the user tunes with these numbers.

## Laboratory (src/opt/lab.ts)

Opponents are split into three groups that never mix. Teams sharing five of six Pokémon stay in one group, and a group, once given, is kept.

1. **Train (about half).** Six islands propose changes. A Bayesian linear model predicts which are promising, bandits learn which kinds of change pay off, and racing gives many variants few games and few variants many games. Where fewer than 150 opponents are known, finalists play all of them. All comparisons use the same opponents and seeds (common random numbers).
2. **Select (about a third).** The best candidate is first re-measured with fresh games. Then it must beat the current best on opponents it was never optimised against: two looks, after 24 and 72 games per opponent, at one shared error level.
3. **Holdout (about a sixth).** After each promotion the stronger `search` AI plays the original, the new and the previous team. A clear loss undoes the promotion. The win rate in the app comes from here.

**Unfinished teams.** A team may have empty slots and empty fields (`src/core/draft.ts`). `problemsIn` reports only rules broken by what was entered. Before a run, `src/opt/fill.ts` proposes up to 48 legal completions from teams and sets that were really played plus some surprises, a race picks one, and that one gets fresh games and becomes the original team of the run. What was entered stays locked unless the user turns that off. No unfinished team is ever simulated.

**Nothing twice.** Inside a run no team is proposed again, and near copies of a team that lost (same set, a few stat points apart) are skipped. A new run reads the results of earlier runs in the format. They warm up the team model. Teams measured under the same conditions (network, AI level, tactics, opponents) are not played again, apart from the eight strongest that fit the locks, which are measured afresh as candidates. Results from other conditions only rule a team out when it was clearly worse.

Losses are analysed into named causes (`failures`), and the repair island answers them. Every 18 generations the lab breeds opponents against the current best. When progress stops, the search gets bolder, an island gets foreign teams, then islands mix, then beliefs are partly forgotten and new seeds begin.

Locks (`src/core/locks.ts`) are checked after every mutation and crossover, before every simulation, save and export.

## Storage

SQLite in WAL mode, `data/xtrabattle.sqlite`, migrations in `src/core/db.ts`. A run writes a compressed checkpoint about every 20 seconds and on pause; after a crash it comes back paused. Daily backups, the newest seven are kept.

## Resource governor (src/server/governor.ts)

Reads real CPU load every 1.5 s. Above the ceiling threads drop at once, below the target they grow by one. The engine runs below normal priority. Battery operation or low memory pauses the run. CPU temperature is not readable without a driver, so the app says so instead of guessing.

## Desktop app and packaging

`scripts/stage.mjs` bundles the server into one file and puts it with the interface, the engine and a trimmed Showdown build into `build/stage`. electron-builder wraps that folder. `electron/main.cjs` starts the server as a utility process on a free local port, shows the window, keeps a running lab alive in the tray and saves on quit. User data lives in the system's folder for app data (`XTRA_DATA`), never next to the program.

`--smoke` starts the packaged program with empty data, loads the metagame, compares 40 battles with Showdown, plays a short run and checks the interface. `.github/workflows/build.yml` does that on Windows, Linux and both kinds of Mac. A tag `v*` publishes the files as a release.

## Start and languages

The server answers at once and loads afterwards. `/api/boot` reports what is being loaded and how far it is; the loading screen shows exactly that. Without a connection the saved data is used and the app says so.

Texts are English in the code, wrapped in ``tx`...` ``. `src/core/de.ts` holds the German version. The server language is stored in the database, the interface language in the window.

## Security

The server listens on 127.0.0.1, checks Host and Origin, and accepts only JSON posts. Outgoing requests go to the listed data sources, to pokepast.es for links the user pastes, and to GitHub for the format list. The Electron window has no Node access, a sandbox, and opens foreign links in the normal browser. Nothing about the user or their teams is sent.
