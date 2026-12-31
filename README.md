<p align="center"><img src="build/icon.png" width="190" alt="Xtra Battle logo"></p>
<h1 align="center">Xtra Battle</h1>
<p align="center">Your Pokémon team, improved by hundreds of thousands of simulated battles.<br>Free, open source, runs entirely on your own computer.</p>
<p align="center"><a href="../../releases/latest"><b>Download for Windows, macOS and Linux</b></a></p>

![The lab at work](docs/media/lab.png)

You paste a team and lock what must stay. Xtra Battle then changes everything else, plays each new version against real tournament teams, and keeps a change only when the numbers prove it wins more. It keeps going until you stop it.

Built for **Pokémon Champions VGC (doubles), Regulation M-D**. Other formats work too, with less data behind them.

> Xtra Battle is an unofficial fan project. It is not affiliated with, endorsed or sponsored by Nintendo, Creatures Inc., GAME FREAK or The Pokémon Company. Pokémon and all related names are trademarks of their owners. The app contains no official artwork, music or logos.

## What one run can look like

A team built around Gholdengo with Choice Scarf (item, ability and moves locked) after 13 minutes, 748 tested teams and 855,792 battles:

| | Win rate in the final test |
|---|---|
| Original team | 43.3% (± 5.3) |
| Best team found | 72.2% (± 4.8) |
| Difference | +28.8 points (± 4.9) |

![The best team after 13 minutes](docs/media/team.png)

The final test uses 122 opponents that the search never saw. Your team, your PC and the current metagame will give other numbers.

**What this does not say:** both sides are played by the same AI. The win rate compares teams with each other. It does not predict your ladder rating.

## Install

Get the file for your system from the [latest release](../../releases/latest).

| System | File | First start |
|---|---|---|
| Windows 10/11, 64-bit | `XtraBattle-…-win-x64.exe` | Windows may show “Windows protected your PC”. Choose **More info**, then **Run anyway**. |
| macOS, Apple chip | `XtraBattle-…-mac-arm64.dmg` | Drag it to Applications and open it once. Then **System Settings > Privacy & Security > Open Anyway**. |
| macOS, Intel | `XtraBattle-…-mac-x64.dmg` | Same as above. |
| Ubuntu, Debian | `XtraBattle-…-linux-amd64.deb` | `sudo apt install ./XtraBattle-…-linux-amd64.deb` |
| Other Linux | `XtraBattle-…-linux-x86_64.AppImage` | Make it executable (`chmod +x`), then start it. If your system blocks the sandbox, add `--no-sandbox`. |

The warnings appear because the installers are not signed; a certificate costs money every year and this project earns none. Every release lists checksums in `SHA256SUMS.txt`, and all files are built in public by [GitHub Actions](../../actions).

You need about 1 GB of free disk space, 8 GB of memory and an internet connection for the first start, when the current metagame data is loaded. More processor cores mean more battles per second. The graphics card is not used.

## How to use it

1. **Import a team.** *Teams > Import*: paste text from Showdown or a pokepast.es link. The team may be unfinished: leave Pokémon, items, moves, natures or points on “None” and the lab fills them in.
2. **Lock what must stay.** *Teams > Locks*: click anything the lab must never change, down to a single move.
3. **Teach it your tactics (optional).** *Teams > Tactics*: save leads and plays, in general or against certain opponents. “Turn 1 Tailwind, turn 2 both attack”, “if this one is out, switch”, “hit my own partner”. You choose how often the AI plays them and can compare the win rate with and without.
4. **Start a run.** *Lab > New run*. The ring shows the steps of a round, and every dot in the race is a new team compared with your best one.
5. **Take the result.** Each proven improvement becomes a new version under *Teams*. Your current team only changes when you say so.
6. **Prepare a matchup.** *Opponents > Matchup plans*: paste an opposing team and get leads, back line and turn-one answers from played battles.

You can close the window at any time. A running lab keeps working in the background, a paused run continues exactly where it stopped. *Settings* has a quiet mode, a dark and a light theme, and German as second language.

Also included: damage calculator, stat point finder, usage statistics, opponent scout, replay analysis.

## How it works

* **Six islands** search at the same time, from small tweaks to rebuilds with three new Pokémon. They learn which kinds of change pay off.
* **Racing:** every new team plays a few battles, the weak ones drop out, the good ones play on. All of them face the same opponents with the same dice.
* **Three groups of opponents that never mix:** one steers the search, one confirms a new best team, one only measures the result you see.
* **Old work is not repeated.** Earlier runs are remembered. Teams that were already played under the same conditions are skipped; only the strongest are measured again as candidates.
* **Losses are studied.** The lab names the attacks that cost battles and tries targeted fixes. It also breeds counter teams against your best team.
* **When it gets stuck** the search gets bolder and brings in ideas from outside.

Battles run in a fast Rust engine that is compared with Pokémon Showdown line by line (1,500 of 1,500 battles identical for Regulation M-D, and you can repeat the check in *Settings > Formats*). More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/DECISIONS.md](docs/DECISIONS.md).

## Known limits

* For Regulation M-D there are no public statistics on stat points yet. Opponents get typical spreads from the previous regulation.
* Tournament lists come from Limitless. If a deck is missing there, the lab does not know it.
* The AI plays decently, not like a world champion. Teams that need very long plans may be rated too low.

## Privacy

Everything stays on your computer: no account, no tracking, no cookies, no ads. The app goes online only to load public data from Smogon, Limitless, Pokémon Showdown and GitHub (list of formats), and from links you paste. Those sites see your IP address, as with any visit. Data is kept locally and refreshed at most once a day unless you press the button. To delete everything, uninstall the app and remove its data folder, shown under *Settings*.

## Build it yourself

You need [Node.js 24](https://nodejs.org), [Git](https://git-scm.com) and [Rust](https://rustup.rs).

```bash
npm run setup     # fetches the pinned simulators, builds engine and interface
npm run app       # desktop window
npm start         # or: local server in the browser
npm test
npm run dist      # installer for your system, in release/
```

Bug reports and ideas are welcome under [Issues](../../issues).

## Credits and license

Made by **lb12a**, [MIT license](LICENSE).

It stands on the work of others: [Pokémon Showdown](https://github.com/smogon/pokemon-showdown) (rules and reference), [pikapro](https://github.com/spedr/pikapro-engine) (fast engine), [Smogon](https://www.smogon.com/stats/) (usage statistics) and [Limitless](https://play.limitlesstcg.com) (tournament teams). All licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
