pinsight logs every ranked solo duel you play and turns it into a stats dashboard.
press **`** on any geoguessr page to open it (you can change the key in options).

### what you get
- everything split by mode (moving / nm / nmpz) or pooled (all, with your overall rating), opening on the mode of your latest duel
- date ranges, all in utc: today, this week (from monday), this month (from the 1st), 90 days or all. with month picked, **‹ ›** step back through earlier months, and a months table lists every one (duels, record, rating start → end, peak, avg score): click a row to look at it. these are calendar months, not geoguessr's ranked seasons. your filters and views are remembered
- today's duels, record and rating change for the mode
- your mode rating and overall rating over time on one chart, plus avg score and your win rate over the last 20 duels. rating changes between logged duels (decay, or a duel pinsight missed) are shown dotted and never counted as a loss
- win rate, rounds won, guessed first %, points vs your opponent per round, avg score, 4,500+ rate, 5ks, right-country rate
- every round on a map, colored by how far off you were, with a summary panel beside it. a dot and a duel do the same thing: the duel's rounds get numbered on the map (the rest dim back, still clickable), its row lights up in duel history, and its rounds show as a table, like geoguessr's summary. clicking a dot also puts that round in focus: both guesses on the map (you mint, them pink), both scores, who guessed first, and the damage. hovering a duel in history lights its dots, and clicking the empty map steps back **← →** step through rounds (in a duel they cycle through the overview and every round), **b** bookmarks
- 5ks in gold, and round numbers on a picked duel's pins
- duel history with hp round by round, filterable by wins / losses and higher / lower rated opponents, or just one day
- best and worst countries by right country, region, avg score, 4,500+, rounds won or points vs your opponent
- points lost per country, split into rounds where you missed the country and rounds where you had it but guessed far off
- avg score by guess time, win rate by how your opponent's rating compares to yours, and how rounds go when you guess first vs when they do
- a notice after each duel that it was logged, with your rating change for the mode and overall
- a year-long activity calendar, shaded by games played or by win rate (good days mint, bad days pink) and day streak (utc, like geoguessr's). click a day for its record, win rate, avg score, guessed first, and how its duels split across moving / nm / nmpz with each mode's rating change. clicking a day also filters duel history to it
- bookmark rounds, and export your worst or your bookmarked rounds as a practice map (one mode per map)
- download everything as json (loads back in) or as csv (rounds or duels) for spreadsheets
- a colorblind color option

### how it works
- **local by default.** everything is saved in your browser through tampermonkey.
- **first run:** it imports your last 100 ranked duels from your activity feed. **import duels** (top right) gets the last 3 months, and **import year** in options goes back a year, as far as geoguessr's activity feed reaches. duels already saved stay forever.
- **auto import:** new ranked duels are saved as you play, and ones it missed are picked up from your activity feed.
- duels geoguessr fails to send during an import are counted, and **retry** in options fetches just those.
- **sync (optional):** make an account to keep a copy in the cloud and use it on more than one device. it only uploads your duels, and only you can see them.
- team duels, unranked duels, private games and classic games are ignored.
- ranked duels from bronze and silver, where geoguessr shows no rating, are saved too: they count everywhere except the rating charts.

made by [wz](https://www.geoguessr.com/user/62d815a0ed3393823c148f6b) with claude

questions or issues: wenzhong on discord

not affiliated with geoguessr
