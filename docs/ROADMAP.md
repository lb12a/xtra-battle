# Roadmap

## Works and is covered by tests

Team import and export, versions, locks, legality, stats, damage, engine comparison, AI levels, preview, six-island search, promotion statistics, checkpoints, crash recovery, governor, data providers with failure protection, API protection.

## Works, checked by hand

All 19 pages of the interface, scout, matchup plans, portfolio, replay analysis, self-play training.

## Open

* **Signed installers.** See decision 15.
* **macOS and Linux.** Built and tested automatically with real battles, but not yet used for long by a person.
* **Singles (BSS M-D).** The engine matches Showdown in 1,500 of 1,500 battles, but no public team lists exist. Opponents come from ladder previews. Their sets are filled in from Smogon usage of the previous regulation, and Pokémon without usage get a guessed set. Results there are less reliable than in doubles, and no network has been trained for it. A 100 second trial went from 56.1 % to 64.1 % (+8.0 ± 6.2) in the final test.
* **Other formats.** The registry lists them, but only formats with a stored engine comparison should be trusted.
* **Illusion.** The AI sees through Zoroark's disguise.
* **Best of three.** The plan models game two as the opponent's best answer to the main plan. There is no full search over a set.
* **Learning from human games.** Replays are read and used as opponent teams and lead statistics. The AI's moves are learned from self-play only.
* **Regulation change advisor.** The app reports new regulations. It does not yet translate a saved team into the next one.
* **Meta forecast.** Trends are shown with their sample size. There is no prediction of next week.
* **GPU.** The network is small enough for the CPU. A GPU path would only pay off with a much larger one.
* **CPU temperature.** Needs a third-party driver, which this tool does not install.
