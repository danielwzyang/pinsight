# pinsight

[install with greasyfork](https://greasyfork.org/en/scripts/607985-pinsight)

pinsight logs every ranked solo duel you play and turns it into a stats dashboard.
press **`** on any geoguessr page to open it (you can change the key in options).

### what you get
- your rating over time, per mode (moving / nm / nmpz), with decay never counted as a loss
- win rate, avg score, rounds won, 4,500+ rate, right-country rate
- every round on a map, colored by score. click a dot to see where you guessed, or a duel to see all its rounds
- duel history with hp over time
- best and worst countries by right country, region, avg score, 4,500+ or points vs your opponent
- your most common mix-ups (like canada ↔ usa) and repeat locations
- a 6-month activity calendar and day streak (utc, like geoguessr's)
- export your worst rounds as a practice map

### how it works
- **local by default.** everything is saved in your browser through tampermonkey.
- **first run:** it imports your recent ranked duels from your activity feed.
- **sync (optional):** make an account to keep a copy in the cloud and use it on more than one device. it only uploads your duels, and only you can see them
- team duels, unranked duels, private games and classic games are ignored

made with claude, not affiliated with geoguessr.

