pinsight logs every ranked solo duel you play and turns it into a stats dashboard.
press **`** on any geoguessr page to open it (you can change the key in options).

### what you get
- everything split by mode (moving / nm / nmpz), opening on the mode of your latest duel
- your mode rating and overall rating over time on one chart. rating changes between logged duels (decay, or a duel pinsight missed) are shown dotted and never counted as a loss
- win rate, avg score, rounds won, 4,500+ rate, points vs your opponent per round, right-country rate
- every round on a map, colored by score. click a dot to see where you guessed, or a duel to see all its rounds
- duel history with hp round by round
- best and worst countries by right country, region, avg score, 4,500+ or points vs your opponent
- every country in one table: points lost (split into missed the country vs had it but guessed far off) and hp lost to your opponent, sortable
- click a country to see its rounds on the map with a heatmap of where you guessed
- a notice after each duel with your rating change, avg score vs your last 20 duels and your last-20 win rate
- a 6-month activity calendar and day streak (utc, like geoguessr's)
- export a practice map: your worst rounds in a mode, or in one country plus rounds elsewhere you guessed as that country
- a colorblind color option

### how it works
- **local by default.** everything is saved in your browser through tampermonkey.
- **first run:** it imports your last 100 ranked duels from your activity feed. **import duels** (top right) gets the last 3 months, and **import year** in options goes back a year, as far as geoguessr's activity feed reaches. duels already saved stay forever.
- **auto import:** new ranked duels are saved as you play, and ones it missed are picked up from your activity feed.
- **sync (optional):** make an account to keep a copy in the cloud and use it on more than one device. it only uploads your duels, and only you can see them.
- team duels, unranked duels, private games and classic games are ignored.

made by [wz](https://www.geoguessr.com/user/62d815a0ed3393823c148f6b) with claude

questions or issues: wenzhong on discord

not affiliated with geoguessr
