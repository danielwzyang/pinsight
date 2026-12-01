// ==UserScript==
// @name         pinsight
// @namespace    pinsight
// @version      1.22.0
// @description  logs every ranked geoguessr duel you play, with a stats dashboard (press ` on geoguessr). local by default, optional sync across devices.
// @license      MIT
// @author       wz
// @match        https://www.geoguessr.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_addValueChangeListener
// @grant        GM_getResourceText
// @grant        GM_openInTab
// @grant        unsafeWindow
// @require      https://cdn.jsdelivr.net/npm/topojson-client@3.1.0/dist/topojson-client.min.js
// @resource     chartjs https://cdn.jsdelivr.net/npm/chart.js@4.6.2/dist/chart.umd.min.js
// @resource     maplibre https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.1/dist/maplibre-gl.js
// @resource     maplibrecss https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.1/dist/maplibre-gl.css
// @resource     borders https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/countries-50m.json
// @resource     isocodes https://cdn.jsdelivr.net/npm/i18n-iso-countries@7.14.0/codes.json
// @connect      geoguessr.com
// @connect      kjngjwlofptfhitlnmlk.supabase.co
// ==/UserScript==

// two halves:
// 1. the userscript (this scope): finds your duels, stores them in tampermonkey, syncs them, shows notices.
// 2. the dashboard app (dashboardApp, at the bottom): runs inside the page, where charts and the map need the real window.
//    it gets a copy of the data and talks back with window.postMessage.

// ---------- stored rows ----------
// three tables, each a list of plain arrays: compact in storage, and the format of backups and the cloud copy.
// storage keys: R = one row per round, E = one row per rating change, U = one row per duel.
// COLUMNS names every position, so code reads row[ROUND.score] instead of row[6].
const COLUMNS = {
  round: ['time', 'map', 'mode', 'kind', 'lat', 'lng', 'score', 'km', 'seconds', 'country', 'pano', 'heading', 'pitch', 'zoom', 'gameId', 'guessLat', 'guessLng', 'guessCountry'],
  rating: ['time', 'mode', 'ratingBefore', 'ratingAfter', 'modeRatingBefore', 'modeRatingAfter', 'myRating', 'theirRating', 'win', 'map', 'gameId'],
  duel: ['time', 'gameId', 'win', 'mode', 'map', 'startHp', 'rounds', 'seconds', 'theirRating', 'theirCountry', 'myRating'],
  // duel.rounds holds one of these per round. their guess: since 1.14. first (1 you, 0 them, null neither or a tie): since 1.15
  duelRound: ['myScore', 'theirScore', 'myHp', 'theirHp', 'multiplier', 'theirLat', 'theirLng', 'first'],
};
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`; // '1 duel', '1,204 duels'
const columnIndexes = names => Object.fromEntries(names.map((name, i) => [name, i]));
const ROUND = columnIndexes(COLUMNS.round), RATING = columnIndexes(COLUMNS.rating), DUEL = columnIndexes(COLUMNS.duel);
const TABLES = ['R', 'E', 'U'];
const GAME_ID_COLUMN = { R: ROUND.gameId, E: RATING.gameId, U: DUEL.gameId };
// object → row. trailing missing values are left off (a round's guess country is filled in later)
const toRow = (names, values) => {
  const row = names.map(name => values[name]);
  while (row.length && row.at(-1) === undefined) row.pop();
  return row;
};

// ---------- who's playing ----------
// the logged-in geoguessr account. everything stored is namespaced by its id, so a shared browser never mixes players
let account = GM_getValue('me', null); // { id, nick }
const getSaved = (name, fallback) => GM_getValue(`${account.id}:${name}`, fallback);
const setSaved = (name, value) => GM_setValue(`${account.id}:${name}`, value);
const deleteSaved = name => GM_deleteValue(`${account.id}:${name}`);
const readTables = () => ({ R: getSaved('R', []), E: getSaved('E', []), U: getSaved('U', []) });

// onDone gets '' when it worked, or a message saying what went wrong (not signed in, geoguessr down, no connection)
function loadAccount(onDone) {
  const done = problem => onDone?.(problem);
  GM_xmlhttpRequest({ url: 'https://www.geoguessr.com/api/v3/profiles', timeout: 15000,
    onload: response => {
      if (response.status === 401 || response.status === 403) return done('sign in to geoguessr first.');
      if (response.status >= 300) return done(`geoguessr isn't responding (${response.status}). try again in a minute.`);
      try {
        const user = JSON.parse(response.responseText).user;
        if (user?.id) { account = { id: user.id, nick: user.nick }; GM_setValue('me', account); return done(''); }
      } catch {}
      done('sign in to geoguessr first.');
    },
    onerror: () => done("couldn't reach geoguessr. check your connection."),
    ontimeout: () => done('geoguessr is taking too long. try again in a minute.') });
}

// ---------- reading a duel ----------
const duelApiUrl = id => `https://game-server.geoguessr.com/api/duels/${id}`;
const unixSeconds = isoTime => Date.parse(isoTime.slice(0, 19) + 'Z') / 1e3;
const movementMode = movement => !movement.forbidMoving ? 'moving' : movement.forbidRotating ? 'nmpz' : 'nm';
const round5 = x => Math.round(x * 1e5) / 1e5;
const decodePanoId = id => /^([0-9a-f]{2})+$/i.test(id) ? id.match(/../g).map(hex => String.fromCharCode(parseInt(hex, 16))).join('') : id;
const RANKED_MODES = { StandardDuels: 'moving', NoMoveDuels: 'nm', NmpzDuels: 'nmpz' };

// a duel from the api → its rows ({ id, R, E, U }), or null when it isn't yours or isn't a ranked solo duel
// (team, unranked, private and classic games are ignored). E is empty while geoguessr hasn't written the rating change yet.
function parseDuel(duel) {
  if (duel.status !== 'Finished' || !duel.options?.isRated || duel.options.isTeamDuels || duel.teams?.length !== 2 || duel.teams.some(team => team.players?.length !== 1)) return null;
  const myTeam = duel.teams.find(team => team.players.some(player => player.playerId === account.id));
  if (!myTeam) return null; // someone else's replay
  const theirTeam = duel.teams.find(team => team !== myTeam), me = myTeam.players[0], them = theirTeam.players[0];
  const options = duel.options, map = options.map.name;
  const mode = RANKED_MODES[options.competitiveGameMode] || movementMode(duel.movementOptions || options.movementOptions || {}); // the ranked mode is the real answer
  const rounds = me.guesses.map(guess => {
    const round = duel.rounds.find(r => r.roundNumber === guess.roundNumber), pano = round.panorama, guessedAt = unixSeconds(guess.created);
    return toRow(COLUMNS.round, { time: guessedAt, map, mode, kind: 'duel', lat: round5(pano.lat), lng: round5(pano.lng), score: guess.score,
      km: Math.round(guess.distance / 1e3), seconds: guessedAt - unixSeconds(round.startTime), // includes the ~4 s countdown: fine for trends
      country: pano.countryCode, pano: decodePanoId(pano.panoId), heading: pano.heading, pitch: pano.pitch, zoom: pano.zoom,
      gameId: duel.gameId, guessLat: round5(guess.lat), guessLng: round5(guess.lng) });
  });
  const start = unixSeconds(duel.rounds[0].startTime), won = +(duel.result?.winningTeamId === myTeam.id);
  const lastEnd = duel.rounds.map(round => round.endTime && unixSeconds(round.endTime)).filter(Boolean).at(-1);
  // the rating change. bronze and silver have no rating (geoguessr ranks those divisions by weekly points), so a ranked
  // duel there has rankedSystemProgress with null ratings: saved anyway, with the ratings left empty. right after a duel
  // the ratings can also still be null because geoguessr hasn't written them yet, so a duel only counts as unrated once
  // it ended 3+ minutes ago; until then E stays empty and it's checked again later
  const ranked = (me.progressChange || {}).rankedSystemProgress;
  const unrated = ranked && ranked.ratingAfter == null && ranked.ratingBefore == null && Date.now() / 1e3 - (lastEnd || start) > 180;
  const ratings = ranked && (ranked.ratingAfter != null || unrated) ? [toRow(COLUMNS.rating, { time: start, mode: RANKED_MODES[ranked.gameMode] || mode,
    ratingBefore: ranked.ratingBefore ?? null, ratingAfter: ranked.ratingAfter ?? null,
    modeRatingBefore: ranked.gameModeRatingBefore ?? null, modeRatingAfter: ranked.gameModeRatingAfter ?? null,
    myRating: me.rating ?? null, theirRating: them.rating ?? null, win: won, map, gameId: duel.gameId })] : [];
  const theirs = theirTeam.roundResults || [];
  const guessIn = (player, number) => (player.guesses || []).find(guess => guess.roundNumber === number);
  const duels = [toRow(COLUMNS.duel, { time: start, gameId: duel.gameId, win: won, mode, map, startHp: options.initialHealth || 6000,
    rounds: (myTeam.roundResults || []).map((mine, i) => {
      const number = mine.roundNumber ?? i + 1, myGuess = guessIn(me, number), theirGuess = guessIn(them, number);
      const myAt = myGuess && Date.parse(myGuess.created), theirAt = theirGuess && Date.parse(theirGuess.created);
      const first = myGuess && theirGuess ? (myAt < theirAt ? 1 : theirAt < myAt ? 0 : null) : myGuess ? 1 : theirGuess ? 0 : null;
      return toRow(COLUMNS.duelRound, { myScore: mine.score, theirScore: theirs[i]?.score ?? 0, myHp: mine.healthAfter, theirHp: theirs[i]?.healthAfter ?? 0,
        multiplier: mine.multiplier ?? 1, theirLat: theirGuess ? round5(theirGuess.lat) : null, theirLng: theirGuess ? round5(theirGuess.lng) : null, first });
    }),
    seconds: lastEnd ? lastEnd - start : null, theirRating: them.rating ?? null,
    theirCountry: (them.countryCode || '').toLowerCase() || null, myRating: me.rating ?? null })];
  return { id: duel.gameId, R: rounds, E: ratings, U: duels };
}

// ---------- the country you guessed ----------
// country outlines from the bundled 1:50m borders, built on first need.
// null when the resources are missing (another userscript manager): rounds then just don't get a guess country.
let countryShapes;
function getCountryShapes() {
  if (countryShapes !== undefined) return countryShapes;
  try {
    const topology = JSON.parse(GM_getResourceText('borders')), isoCodes = JSON.parse(GM_getResourceText('isocodes'));
    const alpha2 = Object.fromEntries(isoCodes.map(code => [code[2], code[0].toLowerCase()])); // numeric id → 'fr'
    countryShapes = topojson.feature(topology, topology.objects.countries).features.filter(feature => alpha2[feature.id] && feature.geometry).map(feature => {
      const polygons = feature.geometry.type === 'Polygon' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
      let west = 180, south = 90, east = -180, north = -90;
      for (const polygon of polygons) for (const [lng, lat] of polygon[0]) {
        west = Math.min(west, lng); south = Math.min(south, lat); east = Math.max(east, lng); north = Math.max(north, lat);
      }
      return { code: alpha2[feature.id], polygons, bounds: [west, south, east, north] };
    });
  } catch { countryShapes = null; }
  return countryShapes;
}
const inRing = (lng, lat, ring) => { // ray casting
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
function countryAt(lng, lat) {
  for (const { code, polygons, bounds: [west, south, east, north] } of getCountryShapes() || []) {
    if (lng < west || lng > east || lat < south || lat > north) continue;
    for (const [outline, ...holes] of polygons) if (inRing(lng, lat, outline) && !holes.some(hole => inRing(lng, lat, hole))) return code;
  }
  return ''; // sea, or a place too small for the 1:50m map
}
function tagGuessCountries(rounds) { // fills in each round's guess country where it's missing; returns how many changed
  if (!getCountryShapes()) return 0;
  let changed = 0;
  for (const round of rounds) if (round[ROUND.guessCountry] === undefined && round[ROUND.guessLat] != null) {
    round[ROUND.guessCountry] = countryAt(round[ROUND.guessLng], round[ROUND.guessLat]);
    changed++;
  }
  return changed;
}

// ---------- saving ----------
const isNumber = x => typeof x === 'number' && isFinite(x);
const IS_VALID_ROW = { // shape checks for rows from outside (a restore file, the cloud)
  R: row => Array.isArray(row) && row.length >= 15 && isNumber(row[ROUND.time]) && isNumber(row[ROUND.lat]) && isNumber(row[ROUND.lng]) && isNumber(row[ROUND.score]) && typeof row[ROUND.gameId] === 'string',
  E: row => Array.isArray(row) && row.length >= 11 && isNumber(row[RATING.time]) && typeof row[RATING.gameId] === 'string'
    && ((isNumber(row[RATING.ratingBefore]) && isNumber(row[RATING.ratingAfter])) || (row[RATING.ratingBefore] == null && row[RATING.ratingAfter] == null)), // null: no rating (bronze / silver)
  U: row => Array.isArray(row) && row.length >= 7 && isNumber(row[DUEL.time]) && typeof row[DUEL.gameId] === 'string' && Array.isArray(row[DUEL.rounds]),
};
// merges { R, E, U } into storage, by game id and per table (a restore can carry rows another table is missing).
// returns how many new games it added.
function saveRows(incoming) {
  let newGames = 0;
  for (const table of TABLES) {
    const saved = getSaved(table, []), gameId = row => row[GAME_ID_COLUMN[table]], known = new Set(saved.map(gameId));
    const added = (Array.isArray(incoming[table]) ? incoming[table] : []).filter(row => IS_VALID_ROW[table](row) && !known.has(gameId(row)));
    if (table === 'R') { tagGuessCountries(added); newGames = new Set(added.map(gameId)).size; }
    if (added.length) setSaved(table, saved.concat(added));
  }
  return newGames;
}

// who a backup belongs to. restoring refuses a file from another geoguessr account (see 'restore'); format 1 is this layout
const BACKUP_FORMAT = 1;
const backupHeader = () => ({ app: 'pinsight', format: BACKUP_FORMAT, accountId: account?.id ?? null, nick: account?.nick ?? null });

// ---------- cloud sync (optional) ----------
// the supabase project's url + publishable key. the publishable key is public by design;
// row-level security makes every account see only its own games (and every read and delete here also names the owner, so it doesn't rest on that alone).
const SUPABASE_URL = 'https://kjngjwlofptfhitlnmlk.supabase.co';
const SUPABASE_KEY = 'sb_publishable_VwstwmvqeXc0ZeTCH-8_6g__dWwF4YD';

function supabase(method, path, body, token, prefer) {
  return new Promise((resolve, reject) => GM_xmlhttpRequest({
    method, url: SUPABASE_URL + path, data: body ? JSON.stringify(body) : undefined,
    // publishable keys aren't jwts: they only go in apikey; Authorization carries the signed-in user's token or nothing
    headers: { apikey: SUPABASE_KEY, ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    onload: response => {
      let json = null;
      try { json = response.responseText ? JSON.parse(response.responseText) : null; } catch {}
      if (response.status < 300) return resolve(json);
      const message = json?.msg || json?.message || json?.error_description || `sync error ${response.status}`;
      reject(Object.assign(new Error(message.toLowerCase()), { status: response.status }));
    },
    onerror: () => reject(new Error("couldn't reach the sync server.")),
    timeout: 30000, ontimeout: () => reject(new Error('the sync server took too long to answer.')),
  }));
}
// the session lives in tampermonkey storage (never in the page)
const getSession = () => GM_getValue('sb', null);
const saveSession = auth => GM_setValue('sb', { access: auth.access_token, refresh: auth.refresh_token,
  exp: Date.now() / 1e3 + (auth.expires_in || 3600) - 60, uid: auth.user.id, email: auth.user.email });
async function freshSession() { // refreshes the token when it's about to expire
  const session = getSession();
  if (!session || Date.now() / 1e3 < session.exp) return session;
  try { saveSession(await supabase('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: session.refresh })); return getSession(); }
  catch (error) { if (error.status === 400 || error.status === 401) GM_setValue('sb', null); throw error; }
}
async function signIn(email, password, createAccount) { // returns a message for the user, or ''
  if (createAccount) {
    const auth = await supabase('POST', '/auth/v1/signup', { email, password });
    if (!auth?.access_token) return 'check your email to confirm the account, then sign in.';
    saveSession(auth);
  } else saveSession(await supabase('POST', '/auth/v1/token?grant_type=password', { email, password }));
  // first sync on this device: upload everything stored here, download everything from the cloud
  setSaved('outbox', [...new Set(getSaved('R', []).map(row => row[ROUND.gameId]))]);
  setSaved('cursor', null);
  await sync();
  return '';
}
const queueUpload = gameId => { const outbox = getSaved('outbox', []); if (!outbox.includes(gameId)) setSaved('outbox', [...outbox, gameId]); };
let syncRunning = null; // the sync in progress: callers share it instead of starting another
function sync() {
  if (!account || !getSession()) return Promise.resolve();
  return syncRunning ||= (async () => {
    const session = await freshSession();
    if (!session) return;
    // push: one cloud row per game, upserted, so a retry never duplicates
    let outbox = getSaved('outbox', []);
    if (outbox.length) {
      const rowsByGame = {};
      for (const table of TABLES) {
        const byGame = rowsByGame[table] = {};
        for (const row of getSaved(table, [])) (byGame[row[GAME_ID_COLUMN[table]]] ??= []).push(row);
      }
      for (; outbox.length; outbox = outbox.slice(200)) {
        const games = outbox.slice(0, 200).map(id => ({ owner: session.uid, id, player: account.id,
          data: { R: rowsByGame.R[id] || [], E: rowsByGame.E[id] || [], U: rowsByGame.U[id] || [] } }));
        await supabase('POST', '/rest/v1/games?on_conflict=owner,id', games, session.access, 'resolution=merge-duplicates,return=minimal');
        setSaved('outbox', outbox.slice(200)); // keep progress if a later batch fails
      }
    }
    // pull: everything newer than the last row we saw. (created_at, id) is the cursor, so rows from the same instant aren't skipped
    for (;;) {
      const cursor = getSaved('cursor', null), q = encodeURIComponent;
      const after = cursor ? `&or=(created_at.gt.${q(cursor[0])},and(created_at.eq.${q(cursor[0])},id.gt.${q(cursor[1])}))` : '';
      const page = await supabase('GET', `/rest/v1/games?select=id,data,created_at&owner=eq.${q(session.uid)}&player=eq.${q(account.id)}${after}&order=created_at.asc,id.asc&limit=500`, null, session.access);
      const rows = { R: [], E: [], U: [] }; // one storage write per page, not per game
      for (const game of page) for (const table of TABLES) if (Array.isArray(game.data?.[table])) rows[table].push(...game.data[table]);
      saveRows(rows);
      if (page.length) setSaved('cursor', [page.at(-1).created_at, page.at(-1).id]);
      if (page.length < 500) break;
    }
    setSaved('synced', Date.now());
  })().catch(error => { setSaved('syncerr', error.message); throw error; }).finally(() => { syncRunning = null; });
}
let syncTimer;
const syncSoon = (delayMs = 2000) => { clearTimeout(syncTimer); syncTimer = setTimeout(() => sync().catch(() => {}), delayMs); };
async function deleteCloudGames() {
  const session = await freshSession();
  if (session) await supabase('DELETE', `/rest/v1/games?owner=eq.${encodeURIComponent(session.uid)}&player=eq.${encodeURIComponent(account.id)}`, null, session.access);
  setSaved('cursor', null);
}

// ---------- requests to geoguessr ----------
// at most one per second (their terms forbid scripts making multiple requests per second).
// a 429 waits (retry-after, else 2/4/8/16/32 s) and tries again.
let nextRequestAt = 0, requestQueue = Promise.resolve(); // each request starts ≥ 1 s after the previous one actually started
const waitTurn = () => requestQueue = requestQueue
  .then(() => new Promise(resolve => setTimeout(resolve, Math.max(0, nextRequestAt - Date.now()))))
  .then(() => { nextRequestAt = Date.now() + 1000; });
async function geoguessrGet(url, tries = 0) {
  await waitTurn();
  return new Promise((resolve, reject) => GM_xmlhttpRequest({ url,
    onload: response => {
      if (response.status === 429 && tries < 5) {
        const waitSeconds = +(/retry-after:\s*(\d+)/i.exec(response.responseHeaders || '') || [])[1] || 2 ** (tries + 1);
        nextRequestAt = Math.max(nextRequestAt, Date.now() + waitSeconds * 1e3);
        return resolve(geoguessrGet(url, tries + 1));
      }
      if (response.status >= 300) return reject(new Error(response.status === 429 ? 'geoguessr is rate-limiting. try again in a few minutes.' : `geoguessr answered ${response.status}`));
      try { resolve(JSON.parse(response.responseText)); } catch (error) { reject(error); }
    },
    onerror: () => reject(new Error("couldn't reach geoguessr.")),
    timeout: 30000, ontimeout: () => reject(new Error('geoguessr took too long to answer.')) }));
}

// ---------- importing from the activity feed ----------
// the feed (what your profile's activities page shows) lists your recent duel ids; parseDuel keeps the ranked solo ones
function collectDuelIds(entry, ids) {
  let payload;
  try { payload = typeof entry.payload === 'string' ? JSON.parse(entry.payload) : entry.payload; } catch { return; }
  const visit = node => { // a payload is an object or a list of { type, payload }, nested once
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node.gameId === 'string' && /duel/i.test(node.gameMode || '') && !/team/i.test(node.gameMode)) ids.add(node.gameId);
    visit(node.payload);
  };
  visit(payload);
}
let importing = false, stopImport = false; // stopImport: the 'stop' button was pressed; the import saves what it has and ends
// walks the feed newest → oldest until it has maxDuels ranked duels or reaches `days` back.
// quick: a catch-up after missed duels (played on another device, or while pinsight was off): it stops at the first
// feed page with nothing new instead of walking back the whole range. onlyIds: skip the feed, fetch just these duels.
// duels that fail to load (geoguessr errors, times out, or sends something unreadable) are kept in 'broken' for a retry.
// resolves to { added, failed, stopped }: new duels, how many failed in this run, and whether 'stop' ended it early.
async function importRecent({ maxDuels = Infinity, onProgress = () => {}, quick = false, days = 90, onlyIds = null } = {}) {
  if (importing || !account) return null;
  importing = true; stopImport = false;
  try {
    const cutoff = Date.now() - days * 864e5; // the feed only goes back a year anyway
    const logged = new Set(getSaved('E', []).map(row => row[RATING.gameId])), checked = getSaved('done', {}), seen = new Set();
    // duels saved without their rating change (fetched before geoguessr had written it): fetch those again
    const missingRating = new Set(getSaved('U', []).map(row => row[DUEL.gameId]).filter(id => !logged.has(id)));
    const broken = new Set(getSaved('broken', []));
    let found = 0, checkedCount = 0, added = 0, failed = 0, pastCutoff = false, pageToken = '';
    onProgress(0, maxDuels);
    const fetchDuels = async ids => {
      const rows = { R: [], E: [], U: [] }, finished = [];
      let next = 0;
      const worker = async () => { // geoguessrGet paces every request to ≤ 1 per second
        while (next < ids.length && found < maxDuels && !stopImport) {
          const id = ids[next++];
          try {
            const duel = await geoguessrGet(duelApiUrl(id));
            broken.delete(id);
            if (duel.status !== 'Finished') continue;
            if (duel.rounds?.[0] && unixSeconds(duel.rounds[0].startTime) * 1e3 < cutoff && !missingRating.has(id)) { pastCutoff = true; continue; }
            const game = parseDuel(duel);
            if (game && !game.E.length) continue; // ranked but its progress isn't written yet: leave it for next time
            finished.push(id);
            if (game) { for (const table of TABLES) rows[table].push(...game[table]); found++; onProgress(Math.min(found, maxDuels), maxDuels); }
          } catch { broken.add(id); failed++; } // one broken duel shouldn't stop the rest
          finally { onProgress(Math.min(found, maxDuels), maxDuels, undefined, ++checkedCount); }
        }
      };
      await Promise.all([worker(), worker()]);
      added += saveRows(rows); // one write per batch, so a closed tab keeps what's done
      setSaved('broken', [...broken]);
      const done = getSaved('done', {});
      for (const id of finished) done[id] = checked[id] = 1;
      setSaved('done', done);
      if (getSession()) new Set(rows.R.map(row => row[ROUND.gameId])).forEach(queueUpload);
    };
    if (onlyIds) await fetchDuels(onlyIds.filter(id => !logged.has(id)));
    for (let page = 0; !onlyIds && page < (quick ? 10 : 1000) && !pastCutoff && found < maxDuels && !stopImport; page++) {
      const feed = await geoguessrGet(`https://www.geoguessr.com/api/v4/feed/private${pageToken ? `?paginationToken=${encodeURIComponent(pageToken)}` : ''}`);
      const ids = new Set();
      for (const entry of feed.entries || []) {
        if (Date.parse(entry.time || '') < cutoff) { pastCutoff = true; break; } // the feed is newest first
        collectDuelIds(entry, ids);
      }
      const toFetch = [];
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (logged.has(id)) found++; // already logged: counts, no refetch
        else if (!checked[id] || missingRating.has(id)) toFetch.push(id); // checked and not half-saved = not a ranked duel: skip
      }
      await fetchDuels(toFetch);
      onProgress(Math.min(found, maxDuels), maxDuels, page + 1);
      if (quick && ids.size && !toFetch.length) break; // caught up
      // end of the feed: no next page, an empty page, or the same page again (geoguessr does that instead of stopping)
      if (!feed.entries?.length || !feed.paginationToken || feed.paginationToken === pageToken) break;
      pageToken = feed.paginationToken;
    }
    if (!onlyIds && !stopImport) await fetchDuels([...missingRating].filter(id => !seen.has(id))); // half-saved duels older than the feed reaches
    if (!quick && !onlyIds) setSaved('imported500', Date.now()); // also after 'stop': it was the person's call, don't restart the first run by itself
    if (added && getSession()) syncSoon(0);
    return { added, failed, stopped: stopImport };
  } finally { importing = false; stopImport = false; }
}
// first run: imports the last 100 ranked duels. after that: at most once an hour, silently; says something only when it found duels
async function catchUp() {
  if (importing || !account || !loggingOn() || inGame()) return;
  if (!getSaved('imported500', 0)) return runImport(null, { maxDuels: 100 });
  if (!getSaved('E', []).length || Date.now() - getSaved('caught', 0) < 3600e3) return;
  setSaved('caught', Date.now());
  const added = (await importRecent({ maxDuels: 500, quick: true }).catch(() => null))?.added;
  if (added) { toast(`found ${plural(added, 'duel')} pinsight missed`); dashboardStale = true; refreshDashboard(); }
}
let importProgress = null; // { title, found, max, page, checked } while an import runs
function showImportProgress() { // one notice that updates in place
  if (!importProgress) return hideNote('imp');
  const { title, found, max, page, checked } = importProgress;
  const percent = !max ? 0 : max === Infinity ? Math.min(95, Math.round(100 * found / (found + 200))) : Math.round(100 * found / max); // 'everything' has no known end
  const text = !max ? 'finding your duels…' : max === Infinity ? `${found} found` : `${found} of up to ${max}`;
  showNote(`<span>${title}</span><button type="button" class="x" data-stop>${stopImport ? 'stopping…' : 'stop'}</button>`,
    text + (page ? ` · activity page ${page}` : '') + (checked ? ` · ${checked.toLocaleString()} duels checked` : ''), { id: 'imp', ms: 0, bar: percent });
}
const IMPORT_BUTTONS = '#pt-import,#pt-importall,#pt-retrybroken';
const setImportButtonsDisabled = disabled => {
  document.querySelectorAll(IMPORT_BUTTONS).forEach(button => (button.disabled = disabled));
  if (!disabled) renderImportRows();
};
// the options row for duels that failed to load
function renderImportRows() {
  const note = document.getElementById('pt-broken-note');
  if (!note) return;
  const broken = getSaved('broken', []).length;
  note.textContent = broken ? `${plural(broken, 'duel')} didn't load last time. retry tries just those.` : 'none. everything loaded fine.';
  document.getElementById('pt-retrybroken').disabled = !broken || importing;
}
// shared by every button that imports: disables them all, shows progress, says how it went, refreshes the dashboard
function runWithProgress(button, title, task, summarize) {
  if (importing) return;
  const label = button?.textContent;
  if (button) button.style.minWidth = `${button.offsetWidth}px`; // the count replaces the label: keep the width so the header doesn't shift
  setImportButtonsDisabled(true);
  importProgress = { title, found: 0, max: 0 }; showImportProgress();
  const onProgress = (found, max, page, checked) => {
    importProgress = { ...importProgress, found, max, page: page ?? importProgress?.page, checked: checked ?? importProgress?.checked };
    showImportProgress();
    if (button) button.textContent = `${found}…`;
  };
  task(onProgress)
    .then(result => { if (result) toast(!result.stopped ? summarize(result) : result.added ? `stopped · ${summarize(result)}` : 'stopped'); dashboardStale = true; refreshDashboard(); }, error => toast(`import stopped: ${error.message}`))
    .finally(() => {
      importProgress = null; showImportProgress();
      setImportButtonsDisabled(false);
      if (button?.isConnected) { button.textContent = label; button.style.minWidth = ''; }
    });
}
// the top-bar button: the last 3 months. options: the last year (as far back as the feed goes), or just the duels that
// failed to load before (onlyIds). first run: the last 100.
function runImport(button, { days = 90, maxDuels = Infinity, onlyIds = null } = {}) {
  runWithProgress(button, 'importing ranked duels', onProgress => importRecent({ maxDuels, onProgress, days, onlyIds }), ({ added, failed }) => {
    const summary = added ? `imported ${plural(added, 'ranked duel')}` : onlyIds ? 'nothing new imported' : `no new ranked duels in the last ${days > 90 ? 'year' : '3 months'}`;
    return summary + (failed ? ` · ${failed} ${onlyIds ? 'still ' : ''}didn't load${onlyIds ? '' : ' (retry in options)'}` : '');
  });
}

// ---------- logging duels as you play ----------
const loggingOn = () => GM_getValue('on', true);
const colorblind = () => GM_getValue('cb', false);

// duels seen on this page and not checked yet. 'done' = checked (saved, or not a ranked solo duel); 'pend' = seen, waiting to finish
function pendingDuelIds() {
  const pending = getSaved('pend', {}), checked = getSaved('done', {});
  const remember = id => checked[id] || pending[id] || (pending[id] = Date.now());
  const duelPage = location.pathname.match(/^\/duels\/([\w-]+)/); // team duels live under /team-duels/
  if (duelPage) remember(duelPage[1]);
  for (const entry of unsafeWindow.performance.getEntriesByType('resource')) { // duel pages also fetch the duel by id
    const match = entry.name.match(/\/api\/duels\/([\w-]+)/);
    if (match) remember(match[1]);
  }
  unsafeWindow.performance.clearResourceTimings(); // the buffer caps at 250 entries in long sessions
  for (const [id, firstSeen] of Object.entries(pending)) if (Date.now() - (firstSeen[1] ?? firstSeen) > 6 * 3600e3) delete pending[id]; // abandoned ([1]: older format)
  setSaved('pend', pending);
  return Object.keys(pending);
}
function markChecked(id) {
  const checked = getSaved('done', {}), pending = getSaved('pend', {});
  checked[id] = 1; delete pending[id];
  setSaved('done', checked); setSaved('pend', pending);
}
const inFlight = new Set(); // quick url changes must not fetch (and announce) the same duel twice
function checkPendingDuels() {
  if (!loggingOn()) return;
  if (!account) return loadAccount(() => account && checkPendingDuels());
  for (const id of pendingDuelIds()) {
    if (inFlight.has(id)) continue;
    inFlight.add(id);
    geoguessrGet(duelApiUrl(id)).then(duel => {
      if (duel.status !== 'Finished') return; // still in progress
      const game = parseDuel(duel);
      if (game && !game.E.length) return; // progress not written yet: picked up again on the next page change
      markChecked(id);
      const added = game && saveRows(game);
      if (!added) return; // not ranked solo, or another tab got it first
      if (getSession()) { queueUpload(game.id); syncSoon(); }
      showDuelResult(game);
    }).catch(() => {}).finally(() => inFlight.delete(id));
  }
}

// after a duel: that it was logged, and the rating change for its mode and overall
function showDuelResult(game) {
  const rating = game.E[0], mode = rating[RATING.mode], won = rating[RATING.win];
  const signed = x => (x > 0 ? '+' : x < 0 ? '−' : '±') + Math.abs(x).toLocaleString();
  const tone = x => x > 0 ? 'pos' : x < 0 ? 'neg' : '';
  const line = (label, before, after) => before != null && after != null
    ? `<div class="r"><span>${label}</span><span class="tab"><span class="${tone(after - before)}">${signed(after - before)}</span> → ${after.toLocaleString()}</span></div>` : '';
  const lines = line(escapeHtml(mode), rating[RATING.modeRatingBefore], rating[RATING.modeRatingAfter]) + line('overall', rating[RATING.ratingBefore], rating[RATING.ratingAfter]);
  showNote(`<span><span class="${won ? 'pos' : 'neg'}">${won ? 'win' : 'loss'}</span> · ${escapeHtml(mode)}</span><span class="dim">logged ✓</span>`,
    lines || 'no rating in this division', { ms: 9000 });
}

// ---------- notices ----------
// one stack in the bottom-left corner, clear of geoguessr's top bar and of pinsight's own,
// styled like the dashboard. pointer-events:none, so a notice never takes a click from the game.
const NOTE_CSS = `#pt-notes{all:initial;position:fixed;left:16px;bottom:16px;z-index:2147483647;display:flex;flex-direction:column;gap:8px;
  pointer-events:none;font:400 13px/1.45 "Geist Variable",system-ui,sans-serif;color:#f4f4f6;-webkit-font-smoothing:antialiased}
#pt-notes .n{width:320px;padding:12px 14px;border-radius:12px;background:#141418;border:1px solid rgb(255 255 255/.09);box-shadow:0 8px 24px -12px rgb(0 0 0/.6)}
#pt-notes .h{display:flex;justify-content:space-between;gap:12px;font-weight:500}
#pt-notes .m{margin-top:2px;font-size:12px;color:#8e909a}
#pt-notes .t{margin-top:10px;height:2px;border-radius:1px;background:rgb(255 255 255/.1);overflow:hidden}#pt-notes .t i{display:block;height:100%;background:#b49bff}
#pt-notes .r{display:flex;justify-content:space-between;gap:12px}#pt-notes .dim{color:#8e909a;font-weight:400}
#pt-notes .k{display:inline-block;min-width:20px;padding:0 6px;margin:0 2px;border-radius:5px;background:rgb(255 255 255/.1);border:1px solid rgb(255 255 255/.16);font-family:ui-monospace,monospace;text-align:center}
#pt-notes .x{pointer-events:auto;padding:0 8px;border-radius:6px;border:1px solid rgb(255 255 255/.16);background:rgb(255 255 255/.06);color:inherit;font:inherit;font-size:12px;cursor:pointer}
#pt-notes .x:hover{background:rgb(255 255 255/.12)}#pt-notes .x:disabled{opacity:.5;cursor:default}
#pt-notes .pos{color:#5fe8b0}#pt-notes .neg{color:#ff8ab4}#pt-notes.cb .pos{color:#3fa9ff}#pt-notes.cb .neg{color:#ff9330}#pt-notes .tab{font-variant-numeric:tabular-nums}`;
function showNote(head, meta = '', options = {}) { // head and meta are html: escape anything that isn't ours
  let stack = document.getElementById('pt-notes');
  if (!stack) {
    document.documentElement.append(Object.assign(document.createElement('style'), { id: 'pt-notes-css', textContent: NOTE_CSS }));
    document.documentElement.append(stack = Object.assign(document.createElement('div'), { id: 'pt-notes' }));
    stack.addEventListener('click', event => { // the stop button of the import notice (the notice is redrawn on every update, so listen on the stack)
      if (!event.target.closest('[data-stop]') || !importing) return;
      stopImport = true; showImportProgress();
    });
  }
  stack.classList.toggle('cb', colorblind());
  let card = options.id && stack.querySelector(`[data-id="${options.id}"]`);
  if (!card) { card = document.createElement('div'); card.className = 'n'; if (options.id) card.dataset.id = options.id; stack.append(card); }
  card.innerHTML = `<div class="h">${head}</div>${meta ? `<div class="m">${meta}</div>` : ''}${options.bar != null ? `<div class="t"><i style="width:${options.bar}%"></i></div>` : ''}`;
  clearTimeout(card.dataset.t);
  if (options.ms !== 0) card.dataset.t = setTimeout(() => card.remove(), options.ms || 4000); // ms: 0 = stays until hidden
}
const hideNote = id => document.querySelector(`#pt-notes [data-id="${id}"]`)?.remove();
const toast = text => showNote(escapeHtml(text));

// ---------- the dashboard's lifecycle ----------
// built once, then only shown and hidden, so reopening is instant. it's rebuilt only when the data changed,
// and that rebuild happens in the background while it's hidden, so the next open is instant too.
const dashboard = () => document.getElementById('pt');
const dashboardOpen = () => !!dashboard() && !dashboard().classList.contains('pt-away');
let dashboardStale = true; // stored data changed since the dashboard was built
function destroyDashboard() { // tells the page-side app to free its charts and park the map, then drops the dom
  dashboard()?.dispatchEvent(new CustomEvent('pt-close'));
  dashboard()?.remove();
}
// while it's open, the page behind is out of the tab order and hidden from screen readers
const setPageInert = inert => { for (const child of document.body.children) if (child !== dashboard()) child.toggleAttribute('inert', inert); };
let returnFocus = null; // what had focus before it opened
function closeDashboard() {
  setSyncOpen(false); // drops the sign-in form (see renderSyncPanel)
  const root = dashboard();
  if (root?.contains(document.activeElement)) document.activeElement.blur(); // a hidden button must not keep the keyboard
  root?.classList.add('pt-away');
  setPageInert(false);
  if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  returnFocus = null;
}
function openDashboard() {
  if (!account) return loadAccount(problem => account ? openDashboard() : toast(problem || 'sign in to geoguessr first.'));
  if (!dashboardOpen()) returnFocus = document.activeElement;
  if (dashboardStale || !dashboard()) buildDashboard();
  dashboard().classList.remove('pt-away');
  setPageInert(true);
  dashboard().querySelector('.pt-scroller').focus({ preventScroll: true }); // so the keyboard (space, page down, arrows) scrolls the dashboard, not the page under it
  GM_setValue('opened', true); // no more hotkey hints
  if (getSession()) sync().catch(() => {}).finally(renderSyncPanel); // started first, so the chip already says 'syncing…'
  renderSyncPanel();
}
// stored data changed: rebuild (in place if it's open, keeping scroll and selection), or in the background if it's closed
const refreshDashboard = () => !dashboardStale ? null : dashboardOpen() ? buildDashboard() : prebuildDashboard();
function buildDashboard(hidden = false) {
  // a rebuild of one already on screen keeps what you were doing: the app restores scroll, selection and pages, and
  // the sync panel stays open. the libraries are already in the page then, so it draws in this same task: no loading flash
  const rebuilding = !!dashboard(), syncWasOpen = document.getElementById('pt-syncpop')?.hidden === false;
  destroyDashboard();
  dashboardStale = false;
  const root = document.createElement('div');
  root.id = 'pt';
  root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', 'pinsight');
  root.className = (hidden ? 'pt-away pt-loading' : 'pt-loading') + (colorblind() ? ' pt-cb' : '');
  const data = { ...readTables(), bookmarks: getSaved('marks', []), prefs: getSaved('prefs', {}), hotkey: hotkey(), loggingOn: loggingOn(), colorblind: colorblind(), nick: account.nick, backup: backupHeader() };
  root.innerHTML = `<style>${CSS}</style>${HTML}
    <script type="application/json" id="pt-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
  root.querySelector('#pt-nick').textContent = account.nick || '';
  document.body.append(root);
  const onClick = (id, action) => { const button = document.getElementById(id); button.onclick = () => action(button); button.disabled = importing; };
  onClick('pt-import', button => runImport(button));
  onClick('pt-importall', button => runImport(button, { days: 365 }));
  onClick('pt-retrybroken', button => runImport(button, { days: 36500, onlyIds: getSaved('broken', []) })); // any age: they were in range when they failed
  renderImportRows();
  wireSyncPanel();
  if (syncWasOpen) setSyncOpen(true);
  else renderSyncPanel();
  if (rebuilding) startDashboardApp(root);
  else requestAnimationFrame(() => setTimeout(() => { if (root.isConnected) startDashboardApp(root); })); // paint the loading state before the heavy part
  if (!hidden) root.querySelector('.pt-scroller').focus({ preventScroll: true });
}
// the 5k star (score rows, legend); an svg, so it stays crisp at any size and takes its size from the text around it
const STAR = '<svg class="pt-star" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.2l2.9 6.2 6.8.8-5 4.7 1.3 6.7-6-3.3-6 3.3 1.3-6.7-5-4.7 6.8-.8z"/></svg>';
function startDashboardApp(root) {
  // chart.js + maplibre go into the page once, straight from tampermonkey's cache (the app falls back to the cdn)
  for (const [id, tag, resource] of [['pt-lib-chart', 'script', 'chartjs'], ['pt-lib-map', 'script', 'maplibre'], ['pt-lib-mapcss', 'style', 'maplibrecss']]) {
    if (document.getElementById(id)) continue;
    const text = (() => { try { return GM_getResourceText(resource); } catch { return null; } })();
    if (text) document.head.append(Object.assign(document.createElement(tag), { id, textContent: text }));
  }
  const script = document.createElement('script'); // page context: maps and charts need the real window
  script.textContent = `try { (${dashboardApp})(${JSON.stringify(COLUMNS)}, ${showLoadError}, ${JSON.stringify(STAR)}); } catch (error) { (${showLoadError})(error); }`;
  root.append(script);
}
// the dashboard broke while loading: say so (and that the data is safe) instead of spinning forever.
// runs in the page, like the dashboard app
function showLoadError(error) {
  console.error('pinsight:', error);
  const root = document.getElementById('pt'), loader = root?.querySelector('.pt-loader');
  if (!loader) return;
  root.classList.add('pt-loading', 'pt-failed');
  loader.replaceChildren(Object.assign(document.createElement('div'), { textContent: "pinsight couldn't load your duels." }),
    Object.assign(document.createElement('small'), { textContent: `${error?.message || error}. your duels are safe. reload to try again, and if it keeps happening, send this to wenzhong on discord.` }));
}
// build ahead of time when the browser is idle, but never during a game (geoguessr needs the cpu there)
const inGame = () => /^\/(duels|team-duels|game|challenge|battle-royale|live-challenge|bullseye|party|competitive)/.test(location.pathname);
function prebuildDashboard() {
  if (!account || (dashboard() && !dashboardStale) || dashboardOpen() || inGame()) return;
  (window.requestIdleCallback || setTimeout)(() => { if (!dashboardOpen() && !inGame() && (dashboardStale || !dashboard())) buildDashboard(true); }, { timeout: 4000 });
}

// ---------- sync panel ----------
// the sync panel and header chip are drawn from here (the userscript side), so passwords and tokens never pass through the page
const timeAgo = t => {
  const minutes = Math.round((Date.now() - t) / 6e4);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
};
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function renderSyncChip() {
  const chip = document.getElementById('pt-syncchip');
  if (!chip) return;
  const session = getSession(), lastSync = getSaved('synced', 0), waiting = getSaved('outbox', []).length;
  chip.textContent = !session ? 'sign in to sync' : syncRunning ? 'syncing…' : waiting ? `${waiting} to upload` : lastSync ? `synced ${timeAgo(lastSync)}` : 'not synced yet';
  chip.classList.toggle('pt-off', !session);
  chip.title = session ? `signed in as ${session.email}` : 'your duels only live in this browser. sign in to back them up.';
}
// the panel opens right under the chip; a click outside or esc closes it. wired once per build
function wireSyncPanel() {
  const chip = document.getElementById('pt-syncchip'), popup = document.getElementById('pt-syncpop');
  chip.onclick = () => setSyncOpen(popup.hidden);
  dashboard().addEventListener('click', event => { if (!popup.hidden && !event.target.closest('.pt-syncwrap')) setSyncOpen(false); });
  popup.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); setSyncOpen(false); chip.focus(); } });
}
function setSyncOpen(open) {
  const chip = document.getElementById('pt-syncchip'), popup = document.getElementById('pt-syncpop');
  if (!popup || popup.hidden === !open) return;
  popup.hidden = !open; chip.setAttribute('aria-expanded', open);
  renderSyncPanel();
  if (open) popup.querySelector('input,button')?.focus();
}
let typedEmail = ''; // survives the form being redrawn (a wrong password shouldn't clear the email)
function renderSyncPanel(message = '', isError = false) {
  renderSyncChip();
  const box = document.getElementById('pt-sync');
  if (!box) return;
  const session = getSession(), lastSync = getSaved('synced', 0), waiting = getSaved('outbox', []).length, error = getSaved('syncerr', '');
  if (!session) {
    // the email/password form only exists while the panel is open: a hidden one makes password managers (bitwarden) act up on every page
    if (document.getElementById('pt-syncpop')?.hidden) return box.replaceChildren();
    box.innerHTML = `<p class="pt-muted">everything's saved in this browser. make a free account to sync across devices and keep a backup in the cloud.</p>
      <form class="pt-form" id="pt-auth">
        <input class="pt-input" type="email" name="email" placeholder="email" autocomplete="email" value="${escapeHtml(typedEmail)}" required>
        <input class="pt-input" type="password" name="password" placeholder="password (8+ characters)" autocomplete="current-password" minlength="8" required>
        <div class="pt-row"><button class="pt-btn pt-sm" type="button" data-create>create account</button><button class="pt-btn pt-sm pt-sec" type="submit">sign in</button></div>
      </form><p class="pt-note${isError ? ' pt-neg' : ''}" id="pt-syncmsg">${escapeHtml(message)}</p>`;
    const form = box.querySelector('#pt-auth');
    form.email.oninput = () => { typedEmail = form.email.value; };
    if (isError) (typedEmail ? form.password : form.email).focus(); // straight back to what needs fixing
    const submit = async createAccount => {
      if (!form.reportValidity()) return;
      form.querySelectorAll('button').forEach(button => (button.disabled = true));
      box.querySelector('#pt-syncmsg').textContent = createAccount ? 'creating your account…' : 'signing in…';
      try { renderSyncPanel(await signIn(form.email.value.trim(), form.password.value, createAccount)); }
      catch (error) { renderSyncPanel(error.message, true); }
    };
    form.onsubmit = event => { event.preventDefault(); submit(false); };
    form.querySelector('[data-create]').onclick = () => submit(true);
    return;
  }
  const status = message || (syncRunning ? 'syncing…' : waiting ? `${plural(waiting, 'duel')} waiting to upload` : lastSync ? `last synced ${timeAgo(lastSync)}` : error);
  box.innerHTML = `<p class="pt-muted">signed in as <b>${escapeHtml(session.email)}</b>. new duels upload as you play, and your other devices grab them when you open pinsight.</p>
    <p class="pt-note ${isError || (error && !lastSync && !message) ? 'pt-neg' : ''}" id="pt-syncmsg">${escapeHtml(status)}</p>
    <div class="pt-row pt-foot2"><button class="pt-link pt-danger" type="button" data-wipe>delete my cloud data</button>
      <div class="pt-row"><button class="pt-btn pt-sm pt-sec" type="button" data-out>sign out</button><button class="pt-btn pt-sm" type="button" data-now>sync now</button></div></div>`;
  box.querySelector('[data-now]').onclick = () => {
    const toUpload = getSaved('outbox', []).length, had = getSaved('E', []).length;
    setSaved('cursor', null); // start from the first cloud row, so anything missing here comes back
    renderSyncPanel('syncing…');
    sync().then(() => {
      const downloaded = getSaved('E', []).length - had;
      if (downloaded) { dashboardStale = true; refreshDashboard(); }
      renderSyncPanel(!toUpload && !downloaded ? 'all synced up.' : `uploaded ${plural(toUpload, 'duel')}, downloaded ${plural(downloaded, 'duel')}.`);
    }, error => renderSyncPanel(error.message, true));
  };
  box.querySelector('[data-out]').onclick = () => { GM_setValue('sb', null); renderSyncPanel('signed out. your duels are still here.'); };
  box.querySelector('[data-wipe]').onclick = async () => {
    if (!confirm('delete your cloud copy? duels in this browser stay.')) return;
    try { await deleteCloudGames(); renderSyncPanel('deleted your cloud copy. everything in this browser is still here.'); } catch (error) { renderSyncPanel(error.message, true); }
  };
}

// ---------- messages from the dashboard app ----------
window.addEventListener('message', event => {
  if (event.origin !== location.origin || !event.data?.pt) return;
  const message = JSON.parse(JSON.stringify(event.data)); // unwraps firefox's xray wrapper before storing
  switch (message.pt) {
    case 'toggleLogging': GM_setValue('on', !loggingOn()); break;
    case 'colorblind': GM_setValue('cb', !!message.on); break;
    case 'close': closeDashboard(); break;
    case 'hotkey': if (typeof message.key === 'string' && message.key.length === 1) GM_setValue('hotkey', message.key); break;
    case 'restore': {
      // files from before the header existed have neither field, and load as before
      if (message.format > BACKUP_FORMAT) { toast('that backup is from a newer pinsight. update the script first.'); break; }
      if (message.accountId != null && String(message.accountId) !== String(account.id)) {
        toast(`that backup is from another geoguessr account${message.nick ? ` (${String(message.nick).slice(0, 40)})` : ''}. it wasn't loaded.`); break;
      }
      const gameIds = [...new Set((Array.isArray(message.R) ? message.R : []).map(row => row?.[ROUND.gameId]).filter(id => typeof id === 'string'))];
      const added = saveRows(message);
      if (Array.isArray(message.bookmarks)) setSaved('marks', [...new Set([...getSaved('marks', []), ...message.bookmarks.filter(key => typeof key === 'string')])]);
      if (getSession()) { gameIds.forEach(queueUpload); syncSoon(0); }
      toast(added ? `added ${plural(added, 'duel')} from the file` : 'nothing new in that file. every duel in it is already here.');
      dashboardStale = true; refreshDashboard();
      break;
    }
    case 'toast': if (typeof message.text === 'string') toast(message.text.slice(0, 200)); break;
    case 'prefs': // filters and views; the app checks every value when it reads them back
      if (message.prefs && typeof message.prefs === 'object' && !Array.isArray(message.prefs) && JSON.stringify(message.prefs).length < 2000) setSaved('prefs', message.prefs);
      break;
    case 'bookmark': { // bookmarked rounds live only in this browser (and in downloads), not in the cloud copy
      const marks = new Set(getSaved('marks', []));
      if (typeof message.key === 'string') message.on ? marks.add(message.key) : marks.delete(message.key);
      setSaved('marks', [...marks]);
      break;
    }
    case 'retrySkipped': setSaved('done', {}); toast('done. the next import will look at them again.'); break;
    case 'deleteLocal':
      // the sync cursor stays, so the cloud copy isn't pulled straight back ('lastbk' is from older versions)
      for (const name of ['R', 'E', 'U', 'done', 'pend', 'outbox', 'syncerr', 'lastbk', 'tagged', 'marks', 'broken']) deleteSaved(name);
      setSaved('imported500', Date.now()); // don't refill it straight away; import is a button away
      dashboardStale = true; refreshDashboard(); toast(getSession() ? 'deleted everything in this browser. your cloud copy is untouched.' : 'deleted everything in this browser.');
      break;
  }
});

// ---------- startup ----------
const toggleDashboard = () => dashboardOpen() ? closeDashboard() : openDashboard();
const hotkey = () => GM_getValue('hotkey', '`');
GM_registerMenuCommand('open / close pinsight', toggleDashboard);
// opens the address the script was installed from (greasy fork's update link when it came from there), which brings up
// tampermonkey's update screen. without one, a greasy fork search for pinsight
GM_registerMenuCommand('update pinsight', () => {
  const script = typeof GM_info === 'object' ? GM_info.script : {};
  GM_openInTab(script.downloadURL || script.updateURL || 'https://greasyfork.org/en/scripts?q=pinsight', { active: true });
});
// only the hotkey itself is touched; every other key goes to the game. (while the dashboard has focus, it handles its
// keys itself and keeps them from the page)
addEventListener('keydown', event => {
  if (event.key !== hotkey() || event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.target.closest?.('input,textarea,select') || event.target.isContentEditable) return;
  event.preventDefault(); toggleDashboard();
});
// an open dashboard refreshes itself when a game is saved (in this tab or another)
let refreshTimer; // one save writes several keys: refresh once
const watchSavedTables = () => {
  for (const table of TABLES) GM_addValueChangeListener(`${account.id}:${table}`, () => {
    dashboardStale = true;
    if (importing) return; // the import refreshes once at the end
    clearTimeout(refreshTimer); refreshTimer = setTimeout(refreshDashboard, 300);
  });
};
// refresh who's logged in once per page load (accounts can switch); start watching once we know
loadAccount(problem => {
  // signed out of geoguessr: nothing to log, nothing to say. anything else (geoguessr down, no connection): say so,
  // since duels played on this page won't be logged
  if (!account) return problem && !problem.startsWith('sign in') && toast(`can't log duels right now: ${problem}`);
  watchSavedTables();
  prebuildDashboard();
  // until pinsight has been opened once: say how, at most once a day, never mid-game
  if (!GM_getValue('opened', false) && !inGame() && Date.now() - GM_getValue('hinted', 0) > 864e5) {
    GM_setValue('hinted', Date.now());
    setTimeout(() => showNote(`<span>press <span class="k">${escapeHtml(hotkey())}</span> to open pinsight</span>`, 'your ranked duels and stats. you can change the key in options.', { ms: 10000 }), 2500);
  }
  if (Date.now() - getSaved('synced', 0) > 600e3) syncSoon(3000);
  catchUp(); // first run: imports the last 100
  // rounds saved before guess countries were stored get them once, in the background
  if (!getSaved('tagged', 0)) setTimeout(() => {
    const rounds = getSaved('R', []);
    if (tagGuessCountries(rounds)) setSaved('R', rounds);
    if (countryShapes) setSaved('tagged', 1);
  }, 4000);
});
// geoguessr is a single-page app: watch the url for page changes
let lastHref = '', ticks = 0;
setInterval(() => {
  if (++ticks % 30 === 0 && dashboardOpen()) renderSyncChip(); // 'synced 2m ago' keeps up while it's open
  if (location.href === lastHref) return;
  lastHref = location.href;
  checkPendingDuels(); prebuildDashboard(); catchUp();
}, 1000);

// ---------- the dashboard app (runs in the page) ----------
// gets the stored tables as json (#pt-data) and the column names. it never writes storage itself: everything that
// should stick is sent to the userscript with postMessage.
function dashboardApp(COLUMNS, showLoadError, STAR) {
  const data = JSON.parse(document.getElementById('pt-data').textContent);
  const root = document.getElementById('pt'), scroller = root.querySelector('.pt-scroller');
  const el = id => document.getElementById('pt-' + id);
  const send = message => window.postMessage(message, location.origin);

  // ---------- data: rows → objects, once ----------
  const toObject = (names, row) => { const object = {}; for (let i = 0; i < names.length; i++) object[names[i]] = row[i]; return object; };
  const allRatings = data.E.map(row => toObject(COLUMNS.rating, row));
  const allDuels = data.U.map(row => { const duel = toObject(COLUMNS.duel, row); duel.rounds = duel.rounds.map(r => toObject(COLUMNS.duelRound, r)); return duel; });
  // ranked solo duels only (a ranked duel is one with a rating change): anything else stored by older versions never shows
  const rankedIds = new Set(allRatings.map(rating => rating.gameId));
  const rounds = data.R.map(row => toObject(COLUMNS.round, row)).filter(round => round.kind === 'duel' && rankedIds.has(round.gameId));
  const loggedIds = new Set(rounds.map(round => round.gameId));
  const ratings = allRatings.filter(rating => loggedIds.has(rating.gameId)), duels = allDuels.filter(duel => loggedIds.has(duel.gameId));
  { // the ranked mode (from the rating change) wins over the mode read from movement options, which older saves could get wrong
    const modeOf = Object.fromEntries(ratings.map(rating => [rating.gameId, rating.mode]));
    for (const round of rounds) round.mode = modeOf[round.gameId] || round.mode;
    for (const duel of duels) duel.mode = modeOf[duel.gameId] || duel.mode;
  }
  // guess country, tagged by the userscript when the round was saved: undefined = not tagged, null = sea, else 'fr' etc.
  for (const round of rounds) round.guessCountry = round.guessCountry === undefined ? undefined : round.guessCountry || null;
  { // round.vs = your score minus your opponent's in that round. the duel row holds both; match your score in order,
    // since a round you didn't guess has no round row
    const resultsOf = Object.fromEntries(allDuels.map(duel => [duel.gameId, duel.rounds])), nextIndex = {};
    for (const round of rounds) {
      const results = resultsOf[round.gameId];
      if (!results) continue;
      let j = nextIndex[round.gameId] ?? 0;
      while (j < results.length && results[j].myScore !== round.score) j++;
      if (j < results.length) { round.vs = round.score - results[j].theirScore; round.number = j + 1; nextIndex[round.gameId] = j + 1; }
    }
  }
  const byTime = (a, b) => a.time - b.time;
  duels.sort(byTime); rounds.sort(byTime); ratings.sort(byTime);
  const ratingOf = Object.fromEntries(ratings.map(rating => [rating.gameId, rating]));
  const duelOf = Object.fromEntries(duels.map(duel => [duel.gameId, duel]));
  const roundsOf = {}; for (const round of rounds) (roundsOf[round.gameId] ??= []).push(round); // in time order

  // ---------- formatting ----------
  // formatters are built once: toLocaleString / toLocaleDateString build a new one per call, which is slow over thousands of rows
  const integer = new Intl.NumberFormat();
  const formatInt = x => integer.format(Math.round(x));
  const mean = values => values.reduce((sum, x) => sum + x, 0) / (values.length || 1);
  const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[sorted.length >> 1] : 0; };
  const maxOf = (values, start = -Infinity) => { let max = start; for (const x of values) max = Math.max(max, x); return max; }; // Math.max(...a) overflows the stack on big arrays
  // map names etc. come from geoguessr (and restore files): never put them in html unescaped
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const isCountryCode = code => typeof code === 'string' && /^[a-z]{2}$/i.test(code);
  const dateFormat = options => new Intl.DateTimeFormat(undefined, options).format, utcFormat = options => dateFormat({ ...options, timeZone: 'UTC' });
  const SHORT_DATE = dateFormat({ month: 'short', day: 'numeric' }), WEEKDAY_DATE = utcFormat({ weekday: 'short', month: 'short', day: 'numeric' }), MONTH = utcFormat({ month: 'short' });
  const CLOCK = dateFormat({ hour: 'numeric', minute: '2-digit' });
  const shortDate = seconds => SHORT_DATE(seconds * 1e3);
  const when = seconds => `${shortDate(seconds)} · ${CLOCK(seconds * 1e3)}`; // how a duel or round is labelled everywhere
  const regionNames = new Intl.DisplayNames(['en'], { type: 'region' }), countryNames = {};
  const countryName = code => countryNames[code] ??= (() => { try { return isCountryCode(code) ? escapeHtml(regionNames.of(code.toUpperCase())) : 'unknown'; } catch { return escapeHtml(code); } })();
  const count = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`; // '1 round', '1,204 rounds'

  // ---------- shared bits of markup, so every card says things the same way ----------
  const tone = d => d > 0 ? 'pt-pos' : d < 0 ? 'pt-neg' : 'pt-dim';
  const signed = d => d == null ? '–' : (d > 0 ? '+' : '') + d;
  const arrow = d => `<span class="${tone(d)}">${d >= 0 ? '▲' : '▼'} ${formatInt(Math.abs(d))}</span>`;
  const emptyBox = text => `<div class="pt-emptybox">${text}</div>`;
  const kpi = (label, value, sub = '') => `<div class="pt-kpi"><div class="pt-label">${label}</div><div class="pt-lg tabular">${value}</div><div class="pt-meta tabular">${sub}</div></div>`;
  const stat = (label, value, cls = '') => `<div><div class="pt-label">${label}</div><div class="pt-md tabular ${cls}">${value}</div></div>`;
  const flag = code => isCountryCode(code) ? `<img class="pt-flag" src="https://flagcdn.com/w40/${code.toLowerCase()}.png" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : '<span class="pt-flag"></span>';
  const token = name => getComputedStyle(root).getPropertyValue('--' + name).trim(); // a css variable: colors follow the theme
  // both players' ratings going into a duel: the duel row has them, older saves only the rating change
  const ratingsOf = duel => { const rating = ratingOf[duel.gameId]; return { mine: duel.myRating ?? rating?.ratingBefore, theirs: duel.theirRating ?? rating?.theirRating }; };
  const ratingsVs = duel => {
    const { mine, theirs } = ratingsOf(duel);
    return `${mine ? formatInt(mine) : '–'}<span class="pt-dim">vs</span>${flag(duel.theirCountry)}${theirs ? formatInt(theirs) : '–'}`;
  };
  const ratingChange = rating => rating && rating.ratingAfter != null && rating.ratingBefore != null ? rating.ratingAfter - rating.ratingBefore : null; // null: unrated
  const loads = window.__pinsightScripts ||= {};
  const loadScript = src => loads[src] ||= new Promise((resolve, reject) => {
    const script = document.createElement('script'); script.src = src; script.onload = resolve;
    script.onerror = () => { delete loads[src]; script.remove(); reject(); }; // lets a later open retry
    document.head.append(script);
  });

  // ---------- state ----------
  const appId = Math.random(); // tells this dashboard apart from a newer one sharing the map
  let closed = false, mapNote = '', map, charts = {}, worst = [];
  // filters and views stick between opens (saved by the userscript); anything unknown falls back to the default
  const prefs = data.prefs && typeof data.prefs === 'object' ? data.prefs : {};
  const oneOf = (value, options, fallback) => options.includes(value) ? value : fallback;
  let range = oneOf(prefs.range, ['today', 'week', 'season', '90', 'all'], 'season');
  let sortBy = oneOf(prefs.sortBy, ['name', 'n', 's', 'good', 'hit', 'region', 'lost', 'won'], 'lost'), sortDir = prefs.sortDir === -1 ? -1 : 1;
  let countryMetric = oneOf(prefs.countryMetric, ['hit', 'region', 's', 'good', 'won', 'vs'], 'hit');
  let progressViewPicked = oneOf(prefs.progressView, ['rating', 'overall', 'score', 'winrate'], 'rating');
  let duelResult = oneOf(prefs.duelResult, ['all', 'win', 'loss'], 'all'), duelOpponent = oneOf(prefs.duelOpponent, ['any', 'higher', 'lower'], 'any');
  let practiceSource = oneOf(prefs.practiceSource, ['worst', 'bookmarked'], 'worst');
  let practiceCount = Number.isInteger(prefs.n) && prefs.n > 0 ? prefs.n : 50; // what you asked for; a smaller pool shows fewer without changing it
  let calendarColors = oneOf(prefs.calendarColors, ['games', 'results'], 'games'); // shade days by how much you played, or by how they went
  let seasonBack = Number.isInteger(prefs.seasonBack) && prefs.seasonBack >= 0 && prefs.seasonBack < 600 ? prefs.seasonBack : 0; // with the range on 'season': how many seasons before this one
  // what you were doing when the dashboard was last rebuilt (a duel came in, a sync, a restore), so a rebuild doesn't
  // throw you back to the top: scroll, the picked duel / round / day, and the pages. closeApp saves it
  const kept = window.__pinsightState || {};
  const keptDay = day => Number.isInteger(day) ? day : null;
  let selectedGame = duelOf[kept.selectedGame] ? kept.selectedGame : '', selectedRound = null; // a duel deleted since: gone
  let duelDay = typeof kept.duelDay === 'string' ? kept.duelDay : '', duelUtcDay = keptDay(kept.duelUtcDay); // duel history's day: a local day from its picker, or a utc day from the activity calendar
  const savePrefs = () => send({ pt: 'prefs', prefs: { range, sortBy, sortDir, countryMetric, progressView: progressViewPicked, duelResult, duelOpponent, practiceSource, calendarColors, seasonBack, n: practiceCount } });
  // date ranges, in utc like geoguessr's own: today (from 00:00 utc), the week (from monday 00:00 utc), the season (monthly, from the 1st).
  // only the labels on duels and rounds (and searching them) are in your own time zone
  const utcDayStart = () => { const now = new Date(); return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1e3; };
  const utcWeekStart = () => { const now = new Date(); return (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (now.getUTCDay() + 6) % 7 * 864e5) / 1e3; };
  const monthStart = back => { const now = new Date(); return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1) / 1e3; }; // the 1st, utc, `back` seasons ago
  const rangeStart = () => ({ today: utcDayStart(), week: utcWeekStart(), season: monthStart(range === 'season' ? seasonBack : 0), 90: Date.now() / 1e3 - 90 * 86400, all: 0 }[range]);
  const rangeEnd = () => range === 'season' && seasonBack ? monthStart(seasonBack - 1) : Infinity; // a past season stops where the next begins
  const RANGE_TEXT = { today: ' today', week: ' this week', 90: ' in the last 90 days', all: '' };
  const rangeText = () => range === 'season' ? (seasonBack ? ` in ${utcFormat({ month: 'long', year: 'numeric' })(new Date(monthStart(seasonBack) * 1e3))}` : ' this season') : RANGE_TEXT[range];
  const bookmarks = new Set(data.bookmarks || []), roundKey = round => `${round.gameId}:${round.time}`;
  // one mode, or all of them pooled ('all': the overall rating stands in for the mode's). opens on your latest duel's mode;
  // one you pick sticks (in this tab) until your next duel
  const MODES = ['moving', 'nm', 'nmpz'], latestId = ratings.at(-1)?.gameId;
  let mode = kept.last === latestId ? oneOf(kept.mode, [...MODES, 'all'], null) : null;
  mode ||= ratings.at(-1)?.mode || 'moving';
  const inMode = row => mode === 'all' || row.mode === mode;
  const modeWord = () => mode === 'all' ? '' : mode + ' '; // 'no ranked nm duels' / 'no ranked duels'
  // what the filters at the top select; recomputed only when mode or range change
  let view = null;

  // ---------- charts ----------
  // a chart is only rebuilt when what it shows changed (its key), not for every redraw
  // x labels: about 6, evenly spaced, and never the same date twice (a busy day has many points under one date)
  const spacedLabels = (labels, max = 6) => {
    const shown = labels.map(() => ''), step = Math.max(1, Math.ceil(labels.length / max));
    for (let i = 0, last = -Infinity; i < labels.length; i++) {
      if (i - last >= step && (last < 0 || labels[i] !== labels[last])) { shown[i] = labels[i]; last = i; }
    }
    return shown;
  };
  const chart = (id, key, config) => {
    if (charts[id]?.key === key) return;
    const shown = spacedLabels(config.data.labels), x = config.options.scales.x;
    config.options.scales.x = { ...x, ticks: { ...x.ticks, autoSkip: false, maxRotation: 0, callback: (_, i) => shown[i] } };
    charts[id]?.destroy(); charts[id] = Object.assign(new Chart(el(id), config), { key });
  };
  const forgetCharts = () => { for (const c of Object.values(charts)) c.key = null; }; // theme or fonts changed: redraw them all
  // a line never needs more points than the chart is wide
  const thin = (values, n = 300) => values.length <= n ? values : values.filter((_, i) => i % Math.ceil(values.length / n) === 0 || i === values.length - 1);
  const axes = (x, y, yExtra = {}) => {
    const title = text => ({ display: true, text, color: token('subtle'), font: { size: 11 } });
    return { x: { ...CHART_OPTIONS.scales.x, title: title(x) }, y: { ...CHART_OPTIONS.scales.y, ...yExtra, title: title(y) } };
  };
  const CHART_OPTIONS = { maintainAspectRatio: false, animation: false, layout: { padding: { left: 4, right: 4 } }, interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: { backgroundColor: token('raised'), borderColor: token('line-strong'), borderWidth: 1, padding: 10, cornerRadius: 8, boxPadding: 4, titleFont: { weight: 500 } } },
    scales: { x: { ticks: { maxTicksLimit: 6 }, grid: { display: false }, border: { display: false } },
      y: { grid: { display: false }, border: { display: false }, ticks: { maxTicksLimit: 4 } } } };
  const line = (label, values, color, fill) => ({ label, data: values, borderColor: color, backgroundColor: fill || color, fill: !!fill,
    pointRadius: 0, pointHoverRadius: 4, borderWidth: 2, tension: .35, spanGaps: true });
  const rollingMean = (values, windowSize) => { // O(n)
    let total = 0;
    return values.map((x, i) => (total += x - (i >= windowSize ? values[i - windowSize] : 0)) / Math.min(i + 1, windowSize));
  };
  const closeApp = () => {
    if (rendered) window.__pinsightState = { mode, last: latestId, scroll: scroller.scrollTop, detailScroll: el('detail').scrollTop, selectedGame,
      round: selectedRound && roundKey(selectedRound), pickedDay, duelDay, duelUtcDay, tablePage, duelPage };
    for (const c of Object.values(charts)) c.destroy(); // chart.js keeps resize observers alive otherwise
    charts = {};
    ['pts', 'lines', 'guesses', 'ring'].forEach(source => put(source, [])); // nothing left drawing while closed
    if (window.__pinsightMap?.app === appId) window.__pinsightMap.pick = null;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
  };
  root.addEventListener('pt-close', closeApp);

  // ---------- map ----------
  const collection = features => ({ type: 'FeatureCollection', features });
  const put = (source, features) => map?.getSource(source)?.setData(collection(features));
  const point = (lngLat, properties = {}, id) => ({ type: 'Feature', id, properties, geometry: { type: 'Point', coordinates: lngLat } });
  // lines take the short way round: a guess across the pacific shouldn't draw across the whole map
  const near = (lng, guessLng) => guessLng - lng > 180 ? guessLng - 360 : lng - guessLng > 180 ? guessLng + 360 : guessLng;
  const guessPoint = round => [near(round.lng, round.guessLng), round.guessLat];
  // basemap: openfreemap vector tiles (free, no key), drawn with just what we need: land, water, borders, country names
  // the rest of the map, while a duel is picked ('d' on its points), and a point under the pointer (or in the duel row under it)
  const DIM = ['==', ['coalesce', ['get', 'd'], 0], 1], HOVER = ['boolean', ['feature-state', 'hover'], false];
  const mapStyle = () => ({ version: 8, glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: { omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
      ...Object.fromEntries(['pts', 'lines', 'guesses', 'ring'].map(source => [source, { type: 'geojson', data: collection([]) }])) },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': token('map-land') } },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': token('map-water') } },
      { id: 'borders', type: 'line', source: 'omt', 'source-layer': 'boundary',
        filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]],
        paint: { 'line-color': token('map-border'), 'line-width': ['interpolate', ['linear'], ['zoom'], 1, .5, 6, 1.2] } },
      { id: 'countries', type: 'symbol', source: 'omt', 'source-layer': 'place', filter: ['==', ['get', 'class'], 'country'],
        layout: { 'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']], 'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 1, 10, 5, 13], 'text-max-width': 8 },
        paint: { 'text-color': token('subtle'), 'text-halo-color': token('map-land'), 'text-halo-width': 1 } },
      // our data, bottom to top: glow, lines to guesses, guess pins, the selected ring, then the dots (on top, so all stay clickable)
      { id: 'glow', type: 'circle', source: 'pts', paint: { 'circle-radius': 6, 'circle-color': ['get', 'c'], 'circle-opacity': ['case', DIM, .04, .16] } },
      // guess lines and pins, in each player's color (c)
      { id: 'lines', type: 'line', source: 'lines', layout: { 'line-cap': 'round' }, paint: { 'line-color': ['get', 'c'], 'line-opacity': ['get', 'o'], 'line-width': ['get', 'w'] } },
      { id: 'guesses', type: 'circle', source: 'guesses', paint: { 'circle-radius': ['get', 'r'], 'circle-color': ['get', 'c'], 'circle-stroke-color': token('surface'), 'circle-stroke-width': 1.5 } },
      { id: 'ring', type: 'circle', source: 'ring', paint: { 'circle-radius': ['get', 'r'], 'circle-color': ['get', 'c'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } },
      // dots; a picked duel's dots (n = round number) are big enough to hold their number. a 5k (g) is a gold star (the 'stars'
      // layer) over an invisible dot of its own, so it stays clickable like the rest
      { id: 'dots', type: 'circle', source: 'pts', layout: { 'circle-sort-key': ['+', ['get', 'g'], ['case', ['has', 'n'], 2, 0]] }, paint: {
        'circle-radius': ['case', ['has', 'n'], ['case', ['boolean', ['feature-state', 'hover'], false], 9, 8], ['==', ['get', 'g'], 1], 5, ['boolean', ['feature-state', 'hover'], false], 5.5, 3.5],
        'circle-color': ['get', 'c'], 'circle-stroke-color': '#fff', 'circle-opacity': ['case', ['==', ['get', 'g'], 1], 0, HOVER, 1, DIM, .3, 1],
        'circle-stroke-width': ['case', ['==', ['get', 'g'], 1], 0, ['boolean', ['feature-state', 'hover'], false], 1.5, 0] } },
      { id: 'stars', type: 'symbol', source: 'pts', filter: ['==', ['get', 'g'], 1], layout: { 'icon-image': 'pt-star', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['case', ['has', 'n'], 1, .5] }, // the size of a dot (a picked duel's: the size of its numbered dots)
        paint: { 'icon-opacity': ['case', HOVER, 1, DIM, .35, 1] } },
      // round numbers: drawn as little images in the dashboard's font (the map's own text uses its glyph font)
      { id: 'nums', type: 'symbol', source: 'pts', filter: ['has', 'n'], layout: { 'icon-image': ['concat', 'pt-n', ['to-string', ['get', 'n']]],
        'icon-allow-overlap': true, 'icon-ignore-placement': true } },
    ] });
  // eases the map onto these points. margin: the share of the map left empty on each side, so the points sit in the middle
  const fit = (lngLats, maxZoom, margin = 0) => {
    if (!map || !lngLats.length) return;
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    for (const [lng, lat] of lngLats) { west = Math.min(west, lng); south = Math.min(south, lat); east = Math.max(east, lng); north = Math.max(north, lat); }
    const { clientWidth: width, clientHeight: height } = map.getContainer(), x = Math.max(60, width * margin), y = Math.max(60, height * margin);
    map.fitBounds([[west, south], [east, north]], { padding: { top: y, bottom: y, left: x, right: x }, maxZoom, duration: 500, linear: true }); // linear: straight there, no zoom out and back in
  };
  // distance → color, along the bad → good ramp (pink, peach, yellow, mint). rebuilt when the theme changes
  let palette = {}, ramp = [];
  const readPalette = () => {
    palette = Object.fromEntries(['blue', 'lav', 'pink', 'peach', 'mint', 'yellow', 'gold'].map(name => [name, token('p-' + name)]));
    palette.fg = token('fg');
    palette.modes = { moving: palette.peach, nm: palette.mint, nmpz: palette.pink, all: palette.lav };
    ramp = [palette.pink, palette.peach, palette.yellow, palette.mint].map(hex => hex.match(/\w\w/g).map(x => parseInt(x, 16)));
  };
  // on a log scale of how far off you were: score falls exponentially with distance, so a linear score ramp spends most
  // of its colors on far misses. here every 10× in distance moves the color the same amount:
  // ≤ 150 km mint (about a 4,500 on a world map), ~380 km yellow, ~980 km peach, ≥ 2,500 km pink
  const NEAR_KM = 150, FAR_KM = 2500, colorCache = new Map();
  const rampAt = goodness => { // 0 = bad (pink) … 1 = good (mint), as [r, g, b]
    const t = Math.min(1, Math.max(0, goodness)) * 3, i = Math.min(2, t | 0), f = t - i;
    return ramp[i].map((c, j) => Math.round(c + (ramp[i + 1][j] - c) * f));
  };
  const goodnessOf = round => Math.min(1, Math.max(0, Math.log(FAR_KM / Math.max(round.km, 1)) / Math.log(FAR_KM / NEAR_KM)));
  const roundRgb = round => { // 5ks are gold
    if (round.score >= 5000) return palette.gold;
    let rgb = colorCache.get(round.km); if (!rgb) colorCache.set(round.km, rgb = `rgb(${rampAt(goodnessOf(round))})`); return rgb;
  };
  const dotColor = round => selectedGame === round.gameId && round.score < 5000 ? palette.fg : roundRgb(round); // a picked duel: plain numbered dots
  let mapRounds = [], mapPoints = []; // what the map shows now (point i = mapRounds[i])

  // ---------- rendering ----------
  // renderAll: after a filter or theme change. every other control re-renders only the cards it affects.
  let rendered = false; // drawn at least once (with every card at its real height)
  function renderAll() {
    if (!window.Chart || closed) return;
    readPalette(); colorCache.clear();
    const since = rangeStart(), until = rangeEnd();
    const inView = row => row.time >= since && row.time < until && inMode(row);
    view = { since, until, rounds: rounds.filter(inView), ratings: ratings.filter(inView), duels: duels.filter(inView) };
    view.scores = view.rounds.map(round => round.score);
    view.countries = countryStats(view.rounds);
    view.key = since + '|' + until + '|' + mode;
    if (!mapNote) el('stat').textContent = `${count(new Set(view.rounds.map(round => round.gameId)).size, 'duel')} · ${count(view.rounds.length, 'round')}`;
    renderSeasonStepper();
    renderRatingCard();
    renderKpis();
    renderActivity();
    renderDay();
    renderMap();
    renderBestWorst();
    renderCountryTable();
    renderProgress();
    renderSeasons();
    renderPractice();
    renderDuelList();
    renderMore();
    renderFirst();
    if (selectedRound && !selectedGame && !mapRounds.includes(selectedRound)) deselect(); // the new filters left it out
    root.classList.remove('pt-loading');
    if (!rendered) { rendered = true; restoreKept(); }
  }
  // after the first draw: back to where you were before the rebuild
  function restoreKept() {
    const round = kept.round && mapRounds.find(r => roundKey(r) === kept.round);
    if (round) showRound(round); else if (selectedGame) showGame();
    el('detail').scrollTop = kept.detailScroll || 0;
    scroller.scrollTop = kept.scroll || 0;
  }

  // overview: the selected mode's own rating, plus every mode's current rating
  const ratingAfter = rating => mode === 'all' ? rating.ratingAfter : rating.modeRatingAfter ?? rating.ratingAfter;
  const ratingBefore = rating => mode === 'all' ? rating.ratingBefore : rating.modeRatingBefore ?? rating.ratingBefore;
  const hasRating = rating => ratingAfter(rating) != null && ratingBefore(rating) != null; // bronze / silver duels have none
  const currentModeRatings = {}; // each mode's latest rating, whatever the filters
  for (const rating of ratings) if (rating.modeRatingAfter != null) currentModeRatings[rating.mode] = rating.modeRatingAfter;
  function renderRatingCard() {
    const shown = view.ratings.filter(hasRating), last = shown.at(-1), lastChange = last ? ratingAfter(last) - ratingBefore(last) : 0;
    el('elo-title').textContent = mode === 'all' ? 'overall rating' : `${mode} rating`;
    el('elo-now').textContent = last ? formatInt(ratingAfter(last)) : '–';
    el('elo-d').innerHTML = last ? `${arrow(lastChange)} last duel`
      : view.ratings.length ? 'no rating yet. geoguessr only shows it from gold up.'
      : !ratings.length ? 'no duels yet. hit import duels (top right) to grab your recent ones.' : `no ranked ${modeWord()}duels${range === 'all' ? ' yet' : rangeText()}.`;
    const midnight = utcDayStart(), today = ratings.filter(rating => inMode(rating) && rating.time >= midnight);
    const ratedToday = today.filter(hasRating), wonToday = today.filter(rating => rating.win).length;
    const todayChange = ratedToday.length ? ratingAfter(ratedToday.at(-1)) - ratingBefore(ratedToday[0]) : null;
    el('elo-today').innerHTML = today.length
      ? `today <b>${count(today.length, 'duel')}</b> · ${wonToday}–${today.length - wonToday}${todayChange == null ? '' : ` · <span class="${tone(todayChange)}">${signed(todayChange)}</span>`}`
      : ratings.length ? 'no duels today' : '';
    el('elo-modes').innerHTML = MODES.map(m =>
      `<button class="pt-pill${mode === m ? ' pt-on' : ''}" data-pickmode="${m}" style="--k:${palette.modes[m]}" title="show ${m}"><span>${m}</span><b class="tabular">${currentModeRatings[m] != null ? formatInt(currentModeRatings[m]) : '–'}</b></button>`).join('');
    const weekStart = utcWeekStart(), thisWeek = ratings.filter(rating => inMode(rating) && hasRating(rating) && rating.time >= weekStart); // whatever the range
    const weekChange = thisWeek.length ? ratingAfter(thisWeek.at(-1)) - ratingBefore(thisWeek[0]) : 0;
    el('elo-foot').innerHTML = stat('peak', shown.length ? formatInt(maxOf(shown.map(ratingAfter))) : '–') +
      stat('this week', thisWeek.length ? signed(weekChange) : '–', thisWeek.length ? tone(weekChange) : '') +
      (mode === 'all' ? stat('duels', formatInt(view.ratings.length)) // the big number already is the overall rating
        : stat('overall rating', (last => last ? formatInt(last.ratingAfter) : '–')(ratings.findLast(rating => rating.ratingAfter != null)))); // across modes, as geoguessr shows it
  }

  // overview: the numbers
  function renderKpis() {
    const { rounds: shown, scores, duels: shownDuels } = view, average = mean(scores);
    const percent = (n, of) => of ? Math.round(100 * n / of) + '%' : '–';
    const wins = shownDuels.filter(duel => duel.win).length, duelRounds = shownDuels.flatMap(duel => duel.rounds);
    const tagged = shown.filter(round => round.guessCountry != null && round.country), recentChange = mean(scores.slice(-50)) - average;
    const known = firstKnown(duelRounds), fives = scores.filter(x => x >= 5000).length;
    // top row: the duel against your opponent. bottom row: your own guessing
    el('stats').innerHTML = [
      kpi('win rate', percent(wins, shownDuels.length), shownDuels.length ? `${wins}–${shownDuels.length - wins}` : ''),
      kpi('rounds won', percent(duelRounds.filter(r => r.myScore > r.theirScore).length, duelRounds.length), duelRounds.length ? `of ${duelRounds.length.toLocaleString()}` : ''),
      kpi('guessed first', percent(known.filter(r => r.first).length, known.length), known.length ? `of ${known.length.toLocaleString()} rounds` : ''),
      kpi('vs opponent', duelRounds.length ? signed(Math.round(mean(duelRounds.map(r => r.myScore - r.theirScore)))) : '–', duelRounds.length ? 'avg points per round' : ''),
      kpi('avg score', shown.length ? formatInt(average) : '–', scores.length > 75 ? `${arrow(recentChange)} last 50` : ''),
      kpi('4,500+', percent(scores.filter(x => x >= 4500).length, shown.length), shown.length ? `of ${shown.length.toLocaleString()} rounds` : ''),
      kpi('5ks', formatInt(fives), fives ? `1 in ${formatInt(shown.length / fives)} rounds` : ''),
      kpi('right country', percent(tagged.filter(round => round.guessCountry === round.country).length, tagged.length), tagged.length ? `of ${tagged.length.toLocaleString()} rounds` : ''),
    ].join('');
  }

  // activity: streak + the last 26 weeks, in utc days like geoguessr's own streak. every mode and every date counts,
  // so it doesn't depend on the filters: it's only redrawn when the day changes
  const scoresByDay = {};
  for (const round of rounds) (scoresByDay[Math.floor(round.time / 86400)] ??= []).push(round.score);
  const daysPlayed = Object.keys(scoresByDay).map(Number).sort((a, b) => a - b);
  let activityKey = null, pickedDay = keptDay(kept.pickedDay); // pickedDay: the utc day clicked in the calendar (null: today)
  const duelsByDay = {};
  for (const duel of duels) (duelsByDay[Math.floor(duel.time / 86400)] ??= []).push(duel);
  const WEEKS_SHOWN = 53;
  function renderActivity() {
    const today = Math.floor(Date.now() / 864e5), key = `${today} ${calendarColors} ${palette.mint}`; // redrawn for a new day, the toggle, or the theme
    if (key === activityKey) return;
    activityKey = key;
    const start = today - 7 * WEEKS_SHOWN + 7 - new Date(today * 864e5).getUTCDay(); // a sunday, a year of columns back
    const counts = daysPlayed.filter(day => day >= start).map(day => scoresByDay[day].length).sort((a, b) => a - b);
    const quantile = f => counts[Math.floor(f * (counts.length - 1))] || 1;
    const level = n => !n ? 0 : n <= quantile(.25) ? 1 : n <= quantile(.5) ? 2 : n <= quantile(.75) ? 3 : 4;
    let cells = '', lastMonth = -1;
    const months = []; // [column, label]
    for (let day = start; day <= today; day++) {
      const scores = scoresByDay[day] || [], date = new Date(day * 864e5), column = (day - start) / 7 | 0;
      // seasons are calendar months: a stepped line where a month starts, left of it (the week before) and above it (the day before)
      const newMonth = other => date.getUTCMonth() !== new Date(other * 864e5).getUTCMonth();
      const edges = (column && newMonth(day - 7) ? ' pt-ml' : '') + (date.getUTCDay() && newMonth(day - 1) ? ' pt-mt' : '');
      const dayDuels = duelsByDay[day] || [], wins = dayDuels.filter(duel => duel.win).length;
      // results: the day's win rate on the same pink → mint ramp as the map
      const shade = calendarColors === 'games' ? `pt-l${level(scores.length)}` : '', fill = !shade && dayDuels.length ? ` style="background:rgb(${rampAt(wins / dayDuels.length)})"` : '';
      const summary = scores.length ? `${dayDuels.length ? `${wins}–${dayDuels.length - wins} · ` : ''}${count(scores.length, 'round')} · avg ${formatInt(mean(scores))}` : 'no games';
      cells += `<i class="${shade}${edges}${day === today ? ' pt-today' : ''}"${fill}${scores.length || day === today ? ` data-day="${day}"` : ''} title="${WEEKDAY_DATE(date)} · ${summary}"></i>`;
      if (date.getUTCDay() === 0 && date.getUTCMonth() !== lastMonth) {
        if (months.length && column - months.at(-1)[0] < 3) months.pop(); // too close: the newer month keeps its label
        months.push([column, MONTH(date).toLowerCase()]);
        lastMonth = date.getUTCMonth();
      }
    }
    // streaks over every day ever played; today doesn't break it until it's over
    let run = 0, best = 0;
    daysPlayed.forEach((day, i) => { run = i && day === daysPlayed[i - 1] + 1 ? run + 1 : 1; best = Math.max(best, run); });
    const current = daysPlayed.length && daysPlayed.at(-1) >= today - 1 ? run : 0;
    el('cal').innerHTML = cells;
    el('cal-m').innerHTML = months.map(([column, label]) => `<span style="grid-column:${column + 1}">${label}</span>`).join('');
    el('streak').textContent = current;
    el('cal-key').hidden = calendarColors !== 'results';
    el('cal-sum').innerHTML = daysPlayed.length ? `best <b>${best}</b> · <b>${daysPlayed.filter(day => day >= today - 364).length}</b> days played this year` : 'play a ranked duel to start a streak.';
  }

  // one day from the calendar: the record, how the duels split across modes, and each mode's rating change
  function renderDay() {
    const today = Math.floor(Date.now() / 864e5), day = pickedDay ?? today; // today until another day is clicked
    root.querySelectorAll('#pt-cal .pt-on').forEach(cell => cell.classList.remove('pt-on'));
    root.querySelector(`#pt-cal [data-day="${day}"]`)?.classList.add('pt-on');
    const dayDuels = duelsByDay[day] || [], wins = dayDuels.filter(duel => duel.win).length, scores = scoresByDay[day] || [];
    const byMode = MODES.map(m => ({ m, list: dayDuels.filter(duel => duel.mode === m) }));
    const modeChange = list => { // the mode's rating from before its first rated duel that day to after its last
      const rated = list.map(duel => ratingOf[duel.gameId]).filter(r => r?.modeRatingAfter != null && r.modeRatingBefore != null);
      return rated.length ? { change: rated.at(-1).modeRatingAfter - rated[0].modeRatingBefore, after: rated.at(-1).modeRatingAfter } : null;
    };
    // the same rows every day (a mode not played shows a dash), so clicking through days never changes the card's height
    const row = (label, value) => `<div class="pt-dayrow"><span>${label}</span><b class="tabular">${value}</b></div>`;
    const dash = '<span class="pt-dim">–</span>', date = WEEKDAY_DATE(day * 864e5).toLowerCase();
    el('cal-day').innerHTML = `<div class="pt-dayhead"><b>${day === today ? 'today' : date}</b><span class="pt-meta">${day === today ? date : dayDuels.length ? count(dayDuels.length, 'duel') : 'no duels'}</span></div>` + [
      row('record', dayDuels.length ? `${wins}–${dayDuels.length - wins}<span class="pt-dim"> · ${Math.round(100 * wins / dayDuels.length)}%</span>` : dash),
      row('avg score', scores.length ? formatInt(mean(scores)) : dash),
      row('guessed first', dayDuels.length ? firstShare(dayDuels.flatMap(duel => duel.rounds)) : dash),
      `<div class="pt-modebar">${byMode.map(({ m, list }) => list.length ? `<span style="flex:${list.length};background:${palette.modes[m]}" title="${m}: ${count(list.length, 'duel')}"></span>` : '').join('')}</div>`,
      ...byMode.map(({ m, list }) => {
        const w = list.filter(duel => duel.win).length, r = modeChange(list);
        return row(`<i class="pt-pin" style="background:${palette.modes[m]}${list.length ? '' : ';opacity:.35'}"></i>${m}${list.length ? `<span class="pt-dim tabular">${w}–${list.length - w}</span>` : ''}`,
          !list.length ? dash : r ? `<span class="${tone(r.change)}">${signed(r.change)}</span><span class="pt-dim"> → ${formatInt(r.after)}</span>` : '<span class="pt-dim">no rating</span>');
      }),
    ].join('');
  }
  el('cal').addEventListener('click', event => {
    const cell = event.target.closest('[data-day]');
    if (!cell) return;
    const day = +cell.dataset.day, today = Math.floor(Date.now() / 864e5);
    if (day === (pickedDay ?? (duelUtcDay === today ? today : null))) { // the picked day again: unpick it, here and in duel history
      pickedDay = null; renderDay(); return setUtcDay(null);
    }
    pickedDay = day === today ? null : day;
    renderDay();
    setUtcDay(day); // duel history follows the picked day
  });

  // the season picker: with the range on 'season', ‹ › step through the months you have duels in
  const firstTime = Math.min(ratings[0]?.time ?? Infinity, rounds[0]?.time ?? Infinity); // both lists are in time order
  const SEASON_LABEL = utcFormat({ month: 'short', year: 'numeric' });
  const seasonName = back => SEASON_LABEL(new Date(monthStart(back) * 1e3));
  function renderSeasonStepper() {
    el('season').hidden = range !== 'season';
    el('season-name').textContent = seasonName(seasonBack);
    root.querySelector('[data-sstep="1"]').disabled = monthStart(seasonBack) <= firstTime; // nothing older
    root.querySelector('[data-sstep="-1"]').disabled = !seasonBack;
  }
  const setSeason = back => { range = 'season'; seasonBack = Math.max(0, back); duelPage = tablePage = 0; highlightRange(); renderAll(); savePrefs(); };
  // one row per season (utc calendar month) in this mode, newest first: click one to look at it
  function renderSeasons() {
    const now = new Date(), nowKey = now.getUTCFullYear() * 12 + now.getUTCMonth(), seasons = new Map();
    const bucket = time => { const d = new Date(time * 1e3), key = d.getUTCFullYear() * 12 + d.getUTCMonth(); return seasons.get(key) || (seasons.set(key, { back: nowKey - key, duels: [], scores: [] }), seasons.get(key)); };
    for (const rating of ratings) if (inMode(rating)) bucket(rating.time).duels.push(rating);
    for (const round of rounds) if (inMode(round)) bucket(round.time).scores.push(round.score);
    el('seasons-meta').textContent = `${mode === 'all' ? 'all modes' : mode} · calendar months, utc · click one to look at it`;
    el('seasons').innerHTML = [...seasons.values()].sort((a, b) => a.back - b.back).map(({ back, duels: list, scores }) => {
      const won = list.filter(rating => rating.win).length, rated = list.filter(hasRating), end = rated.length ? ratingAfter(rated.at(-1)) : null;
      const change = rated.length ? end - ratingBefore(rated[0]) : null;
      return `<tr data-season="${back}" tabindex="0" role="button" class="${range === 'season' && seasonBack === back ? 'pt-on' : ''}" title="look at ${seasonName(back)}">
        <td>${seasonName(back)}${back ? '' : ' <small class="pt-dim">now</small>'}</td><td class="pt-num">${formatInt(list.length)}</td>
        <td class="pt-num">${list.length ? `${won}–${list.length - won} <span class="pt-dim">${Math.round(100 * won / list.length)}%</span>` : '–'}</td>
        <td class="pt-num">${rated.length ? `${formatInt(ratingBefore(rated[0]))} → ${formatInt(end)} <span class="${tone(change)}">${signed(change)}</span>` : '<span class="pt-dim">–</span>'}</td>
        <td class="pt-num">${rated.length ? formatInt(maxOf(rated.map(ratingAfter))) : '<span class="pt-dim">–</span>'}</td>
        <td class="pt-num">${scores.length ? formatInt(mean(scores)) : '<span class="pt-dim">–</span>'}</td></tr>`;
    }).join('') || '<tr><td colspan="6" class="pt-dim">no duels yet.</td></tr>';
  }

  // map: every round as a dot colored by how far off you were (a focused duel only changes the map, not the stats).
  // 5ks are gold; a picked duel's dots are bigger and carry their round number
  function renderMap() {
    // a picked duel stays among the rest: its rounds first (big, numbered), everything else in view dimmed behind it, still clickable
    mapRounds = selectedGame ? [...(roundsOf[selectedGame] || []), ...view.rounds.filter(round => round.gameId !== selectedGame)] : view.rounds;
    el('map-empty').hidden = !!mapRounds.length;
    mapPoints = mapRounds.map((round, i) => point([round.lng, round.lat],
      { c: dotColor(round), g: round.score >= 5000 ? 1 : 0, ...(selectedGame ? round.gameId === selectedGame ? { n: round.number ?? i + 1 } : { d: 1 } : {}) }, i));
    put('pts', mapPoints); // the map can arrive after the charts; the sources simply fill in once it's there
    drawSelection();
    renderGameChip();
  }
  function renderGameChip() {
    el('gchip').hidden = !selectedGame;
    if (selectedGame) el('gchip').innerHTML = `${(duel => duel ? when(duel.time) : 'duel')(duelOf[selectedGame])}<span aria-hidden="true">✕</span>`;
  }

  // countries: one pass over the rounds per country
  function countryStats(shown) {
    const byCountry = {};
    for (const round of shown) (byCountry[round.country || ''] ??= []).push(round);
    return Object.entries(byCountry).map(([code, list]) => {
      let scoreSum = 0, good = 0, lost = 0, lostWrong = 0, lostRight = 0, tagged = 0, right = 0, roundsWon = 0;
      const rightKm = [], vs = [];
      for (const round of list) {
        const roundLost = 5000 - round.score;
        scoreSum += round.score; lost += roundLost;
        if (round.score >= 4500) good++;
        // points lost, split by whether your guess landed in the country (untagged rounds count only in the total)
        if (round.guessCountry !== undefined && round.guessCountry !== code) lostWrong += roundLost;
        if (round.guessCountry === code) { lostRight += roundLost; if (round.guessCountry != null) rightKm.push(round.km); }
        if (round.guessCountry != null) { tagged++; if (round.guessCountry === code) right++; }
        if (round.vs != null) { vs.push(round.vs); if (round.vs > 0) roundsWon++; } // won = outscored your opponent (a tie isn't a win)
      }
      return { code, n: list.length, avg: scoreSum / list.length, good: good / list.length, lost, lostWrong, lostRight,
        hit: tagged ? right / tagged : null,
        region: rightKm.length >= 3 ? median(rightKm) : null, // region guessing: median km off in the rounds you got the country right
        vs: vs.length ? mean(vs) : null, roundWin: vs.length ? roundsWon / vs.length : null };
    });
  }
  // best/worst by one plain stat at a time, picked with the switch; a country needs a few rounds to be ranked
  const METRICS = {
    hit: { get: x => x.hit, format: v => Math.round(100 * v) + '%', bar: v => v, higherIsBetter: true, sub: 'how often you guess the right country' },
    region: { get: x => x.region, format: v => formatInt(v) + ' km', bar: (v, max) => 1 - v / (max * 1.1), higherIsBetter: false, sub: 'how far off you usually are when you get the country' },
    s: { get: x => x.avg, format: formatInt, bar: v => v / 5000, higherIsBetter: true, sub: 'your average score' },
    good: { get: x => x.good, format: v => Math.round(100 * v) + '%', bar: v => v, higherIsBetter: true, sub: 'how often you score 4,500+' },
    won: { get: x => x.roundWin, format: v => Math.round(100 * v) + '%', bar: v => v, higherIsBetter: true, sub: 'how often you beat your opponent\'s score' },
    vs: { get: x => x.vs, format: v => signed(Math.round(v)), bar: v => (v + 2000) / 4000, higherIsBetter: true, sub: 'how many points you win or lose rounds by, on average' },
  };
  function renderBestWorst() {
    const metric = METRICS[countryMetric], countries = view.countries;
    // a country needs enough rounds to be ranked: at least 5, more as your history grows (√rounds / 2: 9 at 350 rounds, 20 at 1,600)
    const minRounds = Math.min(maxOf(countries.map(x => x.n), 1), Math.max(5, Math.round(Math.sqrt(view.rounds.length) / 2)));
    const ranked = countries.filter(x => x.n >= minRounds && x.code && metric.get(x) != null)
      .sort((a, b) => (metric.higherIsBetter ? 1 : -1) * (metric.get(b) - metric.get(a)) || b.n - a.n);
    const max = maxOf(ranked.map(metric.get), 1);
    // each bar is colored by its own value on the bad → good ramp (linear, like the bar's length), not by which list it's in
    const row = (x, i, fill = metric.bar(metric.get(x), max), color = `rgb(${rampAt(fill)})`) => `<div class="pt-crow"><span class="pt-rank">${i + 1}</span>${flag(x.code)}
      <span class="pt-cname"><span class="pt-clip" title="${countryName(x.code)}">${countryName(x.code)}</span><small>${count(x.n, 'round')}</small></span>
      <span class="pt-meter"><span style="width:${100 * Math.min(1, fill)}%;background:${color}"></span></span><b class="tabular">${metric.format(metric.get(x))}</b></div>`;
    const bestCount = Math.min(5, Math.ceil(ranked.length / 2)); // split so a country never shows up in both lists
    const none = emptyBox(view.rounds.length ? 'play a few rounds in a country and it shows up here.' : 'no rounds in these filters.');
    el('best').innerHTML = ranked.slice(0, bestCount).map((x, i) => row(x, i)).join('') || none;
    // worst: only countries that are actually worse than the best list's weakest (one duel can make everything 100%)
    const bar = ranked[bestCount - 1] && metric.get(ranked[bestCount - 1]), worse = x => metric.higherIsBetter ? metric.get(x) < bar : metric.get(x) > bar;
    const worst = ranked.slice(bestCount).filter(worse).reverse().slice(0, 5);
    el('worst').innerHTML = worst.map((x, i) => row(x, i)).join('') || (ranked.length ? emptyBox('nothing stands out yet. play a few more rounds.') : none);
    el('minn').textContent = ranked.length ? `${metric.sub} · needs ${minRounds}+ rounds` : metric.sub;
  }

  // the "every country" table: sortable, paged
  let tableRows = [], tablePage = kept.tablePage | 0, duelRows = [], duelPage = kept.duelPage | 0, maxLost = 1;
  const TABLE_PAGE_SIZE = 10, DUEL_PAGE_SIZE = 6;
  const SORT_KEYS = { name: x => countryName(x.code), n: x => -x.n, s: x => -x.avg, good: x => -x.good, hit: x => -(x.hit ?? -1), region: x => x.region ?? 1e9, lost: x => -x.lost, won: x => -(x.roundWin ?? -1) };
  function renderCountryTable() {
    const key = SORT_KEYS[sortBy];
    tableRows = view.countries.slice().sort((a, b) => { const p = key(a), q = key(b); return sortDir * (typeof p === 'string' ? p.localeCompare(q) : p - q); });
    maxLost = maxOf(tableRows.map(x => x.lost), 1); // the longest bar
    renderTablePage();
    root.querySelectorAll('th[data-s]').forEach(th => { th.classList.toggle('pt-on', th.dataset.s === sortBy); th.classList.toggle('pt-asc', th.dataset.s === sortBy && sortDir < 0); });
  }
  // pages: a fixed number of rows (padded), so the cards keep their height while you flip through
  function pager(id, count, perPage, page, goTo) {
    const pages = Math.max(1, Math.ceil(count / perPage)), box = el(id), focused = box.contains(document.activeElement) && document.activeElement.dataset.p;
    box.hidden = pages < 2;
    page = Math.max(0, Math.min(page, pages - 1)); // filters can shrink the list under you
    box.innerHTML = `<button data-p="-1" aria-label="previous page"${page ? '' : ' disabled'}>‹</button><span class="pt-meta tabular">${page + 1} / ${pages}</span>` +
      `<button data-p="1" aria-label="next page"${page < pages - 1 ? '' : ' disabled'}>›</button>`;
    if (focused) (box.querySelector(`[data-p="${focused}"]:not(:disabled)`) || box.querySelector('button:not(:disabled)'))?.focus(); // flipping by keyboard keeps working
    box.onclick = event => { const button = event.target.closest('[data-p]'); if (button && !button.disabled) goTo(page + +button.dataset.p); };
    return page;
  }
  function renderTablePage() {
    tablePage = pager('cc-pages', tableRows.length, TABLE_PAGE_SIZE, tablePage, page => { tablePage = page; renderTablePage(); });
    const pageRows = tableRows.slice(tablePage * TABLE_PAGE_SIZE, (tablePage + 1) * TABLE_PAGE_SIZE);
    el('cc').innerHTML = pageRows.map(x => `<tr><td><span class="pt-cell">${flag(x.code)}<span class="pt-clip" title="${countryName(x.code)}">${countryName(x.code)}</span></span></td><td class="pt-num">${x.n}</td><td class="pt-losttd" title="wrong country ${formatInt(x.lostWrong)} · wrong region ${formatInt(x.lostRight)}"><span class="pt-lost"><span class="pt-split" style="width:${100 * x.lost / maxLost}%">${x.lostWrong ? `<span class="pt-sw-wrong" style="flex:${x.lostWrong}"></span>` : ''}${x.lostRight ? `<span class="pt-sw-right" style="flex:${x.lostRight}"></span>` : ''}</span></span><span class="pt-w tabular">${formatInt(x.lost)}</span></td>
      <td class="pt-num"><span class="pt-bar" style="--v:${x.avg / 50}%"></span><span class="pt-w">${formatInt(x.avg)}</span></td><td class="pt-num">${Math.round(100 * x.good)}%</td>
      <td class="pt-num">${x.roundWin == null ? '<span class="pt-dim">–</span>' : Math.round(100 * x.roundWin) + '%'}</td>
      <td class="pt-num">${x.hit == null ? '–' : Math.round(100 * x.hit) + '%'}</td><td class="pt-num">${x.region == null ? '<span class="pt-dim">–</span>' : formatInt(x.region) + ' km'}</td></tr>`).join('') +
      (tableRows.length ? '' : `<tr class="pt-emptyrow"><td colspan="8">${emptyBox('no rounds in these filters.')}</td></tr>`) +
      (tableRows.length > TABLE_PAGE_SIZE ? '<tr class="pt-pad"><td colspan="8">&nbsp;</td></tr>'.repeat(TABLE_PAGE_SIZE - pageRows.length) : '');
  }

  // progress: one chart, rating or score
  function renderProgress() {
    // all modes: one rating chart with every mode's line plus overall, so 'mode rating' and 'overall rating' become one button
    const allView = mode === 'all', progressView = allView && progressViewPicked === 'overall' ? 'rating' : progressViewPicked;
    root.querySelector('[data-prog="overall"]').hidden = allView;
    root.querySelector('[data-prog="rating"]').textContent = allView ? 'rating' : 'mode rating';
    root.querySelectorAll('[data-prog]').forEach(button => button.classList.toggle('pt-on', button.dataset.prog === progressView));
    const { since, until, rounds: shownRounds, scores } = view, shown = view.ratings.filter(hasRating); // rating lines: rated duels only
    const allModes = ratings.filter(rating => rating.time >= since && rating.time < until && rating.ratingAfter != null && rating.ratingBefore != null); // overall rating: every mode
    const pointCount = { score: shownRounds.length, overall: allModes.length, winrate: view.ratings.length }[progressView] ?? shown.length;
    const empty = pointCount < 2;
    el('prog-empty').hidden = !empty; el('prog').style.visibility = empty ? 'hidden' : '';
    el('prog-empty').firstChild.textContent = pointCount === 1 ? 'one more and there\'s a line to draw.' : progressView === 'score' ? 'no rounds in these filters.' : 'no ranked duels in these filters.';
    const key = view.key + '|' + progressView;
    if (allView && progressView === 'rating') {
      // one point per rated duel (grouped into ≤ 400 buckets). a mode's line has points only at its own duels, and breaks where
      // MODE_GAP or more duels of other modes came in between (no flat line across stretches where it wasn't played)
      const MODE_GAP = 5;
      const step = Math.max(1, Math.ceil(allModes.length / 400)), points = [];
      for (let start = 0; start < allModes.length; start += step) {
        const point = { rating: allModes[Math.min(allModes.length, start + step) - 1], at: {} };
        for (let i = start; i < Math.min(allModes.length, start + step); i++) {
          const rating = allModes[i];
          if (rating.modeRatingAfter != null) { point[rating.mode] = rating.modeRatingAfter; point.at[rating.mode] = i; } // the bucket's last duel of that mode
        }
        points.push(point);
      }
      const modeLine = m => {
        const own = points.map((p, j) => p[m] != null ? j : -1).filter(j => j >= 0), values = points.map(p => p[m] ?? null);
        const broken = (a, b) => points[b].at[m] - points[a].at[m] > MODE_GAP; // between two of its points (as bucket indexes)
        own.forEach((j, k) => { // a short gap: a straight line across it. a long one stays empty
          const next = own[k + 1];
          if (next != null && !broken(j, next)) for (let x = j + 1; x < next; x++) values[x] = values[j] + (values[next] - values[j]) * (x - j) / (next - j);
        });
        const lone = new Set(own.filter((j, k) => (k === 0 || broken(own[k - 1], j)) && (k === own.length - 1 || broken(j, own[k + 1]))));
        return { ...line(m, values, palette.modes[m]), borderWidth: 1.5, tension: 0, spanGaps: false, pointRadius: ctx => lone.has(ctx.dataIndex) ? 2.5 : 0 };
      };
      const legend = { display: true, position: 'top', align: 'end', labels: { usePointStyle: true, pointStyle: 'circle', boxWidth: 6, boxHeight: 6, color: token('muted'), font: { size: 11 } } };
      const tooltip = { ...CHART_OPTIONS.plugins.tooltip, filter: item => item.dataset.label === 'overall' || points[item.dataIndex][item.dataset.label] != null, // a mode only at its own duels
        callbacks: { label: item => ` ${item.dataset.label} ${formatInt(item.parsed.y)}` } };
      chart('prog', key, { type: 'line', options: { ...CHART_OPTIONS, plugins: { ...CHART_OPTIONS.plugins, legend, tooltip }, scales: axes('duels, oldest → newest', 'rating') },
        data: { labels: points.map(p => shortDate(p.rating.time)), datasets: [
          ...MODES.map(modeLine),
          { ...line('overall', points.map(p => p.rating.ratingAfter), palette.lav), borderWidth: 2.5 }] } });
    } else if (progressView === 'winrate') { // rolling win rate over your last 20 duels in this mode
      const windowSize = 20, points = thin(view.ratings.map((rating, i) => ({ rating, i })), 400); // every duel, rated or not
      const rates = rollingMean(view.ratings.map(rating => rating.win ? 100 : 0), windowSize);
      const tooltip = { ...CHART_OPTIONS.plugins.tooltip, callbacks: { label: item => ` ${Math.round(item.parsed.y)}% of the last ${Math.min(points[item.dataIndex].i + 1, windowSize)} duels` } };
      chart('prog', key, { type: 'line', options: { ...CHART_OPTIONS, plugins: { ...CHART_OPTIONS.plugins, tooltip },
        scales: axes('duels, oldest → newest', `win rate, last ${windowSize} duels`, { min: 0, max: 100, ticks: { ...CHART_OPTIONS.scales.y.ticks, callback: v => v + '%' } }) },
        data: { labels: points.map(p => shortDate(p.rating.time)), datasets: [line('win rate', points.map(p => rates[p.i]), palette.mint, palette.mint + '1c')] } });
    } else if (progressView !== 'score') {
      // one evenly spaced point per logged duel (its rating after). every duel also stores the rating before it: when that
      // doesn't match the previous logged duel's "after", the rating moved in between (decay, a new season or rating reset,
      // or a duel pinsight didn't log),
      // so the step into that duel is drawn dotted. the difference is never counted as a duel's result
      const overall = progressView === 'overall', source = overall ? allModes : shown;
      const after = overall ? rating => rating.ratingAfter : ratingAfter, before = overall ? rating => rating.ratingBefore : ratingBefore;
      const points = thin(source.map((rating, i) => ({ rating, y: after(rating), gap: i ? before(rating) - after(source[i - 1]) : 0 })), 400);
      const color = palette.modes[overall ? 'all' : mode];
      const tooltip = { ...CHART_OPTIONS.plugins.tooltip, filter: item => item.datasetIndex === 1, // the fill layer has no tooltip
        callbacks: { footer: ([item]) => { const p = item && points[item.dataIndex]; return p?.gap ? `${signed(p.gap)} since the last duel pinsight saw\n(decay, a new season, or a missed duel)` : ''; } } };
      const values = points.map(p => p.y), label = overall || mode === 'all' ? 'overall rating' : `${mode} rating`;
      chart('prog', key, { type: 'line', options: { ...CHART_OPTIONS, plugins: { ...CHART_OPTIONS.plugins, tooltip }, scales: axes('duels, oldest → newest', 'rating') },
        data: { labels: points.map(p => shortDate(p.rating.time)),
          // a dashed segment splits chart.js's fill into strips, so the fill is its own borderless layer under the line
          datasets: [{ ...line(label, values, 'transparent', color + '1c'), borderWidth: 0, pointHoverRadius: 0 },
            { ...line(label, values, color), segment: { borderDash: s => points[s.p1DataIndex]?.gap ? [3, 4] : undefined } }] } });
    } else {
      const windowSize = Math.min(50, Math.max(5, shownRounds.length >> 2));
      chart('prog', key, { type: 'line', options: { ...CHART_OPTIONS, scales: axes('rounds, oldest → newest', `avg score (last ${windowSize} rounds)`, { min: 0, max: 5000 }) },
        data: { labels: thin(shownRounds).map(round => shortDate(round.time)), datasets: [line(`avg score · rolling ${windowSize} rounds`, thin(rollingMean(scores, windowSize)), palette.blue, palette.blue + '22')] } });
    }
  }

  // practice map, with the filters at the top (so one mode per map): your n worst rounds, or every round you bookmarked
  function renderPractice() {
    const bookmarked = practiceSource === 'bookmarked';
    const pool = bookmarked ? view.rounds.filter(round => bookmarks.has(roundKey(round))) : view.rounds;
    const shown = Math.min(practiceCount, pool.length); // never "50 of 27", but your 50 comes back with a bigger pool
    worst = bookmarked ? pool : pool.slice().sort((a, b) => a.score - b.score).slice(0, shown);
    el('n').closest('.pt-field').hidden = bookmarked;
    el('n').disabled = !pool.length;
    el('n').max = Math.max(1, pool.length);
    el('n').value = pool.length ? shown : practiceCount;
    el('n-max').textContent = pool.length.toLocaleString();
    el('export').disabled = !worst.length;
    el('practice-note').textContent = bookmarked
      ? (pool.length ? `${count(pool.length, 'bookmarked round')}${mode === 'all' ? '' : ` in ${mode}`}, as a map for the geoguessr map maker.` : `no bookmarked ${modeWord()}rounds yet. click a dot on the map and hit ☆ bookmark.`)
      : `your worst ${modeWord()}rounds, as a map for the geoguessr map maker.${mode === 'all' ? ' pick a mode first to keep them apart.' : ''}`;
  }

  // duel history: hp by round. every duel fills the full width, one equal step per round (the duration is in the text);
  // hp drops where each round ends, and a faint tick marks every round boundary
  const opponentGap = duel => { const { mine, theirs } = ratingsOf(duel); return mine != null && theirs != null ? theirs - mine : null; }; // theirs minus yours
  const DUEL_FILTERS = {
    all: () => true, win: duel => duel.win, loss: duel => !duel.win,
    any: () => true, higher: duel => opponentGap(duel) > 0, lower: duel => opponentGap(duel) < 0,
  };
  // one day (in your own time zone, like the dates on the rows): every duel in this mode that day, whatever the range at the top
  const pad2 = n => String(n).padStart(2, '0');
  const localDay = seconds => { const d = new Date(seconds * 1e3); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
  function renderDuelList() {
    const onDay = duelUtcDay != null ? duel => Math.floor(duel.time / 86400) === duelUtcDay : duelDay ? duel => localDay(duel.time) === duelDay : null;
    const pool = onDay ? duels.filter(duel => inMode(duel) && onDay(duel)) : view.duels;
    duelRows = pool.filter(duel => DUEL_FILTERS[duelResult](duel) && DUEL_FILTERS[duelOpponent](duel)).reverse();
    renderDuelPage();
  }
  function renderDuelPage() {
    duelPage = pager('duel-pages', duelRows.length, DUEL_PAGE_SIZE, duelPage, page => { duelPage = page; renderDuelPage(); });
    const focused = document.activeElement?.closest?.('#pt-duels [data-game]')?.dataset.game; // a keyboard user keeps their place
    const pageRows = duelRows.slice(duelPage * DUEL_PAGE_SIZE, (duelPage + 1) * DUEL_PAGE_SIZE);
    const length = duel => duel.seconds ?? (list => list.length ? maxOf(list.map(round => round.time)) - duel.time : null)(roundsOf[duel.gameId] || []); // older duels: estimated from your last guess
    const WIDTH = 160, y = (duel, hp) => (30 - Math.max(0, hp) / duel.startHp * 28).toFixed(1);
    const hpLine = (duel, side, xs) => duel.rounds.reduce((points, r, i) => points + ` ${xs[i]},${y(duel, i ? duel.rounds[i - 1][side] : duel.startHp)} ${xs[i]},${y(duel, r[side])}`, `0,${y(duel, duel.startHp)}`);
    el('duels').innerHTML = pageRows.map(duel => {
      const change = ratingChange(ratingOf[duel.gameId]), seconds = length(duel);
      const xs = duel.rounds.map((_, i) => ((i + 1) / duel.rounds.length * WIDTH).toFixed(1));
      return `<div class="pt-drow${selectedGame === duel.gameId ? ' pt-on' : ''}" data-game="${escapeHtml(duel.gameId)}" tabindex="0" role="button" title="show this duel on the map">
        <span class="pt-cname" title="${escapeHtml(duel.map)}">${when(duel.time)}<small>${count(duel.rounds.length, 'round')}${seconds ? ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : ''}</small></span>
        <svg viewBox="0 0 160 32" class="pt-hp" aria-hidden="true">${xs.slice(0, -1).map(x => `<line x1="${x}" y1="0" x2="${x}" y2="31" class="pt-hptick"/>`).join('')}
          <line x1="0" y1="30.5" x2="${xs.at(-1)}" y2="30.5" class="pt-hp0"/><polyline points="${hpLine(duel, 'theirHp', xs)}" stroke="${palette.pink}"/><polyline points="${hpLine(duel, 'myHp', xs)}" stroke="${palette.mint}"/></svg>
        <span class="pt-opp">${ratingsVs(duel)}</span>
        <b class="tabular ${tone(change)}">${signed(change)}</b></div>`;
    }).join('') ||
      emptyBox(duelDay || duelUtcDay != null ? `no ${modeWord()}duels on ${el('dd').textContent}${duelResult !== 'all' || duelOpponent !== 'any' ? ' match these filters' : ''}.` : view.duels.length ? 'no duels match these filters.' : ratings.length ? `no ranked ${modeWord()}duels${rangeText()}.` : 'no duels yet. hit import duels (top right) to grab your recent ones.');
    // the card keeps a full page's height whatever the filters in it (wins, losses, a day, the last page) pick out,
    // so the cards below never jump. only the filters at the top change it
    el('duels').style.setProperty('--rows', Math.min(DUEL_PAGE_SIZE, Math.max(1, view.duels.length, duelRows.length)));
    if (focused) [...el('duels').querySelectorAll('[data-game]')].find(row => row.dataset.game === focused)?.focus({ preventScroll: true });
  }

  // more: guess time and rating gap, for the filters at the top
  const xrow = (label, sub, fill, value) => `<div class="pt-crow pt-xrow"><span class="pt-cname"><span class="pt-clip">${label}</span><small>${sub}</small></span>
    <span class="pt-meter"><span style="width:${fill == null ? 0 : 100 * Math.min(1, Math.max(0, fill))}%;background:rgb(${rampAt(fill ?? 0)})"></span></span><b class="tabular${fill == null ? ' pt-dim' : ''}">${value}</b></div>`;
  const TIME_BUCKETS = [[0, 10, 'under 10 s'], [10, 20, '10–20 s'], [20, 40, '20–40 s'], [40, Infinity, '40 s or more']];
  const GAP_BUCKETS = [[-Infinity, -150, '150+ lower'], [-150, -50, '50–150 lower'], [-50, 50, 'within 50'], [50, 150, '50–150 higher'], [150, Infinity, '150+ higher']];
  function renderMore() {
    const timed = view.rounds.filter(round => isFinite(round.seconds) && round.seconds >= 0);
    el('gt-meta').textContent = timed.length ? `median ${formatInt(median(timed.map(round => round.seconds)))} s · includes the ~4 s countdown` : 'includes the ~4 s countdown';
    // every bucket always gets its row (empty ones say so), so these cards keep their size whatever the filters
    el('gt').innerHTML = TIME_BUCKETS.map(([low, high, label]) => {
      const list = timed.filter(round => round.seconds >= low && round.seconds < high), avg = list.length ? mean(list.map(round => round.score)) : null;
      return xrow(label, list.length ? `${count(list.length, 'round')} · ${Math.round(100 * list.filter(round => round.score >= 4500).length / list.length)}% 4,500+` : 'no rounds',
        avg == null ? null : avg / 5000, avg == null ? '–' : formatInt(avg));
    }).join('');
    const gapped = view.duels.map(duel => ({ duel, gap: opponentGap(duel) })).filter(x => x.gap != null);
    el('gap').innerHTML = GAP_BUCKETS.map(([low, high, label]) => {
      const list = gapped.filter(x => x.gap >= low && x.gap < high), rate = list.length ? list.filter(x => x.duel.win).length / list.length : null;
      const changes = list.map(x => ratingChange(ratingOf[x.duel.gameId])).filter(change => change != null);
      return xrow(label, list.length ? `${count(list.length, 'duel')}${changes.length ? ` · avg ${signed(Math.round(mean(changes)))} rating` : ''}` : 'no duels',
        rate, rate == null ? '–' : Math.round(100 * rate) + '%');
    }).join('');
  }

  // guessing first: the first guess starts the countdown. how often you're first, and how rounds go either way
  const firstKnown = duelRounds => duelRounds.filter(r => r.first === 0 || r.first === 1);
  const firstShare = duelRounds => (known => known.length ? Math.round(100 * known.filter(r => r.first).length / known.length) + '%' : '–')(firstKnown(duelRounds));
  function renderFirst() { // you first vs them first, side by side
    const known = firstKnown(view.duels.flatMap(duel => duel.rounds)); // empty: the same table, all dashes
    const sides = [1, 0].map(who => known.filter(r => r.first === who));
    const cells = (format, bold = false) => sides.map(list => `<td class="pt-num${bold ? ' pt-best' : ''}">${list.length ? format(list) : '<span class="pt-dim">–</span>'}</td>`).join('');
    const rows = [
      ['rounds won', list => Math.round(100 * list.filter(r => r.myScore > r.theirScore).length / list.length) + '%', true],
      ['your avg', list => formatInt(mean(list.map(r => r.myScore)))],
      ['their avg', list => formatInt(mean(list.map(r => r.theirScore)))],
      ['vs opponent', list => signed(Math.round(mean(list.map(r => r.myScore - r.theirScore))))],
      ['rounds', list => formatInt(list.length)],
    ];
    el('first').innerHTML = `<table class="pt-ftable"><thead><tr><th></th><th class="pt-num">${playerDot('me')}you first</th><th class="pt-num">${playerDot('them')}they first</th></tr></thead>
      <tbody>${rows.map(([label, format, bold]) => `<tr><td class="pt-dim">${label}</td>${cells(format, bold)}</tr>`).join('')}</tbody></table>`;
  }

  // ---------- selection: a round (click a dot) or a whole duel (click a duel) ----------
  // one color per player everywhere a duel is drawn: you mint, them pink (the hp lines in duel history, the guess pins
  // and lines on the map, the dots in the round panel)
  const playerDot = who => `<i class="pt-pin pt-pin-${who}"></i>`;
  const firstBadge = who => `<i class="pt-fbadge pt-fb-${who}" title="guessed first">F</i>`; // next to the score of whoever guessed first
  const closeButton = '<button class="pt-pclose" data-unpick aria-label="close" title="close (esc)">✕</button>';
  const gameLink = (gameId, label = 'geoguessr ↗') => `<a class="pt-btn pt-sm pt-sec" target="_blank" rel="noopener" href="https://www.geoguessr.com/duels/${encodeURIComponent(gameId)}/summary" title="this duel on geoguessr">${label}</a>`;
  const showPanel = (kind, html) => {
    el('detail').classList.remove('pt-idle');
    el('pinfo').className = `pt-pinfo pt-${kind}`;
    el('pinfo').innerHTML = html + closeButton;
    el('detail').scrollTop = 0; // a new pick starts at its top, not wherever the last one was scrolled
  };
  const bookmarkButton = round => bookmarks.has(roundKey(round))
    ? '<button class="pt-btn pt-sm pt-sec pt-marked" type="button" data-bookmark title="remove bookmark">★ bookmarked</button>'
    : '<button class="pt-btn pt-sm pt-sec" type="button" data-bookmark title="save it for a practice map">☆ bookmark</button>';
  function toggleBookmark(round) {
    const key = roundKey(round), on = !bookmarks.has(key);
    on ? bookmarks.add(key) : bookmarks.delete(key);
    send({ pt: 'bookmark', key, on });
    el('pinfo').querySelector('[data-bookmark]').outerHTML = bookmarkButton(round);
    renderPractice();
  }
  const kmBetween = (lat1, lng1, lat2, lng2) => { // haversine
    const rad = Math.PI / 180, a = Math.sin((lat2 - lat1) * rad / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(a));
  };
  const clip = (html, title) => `<span class="pt-clip" title="${title}">${html}</span>`;
  const multiplierOf = duelRound => +(duelRound.multiplier || 1).toFixed(1);
  // what a round did to the duel, from your side: 'dealt 750' / 'took 300' / 'tie'
  const damageCell = duelRound => { // '+479', '−1,064 ×2'
    const gap = duelRound.myScore - duelRound.theirScore, multiplier = multiplierOf(duelRound);
    return `<span class="${tone(gap)}">${gap ? (gap > 0 ? '+' : '−') + formatInt(Math.abs(gap) * multiplier) : '0'}</span>${multiplier > 1 ? `<span class="pt-dim pt-mult"> ×${multiplier}</span>` : ''}`;
  };
  const damageText = duelRound => {
    const gap = duelRound.myScore - duelRound.theirScore, damage = formatInt(Math.abs(gap) * multiplierOf(duelRound));
    return gap > 0 ? `<span class="pt-pos">dealt ${damage}</span>` : gap < 0 ? `<span class="pt-neg">took ${damage}</span>` : '<span class="pt-dim">tie</span>';
  };
  // a round: where and when, then one card per player (score, how far off, hp), then what it did to the duel
  function showRound(round) {
    selectedRound = round;
    const duel = duelOf[round.gameId], duelRound = duelRoundOf(round), index = (round.number || 1) - 1;
    const streetView = `https://www.google.com/maps/@?api=1&map_action=pano&pano=${encodeURIComponent(round.pano || '')}&viewpoint=${round.lat},${round.lng}&heading=${round.heading || 0}`;
    const hp = key => {
      if (!duelRound || duelRound[key] == null) return '';
      const before = index ? duel.rounds[index - 1][key] : duel.startHp, after = Math.max(0, duelRound[key]);
      return `hp ${formatInt(before)} → <b class="${after < before ? 'pt-neg' : ''}">${formatInt(after)}</b>`;
    };
    const side = (who, score, km, first, won) => `<div class="pt-side${won ? ' pt-won' : ''}">
      <div class="pt-sidehead">${playerDot(who)}${who === 'me' ? 'you' : 'them'}<span class="pt-chips">${first ? '<span class="pt-minichip" title="guessed first, which starts the countdown">first</span>' : ''}${won ? '<span class="pt-minichip pt-wonchip">won</span>' : ''}</span></div>
      <div class="pt-md tabular">${score}</div>${[km, hp(who === 'me' ? 'myHp' : 'theirHp')].filter(Boolean).map(line => `<div class="pt-meta tabular pt-sideline">${line}</div>`).join('')}</div>`;
    const gap = duelRound ? duelRound.myScore - duelRound.theirScore : 0;
    let body = side('me', `${round.score >= 5000 ? STAR : ''}${formatInt(round.score)}`, `${formatInt(round.km)} km off · ${round.seconds}s`, duelRound?.first === 1, gap > 0);
    if (duelRound) {
      const theirKm = duelRound.theirLat != null ? `${formatInt(kmBetween(round.lat, round.lng, duelRound.theirLat, duelRound.theirLng))} km off` : 'no guess';
      body += side('them', formatInt(duelRound.theirScore), theirKm, duelRound.first === 0, gap < 0)
        + `<p class="pt-meta pt-dmgline">${damageText(duelRound)}${gap && multiplierOf(duelRound) > 1 ? ` · ${formatInt(Math.abs(gap))} points × ${multiplierOf(duelRound)}` : ''}</p>`;
    }
    showPanel('round', `<div class="pt-phead"><div class="pt-ptitle">${flag(round.country)}${clip(countryName(round.country), countryName(round.country))}</div>
        <span class="pt-label">${round.number ? `round ${round.number} · ` : ''}${when(round.time)} · ${escapeHtml(round.mode)}</span></div>
      <div class="pt-row pt-pactions">${selectedGame ? '<button type="button" class="pt-btn pt-sm pt-sec" data-unpick title="back to all rounds of this duel (esc)">‹ all rounds</button>' : ''}${bookmarkButton(round)}${gameLink(round.gameId)}<a class="pt-btn pt-sm pt-sec" target="_blank" rel="noopener" href="${streetView}" title="the location in google street view">street view ↗</a></div>
      <div class="pt-vs${duelRound ? '' : ' pt-solo'}">${body}</div>`);
    drawSelection();
  }
  // a whole duel: its numbers, then every round as a row (click one to pick it), like geoguessr's own summary
  function showGame() {
    const duel = duelOf[selectedGame], change = ratingChange(ratingOf[selectedGame]), scores = (roundsOf[selectedGame] || []).map(round => round.score);
    if (!duel) return;
    const roundAt = Object.fromEntries((roundsOf[selectedGame] || []).map(round => [round.number, round]));
    const rows = duel.rounds.map((d, i) => {
      const round = roundAt[i + 1], better = d.myScore > d.theirScore ? 'me' : d.myScore < d.theirScore ? 'them' : '';
      return `<tr${round ? ` data-round="${i + 1}" title="show this round"` : ''}><td class="pt-dim">${i + 1}</td>
        <td>${round ? `<span class="pt-cell" title="${countryName(round.country)}">${flag(round.country)}</span>` : '<span class="pt-dim" title="you didn\'t guess">–</span>'}</td>
        <td class="pt-num${better === 'me' ? ' pt-best' : ''}">${d.first === 1 ? firstBadge('me') : ''}${formatInt(d.myScore)}</td>
        <td class="pt-num${better === 'them' ? ' pt-best' : ''}">${d.first === 0 ? firstBadge('them') : ''}${formatInt(d.theirScore)}</td>
        <td class="pt-num">${damageCell(d)}</td></tr>`;
    }).join('');
    showPanel('game', `<div class="pt-phead"><div class="pt-ptitle">${when(duel.time)}</div>
        <span class="pt-label">${escapeHtml(duel.mode)} · ${count(duel.rounds.length, 'round')} · ${escapeHtml(duel.map)}</span></div>
      <div class="pt-row pt-pactions">${gameLink(duel.gameId)}</div>
      <div class="pt-pstats">${[stat('you vs them', ratingsVs(duel), 'pt-opp'), stat('avg score', scores.length ? formatInt(mean(scores)) : '–'),
        stat('guessed first', firstShare(duel.rounds)), stat('rating', signed(change), tone(change))].join('')}</div>
      <div class="pt-tablewrap pt-rtable"><table><thead><tr><th>#</th><th></th><th class="pt-num">${playerDot('me')}you</th><th class="pt-num">${playerDot('them')}them</th><th class="pt-num" title="damage, + dealt and − taken">dmg</th></tr></thead><tbody>${rows}</tbody></table></div>`);
  }
  const renderGameSelection = () => { renderMap(); renderDuelPage(); };
  // a dot and a duel row do the same thing: pick the duel (its rounds numbered on the map, the rest dimmed, its row lit in duel
  // history) and, when you clicked a round, put that round in focus. a round with no duel row (older saves) is just itself
  function pickRound(round) {
    const had = selectedGame;
    selectedRound = null;
    if (duelOf[round.gameId]) {
      selectedGame = round.gameId;
      const at = duelRows.findIndex(duel => duel.gameId === round.gameId);
      if (at >= 0) duelPage = Math.floor(at / DUEL_PAGE_SIZE); // its row on show, whichever page it's on
      renderGameSelection();
    } else if (had) { selectedGame = ''; renderGameSelection(); }
    showRound(round); focusRound(round);
  }
  function selectGame(id) { // the same duel again: back to all rounds
    selectedGame = selectedGame === id ? '' : id; selectedRound = null;
    renderGameSelection();
    if (!selectedGame) return deselect();
    showGame();
    revealMap();
    focusGame();
  }
  // brings the map card into view under the sticky filter bar, unless it's already all there
  function revealMap() {
    const card = root.querySelector('.pt-mapcard').getBoundingClientRect(), view = scroller.getBoundingClientRect();
    const top = view.top + filterBar.offsetHeight + 12;
    if (card.top >= top && card.bottom <= view.bottom) return;
    scroller.scrollBy({ top: card.top - top, behavior: 'smooth' });
  }
  // both guesses of a round, as [lngLat, color]: each drawn on the short way round from the location
  const guessesOf = round => {
    const d = duelRoundOf(round);
    return [round.guessLat != null && [guessPoint(round), palette.mint], d?.theirLat != null && [[near(round.lng, d.theirLng), d.theirLat], palette.pink]].filter(Boolean);
  };
  // the selected round gets a ring; its guesses (or, for a picked duel, every round's) get a pin and a line in that
  // player's color, drawn under the dots so every dot stays clickable
  function drawSelection() {
    const round = selectedRound, shown = selectedGame ? roundsOf[selectedGame] || [] : round ? [round] : [];
    put('ring', round ? [point([round.lng, round.lat], { c: round.score >= 5000 ? 'transparent' : dotColor(round), r: round.score >= 5000 ? (selectedGame ? 13 : 7.5) : selectedGame ? 10.5 : 6.5 })] : []);
    const lines = [], pins = [];
    for (const r of shown) {
      const focus = !selectedGame || !round || r === round;
      for (const [lngLat, c] of guessesOf(r)) {
        lines.push({ type: 'Feature', properties: { c, o: focus ? .9 : .35, w: focus ? 2 : 1.25 }, geometry: { type: 'LineString', coordinates: [[r.lng, r.lat], lngLat] } });
        pins.push(point(lngLat, { c, r: focus ? 4.5 : 3.5 }));
      }
    }
    put('lines', lines); put('guesses', pins);
    renderLegend();
  }
  // the legend follows what's drawn: the distance ramp for every round, a key for the players once a round or duel is picked
  function renderLegend() {
    const picked = selectedGame || selectedRound;
    el('legend').title = picked ? '' : 'how far off you were';
    el('legend').innerHTML = picked
      ? `<span class="pt-meta">${playerDot('me')}your guess</span><span class="pt-meta">${playerDot('them')}their guess</span><span class="pt-meta"><i class="pt-pin pt-pin-loc"></i>location</span>`
      : `<span class="pt-meta">2,500+ km</span><span class="pt-ramp"></span><span class="pt-meta">150 km</span><span class="pt-meta pt-gold">${STAR}5k</span>`;
  }
  // the duel row's entry for a round (scores, hp, multiplier, their guess)
  const duelRoundOf = round => round.number ? duelOf[round.gameId]?.rounds[round.number - 1] : null;
  function deselect() { // one step back: round in a duel → the duel → nothing
    if (selectedRound && selectedGame) { selectedRound = null; drawSelection(); showGame(); return focusGame(); }
    el('detail').classList.add('pt-idle');
    if (selectedGame) { selectedGame = ''; selectedRound = null; return renderGameSelection(); }
    selectedRound = null;
    drawSelection();
  }
  el('pinfo').addEventListener('click', event => {
    if (event.target.closest('[data-unpick]')) deselect();
    if (event.target.closest('[data-bookmark]') && selectedRound) toggleBookmark(selectedRound);
    const row = event.target.closest('[data-round]'), round = row && (roundsOf[selectedGame] || []).find(r => r.number === +row.dataset.round);
    if (round) { showRound(round); focusRound(round); }
  });
  // with a round or duel picked: ← → step through the rounds on the map (in time order), b bookmarks, esc steps back
  // stepping with the keys: pan (never zoom) to a round whose location is off screen
  // a picked round: the location and both guesses, centered, at a medium zoom (a country or two across), taking up the middle of the map.
  // a picked duel: all its rounds and guesses
  const roundPoints = round => [[round.lng, round.lat], ...guessesOf(round).map(([lngLat]) => lngLat)];
  const focusRound = round => fit(roundPoints(round), 4, .3);
  const focusGame = () => fit((roundsOf[selectedGame] || []).flatMap(roundPoints), 5, .08);
  // a picked duel cycles overview → round 1 → … → last round → overview, both ways. otherwise: every round in time order,
  // stopping at either end
  function stepRound(step) {
    if (!selectedRound && !selectedGame) return false; // nothing picked: the keys belong to the page
    const stops = selectedGame ? roundsOf[selectedGame] || [] : mapRounds, i = selectedRound ? stops.indexOf(selectedRound) : -1;
    if (selectedGame) {
      const count = stops.length + 1, next = ((i + 1 + step) % count + count) % count - 1; // -1: the overview
      if (next < 0) { selectedRound = null; drawSelection(); showGame(); focusGame(); return true; }
      showRound(stops[next]); focusRound(stops[next]);
      return true;
    }
    const next = stops[i + step];
    if (next) { showRound(next); focusRound(next); }
    return true;
  }
  // esc steps back one thing at a time: an open popup, then the picked round / duel, then closes pinsight
  const escape = () => {
    const info = root.querySelector('details.pt-info[open]');
    if (info) return info.removeAttribute('open'), true;
    if (!el('ddpop').hidden) return setCalendarOpen(false), el('dd').focus(), true;
    if (!el('detail').classList.contains('pt-idle')) return deselect(), true;
    return send({ pt: 'close' }), true;
  };
  const onKey = event => {
    if (closed || root.classList.contains('pt-away') || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape' && !el('syncpop').hidden) return; // the sync panel closes itself (userscript side)
    const typing = event.target.closest?.('input,textarea,select');
    if (typing && event.key !== 'Escape') return;
    const handled = event.key === 'Escape' ? (typing ? (event.target.blur(), scroller.focus({ preventScroll: true }), true) : escape())
      : event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? stepRound(event.key === 'ArrowRight' ? 1 : -1)
      : event.key.toLowerCase() === 'b' && selectedRound && data.hotkey.toLowerCase() !== 'b' ? (toggleBookmark(selectedRound), true) : false;
    if (handled) { event.preventDefault(); event.stopPropagation(); }
  };
  document.addEventListener('keydown', onKey, true);
  // pinsight covers the page, so the keys pressed in it are its own: the hotkey closes it, nothing reaches geoguessr
  root.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === data.hotkey && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey && !event.target.closest('input,textarea,select')) {
      event.preventDefault(); send({ pt: 'close' });
    }
  });

  // ---------- controls ----------
  const filterBar = root.querySelector('.pt-filterbar');
  scroller.addEventListener('scroll', () => filterBar.classList.toggle('pt-stuck', scroller.scrollTop > filterBar.offsetTop - 1), { passive: true });
  const showLogging = () => {
    el('log').textContent = data.loggingOn ? 'auto import on' : 'auto import off';
    el('log').title = data.loggingOn ? 'saves your ranked duels as you play. click to pause' : 'paused. click to turn it back on';
    el('log').classList.toggle('pt-off', !data.loggingOn);
  };
  showLogging();
  el('close').onclick = () => send({ pt: 'close' });
  el('log').onclick = () => { send({ pt: 'toggleLogging' }); data.loggingOn = !data.loggingOn; showLogging(); };
  // a segmented control: one button per value, the picked one highlighted (starting with the current value)
  const segmented = (attribute, current, onPick) => {
    const buttons = root.querySelectorAll(`[${attribute}]`), highlight = value => buttons.forEach(button => button.classList.toggle('pt-on', button.getAttribute(attribute) === value));
    highlight(String(current));
    buttons.forEach(button => button.onclick = () => { highlight(button.getAttribute(attribute)); onPick(button.getAttribute(attribute)); });
  };
  // new filters at the top: the lists start again from their first page
  segmented('data-mode', mode, value => { mode = value; duelPage = tablePage = 0; renderAll(); });
  const highlightRange = () => root.querySelectorAll('[data-range]').forEach(button => button.classList.toggle('pt-on', button.dataset.range === range));
  segmented('data-range', range, value => { if (value === 'season' && range !== 'season') seasonBack = 0; range = value; duelPage = tablePage = 0; renderAll(); savePrefs(); });
  root.querySelectorAll('[data-sstep]').forEach(button => button.onclick = () => setSeason(seasonBack + +button.dataset.sstep));
  const pickSeason = row => { if (row) setSeason(+row.dataset.season); };
  el('seasons').addEventListener('click', event => pickSeason(event.target.closest('[data-season]')));
  el('seasons').addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { const row = event.target.closest('[data-season]'); if (row) { event.preventDefault(); pickSeason(row); } } });
  segmented('data-prog', progressViewPicked, value => { progressViewPicked = value; renderProgress(); savePrefs(); });
  segmented('data-dres', duelResult, value => { duelResult = value; duelPage = 0; renderDuelList(); savePrefs(); });
  segmented('data-dopp', duelOpponent, value => { duelOpponent = value; duelPage = 0; renderDuelList(); savePrefs(); });
  segmented('data-calcolor', calendarColors, value => { calendarColors = value; renderActivity(); renderDay(); savePrefs(); });
  segmented('data-practice', practiceSource, value => { practiceSource = value; renderPractice(); savePrefs(); });
  segmented('data-ccm', countryMetric, value => { countryMetric = value; renderBestWorst(); savePrefs(); });
  // the day picker: a month calendar in a popover. days you played (in this mode) are shaded by how many duels; the rest can't be picked
  const DAY_LABEL = dateFormat({ month: 'short', day: 'numeric' }), MONTH_LABEL = dateFormat({ month: 'long', year: 'numeric' });
  const dayDate = key => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); };
  let calMonth = null; // the first of the month on show
  const UTC_DAY_LABEL = utcFormat({ month: 'short', day: 'numeric' });
  const showDayFilter = label => {
    el('dd').textContent = label || 'any day';
    el('dd').title = duelUtcDay != null ? 'the day picked on the activity calendar (utc)' : 'show the duels from one day';
    el('dd').classList.toggle('pt-on', !!label);
    el('dd-clear').hidden = !label;
    if (view) renderDuelList();
  };
  const setDay = key => { // a local day from the picker (or '' for any day)
    duelDay = key; duelUtcDay = null; duelPage = 0;
    if (pickedDay != null) { pickedDay = null; renderDay(); } // the activity calendar goes back to today: it no longer matches duel history
    showDayFilter(key && DAY_LABEL(dayDate(key)));
  };
  function setUtcDay(day) { // a utc day from the activity calendar
    duelUtcDay = day; duelDay = ''; duelPage = 0;
    showDayFilter(day != null && UTC_DAY_LABEL(day * 864e5));
  }
  function renderCalendar() {
    const counts = {};
    for (const duel of duels) if (inMode(duel)) { const key = localDay(duel.time); counts[key] = (counts[key] || 0) + 1; }
    const played = Object.keys(counts).sort(), most = maxOf(Object.values(counts), 1), today = localDay(Date.now() / 1e3);
    const first = played[0] ? dayDate(played[0]) : new Date(), last = new Date();
    const monthIndex = d => d.getFullYear() * 12 + d.getMonth(), y = calMonth.getFullYear(), m = calMonth.getMonth();
    const start = new Date(y, m, 1 - new Date(y, m, 1).getDay()); // the sunday on or before the 1st
    let cells = '';
    for (let i = 0; i < 42; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), key = localDay(d / 1e3), n = counts[key] || 0;
      const cls = [d.getMonth() !== m && 'pt-out', key === today && 'pt-today', key === duelDay && 'pt-on', n && 'pt-has'].filter(Boolean).join(' ');
      cells += `<button type="button" class="${cls}" data-day="${key}"${n ? ` style="--a:${(.2 + .55 * n / most).toFixed(2)}" title="${count(n, 'duel')}"` : ' disabled'}>${d.getDate()}</button>`;
    }
    el('ddpop').innerHTML = `<div class="pt-calhead"><button type="button" class="pt-calnav" data-month="-1" aria-label="previous month"${monthIndex(calMonth) <= monthIndex(first) ? ' disabled' : ''}>‹</button>
      <span>${MONTH_LABEL(calMonth).toLowerCase()}</span><button type="button" class="pt-calnav" data-month="1" aria-label="next month"${monthIndex(calMonth) >= monthIndex(last) ? ' disabled' : ''}>›</button></div>
      <div class="pt-calgrid pt-calwd">${['s', 'm', 't', 'w', 't', 'f', 's'].map(x => `<span>${x}</span>`).join('')}</div><div class="pt-calgrid">${cells}</div>
      <p class="pt-meta">${played.length ? `shaded: days you played ${modeWord()}duels` : `no ${modeWord()}duels yet`}</p>`;
  }
  const setCalendarOpen = open => {
    el('ddpop').hidden = !open; el('dd').setAttribute('aria-expanded', open);
    if (!open) return;
    calMonth = duelDay ? dayDate(duelDay) : duelUtcDay != null ? new Date(duelUtcDay * 864e5 + 432e5) : new Date(); calMonth.setDate(1);
    renderCalendar();
    el('ddpop').classList.remove('pt-up'); // opens downward, unless that runs off the screen
    if (el('ddpop').getBoundingClientRect().bottom > window.innerHeight - 8) el('ddpop').classList.add('pt-up');
  };
  el('dd').onclick = () => setCalendarOpen(el('ddpop').hidden);
  el('dd-clear').onclick = () => { setDay(''); setCalendarOpen(false); };
  el('ddpop').onclick = event => {
    const nav = event.target.closest('[data-month]'), day = event.target.closest('[data-day]');
    if (nav && !nav.disabled) { calMonth.setMonth(calMonth.getMonth() + +nav.dataset.month); renderCalendar(); }
    if (day && !day.disabled) { setDay(day.dataset.day); setCalendarOpen(false); el('dd').focus(); }
  };
  // a click outside closes it (a month arrow re-renders the calendar, so its button is gone from the page by now: not outside)
  root.addEventListener('click', event => { if (!el('ddpop').hidden && event.target.isConnected && !event.target.closest('.pt-datewrap')) setCalendarOpen(false); });
  if (duelDay) showDayFilter(DAY_LABEL(dayDate(duelDay))); else if (duelUtcDay != null) showDayFilter(UTC_DAY_LABEL(duelUtcDay * 864e5)); // kept from before a rebuild
  segmented('data-cb', +data.colorblind, value => { root.classList.toggle('pt-cb', value === '1'); send({ pt: 'colorblind', on: value === '1' }); forgetCharts(); renderAll(); });
  el('elo-modes').onclick = event => { const pill = event.target.closest('[data-pickmode]'); if (pill) root.querySelector(`[data-mode="${pill.dataset.pickmode}"]`).click(); };
  // the chart's info button: a <details>, closed again by any click outside it
  root.addEventListener('click', event => root.querySelectorAll('details.pt-info[open]').forEach(details => details.contains(event.target) || details.removeAttribute('open')));
  el('gchip').onclick = () => selectGame(selectedGame);
  // a duel row under the pointer (or focused) lights its dots on the map, so you can see where it was before you pick it
  let lit = [];
  const lightDuel = id => {
    if (!map?.getSource('pts')) return;
    for (const i of lit) map.setFeatureState({ source: 'pts', id: i }, { hover: false });
    lit = id ? mapRounds.flatMap((round, i) => round.gameId === id ? [i] : []) : [];
    for (const i of lit) map.setFeatureState({ source: 'pts', id: i }, { hover: true });
  };
  el('duels').addEventListener('mouseover', event => lightDuel(event.target.closest('[data-game]')?.dataset.game));
  el('duels').addEventListener('mouseleave', () => lightDuel(null));
  el('duels').addEventListener('focusin', event => lightDuel(event.target.closest('[data-game]')?.dataset.game));
  el('duels').addEventListener('focusout', () => lightDuel(null));
  el('duels').addEventListener('click', event => { const row = event.target.closest('[data-game]'); if (row) selectGame(row.dataset.game); });
  el('duels').addEventListener('keydown', event => { const row = event.target.closest('[data-game]'); if (row && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); selectGame(row.dataset.game); } });
  root.querySelectorAll('th[data-s]').forEach(th => th.onclick = () => { // click again to flip
    sortDir = sortBy === th.dataset.s ? -sortDir : 1; sortBy = th.dataset.s; tablePage = 0;
    renderCountryTable(); savePrefs();
  });
  el('n').onchange = () => {
    const n = Math.round(+el('n').value);
    if (n > 0) { practiceCount = n; savePrefs(); }
    renderPractice(); // shows what's actually exported (a typo or 0 snaps back)
  };

  el('export').onclick = () => download(`pinsight-${mode}-${practiceSource}-${worst.length}.json`, { name: `${data.nick || 'pinsight'} · ${practiceSource === 'bookmarked' ? 'bookmarked' : 'worst'} · ${mode}`,
    customCoordinates: worst.map(round => ({ lat: round.lat, lng: round.lng, heading: round.heading, pitch: round.pitch, zoom: round.zoom, panoId: round.pano })) });
  el('backup').onclick = () => download(`pinsight-${new Date().toISOString().slice(0, 10)}.json`, { ...data.backup, exportedAt: Date.now(), R: data.R, E: data.E, U: data.U, bookmarks: [...bookmarks] });
  el('backup').disabled = !rounds.length;
  // csv: every round, or every duel, for spreadsheets (the json download is the one that loads back in)
  const csvCell = value => value == null ? '' : /[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value);
  const toCsv = (header, rows) => [header, ...rows].map(row => row.map(csvCell).join(',')).join('\n') + '\n';
  const isoTime = seconds => new Date(seconds * 1e3).toISOString().replace('.000', '');
  el('csv-rounds').onclick = () => downloadText(`pinsight-rounds-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(
    ['time_utc', 'mode', 'map', 'country', 'guess_country', 'score', 'km', 'seconds', 'vs_opponent', 'guessed_first', 'duel_won', 'lat', 'lng', 'guess_lat', 'guess_lng', 'pano', 'game_id'],
    rounds.map(round => [isoTime(round.time), round.mode, round.map, round.country, round.guessCountry, round.score, round.km, round.seconds, round.vs, duelRoundOf(round)?.first,
      duelOf[round.gameId] ? +!!duelOf[round.gameId].win : null, round.lat, round.lng, round.guessLat, round.guessLng, round.pano, round.gameId])), 'text/csv');
  el('csv-duels').onclick = () => downloadText(`pinsight-duels-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(
    ['time_utc', 'mode', 'map', 'won', 'rounds', 'seconds', 'avg_score', 'my_rating', 'their_rating', 'their_country', 'mode_rating_before', 'mode_rating_after', 'overall_before', 'overall_after', 'game_id'],
    duels.map(duel => { const rating = ratingOf[duel.gameId] || {}, list = roundsOf[duel.gameId] || [];
      return [isoTime(duel.time), duel.mode, duel.map, +!!duel.win, duel.rounds.length, duel.seconds, list.length ? Math.round(mean(list.map(round => round.score))) : null,
        duel.myRating ?? rating.ratingBefore, duel.theirRating ?? rating.theirRating, duel.theirCountry, rating.modeRatingBefore, rating.modeRatingAfter, rating.ratingBefore, rating.ratingAfter, duel.gameId]; })), 'text/csv');
  el('csv-rounds').disabled = el('csv-duels').disabled = !rounds.length;
  // shortcut: click, then press the key you want. esc, or clicking anywhere else, cancels: the next key you type
  // somewhere else (an email, the practice count) must never become the shortcut
  const showHotkey = () => { el('hotkey').textContent = data.hotkey === ' ' ? 'space' : data.hotkey; el('close').title = `close (${data.hotkey}, esc)`; };
  showHotkey();
  let stopCapture = null;
  el('hotkey').onclick = () => {
    if (stopCapture) return stopCapture();
    el('hotkey').textContent = 'press a key…'; el('hotkey').classList.add('pt-on');
    const captureKey = event => {
      if (closed || root.classList.contains('pt-away')) return stopCapture(); // closed before a key came: that key belongs to the page
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) return; // still waiting for the real key
      event.preventDefault(); event.stopPropagation();
      if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) { data.hotkey = event.key; send({ pt: 'hotkey', key: event.key }); }
      stopCapture();
    };
    stopCapture = () => {
      removeEventListener('keydown', captureKey, true); el('hotkey').removeEventListener('blur', stopCapture);
      stopCapture = null; el('hotkey').classList.remove('pt-on'); showHotkey();
    };
    addEventListener('keydown', captureKey, true);
    el('hotkey').addEventListener('blur', stopCapture);
  };
  const confirmFirst = (button, question, action) => button.onclick = () => { // first click arms, a second within 4 s confirms
    if (!button.classList.contains('pt-arm')) {
      const label = button.textContent;
      button.classList.add('pt-arm'); button.textContent = question;
      return setTimeout(() => { if (button.isConnected) { button.classList.remove('pt-arm'); button.textContent = label; } }, 4000);
    }
    action();
  };
  confirmFirst(el('wipe'), 'confirm', () => send({ pt: 'deleteLocal' })); // short, so the button doesn't change size
  el('wipe').disabled = !data.R.length && !data.E.length;
  el('forget').onclick = () => { send({ pt: 'retrySkipped' }); el('forget').textContent = 'done'; el('forget').disabled = true; };
  el('restore').onchange = async event => {
    const file = event.target.files[0];
    event.target.value = ''; // picking the same file again still counts
    if (!file) return;
    let backup = null;
    try { backup = JSON.parse(await file.text()); } catch {}
    if (!Array.isArray(backup?.R)) return send({ pt: 'toast', text: "that doesn't look like a pinsight backup. load the .json from your data → json." });
    send({ pt: 'restore', format: backup.format, accountId: backup.accountId, nick: backup.nick, R: backup.R, E: backup.E, U: backup.U, bookmarks: backup.bookmarks }); // the userscript checks whose it is, and says how many it added
  };
  el('stored').textContent = `${count(duels.length, 'ranked duel')} · ${count(rounds.length, 'round')}`;
  function download(name, object) { downloadText(name, JSON.stringify(object), 'application/json'); }
  function downloadText(name, text, type) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type }));
    link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1e4);
  }

  // ---------- loading libraries ----------
  // everything loads in parallel; charts draw as soon as chart.js is in, the map joins when maplibre is in.
  // chart.js + maplibre normally arrive pre-injected from tampermonkey's cache; the cdn is only a fallback
  if (!document.getElementById('pt-font')) {
    const font = document.createElement('link'); font.id = 'pt-font'; font.rel = 'stylesheet';
    font.href = 'https://cdn.jsdelivr.net/npm/@fontsource-variable/geist@5.3.0/index.css'; document.head.append(font);
  }
  const CDN = 'https://cdn.jsdelivr.net/npm/'; // versions pinned, and kept in step with the @require / @resource lines in the header
  const chartJs = window.Chart ? Promise.resolve() : loadScript(CDN + 'chart.js@4.6.2/dist/chart.umd.min.js');
  if (!document.getElementById('pt-mapcss') && !document.getElementById('pt-lib-mapcss')) {
    const css = document.createElement('link'); css.id = 'pt-mapcss'; css.rel = 'stylesheet';
    css.href = CDN + 'maplibre-gl@5.24.1/dist/maplibre-gl.css'; document.head.append(css);
  }
  const maplibreJs = window.maplibregl ? Promise.resolve() : loadScript(CDN + 'maplibre-gl@5.24.1/dist/maplibre-gl.js');
  const applyTheme = () => {
    Chart.defaults.color = token('muted');
    Chart.defaults.borderColor = 'transparent';
    Chart.defaults.font.family = '"Geist Variable", system-ui';
    forgetCharts();
    renderAll();
  };
  chartJs.then(() => {
    applyTheme();
    // charts measure text when drawn; redraw once geist arrives so labels use it and don't clip
    const font = '500 12px "Geist Variable"';
    if (!document.fonts.check(font)) document.fonts.load(font).then(applyTheme).catch(() => {});
  }, () => { root.classList.remove('pt-loading'); el('stat').textContent = "charts didn't load. you might be offline, or something blocked them."; })
    .catch(showLoadError); // anything that breaks while drawing the first time
  maplibreJs.then(async () => {
    if (closed) return; // a newer dashboard owns the shared map now
    // one map + one webgl context per tab: reopening moves the same map node in instead of building a new one
    if (!window.__pinsightMap) {
      const container = document.createElement('div'); container.style.cssText = 'position:absolute;inset:0';
      el('gmap').append(container); // attached first so the map can measure itself
      const newMap = new maplibregl.Map({ container, style: mapStyle(), center: [10, 20], zoom: 1.2, minZoom: .5,
        dragRotate: false, pitchWithRotate: false, attributionControl: { compact: true } });
      newMap.touchZoomRotate.disableRotation();
      const shared = window.__pinsightMap = { container, map: newMap, pick: null, hover: null };
      // events are registered once and call whichever dashboard is open now
      const setHover = (id, on) => newMap.setFeatureState({ source: 'pts', id }, { hover: on });
      // dots are small: the nearest one within a few pixels counts, for hovering and clicking alike
      const hit = ({ x, y }) => {
        let best = null, bestDistance = Infinity;
        for (const feature of newMap.queryRenderedFeatures([[x - 6, y - 6], [x + 6, y + 6]], { layers: ['dots'] })) {
          const at = newMap.project(feature.geometry.coordinates), distance = (at.x - x) ** 2 + (at.y - y) ** 2;
          if (distance < bestDistance) { best = feature; bestDistance = distance; }
        }
        return best;
      };
      newMap.on('click', event => { const feature = hit(event.point); if (feature) shared.pick?.(feature.id); else shared.clear?.(); });
      // the 5k star: drawn once on a canvas (2× for sharp screens) when the map first asks for it
      newMap.on('styleimagemissing', event => {
        const number = /^pt-n(\d+)$/.exec(event.id)?.[1];
        if (number && !newMap.hasImage(event.id)) { // a round number, 2× for sharp screens
          const canvas = Object.assign(document.createElement('canvas'), { width: 36, height: 36 }), context = canvas.getContext('2d');
          context.font = '600 21px "Geist Variable", system-ui, sans-serif'; context.textAlign = 'center'; context.textBaseline = 'middle';
          context.fillStyle = '#141418'; context.fillText(number, 18, 19.5);
          return newMap.addImage(event.id, context.getImageData(0, 0, 36, 36), { pixelRatio: 2 });
        }
        if (event.id !== 'pt-star' || newMap.hasImage('pt-star')) return;
        const size = 44, canvas = Object.assign(document.createElement('canvas'), { width: size, height: size }), context = canvas.getContext('2d');
        context.beginPath();
        for (let i = 0; i < 10; i++) { const r = i % 2 ? 7.5 : 17, a = Math.PI / 5 * i - Math.PI / 2; context.lineTo(size / 2 + r * Math.cos(a), size / 2 + 1 + r * Math.sin(a)); }
        context.closePath();
        context.fillStyle = token('p-gold'); context.fill();
        context.lineJoin = 'round'; context.lineWidth = 3; context.strokeStyle = '#fff'; context.stroke();
        newMap.addImage('pt-star', context.getImageData(0, 0, size, size), { pixelRatio: 2 });
      });
      const hover = id => {
        if (shared.hover !== id) { if (shared.hover != null) setHover(shared.hover, false); if (id != null) setHover(id, true); shared.hover = id; }
        newMap.getCanvas().style.cursor = id == null ? '' : 'pointer';
      };
      newMap.on('mousemove', event => hover(hit(event.point)?.id ?? null));
      newMap.on('mouseout', () => hover(null));
    } else { el('gmap').append(window.__pinsightMap.container); window.__pinsightMap.map.resize(); }
    map = window.__pinsightMap.map;
    window.__pinsightMap.app = appId;
    window.__pinsightMap.pick = i => mapRounds[i] && (mapRounds[i] === selectedRound ? deselect() : pickRound(mapRounds[i])); // the same dot again: one step back
    window.__pinsightMap.clear = () => { if (!el('detail').classList.contains('pt-idle')) deselect(); }; // the empty map: the same
    // sources exist once the style is parsed (the basemap tiles can still be loading, or offline)
    await new Promise(resolve => { const wait = () => map.getSource('pts') ? resolve() : setTimeout(wait, 30); wait(); });
    if (!closed) { put('pts', mapPoints); drawSelection(); } // whatever renderAll already worked out
  }, () => {
    mapNote = "the map didn't load. you might be offline, or something blocked it.";
    el('stat').textContent = mapNote;
    el('gmap').innerHTML = `<div class="pt-empty"><div class="pt-lg">map's off</div><p class="pt-muted">${mapNote}</p></div>`;
  });
}

// ---------- look ----------
// one system: sections (h2) hold cards; every card opens with the same header (h3 + optional meta on the right);
// every control is 36px tall (30px when small); numbers come in three sizes (xl / lg / md)
const HTML = `
<div class="pt-loader" role="status"><span class="pt-spin"></span>loading your duels…</div>
<div class="pt-scroller"><div class="pt-wrap">
  <header class="pt-top">
    <div class="pt-brand"><span class="pt-logo">pinsight</span><span class="pt-slash">/</span><span id="pt-nick"></span></div>
    <div class="pt-row">
      <div class="pt-syncwrap"><button class="pt-chip" id="pt-syncchip" aria-haspopup="dialog" aria-expanded="false"></button>
        <div class="pt-pop" id="pt-syncpop" role="dialog" aria-label="sync" hidden><header class="pt-ch"><h3>sync</h3><span class="pt-meta">optional</span></header><div class="pt-syncbox" id="pt-sync"></div></div></div>
      <button class="pt-chip" id="pt-log"></button>
      <button class="pt-btn" type="button" id="pt-import" title="grabs your ranked duels from the last 3 months">import duels</button>
      <button class="pt-iconbtn" id="pt-close" aria-label="close" title="close (\`)">✕</button>
    </div>
  </header>

  <div class="pt-filterbar">
    <div class="pt-filters pt-row">
      <div class="pt-seg"><button data-mode="moving">moving</button><button data-mode="nm">nm</button><button data-mode="nmpz">nmpz</button><button data-mode="all" title="every mode together, with your overall rating">all</button></div>
      <button class="pt-chip pt-ccchip" id="pt-gchip" hidden title="clear duel"></button>
    </div>
    <div class="pt-row">
      <span class="pt-meta tabular" id="pt-stat" role="status">loading…</span>
      <div class="pt-seg pt-stepper" id="pt-season" hidden><button type="button" data-sstep="1" aria-label="previous season" title="previous season">‹</button><span class="pt-sname tabular" id="pt-season-name"></span><button type="button" data-sstep="-1" aria-label="next season" title="next season">›</button></div>
      <div class="pt-seg"><button data-range="today" title="since 00:00 utc">today</button><button data-range="week" title="since monday 00:00 utc">week</button><button data-range="season" title="since the 1st of the month, utc. geoguessr's ranked seasons are monthly">season</button><button data-range="90">90d</button><button data-range="all">all</button></div>
    </div>
  </div>

  <section class="pt-section"><h2>overview</h2>
    <div class="pt-ov">
      <article class="pt-card">
        <header class="pt-ch"><h3 id="pt-elo-title">ranked rating</h3><div class="pt-modes" id="pt-elo-modes"></div></header>
        <div class="pt-row pt-base"><div class="pt-xl tabular" id="pt-elo-now">–</div><div class="pt-muted tabular" id="pt-elo-d"></div></div>
        <p class="pt-meta tabular pt-todayline" id="pt-elo-today"></p>
        <div class="pt-duo" id="pt-elo-foot"></div>
      </article>
      <article class="pt-card pt-kpis" id="pt-stats"></article>
    </div>
      <article class="pt-card">
        <header class="pt-ch"><div class="pt-row pt-titled"><h3>progress</h3><details class="pt-info"><summary aria-label="about this chart" title="about this chart">i</summary><div class="pt-tip">
            <p>each point is one duel, spaced evenly rather than by date.</p>
            <p><b>dotted lines</b> mean your rating changed between two duels, usually from decay, a new season, or a duel pinsight missed. it doesn't count as a win or loss.</p></div></details></div>
          <div class="pt-seg pt-sm"><button data-prog="rating">mode rating</button><button data-prog="overall">overall rating</button><button data-prog="score">avg score</button><button data-prog="winrate">win rate</button></div></header>
        <div class="pt-chart"><canvas id="pt-prog"></canvas><p class="pt-overlay" id="pt-prog-empty" hidden><span>no ranked duels in these filters.</span></p></div>
      </article>
      <article class="pt-card">
        <header class="pt-ch"><h3>seasons</h3><span class="pt-meta" id="pt-seasons-meta"></span></header>
        <div class="pt-tablewrap pt-seasons"><table><thead><tr><th>season</th><th class="pt-num">duels</th><th class="pt-num">won</th><th class="pt-num" title="your rating at the start and the end of the season">rating</th><th class="pt-num">peak</th><th class="pt-num" title="average round score">avg</th></tr></thead><tbody id="pt-seasons"></tbody></table></div>
      </article>
      <article class="pt-card">
        <header class="pt-ch"><h3>activity</h3><div class="pt-row"><span class="pt-meta" title="counts every mode. days reset at midnight utc, same as geoguessr's streak. lines split seasons (calendar months)">all modes · utc days · click a day</span>
          <div class="pt-seg pt-sm" title="shade days by how much you played, or by win rate"><button data-calcolor="games">games</button><button data-calcolor="results">results</button></div></div></header>
        <div class="pt-actgrid">
          <div class="pt-actcal">
            <div class="pt-row pt-base"><div class="pt-xl tabular" id="pt-streak">0</div><div class="pt-muted">day streak</div></div>
            <div><div class="pt-calm" id="pt-cal-m"></div><div class="pt-cal" id="pt-cal"></div></div>
            <div class="pt-row pt-calfoot"><p class="pt-muted tabular" id="pt-cal-sum"></p>
              <span class="pt-row pt-meta" id="pt-cal-key" hidden>0% won<span class="pt-ramp pt-ramp-sm"></span>100%</span></div>
          </div>
          <div class="pt-dayside" id="pt-cal-day"></div>
        </div>
      </article>
  </section>

  <section class="pt-section"><h2>duels</h2>
    <article class="pt-card">
      <header class="pt-ch"><h3>duel history</h3>
        <div class="pt-row"><span class="pt-datewrap"><button class="pt-datebtn" id="pt-dd" type="button" aria-haspopup="dialog" aria-expanded="false" title="show the duels from one day">any day</button><button class="pt-dclear" id="pt-dd-clear" type="button" aria-label="clear the day" title="clear the day" hidden>✕</button>
          <div class="pt-pop pt-calpop" id="pt-ddpop" role="dialog" aria-label="pick a day" hidden></div></span>
        <div class="pt-seg pt-sm"><button data-dres="all">all</button><button data-dres="win">wins</button><button data-dres="loss">losses</button></div>
        <div class="pt-seg pt-sm"><button data-dopp="any">any opponent</button><button data-dopp="higher" title="opponents rated above you">higher rated</button><button data-dopp="lower" title="opponents rated below you">lower rated</button></div>
        <div class="pt-row pt-key"><i style="background:var(--p-mint)"></i><span class="pt-meta">you</span><i style="background:var(--p-pink)"></i><span class="pt-meta">them</span></div>
        <div class="pt-pager" id="pt-duel-pages" hidden></div></div></header>
      <div id="pt-duels"></div>
    </article>
  </section>

  <section class="pt-section"><h2>map</h2>
    <article class="pt-card pt-mapcard">
      <div id="pt-mapbox">
        <div id="pt-gmap"><p class="pt-maploading pt-meta">loading map…</p></div>
        <p class="pt-overlay pt-mapnote" id="pt-map-empty" hidden><span>no rounds in these filters.</span></p>
        <div class="pt-float pt-tl pt-row">
          <div class="pt-legend" id="pt-legend" title="how far off you were"><span class="pt-meta">2,500+ km</span><span class="pt-ramp"></span><span class="pt-meta">150 km</span><span class="pt-meta pt-gold">${STAR}5k</span></div>
        </div>
      </div>
      <div class="pt-detail pt-idle" id="pt-detail">
        <div class="pt-pinfo" id="pt-pinfo"></div>
        <div class="pt-dempty"><div class="pt-hint">
          <b>nothing picked</b>
          <p>click a dot on the map or a duel in duel history. you get the whole duel, and the round you clicked in focus.</p>
          <div class="pt-keys"><span><span class="pt-kbd">←</span><span class="pt-kbd">→</span></span>step through rounds<span><span class="pt-kbd">b</span></span>bookmark a round<span><span class="pt-kbd">esc</span></span>close</div>
        </div></div>
      </div>
    </article>
  </section>

  <section class="pt-section"><h2>countries</h2>
    <article class="pt-card">
      <header class="pt-ch"><h3>best and worst countries by</h3><div class="pt-seg pt-sm"><button data-ccm="hit">right country</button><button data-ccm="region">region</button><button data-ccm="s">avg score</button><button data-ccm="good">4,500+</button><button data-ccm="won">rounds won</button><button data-ccm="vs">vs opponent</button></div>
</header>
      <p class="pt-meta" id="pt-minn"></p>
      <div class="pt-bw"><div><div class="pt-label pt-bwh">best</div><div id="pt-best"></div></div><div><div class="pt-label pt-bwh">worst</div><div id="pt-worst"></div></div></div>
    </article>
    <div class="pt-grid">
      <article class="pt-card pt-wide">
        <header class="pt-ch"><h3>every country</h3><div class="pt-row"><span class="pt-row pt-key"><i class="pt-sw-wrong"></i><span class="pt-meta">wrong country</span><i class="pt-sw-right"></i><span class="pt-meta">wrong region</span></span><div class="pt-pager" id="pt-cc-pages" hidden></div></div></header>
        <div class="pt-tablewrap"><table><thead><tr><th data-s="name">country</th><th data-s="n" class="pt-num">rounds</th><th data-s="lost" class="pt-lostth" title="all the points you didn't get in this country, split into wrong country and wrong region">points lost</th><th data-s="s" class="pt-num">avg</th><th data-s="good" class="pt-num">4,500+</th><th data-s="won" class="pt-num" title="how often you beat your opponent's score">rounds won</th><th data-s="hit" class="pt-num">right country</th><th data-s="region" class="pt-num" title="how far off you usually are when you get the country right">region miss</th></tr></thead><tbody id="pt-cc"></tbody></table></div>
      </article>
    </div>
  </section>

  <section class="pt-section"><h2>more</h2>
    <div class="pt-grid pt-three">
      <article class="pt-card"><header class="pt-ch"><h3>avg score by guess time</h3><span class="pt-meta" id="pt-gt-meta"></span></header><div id="pt-gt"></div></article>
      <article class="pt-card"><header class="pt-ch"><h3>win rate by rating gap</h3><span class="pt-meta">their rating vs yours</span></header><div id="pt-gap"></div></article>
      <article class="pt-card"><header class="pt-ch"><h3>who guessed first</h3><span class="pt-meta">the first guess starts the countdown</span></header><div id="pt-first"></div></article>
    </div>
  </section>

  <section class="pt-section"><h2>options</h2>
    <div class="pt-grid pt-optgrid">
      <div class="pt-optcol">
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>your data</h3></header>
          <div class="pt-set"><div><h3 id="pt-stored"></h3><p class="pt-note">saved in this browser. json loads back in, csv opens in a spreadsheet.</p></div>
            <div class="pt-row"><button class="pt-btn pt-sm pt-sec" type="button" id="pt-backup">json</button><button class="pt-btn pt-sm pt-sec" type="button" id="pt-csv-rounds" title="one row per round">rounds csv</button><button class="pt-btn pt-sm pt-sec" type="button" id="pt-csv-duels" title="one row per duel">duels csv</button></div></div>
          <div class="pt-set"><div><h3>load a file</h3><p class="pt-note">adds duels from a pinsight download. nothing gets overwritten.</p></div>
            <label class="pt-btn pt-sm pt-sec">load file<input type="file" id="pt-restore" accept=".json" hidden></label></div>
          <div class="pt-set"><div><h3>delete data in this browser</h3><p class="pt-note">clears this browser. your cloud copy stays, and sync now brings it back.</p></div>
            <button class="pt-btn pt-sm pt-danger-btn" type="button" id="pt-wipe">delete</button></div>
        </article>
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>practice</h3><div class="pt-seg pt-sm"><button data-practice="worst">worst rounds</button><button data-practice="bookmarked">bookmarked</button></div></header>
          <div class="pt-set"><div><h3>practice map</h3><p class="pt-note" id="pt-practice-note"></p></div>
            <div class="pt-row"><label class="pt-field"><input id="pt-n" type="number" value="50" min="1"><span class="pt-meta">of <span id="pt-n-max"></span></span></label>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-export">export</button></div></div>
        </article>
      </div>
      <div class="pt-optcol">
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>import</h3></header>
          <div class="pt-set"><div><h3>import the last year</h3><p class="pt-note">goes back a year instead of 3 months. that's as far as geoguessr's activity feed goes.</p></div>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-importall">import year</button></div>
          <div class="pt-set"><div><h3>duels that couldn't be read</h3><p class="pt-note" id="pt-broken-note"></p></div>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-retrybroken">retry</button></div>
          <div class="pt-set"><div><h3>recheck skipped duels</h3><p class="pt-note">the next import looks again at duels it skipped, like ones that hadn't finished yet.</p></div>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-forget">recheck</button></div>
        </article>
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>preferences</h3></header>
          <div class="pt-set"><div><h3>keyboard shortcut</h3><p class="pt-note">opens and closes pinsight. click it, then press a key.</p></div>
            <button class="pt-btn pt-sm pt-sec pt-mono" type="button" id="pt-hotkey">\`</button></div>
          <div class="pt-set"><div><h3>colors</h3><p class="pt-note">colorblind swaps green and pink for blue and orange.</p></div>
            <div class="pt-seg pt-sm"><button data-cb="0">default</button><button data-cb="1">colorblind</button></div></div>
        </article>
      </div>
    </div>
  </section>
  <footer class="pt-foot">
    <p>made by <a href="https://www.geoguessr.com/user/62d815a0ed3393823c148f6b" target="_blank" rel="noopener">wz</a> with claude</p>
    <p>questions or issues: wenzhong on discord</p>
    <p>not affiliated with geoguessr</p>
  </footer>
</div></div>`;

const CSS = `
/* tokens */
#pt{position:fixed;inset:0;z-index:2147483000;overflow:hidden;color-scheme:dark;
  --bg:rgb(8 8 12/.62);--surface:#141418;--raised:#1e1e24;--hover:#26262d;--wash:rgb(255 255 255/.06);--wash-2:rgb(255 255 255/.1);
  --line:rgb(255 255 255/.09);--line-strong:rgb(255 255 255/.16);--map-land:#232329;--map-water:#141418;--map-border:#3a3a41;
  --fg:#f4f4f6;--muted:#c2c3ca;--subtle:#8e909a;
  --p-blue:#7ea6ff;--p-lav:#b49bff;--p-pink:#ff8ab4;--p-peach:#ffb56b;--p-mint:#5fe8b0;--p-yellow:#ffdf4d;--p-gold:#ffc61a;--miss-country:#ff9a4d;
  --accent:#b49bff;--accent-hover:#c7b4ff;--accent-fg:#16122a;--pos:#5fe8b0;--wrong:#ff8ab4;
  --r-card:12px;--r-inner:8px;--r-ctl:8px;--r-in:6px;--h:36px;--drow-h:56px;--sh:0 1px 2px rgb(0 0 0/.25),0 8px 24px -12px rgb(0 0 0/.6);
  background:var(--bg);backdrop-filter:blur(14px) saturate(140%);color:var(--fg);font:400 14px/1.5 "Geist Variable",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
#pt *{box-sizing:border-box}
#pt :is(button,input,select,textarea){font-family:inherit;line-height:normal}
#pt [hidden]{display:none!important}
#pt.pt-cb{--p-mint:#3fa9ff;--p-pink:#ff9330;--pos:#3fa9ff;--wrong:#ff9330;--miss-country:#b49bff} /* colorblind: blue/orange instead of mint/pink */
#pt.pt-away{visibility:hidden;pointer-events:none;backdrop-filter:none;opacity:0} /* opacity: nothing inside can show, whatever its own visibility says */
#pt.pt-away *,#pt.pt-away *::before,#pt.pt-away *::after{visibility:hidden!important} /* maplibre's attribution sets visibility:visible, which beats an inherited hidden */
#pt .pt-loader{display:none;position:absolute;z-index:30;top:50%;left:50%;transform:translate(-50%,-50%);align-items:center;gap:10px;height:var(--h);padding:0 16px;
  border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);box-shadow:var(--sh);font-size:13px;font-weight:500;color:var(--muted)}
#pt.pt-failed .pt-loader{display:flex;flex-direction:column;align-items:flex-start;gap:4px;height:auto;max-width:440px;padding:14px 16px;color:var(--fg)}
#pt.pt-failed .pt-loader small{font-size:12px;font-weight:400;color:var(--subtle)}
/* loading: every card is a shimmering placeholder of its real size */
#pt.pt-loading .pt-section{pointer-events:none}
#pt.pt-loading .pt-section .pt-card>*{visibility:hidden}
#pt.pt-loading .pt-section .pt-card{background:linear-gradient(100deg,var(--surface) 35%,var(--raised) 50%,var(--surface) 65%) 0 0/300% 100%;animation:pt-shimmer 1.4s ease-in-out infinite}
#pt.pt-failed .pt-section .pt-card{animation:none}
#pt.pt-loading #pt-stats{min-height:190px}#pt.pt-loading #pt-duels{min-height:336px}#pt.pt-loading :is(#pt-best,#pt-worst,#pt-gt,#pt-gap){min-height:200px}
#pt.pt-loading .pt-chart{min-height:220px}#pt.pt-loading #pt-cal{min-height:120px}
@keyframes pt-shimmer{from{background-position:100% 0}to{background-position:0 0}}
#pt .pt-spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--wash-2);border-top-color:var(--p-lav);animation:pt-spin .8s linear infinite}
@keyframes pt-spin{to{transform:rotate(360deg)}}
#pt .pt-maploading{position:absolute;inset:0;display:grid;place-items:center}
#pt h2,#pt h3,#pt p{margin:0}

/* layout */
#pt .pt-scroller{position:absolute;inset:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;outline:none} /* scroll here: the blur makes #pt the box fixed children sit in. no mask on this: a full-screen mask is a huge offscreen layer in firefox.
  contain: reaching the end never scrolls the page underneath. stable gutter: nothing shifts sideways when the scrollbar comes and goes */
#pt .pt-wrap{max-width:1200px;margin:0 auto;padding:24px 24px 64px;display:flex;flex-direction:column;gap:32px}
#pt .pt-section{display:flex;flex-direction:column;gap:12px}
#pt .pt-section>h2{font-size:12px;font-weight:600;letter-spacing:.06em;color:var(--subtle);padding-left:4px}
#pt .pt-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
#pt .pt-wide{grid-column:1/-1}
#pt .pt-grid.pt-three{grid-template-columns:repeat(3,minmax(0,1fr))}#pt .pt-three .pt-ch{flex-direction:column;align-items:flex-start;gap:2px}#pt .pt-three .pt-xrow{grid-template-columns:minmax(0,1fr) 64px 44px;gap:10px}

#pt .pt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
#pt .pt-base{align-items:baseline;gap:12px}
#pt .pt-foot2{justify-content:space-between;margin-top:auto}
#pt .pt-field{display:flex;align-items:center;gap:8px}

/* header + filter bar */
#pt .pt-top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px 16px;margin-bottom:-16px;position:relative;z-index:25}
#pt .pt-syncwrap{position:relative}
#pt .pt-pop{position:absolute;top:calc(100% + 8px);right:0;width:min(340px,calc(100vw - 32px));display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:var(--r-card);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh)}
#pt .pt-brand{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:20px;font-weight:600;letter-spacing:-.03em}
#pt .pt-slash{color:var(--subtle);font-weight:400}
#pt #pt-nick{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-weight:500}
#pt .pt-filterbar{position:sticky;top:0;z-index:20;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;
  padding:6px;border-radius:var(--r-card);background:var(--surface);border:1px solid var(--line);box-shadow:var(--sh)}
#pt .pt-filterbar .pt-meta{padding:0 4px}
/* once it sticks, the bar turns into a solid full-width strip instead of a card floating over the cards below */
#pt .pt-filterbar.pt-stuck{border-radius:0;border-color:transparent;box-shadow:0 0 0 100vmax var(--surface),0 1px 0 100vmax var(--line);clip-path:inset(0 -100vmax -1px)}


/* card */
#pt .pt-card{position:relative;display:flex;flex-direction:column;gap:14px;min-width:0;padding:20px;border-radius:var(--r-card);background:var(--surface);border:1px solid var(--line)}
#pt .pt-ch{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px 12px;min-height:24px}
#pt .pt-ch h3{font-size:13px;font-weight:500;color:var(--muted)}

/* type */
#pt .pt-xl{font-size:40px;font-weight:600;letter-spacing:-.04em;line-height:1}
#pt .pt-lg{font-size:26px;font-weight:600;letter-spacing:-.03em;line-height:1.1}
#pt .pt-md{font-size:18px;font-weight:600;letter-spacing:-.02em;line-height:1.3}
#pt .pt-label{font-size:12px;font-weight:500;color:var(--subtle)}
#pt .pt-meta{font-size:12px;color:var(--subtle)}
#pt .pt-bw{display:grid;grid-template-columns:1fr 1fr;gap:32px}
#pt .pt-bwh{margin-bottom:4px}
#pt #pt-minn{margin-top:-8px}
#pt .pt-btn.pt-mono{font-family:ui-monospace,monospace;min-width:64px}#pt .pt-btn.pt-mono.pt-on{border-color:var(--accent);color:var(--muted)} /* waiting for a key */
#pt .pt-foot{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--subtle);text-align:center}#pt .pt-foot a{color:var(--muted)}
#pt .pt-settings{gap:0;padding:4px 20px}
#pt .pt-set{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-top:1px solid var(--line)}
#pt .pt-set:first-child{border-top:0}
#pt .pt-optcol{display:flex;flex-direction:column;gap:12px;min-width:0}#pt .pt-optcol>.pt-card:last-child{flex:1} /* both columns end on the same line */
#pt .pt-sh{padding:16px 0 4px}
#pt .pt-sh+.pt-set{border-top:0}
#pt .pt-emptybox{display:grid;place-items:center;min-height:72px;padding:16px;border:1px solid var(--line);border-radius:var(--r-inner);background:var(--wash);font-size:13px;color:var(--subtle);text-align:center}
#pt .pt-set h3{font-size:14px;font-weight:500;color:var(--fg);margin-bottom:2px}
#pt .pt-set>div:first-child{flex:1;min-width:0}#pt .pt-set>.pt-row{flex:none;flex-wrap:nowrap}
#pt .pt-set>.pt-btn{flex:none;min-width:88px}#pt .pt-set .pt-row .pt-btn{flex:none} /* a group of buttons: natural widths, so the text keeps its room */
#pt .pt-set input[type=number]{height:30px;width:64px;border-radius:var(--r-in)}
#pt .pt-btn.pt-danger-btn{background:transparent;color:var(--wrong);border:1px solid color-mix(in srgb,var(--wrong) 35%,transparent)}
#pt .pt-btn.pt-danger-btn:hover,#pt .pt-btn.pt-danger-btn.pt-arm{background:var(--wrong);color:var(--surface)}
#pt .pt-muted{font-size:14px;color:var(--muted)}
#pt .pt-note{font-size:12px;color:var(--subtle)}
#pt .pt-muted b{color:var(--fg);font-weight:500}
#pt .tabular,#pt td{font-variant-numeric:tabular-nums}
#pt .pt-pos{color:var(--pos)}#pt .pt-neg{color:var(--wrong)}#pt .pt-dim{color:var(--subtle)}

/* controls: everything is var(--h) tall */
#pt .pt-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:var(--h);padding:0 16px;border-radius:var(--r-ctl);border:0;cursor:pointer;
  font-size:13px;font-weight:500;letter-spacing:-.01em;background:var(--accent);color:var(--accent-fg);text-decoration:none;white-space:nowrap;
  transition:transform .15s cubic-bezier(.2,0,0,1),background .15s}
#pt .pt-btn:hover{background:var(--accent-hover)}
#pt .pt-btn:disabled{opacity:.45;cursor:not-allowed}
#pt .pt-btn.pt-sm{height:30px;padding:0 12px;font-size:12px;border-radius:var(--r-in)}
#pt .pt-btn.pt-sec{background:var(--raised);color:var(--fg);border:1px solid var(--line)}
#pt .pt-btn.pt-sec:hover{background:var(--hover)}
#pt .pt-btn:active,#pt .pt-chip:active,#pt .pt-iconbtn:active{transform:scale(.97)}
#pt .pt-chip{display:inline-flex;align-items:center;gap:8px;height:var(--h);padding:0 14px 0 28px;border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);
  color:var(--fg);font-size:13px;font-weight:500;cursor:pointer;position:relative}
#pt .pt-chip::before{content:"";position:absolute;left:12px;top:50%;width:8px;height:8px;margin-top:-4px;border-radius:50%;background:var(--pos)}
#pt .pt-chip.pt-off::before{background:var(--subtle)}
#pt .pt-chip:hover,#pt .pt-iconbtn:hover{background:var(--hover);color:var(--fg)}
#pt .pt-ccchip{padding:0 12px}
#pt .pt-ccchip::before{display:none}
#pt .pt-ccchip span{color:var(--subtle);font-size:11px}
#pt .pt-iconbtn{width:var(--h);height:var(--h);border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);color:var(--muted);cursor:pointer;font-size:13px}
#pt .pt-seg{display:flex;align-items:center;max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none;height:var(--h);padding:3px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-seg button{flex:none;white-space:nowrap;height:28px;padding:0 12px;border:0;border-radius:var(--r-in);background:transparent;color:var(--muted);font-size:13px;font-weight:500;cursor:pointer}
#pt .pt-seg button:hover{color:var(--fg)}
#pt .pt-seg .pt-on{background:var(--wash-2);color:var(--fg)}
#pt .pt-input,#pt input[type=number]{height:var(--h);padding:0 14px;border-radius:var(--r-ctl);border:1px solid var(--line-strong);background:var(--raised);color:var(--fg);
  font-size:13px;font-weight:500;outline:none;min-width:0}
#pt input[type=number]{-moz-appearance:textfield;appearance:textfield;width:72px;text-align:center;padding:0 8px}
#pt input::-webkit-inner-spin-button,#pt input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
#pt .pt-input:focus,#pt input:focus{border-color:var(--accent)}
#pt .pt-link{border:0;background:none;padding:0;font-size:12px;font-weight:500;color:var(--subtle);cursor:pointer;text-decoration:underline;text-underline-offset:3px}
#pt .pt-danger:hover{color:var(--wrong)}
#pt :is(.pt-btn,.pt-seg button,.pt-chip,.pt-iconbtn,.pt-link,.pt-pill,.pt-pager button,.pt-pclose,.pt-drow,th,summary):focus-visible{outline:2px solid var(--p-lav);outline-offset:2px}

/* overview */
#pt .pt-modes{display:flex;gap:4px}
#pt .pt-pill{display:flex;gap:5px;align-items:center;height:24px;padding:0 7px;border-radius:var(--r-in);background:var(--raised);border:1px solid var(--line);font-size:12px;color:var(--subtle)}
#pt .pt-pill::before{content:"";width:6px;height:6px;border-radius:2px;background:var(--k)}
#pt .pt-pill b{color:var(--fg);font-weight:600}
#pt button.pt-pill{font-family:inherit;cursor:pointer}#pt button.pt-pill:hover{background:var(--hover)}
#pt .pt-pill.pt-on{border-color:var(--k);color:var(--fg)}
#pt .pt-ov{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.7fr);gap:12px}
#pt .pt-actgrid{display:grid;grid-template-columns:minmax(0,1fr) 260px;gap:24px 32px}
#pt .pt-actcal{display:flex;flex-direction:column;gap:14px;min-width:0}
#pt .pt-dayside{display:flex;flex-direction:column;min-width:0;padding-left:32px;border-left:1px solid var(--line)}
#pt .pt-dayhead{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding-bottom:8px;font-size:13px}#pt .pt-dayhead b{font-weight:600}
#pt .pt-duo{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:auto;padding-top:14px;border-top:1px solid var(--line)}
#pt .pt-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:0;padding:4px 0}
#pt .pt-kpi{display:flex;flex-direction:column;gap:2px;min-width:0;padding:14px 20px}
#pt .pt-kpi:not(:nth-child(4n+1)){border-left:1px solid var(--line)}
#pt .pt-kpi:nth-child(n+5){border-top:1px solid var(--line)}
#pt .pt-kpi .pt-meta{min-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#pt .pt-seg.pt-sm{height:30px;padding:2px}#pt .pt-seg.pt-sm button{height:24px;padding:0 10px;font-size:12px}

/* activity */
#pt .pt-calm{display:grid;grid-template-columns:repeat(53,1fr);gap:3px;font-size:11px;color:var(--subtle);height:16px}
#pt .pt-calm span{white-space:nowrap}
#pt .pt-cal{display:grid;grid-template-rows:repeat(7,auto);grid-auto-flow:column;grid-auto-columns:1fr;gap:3px}
#pt .pt-cal i{position:relative;display:block;aspect-ratio:1;border-radius:3px;background:var(--wash)}
#pt .pt-cal i.pt-ml::before,#pt .pt-cal i.pt-mt::after{content:'';position:absolute;background:var(--subtle);pointer-events:none} /* a line in the gap */
#pt .pt-cal i.pt-ml::before{left:-2px;top:-2px;bottom:-2px;width:1px}
#pt .pt-cal i.pt-mt::after{top:-2px;left:-2px;right:-2px;height:1px}
#pt .pt-cal i[data-day]{cursor:pointer}#pt .pt-cal i[data-day]:hover,#pt .pt-cal i.pt-on{outline:1px solid var(--fg);outline-offset:1px}
#pt .pt-modebar{display:flex;gap:2px;height:4px;margin:12px 0 4px;border-radius:2px;overflow:hidden;background:var(--wash)}#pt .pt-modebar span{min-width:4px}
#pt .pt-dayrow{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0;font-size:13px;border-top:1px solid var(--line)}
#pt .pt-modebar+.pt-dayrow{border-top:0}
#pt .pt-dayrow>span{display:flex;align-items:center;gap:8px;color:var(--muted)}#pt .pt-dayrow b{font-weight:600;white-space:nowrap}
#pt .pt-cal .pt-today{outline:1px solid var(--subtle);outline-offset:1px}
#pt .pt-l1{background:color-mix(in srgb,var(--p-lav) 34%,transparent)!important}#pt .pt-l2{background:color-mix(in srgb,var(--p-lav) 58%,transparent)!important}#pt .pt-l3{background:color-mix(in srgb,var(--p-lav) 80%,transparent)!important}
#pt .pt-l4{background:var(--p-lav)!important}
#pt #pt-cal-sum b{color:var(--fg);font-weight:600}

/* lists: duels + countries share one row rhythm */
#pt .pt-drow,#pt .pt-crow{display:grid;align-items:center;gap:12px;padding:8px;margin:0 -8px;border-radius:var(--r-inner);border-top:1px solid var(--line)}
#pt .pt-drow:first-child,#pt .pt-crow:first-child{border-top-color:transparent}
#pt .pt-drow{grid-template-columns:minmax(0,1fr) 160px 132px 48px;gap:24px;height:var(--drow-h);cursor:pointer}
#pt #pt-duels{display:flex;flex-direction:column;min-height:calc(var(--rows,0) * var(--drow-h))} /* a full page tall whatever the filters in the card pick (see renderDuelPage) */
#pt #pt-duels>.pt-emptybox,#pt :is(#pt-best,#pt-worst)>.pt-emptybox{flex:1}
#pt :is(#pt-best,#pt-worst){display:flex;flex-direction:column;min-height:calc(5 * 50px)}#pt .pt-bw .pt-crow{height:50px} /* five rows each, whichever stat is picked */
#pt .pt-crow{grid-template-columns:16px 28px minmax(0,1fr) 96px 72px}
#pt .pt-crow.pt-xrow{grid-template-columns:minmax(0,1fr) 96px 64px}
#pt .pt-datewrap{position:relative;display:inline-flex;align-items:center;gap:2px}
#pt .pt-datebtn{display:inline-flex;align-items:center;gap:8px;height:30px;padding:0 12px 0 10px;border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);color:var(--muted);font-size:12px;font-weight:500;cursor:pointer}
#pt .pt-datebtn::before{content:"";width:12px;height:12px;flex:none;background:currentColor;opacity:.8;
  -webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath fill='none' stroke='black' stroke-width='1.3' d='M1.5 3h9v7.5h-9zM1.5 5.2h9M4 1.5v2.5M8 1.5v2.5'/%3E%3C/svg%3E") center/contain no-repeat;
  mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath fill='none' stroke='black' stroke-width='1.3' d='M1.5 3h9v7.5h-9zM1.5 5.2h9M4 1.5v2.5M8 1.5v2.5'/%3E%3C/svg%3E") center/contain no-repeat}
#pt .pt-datebtn:hover{background:var(--hover);color:var(--fg)}#pt .pt-datebtn.pt-on{color:var(--fg);border-color:color-mix(in srgb,var(--p-lav) 55%,transparent)}
#pt .pt-calpop{width:264px;gap:10px;padding:14px;z-index:30}#pt .pt-calpop.pt-up{top:auto;bottom:calc(100% + 8px)}
#pt .pt-calhead{display:flex;align-items:center;justify-content:space-between;font-size:13px;font-weight:500}
#pt .pt-calnav{width:28px;height:28px;border:0;border-radius:var(--r-in);background:transparent;color:var(--muted);font-size:16px;line-height:1;cursor:pointer}
#pt .pt-calnav:hover:not(:disabled){background:var(--wash-2);color:var(--fg)}#pt .pt-calnav:disabled{opacity:.25;cursor:default}
#pt .pt-calgrid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px}
#pt .pt-calwd span{text-align:center;font-size:11px;color:var(--subtle)}
#pt .pt-calgrid button{height:32px;border:0;border-radius:var(--r-in);background:transparent;color:var(--subtle);font-size:12px;font-variant-numeric:tabular-nums;cursor:pointer}
#pt .pt-calgrid button:disabled{opacity:.35;cursor:default}
#pt .pt-calgrid .pt-has{background:color-mix(in srgb,var(--p-lav) calc(var(--a) * 100%),transparent);color:var(--fg);font-weight:500}
#pt .pt-calgrid .pt-has:hover{outline:1px solid var(--fg);outline-offset:-1px}
#pt .pt-calgrid .pt-out{opacity:.4}
#pt .pt-calgrid .pt-today{box-shadow:inset 0 0 0 1px var(--subtle)}
#pt .pt-calgrid .pt-on{background:var(--accent);color:var(--accent-fg);opacity:1}
#pt .pt-dclear{width:24px;height:24px;border:0;border-radius:var(--r-in);background:transparent;color:var(--subtle);font-size:11px;cursor:pointer}#pt .pt-dclear:hover{background:var(--wash);color:var(--fg)}
#pt .pt-gold{display:inline-flex;align-items:center;gap:4px;padding-left:6px;border-left:1px solid var(--line)}#pt .pt-gold .pt-star{width:13px;height:13px;margin:0}
#pt .pt-kbd{display:inline-block;min-width:18px;padding:0 5px;border-radius:4px;background:var(--wash-2);border:1px solid var(--line);font:500 11px/16px ui-monospace,monospace;color:var(--muted);text-align:center}
#pt .pt-clip{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pt .pt-cell .pt-clip{max-width:200px}
#pt .pt-titled{flex-wrap:nowrap;gap:8px}
#pt .pt-overlay>span{padding:8px 14px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);box-shadow:var(--sh)}
#pt input[type=number]:disabled{opacity:.45}
#pt .pt-drow:hover,#pt .pt-drow.pt-on,#pt .pt-crow:hover{background:var(--wash)}
#pt .pt-drow b,#pt .pt-crow b{text-align:right;font-weight:600;font-size:14px;white-space:nowrap}
#pt .pt-cname{display:flex;flex-direction:column;font-size:14px;font-weight:500;line-height:1.25;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pt .pt-cname small{font-size:12px;font-weight:400;color:var(--subtle)}
#pt .pt-drow .pt-cname small{overflow:hidden;text-overflow:ellipsis}
#pt .pt-pad{pointer-events:none}#pt .pt-pad td{border-top-color:transparent}
#pt .pt-pager{display:flex;align-items:center;gap:2px;height:30px;padding:0 2px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-pager button{width:24px;height:24px;border:0;border-radius:var(--r-in);background:transparent;color:var(--muted);font-size:15px;line-height:1;cursor:pointer}
#pt .pt-pager button:hover:not(:disabled){background:var(--wash-2);color:var(--fg)}
#pt .pt-pager button:disabled{opacity:.3;cursor:default}
#pt .pt-pager .pt-meta{min-width:44px;text-align:center;padding:0}
#pt .pt-rank{font-size:12px;color:var(--subtle);font-variant-numeric:tabular-nums}
#pt .pt-meter{height:6px;border-radius:3px;background:var(--wash-2);overflow:hidden}
#pt .pt-meter span{display:block;height:100%;border-radius:3px}
#pt .pt-hp{width:160px;height:32px;overflow:visible}
#pt .pt-hp0{stroke:var(--line-strong);stroke-width:1}
#pt .pt-hptick{stroke:var(--line);stroke-width:1}
#pt .pt-hp polyline{fill:none;stroke-width:1.75;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}
#pt .pt-opp{display:inline-flex;align-items:center;gap:8px;justify-content:flex-end}
#pt .pt-opp .pt-dim{font-size:12px;font-weight:500}
#pt .pt-opp .pt-flag{width:20px;height:14px}
#pt .pt-key{gap:6px}#pt .pt-ch .pt-key+.pt-pager{margin-left:16px} /* room between a legend and the page arrows (none when there's one page) */#pt .pt-key i{width:8px;height:8px;border-radius:2px}
#pt .pt-flag{width:28px;height:20px;object-fit:contain;object-position:center;display:inline-block;flex:none} /* contain: nepal etc. keep their shape */
#pt .pt-cell{display:flex;align-items:center;gap:10px}
#pt .pt-cell .pt-flag{width:22px;height:16px}

/* points lost: wrong country in soft orange, wrong region in yellow; they differ in lightness too, not just hue. orange is its own token, not the pink that means "bad" */
#pt .pt-split{display:inline-flex;gap:2px;height:8px;vertical-align:middle}#pt .pt-split span{border-radius:2px;min-width:2px}
#pt .pt-sw-wrong{background:var(--miss-country)}#pt .pt-sw-right{background:var(--p-yellow)}
#pt .pt-losttd{width:1%;padding-left:24px!important;padding-right:24px!important}#pt .pt-lostth{padding-left:24px!important}
#pt .pt-lost{display:inline-flex;width:160px;height:8px;margin-right:12px;border-radius:2px;background:var(--wash);vertical-align:middle}
#pt .pt-losttd .pt-w{min-width:64px;text-align:right}
#pt .pt-info{position:relative}
#pt .pt-info summary{list-style:none;display:grid;place-items:center;width:18px;height:18px;border-radius:50%;background:var(--subtle);color:var(--surface);font:700 12px/1 system-ui,sans-serif;cursor:pointer;user-select:none}
#pt .pt-info summary::-webkit-details-marker{display:none}#pt .pt-info summary:hover,#pt .pt-info[open] summary{background:var(--fg)}
#pt .pt-tip{position:absolute;left:0;top:calc(100% + 8px);z-index:5;width:320px;display:flex;flex-direction:column;gap:8px;padding:14px 16px;border-radius:var(--r-card);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh);font-size:12px;color:var(--muted);line-height:1.5}#pt .pt-tip b{color:var(--fg);font-weight:600}

/* table */
#pt .pt-tablewrap{overflow-x:auto;overscroll-behavior-x:contain;margin:0 -8px} /* bleeds 8px so cell text lines up with the card and hovered rows have room */
#pt table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px}
#pt th{text-align:left;font-weight:500;color:var(--subtle);font-size:12px;padding:0 12px 10px;border-bottom:1px solid var(--line-strong);white-space:nowrap}
/* sortable headers: the arrow's space is always reserved, so sorting never shifts columns */
#pt th[data-s]{cursor:pointer;user-select:none}#pt th[data-s]:hover{color:var(--fg)}#pt th.pt-on{color:var(--p-lav)}
#pt th[data-s]::after{content:'↓';margin-left:4px;visibility:hidden}
#pt th.pt-on::after{visibility:visible}
#pt th.pt-asc::after{content:'↑'}
#pt td{padding:10px 12px;border-top:1px solid var(--line);color:var(--fg);white-space:nowrap}
#pt tbody tr:first-child td{border-top:0}
#pt tbody tr:not(.pt-pad,.pt-emptyrow):hover td{background:var(--wash)}
#pt th:first-child,#pt td:first-child{padding-left:8px}#pt th:last-child,#pt td:last-child{padding-right:8px}
#pt tbody tr:hover td:first-child{border-radius:var(--r-inner) 0 0 var(--r-inner)}#pt tbody tr:hover td:last-child{border-radius:0 var(--r-inner) var(--r-inner) 0}
#pt tbody tr:hover td,#pt tbody tr:hover+tr td{border-top-color:transparent}
#pt .pt-emptyrow td{padding:20px 8px;color:var(--muted);white-space:normal}
#pt .pt-num{text-align:right}#pt .pt-w{display:inline-block;min-width:44px}
#pt .pt-bar{display:inline-block;width:48px;height:4px;border-radius:2px;margin-right:8px;vertical-align:middle;
  background:linear-gradient(90deg,var(--p-blue) var(--v),var(--wash-2) var(--v))}

/* charts */
#pt .pt-chart{position:relative;height:220px}
#pt .pt-overlay{position:absolute;inset:0;display:grid;place-items:center;font-size:13px;color:var(--subtle);pointer-events:none}
#pt .pt-mapnote{top:60px;bottom:auto;height:calc(100% - 60px)}

/* map */
#pt .pt-mapcard{--map-h:clamp(420px,62vh,680px);display:grid;grid-template-columns:minmax(0,1fr) 380px;padding:0;gap:0;overflow:hidden;background:var(--map-water)}
#pt #pt-mapbox{position:relative}
#pt #pt-gmap{position:relative;height:var(--map-h);background:var(--map-water)}
#pt .maplibregl-ctrl-attrib{background:rgb(20 20 24/.75)!important;color:var(--subtle);font-size:10px}
#pt .maplibregl-ctrl-attrib a{color:var(--subtle)}
#pt .maplibregl-ctrl-attrib-button{filter:invert(1);opacity:.6}
#pt .pt-empty{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;text-align:center;padding:24px}
#pt .pt-float{position:absolute;z-index:2}
#pt .pt-tl{top:12px;left:12px}
#pt .pt-legend{box-shadow:var(--sh);display:flex;align-items:center;gap:8px;height:var(--h);padding:0 14px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-calfoot{justify-content:space-between}#pt .pt-ramp.pt-ramp-sm{width:64px;height:4px}
#pt .pt-ramp{position:relative;width:112px;height:6px;border-radius:3px;background:linear-gradient(90deg,var(--p-pink),var(--p-peach),var(--p-yellow),var(--p-mint))}
#pt .pt-detail{height:var(--map-h);overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;scrollbar-width:thin;border-left:1px solid var(--line);background:var(--surface)} /* the summary sits beside the map, scrolling on its own (a long duel's table doesn't nudge it sideways) */
#pt .pt-dempty{display:none;height:100%;align-items:center;justify-content:center;padding:24px}
#pt .pt-hint{display:flex;flex-direction:column;gap:8px;max-width:260px;font-size:13px;color:var(--subtle)}
#pt .pt-hint b{font-size:14px;font-weight:600;color:var(--muted)}#pt .pt-hint p{line-height:1.5}
#pt .pt-keys{display:grid;grid-template-columns:auto 1fr;align-items:center;gap:8px 12px;margin-top:8px;padding-top:16px;border-top:1px solid var(--line)}
#pt .pt-keys>span{display:flex;gap:4px}
#pt .pt-idle .pt-pinfo{display:none}
#pt .pt-idle .pt-dempty{display:flex}
/* selection panel (a round or a whole duel): head + actions, then full-width rows */
#pt .pt-pinfo{position:relative;display:flex;flex-direction:column;gap:16px;padding:18px 20px}
#pt .pt-phead{display:flex;flex-direction:column;gap:4px;min-width:0;padding-right:36px} /* clear of the close button */
#pt .pt-pactions{flex-wrap:wrap;gap:6px}
#pt .pt-ptitle{display:flex;align-items:center;gap:10px;min-width:0;font-size:18px;font-weight:600;letter-spacing:-.02em}
#pt :is(.pt-vs,.pt-pstats,.pt-rtable){grid-column:1/-1}
#pt .pt-pstats{display:grid;grid-template-columns:1fr 1fr;gap:12px 16px}
#pt .pt-pstats .pt-md{display:flex;align-items:center;gap:8px}
#pt .pt-pstats .pt-opp{justify-content:flex-start}
#pt .pt-btn.pt-marked{color:var(--p-yellow)}
#pt .pt-todayline{margin-top:-6px}#pt .pt-todayline b{color:var(--muted);font-weight:500}
/* a round: one card per player, what it did to the duel underneath */
#pt .pt-vs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
#pt .pt-vs.pt-solo{grid-template-columns:1fr}
#pt .pt-side{display:flex;flex-direction:column;gap:4px;min-width:0;padding:12px 14px;border-radius:var(--r-inner);background:var(--wash);border:1px solid var(--line)}
#pt .pt-side:not(.pt-won) .pt-md{color:var(--muted)}
#pt .pt-side.pt-won{background:var(--wash-2);border-color:var(--line-strong)}
#pt .pt-sidehead{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:500;color:var(--muted)}
#pt .pt-sideline{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#pt .pt-sideline b{font-weight:600;color:var(--muted)}#pt .pt-sideline b.pt-neg{color:var(--wrong)}
#pt .pt-dmgline{grid-column:1/-1;font-size:13px}#pt .pt-dmgline>span:first-child{font-weight:600}
#pt .pt-chips{display:flex;gap:4px;margin-left:auto}
#pt .pt-minichip{padding:1px 8px;border-radius:999px;font-size:11px;font-weight:600;color:var(--muted);background:var(--wash-2);white-space:nowrap}
#pt .pt-wonchip{color:var(--fg);background:var(--line-strong)}
/* players: you mint, them pink, the location white with the selection ring */
#pt .pt-pin{display:inline-block;width:9px;height:9px;border-radius:50%;flex:none;vertical-align:middle}
#pt :is(th,.pt-legend) .pt-pin{margin-right:6px}
#pt .pt-pin-me{background:var(--p-mint)}#pt .pt-pin-them{background:var(--p-pink)}#pt .pt-pin-loc{background:var(--fg);box-shadow:0 0 0 2px var(--accent)}
#pt .pt-legend .pt-meta{display:inline-flex;align-items:center}
/* a duel: its rounds */
#pt .pt-ftable td{padding:8px 12px;color:var(--muted)}
#pt .pt-rtable{margin:0}#pt .pt-rtable :is(td,th){padding:7px 6px;color:var(--muted)}#pt .pt-rtable :is(td,th):first-child{padding-left:0;width:18px}#pt .pt-rtable :is(td,th):last-child{padding-right:0}
#pt .pt-rtable .pt-mult{font-size:11px}#pt :is(.pt-rtable,.pt-ftable) td.pt-best{color:var(--fg);font-weight:600}
#pt .pt-ftable tbody tr:hover td{background:none}
#pt .pt-rtable tr[data-round]{cursor:pointer}
#pt .pt-fbadge{display:inline-grid;place-items:center;width:16px;height:16px;margin-right:8px;border-radius:50%;font-size:10px;font-weight:700;line-height:1;font-style:normal;vertical-align:1px;color:var(--surface)}
#pt .pt-fb-me{background:var(--p-mint)}#pt .pt-fb-them{background:var(--p-pink)}
#pt .pt-star{width:.8em;height:.8em;margin-right:.3em;vertical-align:-.04em;fill:var(--p-gold);stroke:var(--p-gold);stroke-width:1.6;stroke-linejoin:round}
#pt .pt-stepper .pt-sname{padding:0 4px;font-size:13px;font-weight:500;color:var(--fg);white-space:nowrap}#pt .pt-stepper button:disabled{opacity:.35;cursor:default}
#pt .pt-seasons{max-height:340px;overflow-y:auto}#pt .pt-seasons thead th{position:sticky;top:0;background:var(--surface)}
#pt .pt-seasons tbody tr{cursor:pointer}#pt .pt-seasons tbody tr:is(:hover,.pt-on) td{background:var(--wash)}#pt .pt-seasons tbody tr:focus-visible{outline:2px solid var(--p-lav);outline-offset:-2px}
#pt .pt-pclose{position:absolute;top:14px;right:14px;width:30px;height:30px;border:0;border-radius:var(--r-in);background:transparent;color:var(--subtle);font-size:12px;cursor:pointer}
#pt .pt-pclose:hover{background:var(--wash);color:var(--fg)}

/* data */
#pt .pt-syncbox{display:flex;flex-direction:column;gap:12px;flex:1}
#pt .pt-form{display:flex;flex-direction:column;gap:8px}

@media (max-width:1000px){#pt .pt-mapcard{grid-template-columns:1fr}#pt .pt-detail{height:auto;max-height:none;border-left:0;border-top:1px solid var(--line)}#pt .pt-idle .pt-dempty{height:auto}#pt .pt-ov{grid-template-columns:1fr}#pt .pt-grid.pt-three{grid-template-columns:repeat(2,minmax(0,1fr))}#pt .pt-three>:last-child{grid-column:1/-1}}
@media (max-width:920px){#pt .pt-actgrid{grid-template-columns:1fr}#pt .pt-dayside{padding:16px 0 0;border-left:0;border-top:1px solid var(--line)}}
@media (max-width:560px){#pt .pt-vs{grid-template-columns:1fr}}
@media (max-width:760px){#pt .pt-grid,#pt .pt-grid.pt-three,#pt .pt-bw{grid-template-columns:1fr}#pt .pt-set{flex-direction:column;align-items:flex-start;gap:10px}
  #pt .pt-kpi:nth-child(n){border-left:0;border-top:1px solid var(--line)}#pt .pt-kpi:nth-child(even){border-left:1px solid var(--line)}#pt .pt-kpi:nth-child(-n+2){border-top:0}
  #pt .pt-kpis{grid-template-columns:1fr 1fr}
  #pt .pt-wrap{padding:16px 12px 48px;gap:24px}#pt .pt-card:not(.pt-kpis,.pt-mapcard,.pt-settings){padding:16px}#pt .pt-settings{padding:4px 16px}
  #pt .pt-brand{padding-right:48px}#pt #pt-close{position:absolute;top:0;right:0} /* close stays on the brand line */
  #pt .pt-syncwrap{position:static}#pt #pt-syncpop{left:0;right:auto;width:100%} /* the chip sits at the left here: open across the header, not off screen */
  /* the sticky bar takes less of a small screen: compact controls, and the counts drop out once it sticks */
  #pt .pt-filterbar{gap:6px;padding:4px}#pt .pt-filterbar .pt-row{gap:6px}
  #pt .pt-filterbar .pt-seg{height:30px;padding:2px}#pt .pt-filterbar .pt-seg button{height:24px;padding:0 9px;font-size:12px}
  #pt .pt-filterbar .pt-ccchip{height:30px;font-size:12px}#pt .pt-filterbar.pt-stuck #pt-stat{display:none}
  /* a duel row becomes two lines: when + rating change, then hp + ratings */
  #pt{--drow-h:84px}#pt .pt-drow{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"when change" "hp ratings";height:auto;min-height:var(--drow-h);gap:6px 12px}
  #pt .pt-drow>.pt-cname{grid-area:when}#pt .pt-drow>b{grid-area:change}#pt .pt-drow>.pt-hp{grid-area:hp;width:100%;max-width:200px}#pt .pt-drow>.pt-opp{grid-area:ratings}
  #pt .pt-bw{gap:16px}#pt .pt-crow{grid-template-columns:16px 28px minmax(0,1fr) 56px 48px;gap:10px}#pt .pt-cell .pt-clip{max-width:140px}}
@media (prefers-reduced-motion:reduce){#pt *{transition:none!important;animation:none!important}}
`;
