pinsight logs every ranked solo duel you play and turns it into a stats dashboard.
press **`** on any geoguessr page to open it (you can change the key in options).

### what you get
one screen: the stats on the left in tabs (overview, countries, calendar, practice, wrapped), scrolling on their own, and the map and a detail panel on the right. two rules run all of it:
- **the bar at the top decides what gets counted, everywhere:** the mode (each pill shows that mode's rating), the period, and a filter menu for wins / losses and higher / lower rated opponents. the few cards that can't follow all of it (a rating line over only your wins means nothing) carry a tag saying so
- **picking something shows it everywhere, and never changes a number:** a duel, a country or a round lights up on the map, in every list, and in the detail panel

what's in it:
- periods, all in utc: a day, a week (from monday), a month (from the 1st), 90 days or all. **‹ ›** step back through earlier days, weeks or months. clicking a day on the calendar or a row in the months table picks it as the period. these are calendar months, not geoguessr's ranked seasons
- your mode rating and overall rating over time on one chart, plus avg score and your win rate over the last 20 duels, with a **by duel / by time** toggle so you can space points evenly or by actual date and time. rating changes between logged duels (decay, or a duel pinsight missed) are shown dotted and never counted as a loss
- win rate, rounds won, guessed first %, points vs your opponent per round, avg score, 4,500+ rate, 5ks, right-country rate
- every round on a map (with a built-in offline world basemap fallback if map tiles are blocked), colored by how far off you were (5ks in gold). pick a duel (a row or a dot) and the map shows only its rounds, numbered, with every guess drawn in, and the panel shows them as a table like geoguessr's summary. pick a country and the map shows only its rounds, and the panel lists them worst first. a round in focus shows both guesses (you mint, them pink), both scores, who guessed first, and the damage
- hovering a row lights its dots, and hovering a dot lights its rows
- keys: **← →** step through rounds, **↑ ↓** pick the next / previous duel, country or round in a list, **b** bookmarks, **esc** steps back one thing at a time
- duel history with hp round by round
- best and worst countries by right country, region, avg score, 4,500+, rounds won or points vs your opponent, and every country sorted by points lost, split into rounds where you missed the country and rounds where you had it but guessed far off
- avg score by guess time, win rate by how your opponent's rating compares to yours, and how rounds go when you guess first vs when they do
- a year-long activity calendar for the mode, shaded by games played or by win rate, and your day streak across every mode (utc, like geoguessr's)
- time played: total playtime, avg duel length, avg guess time, sessions (duels within 30 min of each other), avg and longest session, a time column in the months table, and playtime on the calendar. it counts the ranked duels pinsight has saved, since geoguessr doesn't send total time
- **geoguessr wrapped:** a year in review tab (step through years with **‹ ›**): duels, time played, record, days played, duels per month, and highlights like your longest streak, busiest day, rating climb, upsets, 5ks and best country. one wide share card (3240×1920) carries only the stats worth sending a friend, in three sections over generative fluid art that blends from one section's color into the next. pick each section's color (blue, red or green), shuffle the art, save it as a png, or **copy to share** to copy the card with a line like "i played 73 hours of geoguessr this year!" and a link to pinsight. it covers every mode, in utc, and only the duels pinsight has saved
- bookmark rounds, and export your worst, under-a-score, or bookmarked rounds as a practice map
- **create on geoguessr:** the practice tab can make the map in your geoguessr account for you (create, upload the rounds, publish) and links to it, named like `NMPZ Worst 50 (11/01/26 - 11/30/26)` using the date format from options (`auto`, `m/d/y`, `d/m/y`, or `y/m/d`)
- **your practice maps & badge:** practice maps are recognized strictly by their **map id**, so renaming them on geoguessr is fine. enabled maps show a **pinsight enabled** badge on their map page, auto-update their saved name when you visit the map page, and can be opened, renamed, removed, or added by pasting any geoguessr map url or id (including maps not made by pinsight, so you'll see the card on any repeat duel location). your saved maps sync to the cloud if you're signed in and are included in json backups
- **practice overlay:** play any enabled map as a solo game or challenge and after each guess a card shows where you guessed on that same spot in your duels, with an interactive map around the real location, how you did then vs now, how long the round took, and your last few guesses on that spot. nothing shows before you guess, and nothing about practice is stored or sent anywhere: it's built from your saved duels, plus a read of the game answers geoguessr already sends your browser
- a notice after each duel that it was logged, with your rating change for the mode and overall
- download everything as json (loads back in) or as csv (rounds or duels) for spreadsheets
- a colorblind color option. your filters and tab are remembered
- icons from [lucide](https://lucide.dev) (isc license)

### how it works
- **local by default.** everything is saved in your browser through tampermonkey.
- **first run:** it imports your last 100 ranked duels from your activity feed. **import duels** (top right) gets the last 3 months, and **import year** in options goes back a year, as far as geoguessr's activity feed reaches. duels already saved stay forever.
- **auto import:** new ranked duels are saved as you play, and ones it missed are picked up from your activity feed.
- duels geoguessr fails to send during an import are counted, and **retry** in options fetches just those.
- **sync (optional):** make an account to keep a copy in the cloud and use it on more than one device. it only uploads your duels and saved practice maps, and only you can see them.
- team duels, unranked duels, private games and classic games are ignored.
- ranked duels from bronze and silver, where geoguessr shows no rating, are saved too: they count everywhere except the rating charts.

made by [wz](https://www.geoguessr.com/user/62d815a0ed3393823c148f6b) with claude

questions or issues: wenzhong on discord

not affiliated with geoguessr
