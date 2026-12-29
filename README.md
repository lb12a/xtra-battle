# XtraBattle

Ein Labor auf deinem PC, das Pokémon-Teams durch echte Simulationen verbessert. Gebaut für Pokémon Champions, VGC Doubles, Regulation M-D.

## Starten

Doppelklick auf **XtraBattle starten.cmd**. Es öffnet sich ein Programmfenster. Das schwarze Konsolenfenster muss offen bleiben.

Beim allerersten Start auf einem neuen PC richtet sich das Programm selbst ein. Dafür brauchst du [Node.js 24](https://nodejs.org), [Git](https://git-scm.com), [Rust](https://rustup.rs) und eine Internetverbindung. Auf diesem PC ist das schon erledigt.

## So geht's

1. **Import:** Teamtext aus Showdown oder einen Pokepaste-Link einfügen.
2. **Sperren:** Antippen, was sich nie ändern darf, zum Beispiel Gholdengo mit Wahlschal und seinen vier Attacken.
3. **Team optimieren:** Starten. Das Labor arbeitet, bis du es pausierst. Du kannst das Programm jederzeit schließen, der Stand bleibt erhalten.
4. **Meine Teams:** Jede belegte Verbesserung liegt dort als eigene Version. Dein aktuelles Team ändert sich erst, wenn du eine Version auswählst.
5. **Matchup-Pläne:** Gegnerisches Team einfügen und Aufstellung, Lead und Antworten ausrechnen lassen.

## Was die Zahlen bedeuten

* Die **belegte Siegrate** stammt aus Partien gegen Teams, an denen nichts optimiert wurde. Beide Seiten spielt dieselbe KI. Die Zahl vergleicht Teams, sie ist keine Vorhersage deiner Siege gegen Menschen.
* **±** ist der 95-%-Bereich.
* Für Regulation M-D gibt es noch keine Statistik zur Punkteverteilung. Das Programm nimmt an, dass Gegner ihre Punkte wie in der vorigen Regulation verteilen.

## Mehr

Aufbau: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · Entscheidungen: [docs/DECISIONS.md](docs/DECISIONS.md) · Offenes: [docs/ROADMAP.md](docs/ROADMAP.md)

Nutzt [Pokémon Showdown](https://github.com/smogon/pokemon-showdown) (MIT) und [PikaPro](https://github.com/spedr/pikapro-engine) (MIT). Pokémon ist eine Marke von Nintendo, Creatures und GAME FREAK. Dieses Projekt gehört nicht dazu.
