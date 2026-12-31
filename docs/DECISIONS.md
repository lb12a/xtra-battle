# Technical decisions

Each entry: what was chosen, why, and what was measured.

**1. Two simulators.** Showdown is right but slow. PikaPro is fast but young. The fast one plays, Showdown checks it. In the format this tool was built for, all 6,000 compared battles were identical, and a deliberately wrong engine was caught in 20 of 20 battles.

**2. Rust worker, Node process, browser window.** No Python, no CUDA. (Electron came later as an optional shell, see 13.) Node 24 runs TypeScript and has SQLite built in, so the only runtime dependency is Preact.

**3. Open team sheets.** Champions tournaments publish species, moves, items and abilities. Stat Points stay hidden, so the AI has to guess them.

**4. Three opponent groups.** A team tuned on the same opponents it is judged on looks better than it is. In one twelve-minute run the training score rose by 24 points and the holdout by 17. Only the second number is shown as proof.

**5. More opponents instead of more games each.** For new Pokémon the uncertainty comes mainly from differences between opponents, not from luck in the games. The split therefore gives 36 % of the teams to decisions.

**6. The bar for promotions has an upper limit.** It used to rise with every attempt. After 20 attempts a real gain of three points was refused, and the run stood still. Now no attempt gets less than 1 % error level, close candidates get three times the games, and a fresh re-measurement filters lucky candidates first. Cost: about one wrong promotion per hundred attempts, and a team that is clearly worse still fails.

**7. Fair team preview.** In mirror matches the first version favoured one seat (46.7 % instead of 50 %), because plans were compared against different random answers. All plans now meet the same answers. Mirror matches vary only as much as luck explains.

**8. Playouts at preview.** Playing the remaining plan pairs to the end twice won 54.5 % ± 2.3 against the version without (search) and 55.3 % ± 2.0 with three playouts (search-fast). It is expensive, so racing goes without and decisions use it.

**9. Preview cache, eight games per pairing, round robin.** Solving the preview took about 70 % of a four-game pairing. Repeated pairings now run 3 to 14 times faster. Games are handed out one per pairing in turn. Before, all threads waited for the preview of the same pairing, the CPU idled at 30 to 50 % and the lab played about 350 games a second instead of 800 to 1,000.

**10. Usage data.** Smogon has no statistics for Regulation M-D yet. Stat Point spreads come from the previous regulation and are labelled as an assumption in the app. Smogon lists Mega forms apart from the base form: usage is added up, spreads are kept per form. Pikalytics disallows its data paths for robots, so it is not used.

**11. Win rates are AI against AI.** Both sides use the same AI. The rate compares teams. It does not promise a ladder rating.

**12. Example run.** Team with Gholdengo @ Choice Scarf, its four moves locked, 10.5 minutes, 490,772 games, 539 variants, four promotions. Final test against 117 opponents nothing was tuned on: 38.9 % to 69.2 % (+30.3 ± 4.8). The last step replaced four Pokémon at once after nine rounds without progress. The gain was then checked with fresh seeds at five AI levels:

| Both sides play as | Before | After | Difference |
|---|---|---|---|
| greedy | 46.2 % | 57.1 % | +10.8 ± 4.4 |
| heuristic | 48.6 % | 65.8 % | +17.3 ± 3.5 |
| search-fast | 40.7 % | 68.8 % | +28.1 ± 5.2 |
| search | 38.7 % | 71.1 % | +32.5 ± 4.7 |
| search-deep | 38.9 % | 69.8 % | +30.9 ± 6.3 |

The gain is smaller when both sides play badly. Other teams and other runs will differ.

**13. Electron as a thin shell.** People should be able to install the app without Node, Git and Rust. Electron 45 contains Node 24 with SQLite, so the same server runs unchanged. The cost is a large download. Tauri would be smaller but would need a second runtime for the TypeScript server and Showdown.

**14. Portable engine build.** Released engines use `x86-64-v2`, not the CPU of the build machine, so they start on any PC of the last fifteen years. `npm run setup` on Windows with the GNU toolchain still builds for the local CPU.

**15. Unsigned installers.** Certificates cost money every year and the project has no income. The README explains the warnings, releases carry checksums, and the build is public.

**16. Tactics limit the search, they do not replace it.** Scripts that pick a move directly would break as soon as a move is missing, disabled or aimed at an empty slot. Filtering the legal choices cannot. With no tactics the engine plays exactly as before: 1,680 games at three AI levels on 60 pairings gave identical results in the old and new version.

**17. Tactics apply to every variant, not only to the best team.** Otherwise a variant would be compared with a team that plays differently. A variant that lacks a Pokémon or move for a tactic simply cannot play it, which is why its parts are locked by default.

**18. A completed team is the baseline.** An unfinished team has no win rate. The lab says so and compares with the completion it chose. That completion is the best of many, so its first result is too good by selection. It is measured again before anything is compared with it.

**19. Remember, but measure the strongest again.** In four tests with pairs of short runs, the second run replayed 35 to 68 teams of the first without memory. With the final rule (two tests) it was the original team and the eight strongest. Old results are never shown as results of the new run.
