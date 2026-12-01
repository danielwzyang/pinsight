// ==UserScript==
// @name         pinsight
// @namespace    pinsight
// @version      1.32.0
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
// @run-at       document-start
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

// ---------- reading the game as the page does (starts first: it has to be in place before geoguessr's own scripts run) ----------
// geoguessr answers every guess with the whole game (/api/v3/games/<id>), and a game page has it: that's how a round's end is known
// (a round is over when the game holds as many guesses as the round number). the same way the "geoguessr event framework" that
// learnable meta uses does it: wrap the page's fetch, hand a copy of those answers to onGameResponse, change nothing else.
let gameHookSeen = false;
(function hookGameResponses() {
  try {
    const page = unsafeWindow, original = page.fetch;
    if (original.isPinsightFetch) return;
    page.fetch = function (...args) {
      const result = original.apply(this, args);
      try {
        const url = String(args[0]?.url || args[0]);
        if (/\/api\/v3\/(?:games|challenges)(?:\/|$)/.test(url) && !url.includes('daily-challenge')) {
          result.then(response => response.clone().json()).then(game => { if (game?.round) { gameHookSeen = true; onGameResponse(game); } }).catch(() => {});
        }
      } catch {}
      return result;
    };
    page.fetch.isPinsightFetch = true;
  } catch {}
})();
addEventListener('load', () => { // a challenge page already holds its game when it loads
  try { const game = unsafeWindow.__NEXT_DATA__?.props?.pageProps?.gameSnapshot; if (game?.round) { gameHookSeen = true; onGameResponse(JSON.parse(JSON.stringify(game))); } } catch {}
});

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
#pt-notes .n{width:fit-content;min-width:200px;max-width:320px;padding:12px 14px;border-radius:12px;background:#141418;border:1px solid rgb(255 255 255/.16);box-shadow:0 0 0 1px rgb(0 0 0/.6),0 12px 32px -8px rgb(0 0 0/.8)}
#pt-notes .h{display:flex;justify-content:space-between;gap:12px;font-weight:500}
#pt-notes .m{margin-top:2px;font-size:12px;color:#8e909a}
#pt-notes .t{margin-top:10px;height:2px;border-radius:1px;background:rgb(255 255 255/.1);overflow:hidden}#pt-notes .t i{display:block;height:100%;background:#b49bff}
#pt-notes .r{display:flex;justify-content:space-between;gap:12px}#pt-notes .dim{color:#8e909a;font-weight:400}
#pt-notes .k{display:inline-block;min-width:20px;padding:0 6px;margin:0 2px;border-radius:5px;background:rgb(255 255 255/.1);border:1px solid rgb(255 255 255/.16);font-family:ui-monospace,monospace;text-align:center}
#pt-notes .x{pointer-events:auto;padding:0 8px;border-radius:6px;border:1px solid rgb(255 255 255/.16);background:rgb(255 255 255/.06);color:inherit;font:inherit;font-size:12px;cursor:pointer}
#pt-notes .x:hover{background:rgb(255 255 255/.12)}#pt-notes .x:disabled{opacity:.5;cursor:default}
#pt-notes a{pointer-events:auto;color:#b49bff;text-decoration:none}#pt-notes a:hover{text-decoration:underline}
#pt-notes .pos{color:#5fe8b0}#pt-notes .neg{color:#ff8ab4}#pt-notes.cb .pos{color:#3fa9ff}#pt-notes.cb .neg{color:#ff9330}#pt-notes .tab{font-variant-numeric:tabular-nums}`;
// geist, the dashboard's font. the notices and the practice card load it too, so they look like the dashboard even before it's built
function loadFont() {
  if (document.getElementById('pt-font') || !document.head) return;
  const font = document.createElement('link'); font.id = 'pt-font'; font.rel = 'stylesheet';
  font.href = 'https://cdn.jsdelivr.net/npm/@fontsource-variable/geist@5.3.0/index.css'; document.head.append(font);
}
function showNote(head, meta = '', options = {}) {
  loadFont(); // head and meta are html: escape anything that isn't ours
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
  if (!document.body) return addEventListener('DOMContentLoaded', () => buildDashboard(hidden), { once: true }); // the script starts before the page has a body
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
/* the icons in LUCIDE are from lucide (https://lucide.dev), copied as published, under its license:
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

of these, x, chevron-left, chevron-right, chevron-down, arrow-up-right, arrow-up, arrow-down, info are derived from the feather project:
The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// icons: lucide 1.84.0, inlined because a userscript has no build step
const LUCIDE = {
  settings: '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  'chevron-left': '<path d="m15 18-6-6 6-6"/>',
  'chevrons-left': '<path d="m11 17-5-5 5-5"/><path d="m18 17-5-5 5-5"/>',
  'chevrons-right': '<path d="m6 17 5-5-5-5"/><path d="m13 17 5-5-5-5"/>',
  'chevron-right': '<path d="m9 18 6-6-6-6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'arrow-up-right': '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
  'arrow-up': '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  'arrow-down': '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
  star: '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
};
const icon = (name, cls = 'pt-icon') => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${LUCIDE[name]}</svg>`;
const ICON = Object.fromEntries(Object.keys(LUCIDE).map(name => [name, icon(name)])); // ready to use, for the dashboard app
// the 5k star (score rows, legend, map): lucide's star filled gold. it takes its size from the text around it
const STAR = icon('star', 'pt-star');
function startDashboardApp(root) {
  // chart.js + maplibre go into the page once, straight from tampermonkey's cache (the app falls back to the cdn)
  for (const [id, tag, resource] of [['pt-lib-chart', 'script', 'chartjs'], ['pt-lib-map', 'script', 'maplibre'], ['pt-lib-mapcss', 'style', 'maplibrecss']]) {
    if (document.getElementById(id)) continue;
    const text = (() => { try { return GM_getResourceText(resource); } catch { return null; } })();
    if (text) document.head.append(Object.assign(document.createElement(tag), { id, textContent: text }));
  }
  const script = document.createElement('script'); // page context: maps and charts need the real window
  script.textContent = `try { (${dashboardApp})(${JSON.stringify(COLUMNS)}, ${showLoadError}, ${JSON.stringify(STAR)}, ${JSON.stringify(ICON)}); } catch (error) { (${showLoadError})(error); }`;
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

// ---------- creating the practice map on geoguessr ----------
// the map maker's own endpoints (found by watching it): POST /api/v4/user-maps/drafts makes a draft, PUT .../drafts/<id> saves its
// locations, PUT .../drafts/<id>/publish/ publishes it. it runs as you, with your geoguessr login. the new map's id is remembered, so
// the practice overlay recognizes it by id even if you rename it.
const geoguessrWrite = (method, path, body, headers = {}) => new Promise((resolve, reject) => GM_xmlhttpRequest({ method, url: 'https://www.geoguessr.com' + path,
  headers: { 'Content-Type': 'application/json', ...headers }, data: body === undefined ? undefined : JSON.stringify(body), timeout: 120000,
  onload: response => {
    if (response.status >= 300) return reject(new Error(`${method} ${path.replace(/[0-9a-f]{24}/, '…')} → ${response.status} ${String(response.responseText || '').slice(0, 120)}`));
    let json = null;
    try { json = response.responseText ? JSON.parse(response.responseText) : null; } catch {}
    resolve({ json, etag: (/^etag:\s*(.+)$/im.exec(response.responseHeaders || '') || [])[1]?.trim() }); // drafts are versioned: a save must carry the version it was read at
  },
  onerror: () => reject(new Error("couldn't reach geoguessr.")), ontimeout: () => reject(new Error('geoguessr took too long to answer.')) }));
let makingMap = false;
async function makePracticeMap(name, coordinates) {
  if (makingMap) return;
  makingMap = true;
  let slug = null;
  try {
    // what the map maker itself sends (watched in the network tab): create with just a name, save with the whole map and a version
    // that counts up from 1 on every save, then publish
    showNote('creating the map on geoguessr…', escapeHtml(name), { id: 'mk', ms: 0 });
    const { json: created } = await geoguessrWrite('POST', '/api/v4/user-maps/drafts', { name, mode: 'coordinates' });
    slug = created?.id || created?.slug;
    if (!/^[0-9a-f]{24}$/.test(slug || '')) throw new Error("geoguessr didn't say what the new map's id is.");
    const draftPath = `/api/v4/user-maps/drafts/${slug}`;
    showNote('uploading the rounds…', escapeHtml(name), { id: 'mk', ms: 0 });
    const { json: now } = await geoguessrWrite('GET', draftPath);
    const version = (Number.isInteger(now?.version) ? now.version : 0) + 1;
    await geoguessrWrite('PUT', draftPath, { name, description: '', avatar: { background: 'sunrise', decoration: 'palmtrees', ground: 'blue', landscape: 'forest' },
      regions: [], customCoordinates: coordinates, tags: [], maxErrorDistance: 17499125, hasCustomErrorDistance: false, version });
    showNote('publishing…', escapeHtml(name), { id: 'mk', ms: 0 });
    await geoguessrWrite('PUT', `${draftPath}/publish/`, {});
    setSaved('maps', { ...getSaved('maps', {}), [slug]: name });
    showNote('map ready ✓', escapeHtml(name), { id: 'mk', ms: 6000 });
    GM_openInTab(`https://www.geoguessr.com/maps/${slug}`, { active: true });
  } catch (error) {
    // a map that got as far as the draft is in your map maker: the overlay knows it too, so it can still be finished there
    if (slug) setSaved('maps', { ...getSaved('maps', {}), [slug]: name });
    showNote(`couldn't finish the map${slug ? ' (the draft is in your map maker)' : ''}`, escapeHtml(error.message), { id: 'mk', ms: 20000 });
  } finally { makingMap = false; }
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
    case 'makeMap': {
      const list = Array.isArray(message.coordinates) ? message.coordinates : [];
      const valid = list.length > 0 && list.length <= 5000 && typeof message.name === 'string' && list.every(c => isNumber(c?.lat) && isNumber(c?.lng));
      if (!valid) { toast('nothing to put on a map.'); break; }
      makePracticeMap(message.name.slice(0, 120), list.map(c => ({ heading: isNumber(c.heading) ? c.heading : 0, pitch: isNumber(c.pitch) ? c.pitch : 0, zoom: isNumber(c.zoom) ? c.zoom : 0,
        panoId: typeof c.panoId === 'string' ? c.panoId : null, lat: c.lat, lng: c.lng })));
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
// ---------- practice overlay ----------
// playing a map exported from the practice tab (named like NMPZ Worst 50 (11/01/26 - 11/30/26), see the export button): after you
// guess a round, a card shows where you guessed on that same spot in your duels, as dots around the real location, with how long
// it took and how the duel went. nothing shows before you guess, so it never gives the spot away.
// nothing about practice is stored or sent anywhere: the card is built from your saved duels (already in this browser) and from
// the game data geoguessr already sends the page (see the top of the file), plus one read of your game if that hook was missed.
const PRACTICE_NAME = /^(?:moving|nm|nmpz|all modes) (?:worst|bookmarked|under \d+) \d+ \([\d\/.-]+ - [\d\/.-]+\)$/i; // e.g. NMPZ Worst 50 (11/01/26 - 11/30/26)
let practiceShown = '';
const kmApart = (lat1, lng1, lat2, lng2) => {
  const rad = Math.PI / 180, a = Math.sin((lat2 - lat1) * rad / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
};
const bearingTo = (lat1, lng1, lat2, lng2) => { // degrees clockwise from north, from the real spot to the guess
  const rad = Math.PI / 180, y = Math.sin((lng2 - lng1) * rad) * Math.cos(lat2 * rad);
  const x = Math.cos(lat1 * rad) * Math.sin(lat2 * rad) - Math.sin(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos((lng2 - lng1) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
};
const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
const formatKm = km => `${Math.round(km).toLocaleString()} km`;
const ago = t => { const days = Math.floor((Date.now() / 1e3 - t) / 86400); return days < 1 ? 'today' : days === 1 ? 'yesterday' : days < 60 ? `${days}d ago` : `${Math.round(days / 30)}mo ago`; };
const PRACTICE_CSS = `#pt-seen{all:initial;position:fixed;left:16px;top:76px;z-index:2147483646;width:420px;max-width:calc(100vw - 32px);padding:16px 18px;border-radius:12px;background:#141418;border:1px solid rgb(255 255 255/.16);
  box-shadow:0 0 0 1px rgb(0 0 0/.6),0 12px 32px -8px rgb(0 0 0/.8);pointer-events:auto;font:400 13px/1.5 "Geist Variable",system-ui,sans-serif;color:#f4f4f6;-webkit-font-smoothing:antialiased}
#pt-seen .h{display:flex;justify-content:space-between;align-items:center;gap:12px}#pt-seen .h b{font-weight:500}#pt-seen .dim{color:#8e909a}
#pt-seen .d{margin-top:6px;font-size:24px;font-weight:500;line-height:1.2;font-variant-numeric:tabular-nums}#pt-seen .d small{margin-left:6px;font-size:13px;font-weight:400;color:#8e909a}
#pt-seen{--now:#5fe8b0}#pt-seen.cb{--now:#3fa9ff}
#pt-seen .m{position:relative;width:100%;height:220px;margin-top:12px;border-radius:8px;overflow:hidden;border:1px solid rgb(255 255 255/.09);background:#141418}
#pt-seen .m .maplibregl-ctrl-attrib{background:rgb(20 20 24/.75)!important;color:#8e909a;font-size:10px}
#pt-seen .m .maplibregl-ctrl-attrib a{color:#8e909a}
#pt-seen .m .maplibregl-ctrl-attrib-button{filter:invert(1);opacity:.6}
#pt-seen .lg{display:flex;gap:14px;margin-top:8px;font-size:12px;color:#8e909a}#pt-seen .lg i{display:inline-block;width:8px;height:8px;margin-right:5px;border-radius:50%}
#pt-seen table{width:100%;margin-top:10px;border-collapse:collapse;font-variant-numeric:tabular-nums}#pt-seen th{text-align:left;font-weight:400;color:#8e909a;padding:0 0 5px}
#pt-seen td{padding:5px 0;border-top:1px solid rgb(255 255 255/.09)}#pt-seen td:first-child{color:#8e909a;width:84px}#pt-seen td+td,#pt-seen th+th{padding-left:10px}
#pt-seen .f{margin-top:10px;font-size:12px;color:#8e909a}#pt-seen .r{display:flex;justify-content:space-between;gap:12px;margin-top:2px}
#pt-seen .pos{color:#5fe8b0}#pt-seen .neg{color:#ff8ab4}#pt-seen.cb .pos{color:#3fa9ff}#pt-seen.cb .neg{color:#ff9330}
#pt-seen .x{pointer-events:auto;width:26px;height:26px;display:grid;place-items:center;padding:0;border-radius:8px;border:1px solid rgb(255 255 255/.09);background:#1e1e24;color:#c2c3ca;font:inherit;font-size:14px;cursor:pointer}#pt-seen .x:hover{background:#26262d;color:#f4f4f6}`;

let practiceMap = null;
const hidePracticeOverlay = () => {
  try { practiceMap?.remove(); } catch {}
  practiceMap = null;
  document.getElementById('pt-seen')?.remove();
  practiceShown = '';
};

// every duel round you played on this spot, newest first, with what the duel row knows about it
function spotHistory(spot) { // the same street view: the same pano, or (when the game's pano id reads differently) within 150 m
  const rows = getSaved('R', []), found = [], pano = spot.panoId ? decodePanoId(spot.panoId) : null;
  let duels;
  for (const row of rows) {
    if (row[ROUND.guessLat] == null || !((pano && row[ROUND.pano] === pano) || kmApart(spot.lat, spot.lng, row[ROUND.lat], row[ROUND.lng]) < 0.15)) continue;
    duels ||= new Map(getSaved('U', []).map(duel => [duel[DUEL.gameId], duel]));
    const gameId = row[ROUND.gameId], duel = duels.get(gameId);
    // the duel's rounds are in the order of its saved round rows, so this round's place among them finds its duel round
    const number = rows.filter(other => other[ROUND.gameId] === gameId && other[ROUND.time] < row[ROUND.time]).length, detail = duel?.[DUEL.rounds]?.[number];
    found.push({ time: row[ROUND.time], lat: row[ROUND.guessLat], lng: row[ROUND.guessLng], score: row[ROUND.score], km: row[ROUND.km], seconds: row[ROUND.seconds],
      mode: row[ROUND.mode], won: duel?.[DUEL.win], theirScore: detail?.[1], first: detail?.[7] });
  }
  return found.sort((a, b) => b.time - a.time);
}
// a small map of the spot and both guesses, drawn from the bundled country borders (the same ones that tag guess countries), in the
// dashboard map's colors. equirectangular, centred on the spot, fitted to the three points
function ensurePageMapLibre() {
  const pageWin = unsafeWindow;
  const pageDoc = pageWin.document;
  if (!pageDoc.getElementById('pt-lib-mapcss') && !pageDoc.getElementById('pt-mapcss')) {
    const cssText = (() => { try { return GM_getResourceText('maplibrecss'); } catch { return null; } })();
    if (cssText) {
      pageDoc.head.append(Object.assign(pageDoc.createElement('style'), { id: 'pt-lib-mapcss', textContent: cssText }));
    } else {
      const link = pageDoc.createElement('link');
      link.id = 'pt-mapcss';
      link.rel = 'stylesheet';
      link.href = 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.1/dist/maplibre-gl.css';
      pageDoc.head.append(link);
    }
  }
  if (pageWin.maplibregl) return Promise.resolve(pageWin.maplibregl);
  if (pageWin.__pinsightPracticeMapLibrePromise) return pageWin.__pinsightPracticeMapLibrePromise;

  pageWin.__pinsightPracticeMapLibrePromise = new Promise((resolve, reject) => {
    const jsText = (() => { try { return GM_getResourceText('maplibre'); } catch { return null; } })();
    if (jsText && !pageDoc.getElementById('pt-lib-map')) {
      pageDoc.head.append(Object.assign(pageDoc.createElement('script'), { id: 'pt-lib-map', textContent: jsText }));
      const start = Date.now();
      const poll = () => {
        if (pageWin.maplibregl) return resolve(pageWin.maplibregl);
        if (Date.now() - start > 10000) return reject(new Error('maplibre timeout'));
        setTimeout(poll, 25);
      };
      return poll();
    }
    const script = pageDoc.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.1/dist/maplibre-gl.js';
    script.onload = () => pageWin.maplibregl ? resolve(pageWin.maplibregl) : reject(new Error('maplibre missing'));
    script.onerror = reject;
    pageDoc.head.append(script);
  });

  return pageWin.__pinsightPracticeMapLibrePromise;
}

function mountPracticeMap(containerId, spot, last, guess, isColorblind) {
  try { practiceMap?.remove(); } catch {}
  practiceMap = null;

  const wrapLng = (refLng, lng) => {
    let d = lng - refLng;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return refLng + d;
  };

  const spotCoord = [spot.lng, spot.lat];
  const lastCoord = [wrapLng(spot.lng, last.lng), last.lat];
  const guessCoord = [wrapLng(spot.lng, guess.lng), guess.lat];
  const nowColor = isColorblind ? '#3fa9ff' : '#5fe8b0';
  const lastColor = '#8e909a';
  const spotColor = '#f4f4f6';

  const style = {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
      lines: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            { type: 'Feature', properties: { c: lastColor }, geometry: { type: 'LineString', coordinates: [spotCoord, lastCoord] } },
            { type: 'Feature', properties: { c: nowColor }, geometry: { type: 'LineString', coordinates: [spotCoord, guessCoord] } },
          ],
        },
      },
      points: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            { type: 'Feature', properties: { c: lastColor, r: 5.5 }, geometry: { type: 'Point', coordinates: lastCoord } },
            { type: 'Feature', properties: { c: nowColor, r: 6 }, geometry: { type: 'Point', coordinates: guessCoord } },
            { type: 'Feature', properties: { c: spotColor, r: 6 }, geometry: { type: 'Point', coordinates: spotCoord } },
          ],
        },
      },
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': '#232329' } },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': '#141418' } },
      {
        id: 'borders',
        type: 'line',
        source: 'omt',
        'source-layer': 'boundary',
        filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]],
        paint: { 'line-color': '#3a3a41', 'line-width': ['interpolate', ['linear'], ['zoom'], 1, 0.5, 6, 1.2] },
      },
      {
        id: 'countries',
        type: 'symbol',
        source: 'omt',
        'source-layer': 'place',
        filter: ['==', ['get', 'class'], 'country'],
        layout: {
          'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 1, 10, 5, 13],
          'text-max-width': 8,
        },
        paint: { 'text-color': '#8e909a', 'text-halo-color': '#232329', 'text-halo-width': 1 },
      },
      {
        id: 'lines',
        type: 'line',
        source: 'lines',
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'c'], 'line-width': 2, 'line-dasharray': [2.5, 2.5], 'line-opacity': 0.9 },
      },
      {
        id: 'points',
        type: 'circle',
        source: 'points',
        paint: {
          'circle-radius': ['get', 'r'],
          'circle-color': ['get', 'c'],
          'circle-stroke-color': '#141418',
          'circle-stroke-width': 1.75,
        },
      },
    ],
  };

  ensurePageMapLibre().then(ml => {
    const container = document.getElementById(containerId);
    if (!container || !container.isConnected) return;
    const m = new ml.Map({
      container,
      style,
      center: spotCoord,
      zoom: 2,
      minZoom: 0.5,
      dragRotate: false,
      pitchWithRotate: false,
      attributionControl: { compact: true },
    });
    m.touchZoomRotate.disableRotation();
    m.addControl(new ml.NavigationControl({ showCompass: false, visualizePitch: false }), 'top-right');

    const lngs = [spotCoord[0], lastCoord[0], guessCoord[0]];
    const lats = [spotCoord[1], lastCoord[1], guessCoord[1]];
    const sw = [Math.min(...lngs), Math.min(...lats)];
    const ne = [Math.max(...lngs), Math.max(...lats)];
    if (sw[0] !== ne[0] || sw[1] !== ne[1]) {
      m.fitBounds([sw, ne], { padding: 36, maxZoom: 7, duration: 0 });
    } else {
      m.setCenter(spotCoord);
      m.setZoom(4);
    }
    practiceMap = m;
  }).catch(() => {});
}

function drawPracticeOverlay(spot, guess, past) {
  loadFont();
  const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
  const nameAt = (lat, lng) => { const code = countryAt(lng, lat); return code ? regionNames.of(code.toUpperCase()) : 'the sea'; };
  const last = past[0];
  const size = last.score > 0 && last.score < 5000 && last.km > 0 ? -10 * last.km / Math.log(last.score / 5000) : 18500;
  const asDuel = Math.round(guess.km < 0.025 ? 5000 : 5000 * Math.exp(-10 * guess.km / size));
  const closer = Math.round(last.km - guess.km), kmTone = closer > 0 ? 'pos' : closer < 0 ? 'neg' : '';
  const scoreTone = asDuel > last.score ? 'pos' : asDuel < last.score ? 'neg' : '';
  const card = document.getElementById('pt-seen') || document.documentElement.appendChild(Object.assign(document.createElement('div'), { id: 'pt-seen' }));
  if (!document.getElementById('pt-seen-css')) document.documentElement.append(Object.assign(document.createElement('style'), { id: 'pt-seen-css', textContent: PRACTICE_CSS }));
  const isCb = colorblind();
  card.classList.toggle('cb', isCb);
  const row = (label, then, now, nowClass = '', title = '') => `<tr><td>${label}</td><td>${then}</td><td class="${nowClass}"${title ? ` title="${title}"` : ''}>${now}</td></tr>`;
  card.innerHTML = `<div class="h"><span><b>you've been here</b> <span class="dim">· ${escapeHtml(nameAt(spot.lat, spot.lng))}</span></span><button class="x" type="button" data-close aria-label="close" title="close">×</button></div>
    <div class="d ${kmTone}">${closer === 0 ? 'same distance' : `${Math.abs(closer).toLocaleString()} km ${closer > 0 ? 'closer' : 'farther'}`}<small>than last time</small></div>
    <div class="m" id="pt-seen-map" aria-label="interactive map of the spot, your guess last time and your guess now"></div>
    <div class="lg"><span><i style="background:#f4f4f6"></i>the spot</span><span><i style="background:#8e909a"></i>last time</span><span><i style="background:var(--now)"></i>now</span></div>
    <table><tr><th></th><th>last time</th><th>now</th></tr>
      ${row('distance', formatKm(last.km), formatKm(guess.km), kmTone)}
      ${row('score', last.score.toLocaleString(), `${asDuel.toLocaleString()} <span class="dim">(${guess.score.toLocaleString()} here)</span>`, scoreTone, 'what this guess would score on the duel map. this map is smaller, so it scores the same miss lower')}
      ${row('country', escapeHtml(nameAt(last.lat, last.lng)), escapeHtml(nameAt(guess.lat, guess.lng)))}
      ${last.seconds ? row('took', `${Math.max(1, Math.round(last.seconds - 4))}s`, '<span class="dim">–</span>') : ''}</table>
    <div class="f">${escapeHtml(last.mode || 'duel')} · ${ago(last.time)}${past.length > 1 ? ` · ${past.length} guesses here, avg ${Math.round(past.reduce((sum, point) => sum + point.score, 0) / past.length).toLocaleString()}, best ${Math.max(...past.map(point => point.score)).toLocaleString()}` : ''}</div>`;
  card.querySelector('[data-close]')?.addEventListener('click', () => hidePracticeOverlay());
  mountPracticeMap('pt-seen-map', spot, last, guess, isCb);
}

// a game as geoguessr sends it (the page's own request, read in passing)
function onGameResponse(game) {
  const skip = reason => { console.log('[pinsight] practice card: no card,', reason); return hidePracticeOverlay(); }; // the console says why, if a card is missing
  const mapId = typeof game?.map === 'string' ? game.map : game?.map?.id; // maps made by pinsight are known by id; others by their name
  if (!account || !game || !Array.isArray(game.rounds)) return skip('not a game response');
  if (!(PRACTICE_NAME.test(game.mapName || game.map?.name || '') || getSaved('maps', {})[mapId])) return skip(`not a practice map (${game.mapName || mapId})`);
  const guesses = game.player?.guesses || [], index = guesses.length - 1, spot = game.rounds[index], raw = guesses[index];
  if (!spot || !raw || raw.lat == null || guesses.length < (game.round || game.rounds.length)) return skip('this round is not guessed yet'); // the framework's rule: over when guesses = round number
  const past = spotHistory(spot);
  if (!past.length) return skip('no duel guess saved for this spot');
  const guess = { lat: raw.lat, lng: raw.lng, km: kmApart(spot.lat, spot.lng, raw.lat, raw.lng), score: raw.roundScoreInPoints ?? raw.roundScore?.amount ?? 0 };
  const key = `${game.token}:${index}`;
  if (practiceShown !== key || !document.getElementById('pt-seen')) { practiceShown = key; drawPracticeOverlay(spot, guess, past); }
}
const GAME_URL = /\/api\/v3\/(?:games|challenges)\/[\w-]+(?:\?|$)/;
// the page's own requests can't be hooked reliably across userscript managers, so: when the page itself has talked to the game's
// endpoint (a round started, a guess went in; the browser lists these requests, url only), the game is read once more, the way the
// page reads it. nothing else is requested, and nothing is sent anywhere but geoguessr.
let practiceGame = '', practiceCursor = 0, practiceAsking = false;
function practiceTick() {
  const page = location.pathname.match(/^\/(game|challenge)\/([\w-]+)/);
  if (!page) { practiceGame = ''; return hidePracticeOverlay(); }
  if (!account || practiceAsking || gameHookSeen) return; // the fetch hook (top of the file) normally does this; this is the backup
  let touched = practiceGame !== page[2]; // arriving on a game counts
  for (const entry of unsafeWindow.performance.getEntriesByType('resource')) if (entry.responseEnd > practiceCursor && GAME_URL.test(entry.name) && entry.name.includes(page[2])) touched = true;
  practiceCursor = unsafeWindow.performance.now();
  practiceGame = page[2];
  if (!touched) return;
  practiceAsking = true;
  console.log('[pinsight] practice card: reading the game');
  geoguessrGet(`https://www.geoguessr.com/api/v3/${page[1] === 'game' ? 'games' : 'challenges'}/${page[2]}`).then(onGameResponse).catch(error => console.log('[pinsight] practice card: reading the game failed:', error?.message || error)).finally(() => { practiceAsking = false; practiceCursor = unsafeWindow.performance.now(); });
}

// geoguessr is a single-page app: watch the url for page changes
let lastHref = '', ticks = 0;
setInterval(() => {
  practiceTick();
  if (++ticks % 30 === 0 && dashboardOpen()) renderSyncChip(); // 'synced 2m ago' keeps up while it's open
  if (location.href === lastHref) return;
  lastHref = location.href;
  checkPendingDuels(); prebuildDashboard(); catchUp();
}, 1000);

// ---------- the dashboard app (runs in the page) ----------
// gets the stored tables as json (#pt-data) and the column names. it never writes storage itself: everything that
// should stick is sent to the userscript with postMessage.
function dashboardApp(COLUMNS, showLoadError, STAR, ICON) {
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
  const arrow = d => `<span class="pt-arrow ${tone(d)}">${ICON[d >= 0 ? 'arrow-up' : 'arrow-down']}${formatInt(Math.abs(d))}</span>`;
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
  // two things drive every view:
  // - scope: mode + period + duel filters (result, opponent). it decides what gets counted, everywhere
  // - selection: a duel or a country (the context), and maybe one round in focus. it decides what gets highlighted,
  //   everywhere, and never changes a number
  // the only views that ignore part of the scope are the ones that pick it (mode pills, calendar, months) and the
  // rating trajectory (a rating line over wins only means nothing); each says so with a scope tag
  const appId = Math.random(); // tells this dashboard apart from a newer one sharing the map
  let closed = false, mapNote = '', map, charts = {}, worst = [];
  // filters and views stick between opens (saved by the userscript); anything unknown falls back to the default
  const prefs = data.prefs && typeof data.prefs === 'object' ? data.prefs : {};
  const oneOf = (value, options, fallback) => options.includes(value) ? value : fallback;
  const UNITS = ['day', 'week', 'month', '90', 'all'], TABS = ['overview', 'countries', 'calendar', 'practice']; // a saved tab that's gone (duels, patterns) opens overview
  const OLD_RANGE = { today: 'day', week: 'week', month: 'month', season: 'month', 90: '90', all: 'all' }; // prefs from before 1.23 ('season' before 1.22.1)
  let sortBy = oneOf(prefs.sortBy, ['name', 'n', 's', 'good', 'hit', 'region', 'lost', 'won'], 'lost'), sortDir = prefs.sortDir === -1 ? -1 : 1;
  let countryMetric = oneOf(prefs.countryMetric, ['hit', 'region', 's', 'good', 'won', 'vs'], 'hit');
  let progressViewPicked = oneOf(prefs.progressView, ['rating', 'overall', 'score', 'winrate'], 'rating');
  let result = oneOf(prefs.result ?? prefs.duelResult, ['all', 'win', 'loss'], 'all'), opponent = oneOf(prefs.opponent ?? prefs.duelOpponent, ['any', 'higher', 'lower'], 'any');
  let practiceSource = oneOf(prefs.practiceSource, ['worst', 'bookmarked', 'below'], 'worst');
  let practiceBelow = Number.isInteger(prefs.below) && prefs.below > 0 ? prefs.below : 2000; // 'below' source: every round under this score
  let practiceCount = Number.isInteger(prefs.n) && prefs.n > 0 ? prefs.n : 50; // what you asked for; a smaller pool shows fewer without changing it
  let dateFmt = oneOf(prefs.dateFormat, ['auto', 'mdy', 'dmy', 'ymd'], 'auto'); // how dates read in practice map names
  let calendarColors = oneOf(prefs.calendarColors, ['games', 'results'], 'games'); // shade days by how much you played, or by how they went
  // what you were doing when the dashboard was last rebuilt (a duel came in, a sync, a restore), so a rebuild doesn't
  // throw you back: the period, the tab, scroll, the selection, and the pages. closeApp saves it. a reload starts fresh
  const kept = window.__pinsightState || {};
  // the period: a unit and how many of them back from now (0: the current one). a reload opens on the current one,
  // since 'two days back' would point somewhere else tomorrow
  let period = { unit: oneOf(kept.period?.unit ?? prefs.period ?? OLD_RANGE[prefs.range], UNITS, 'month'), back: 0 };
  if (Number.isInteger(kept.period?.back) && kept.period.back >= 0) period.back = kept.period.back;
  let tab = oneOf(kept.tab ?? prefs.tab, TABS, 'overview');
  let selectedGame = duelOf[kept.selectedGame] ? kept.selectedGame : '', selectedCountry = typeof kept.selectedCountry === 'string' ? kept.selectedCountry : '', selectedRound = null; // a duel deleted since: gone
  const savePrefs = () => send({ pt: 'prefs', prefs: { period: period.unit, tab, result, opponent, sortBy, sortDir, countryMetric, progressView: progressViewPicked, practiceSource, calendarColors, dateFormat: dateFmt, n: practiceCount, below: practiceBelow } });
  // periods are in utc like geoguessr's own days and weeks: a day from 00:00 utc, a week from monday, a month from the 1st.
  // not geoguessr's ranked seasons (pinsight doesn't know their dates): a calendar month is the stand-in.
  // only the labels on duels and rounds are in your own time zone
  const DAY = 86400, utcToday = () => Math.floor(Date.now() / 864e5); // days since 1970, utc
  const weekday = day => (new Date(day * 864e5).getUTCDay() + 6) % 7; // monday 0
  const monthStart = back => { const now = new Date(); return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1) / 1e3; }; // the 1st, utc, `back` months ago
  // [start, end) in seconds. the current period runs on (end: Infinity), so a duel that comes in now still counts
  const periodBounds = ({ unit, back }) => {
    const today = utcToday(), open = end => back ? end : Infinity;
    if (unit === 'day') return [(today - back) * DAY, open((today - back + 1) * DAY)];
    if (unit === 'week') { const monday = today - weekday(today) - 7 * back; return [monday * DAY, open((monday + 7) * DAY)]; }
    if (unit === 'month') return [monthStart(back), open(monthStart(back - 1))];
    return [unit === '90' ? Date.now() / 1e3 - 90 * DAY : 0, Infinity];
  };
  const steppable = () => ['day', 'week', 'month'].includes(period.unit);
  const DATE_WORDS = utcFormat({ weekday: 'short', month: 'short', day: 'numeric' }), MONTH_YEAR = utcFormat({ month: 'short', year: 'numeric' }), UTC_SHORT = utcFormat({ month: 'short', day: 'numeric' });
  // the period in a few words: for the stepper ('yesterday', 'nov 17 – 23') and for sentences ('this week', 'on nov 24')
  const periodName = ({ unit, back } = period) => {
    const [start] = periodBounds({ unit, back });
    if (unit === 'day') return back === 0 ? 'today' : back === 1 ? 'yesterday' : DATE_WORDS(start * 1e3).toLowerCase();
    if (unit === 'week') return back === 0 ? 'this week' : back === 1 ? 'last week' : `${UTC_SHORT(start * 1e3)} – ${UTC_SHORT((start + 6 * DAY) * 1e3)}`.toLowerCase();
    if (unit === 'month') return back === 0 ? 'this month' : MONTH_YEAR(start * 1e3).toLowerCase();
    return unit === '90' ? 'last 90 days' : 'all time';
  };
  const periodPhrase = () => ({ day: period.back > 1 ? ` on ${periodName()}` : ` ${periodName()}`, week: period.back > 1 ? ` in ${periodName()}` : ` ${periodName()}`,
    month: period.back ? ` in ${periodName()}` : ' this month', 90: ' in the last 90 days', all: '' })[period.unit];
  const bookmarks = new Set(data.bookmarks || []), roundKey = round => `${round.gameId}:${round.time}`;
  const roundOf = Object.fromEntries(rounds.map(round => [roundKey(round), round]));
  // one mode, or all of them pooled ('all': the overall rating stands in for the mode's). opens on your latest duel's mode;
  // one you pick sticks (in this tab) until your next duel
  const MODES = ['moving', 'nm', 'nmpz'], latestId = ratings.at(-1)?.gameId;
  let mode = kept.last === latestId ? oneOf(kept.mode, [...MODES, 'all'], null) : null;
  mode ||= ratings.at(-1)?.mode || 'moving';
  const inMode = row => mode === 'all' || row.mode === mode;
  const modeWord = () => mode === 'all' ? '' : mode + ' '; // 'no ranked nm duels' / 'no ranked duels'
  const filtered = () => result !== 'all' || opponent !== 'any';
  const FILTER_WORDS = { win: 'wins', loss: 'losses', higher: 'vs higher rated', lower: 'vs lower rated' };
  const filterPhrase = () => [FILTER_WORDS[result], FILTER_WORDS[opponent]].filter(Boolean).join(' ');
  // what the scope selects; recomputed only when the scope changes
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
    if (rendered) window.__pinsightState = { mode, last: latestId, period, tab, scroll: scroller.scrollTop, detailScroll: el('detail').scrollTop, selectedGame, selectedCountry,
      round: selectedRound && roundKey(selectedRound), tablePage, duelPage, practicePage };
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
  // a point under the pointer (or in the row under it)
  const HOVER = ['boolean', ['feature-state', 'hover'], false];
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
      { id: 'glow', type: 'circle', source: 'pts', paint: { 'circle-radius': 6, 'circle-color': ['get', 'c'], 'circle-opacity': .16 } },
      // guess lines and pins, in each player's color (c)
      { id: 'lines', type: 'line', source: 'lines', layout: { 'line-cap': 'round' }, paint: { 'line-color': ['get', 'c'], 'line-opacity': ['get', 'o'], 'line-width': ['get', 'w'] } },
      { id: 'guesses', type: 'circle', source: 'guesses', paint: { 'circle-radius': ['get', 'r'], 'circle-color': ['get', 'c'], 'circle-stroke-color': token('surface'), 'circle-stroke-width': 1.5 } },
      { id: 'ring', type: 'circle', source: 'ring', paint: { 'circle-radius': ['get', 'r'], 'circle-color': ['get', 'c'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } },
      // dots; a picked duel's dots (n = round number) are big enough to hold their number. a 5k (g) is a gold star (the 'stars'
      // layer) over an invisible dot of its own, so it stays clickable like the rest
      { id: 'dots', type: 'circle', source: 'pts', layout: { 'circle-sort-key': ['+', ['get', 'g'], ['case', ['has', 'n'], 2, 0]] }, paint: {
        'circle-radius': ['case', ['has', 'n'], ['case', HOVER, 9, 8], ['==', ['get', 'g'], 1], 5, HOVER, 5.5, 3.5],
        'circle-color': ['get', 'c'], 'circle-opacity': ['case', ['==', ['get', 'g'], 1], 0, 1],
        'circle-stroke-width': 0 } },
      { id: 'stars', type: 'symbol', source: 'pts', filter: ['==', ['get', 'g'], 1], layout: { 'icon-image': 'pt-star', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['case', ['has', 'n'], 1, .5] }, // the size of a dot (a picked duel's: the size of its numbered dots)
      },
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
    palette.modes = Object.fromEntries([...MODES, 'all'].map(m => [m, token('mode-' + m)])); // never the player or good / bad colors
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
  // renderAll: after a scope or theme change. every other control re-renders only what it affects
  let rendered = false; // drawn at least once (with every card at its real height)
  // the duel filters, read off a duel's rating row (every logged duel has one)
  const gapOf = gameId => { // their rating minus yours going in
    const duel = duelOf[gameId], rating = ratingOf[gameId];
    if (duel) return opponentGap(duel);
    return rating?.theirRating != null && rating.ratingBefore != null ? rating.theirRating - rating.ratingBefore : null;
  };
  const DUEL_FILTERS = {
    all: () => true, win: rating => rating.win, loss: rating => !rating.win,
    any: () => true, higher: rating => gapOf(rating.gameId) > 0, lower: rating => gapOf(rating.gameId) < 0,
  };
  function renderAll() {
    if (!window.Chart || closed) return;
    readPalette(); colorCache.clear();
    const [since, until] = periodBounds(period);
    const track = ratings.filter(rating => inMode(rating) && rating.time >= since && rating.time < until); // mode + period: the rating trajectory
    const matching = track.filter(rating => DUEL_FILTERS[result](rating) && DUEL_FILTERS[opponent](rating)), ids = new Set(matching.map(rating => rating.gameId));
    // a duel's rounds go with the duel, so one that runs past midnight stays whole
    view = { since, until, track, ratings: matching, ids, rounds: rounds.filter(round => ids.has(round.gameId)), duels: duels.filter(duel => ids.has(duel.gameId)) };
    view.scores = view.rounds.map(round => round.score);
    view.countries = countryStats(view.rounds);
    view.key = `${since}|${until}|${mode}|${result}|${opponent}`;
    if (!mapNote) el('stat').textContent = `${count(view.ratings.length, 'duel')} · ${count(view.rounds.length, 'round')}`;
    dropStaleSelection();
    renderScopeBar();
    renderRatingCard();
    renderKpis();
    renderProgress();
    renderActivity();
    renderMonths();
    renderDuelList();
    renderBestWorst();
    renderCountryTable();
    renderMore();
    renderFirst();
    renderPractice();
    renderMap();
    root.classList.remove('pt-loading');
    if (!rendered) { rendered = true; restoreKept(); }
  }
  // after the first draw: back to where you were before the rebuild
  function restoreKept() {
    const round = kept.round && roundOf[kept.round];
    if (round && view.ids.has(round.gameId)) { showRound(round); markSelection(); } else if (selectedGame || selectedCountry) showContext(false);
    el('detail').scrollTop = kept.detailScroll || 0;
    scroller.scrollTop = kept.scroll || 0;
  }
  // a new scope keeps the selection while it's still in it; when it falls out, the detail panel says why
  function dropStaleSelection() {
    const gone = selectedGame && !view.ids.has(selectedGame) ? 'that duel'
      : selectedCountry && !view.rounds.some(round => (round.country || '') === selectedCountry) ? countryName(selectedCountry)
      : selectedRound && !view.ids.has(selectedRound.gameId) ? 'that round' : '';
    if (!gone) return;
    selectedGame = selectedCountry = ''; selectedRound = null;
    showIdle(`${gone} isn't in ${scopeWords()}, so it was unpicked.`);
  }
  // the scope in words: 'nm duels this week, losses'
  const scopeWords = () => `${modeWord()}duels${periodPhrase()}${filtered() ? `, ${filterPhrase()}` : ''}`;
  // empty states all say the same two things: there's nothing yet (import), or nothing in this scope (and how to widen it)
  const emptyText = () => !ratings.length ? 'no duels yet. hit import duels (top right) to grab your recent ones.' : `no ${scopeWords()}.`;
  const scopeEmpty = () => emptyBox(emptyText() + (filtered() && ratings.length ? ' <button type="button" class="pt-plink" data-act="clear">clear filters</button>' : ''));

  // overview: the selected mode's own rating over the period
  const ratingAfter = rating => mode === 'all' ? rating.ratingAfter : rating.modeRatingAfter ?? rating.ratingAfter;
  const ratingBefore = rating => mode === 'all' ? rating.ratingBefore : rating.modeRatingBefore ?? rating.ratingBefore;
  const hasRating = rating => ratingAfter(rating) != null && ratingBefore(rating) != null; // bronze / silver duels have none
  function renderRatingCard() {
    const shown = view.track.filter(hasRating), last = shown.at(-1), overAll = period.unit === 'all';
    const change = !last ? 0 : overAll ? ratingAfter(last) - ratingBefore(last) : ratingAfter(last) - ratingBefore(shown[0]);
    const wins = view.track.filter(rating => rating.win).length, overall = view.track.length && ratings.findLast(rating => rating.time < view.until && rating.ratingAfter != null);
    el('elo-title').textContent = mode === 'all' ? 'overall rating' : `${mode} rating`;
    el('elo-now').textContent = last ? formatInt(ratingAfter(last)) : '–';
    el('elo-d').innerHTML = last ? `${arrow(change)} ${overAll ? 'last duel' : periodName()}` : view.track.length ? 'no rating yet. geoguessr only shows it from gold up.' : emptyText();
    el('elo-foot').innerHTML = stat('peak', shown.length ? formatInt(maxOf(shown.map(ratingAfter))) : '–') +
      stat('record', view.track.length ? `${wins}–${view.track.length - wins}` : '–') +
      (mode === 'all' ? stat('duels', formatInt(view.track.length)) : stat('overall rating', overall ? formatInt(overall.ratingAfter) : '–')); // across modes, as geoguessr shows it
    el('elo-tag').hidden = !filtered();
  }

  // the scope bar. the mode pills pick the mode, so they show every mode, with its rating at the end of the period
  const ratingAt = (m, until) => { // a mode's rating going into `until` ('all': the overall rating)
    const value = rating => m === 'all' ? rating.ratingAfter : rating.modeRatingAfter;
    for (let i = ratings.length - 1; i >= 0; i--) if (ratings[i].time < until && (m === 'all' || ratings[i].mode === m) && value(ratings[i]) != null) return value(ratings[i]);
    return null;
  };
  function renderScopeBar() {
    el('modes').innerHTML = [...MODES, 'all'].map(m => {
      const list = ratings.filter(rating => (m === 'all' || rating.mode === m) && rating.time >= view.since && rating.time < view.until);
      const wins = list.filter(rating => rating.win).length, now = ratingAt(m, view.until);
      const title = `${m === 'all' ? 'every mode, with your overall rating' : m}${list.length ? ` · ${periodName()}: ${count(list.length, 'duel')}, ${wins}–${list.length - wins}` : ''}`;
      return `<button type="button" class="pt-pill${mode === m ? ' pt-on' : ''}" role="radio" aria-checked="${mode === m}" data-pickmode="${m}" style="--k:${palette.modes[m]}" title="${title}">
        <span>${m}</span><b class="tabular">${now != null ? formatInt(now) : '–'}</b></button>`;
    }).join('');
    root.querySelectorAll('[data-unit]').forEach(button => button.classList.toggle('pt-on', button.dataset.unit === period.unit));
    // the stepper and 'clear' keep their room when they have nothing to do, so the bar never shifts under the pointer
    el('step').classList.toggle('pt-inert', !steppable());
    el('period-name').textContent = periodName();
    el('older').disabled = !steppable() || periodBounds(period)[0] <= firstTime; // nothing older
    el('newer').disabled = !steppable() || !period.back;
    root.querySelectorAll('[data-result]').forEach(button => button.classList.toggle('pt-on', button.dataset.result === result));
    root.querySelectorAll('[data-opp]').forEach(button => button.classList.toggle('pt-on', button.dataset.opp === opponent));
    el('clear').style.visibility = filtered() ? '' : 'hidden';
  }
  const firstTime = Math.min(ratings[0]?.time ?? Infinity, rounds[0]?.time ?? Infinity); // both lists are in time order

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

  // calendar tab: a year of days in this mode, and every month. both pick the period (a day, a month), so they show
  // everything whatever the period; the streak counts every mode, like geoguessr's
  const daysCache = {}; // mode → { utc day → { scores, duels } }
  const daysOf = m => daysCache[m] ??= (() => {
    const days = {}, at = time => days[Math.floor(time / DAY)] ??= { scores: [], duels: [] };
    for (const round of rounds) if (m === 'all' || round.mode === m) at(round.time).scores.push(round.score);
    for (const duel of duels) if (m === 'all' || duel.mode === m) at(duel.time).duels.push(duel);
    return days;
  })();
  const WEEKS_SHOWN = 53;
  let activityKey = null;
  function renderActivity() {
    const today = utcToday(), key = `${today} ${mode} ${calendarColors} ${palette.mint}`; // redrawn for a new day, the mode, the shading, or the theme
    if (key !== activityKey) drawActivity(today, key);
    markPeriodDays();
  }
  function drawActivity(today, key) {
    activityKey = key;
    const days = daysOf(mode), start = today - 7 * WEEKS_SHOWN + 7 - new Date(today * 864e5).getUTCDay(); // a sunday, a year of columns back
    const counts = Object.keys(days).map(Number).filter(day => day >= start).map(day => days[day].scores.length).sort((a, b) => a - b);
    const quantile = f => counts[Math.floor(f * (counts.length - 1))] || 1;
    const level = n => !n ? 0 : n <= quantile(.25) ? 1 : n <= quantile(.5) ? 2 : n <= quantile(.75) ? 3 : 4;
    let cells = '', lastMonth = -1;
    const months = []; // [column, label]
    for (let day = start; day <= today; day++) {
      const { scores = [], duels: dayDuels = [] } = days[day] || {}, date = new Date(day * 864e5), column = (day - start) / 7 | 0;
      // a stepped line where a month starts, left of it (the week before) and above it (the day before)
      const newMonth = other => date.getUTCMonth() !== new Date(other * 864e5).getUTCMonth();
      const edges = (column && newMonth(day - 7) ? ' pt-ml' : '') + (date.getUTCDay() && newMonth(day - 1) ? ' pt-mt' : '');
      const wins = dayDuels.filter(duel => duel.win).length;
      // results: the day's win rate on the same pink → mint ramp as the map
      const shade = calendarColors === 'games' ? `pt-l${level(scores.length)}` : '', fill = !shade && dayDuels.length ? ` style="background:rgb(${rampAt(wins / dayDuels.length)})"` : '';
      const summary = scores.length ? `${dayDuels.length ? `${wins}–${dayDuels.length - wins} · ` : ''}${count(scores.length, 'round')} · avg ${formatInt(mean(scores))}` : 'no games';
      const pickable = scores.length || day === today;
      cells += `<i class="${shade}${edges}${day === today ? ' pt-today' : ''}"${fill}${pickable ? ` data-day="${day}" role="button" tabindex="-1" aria-label="${WEEKDAY_DATE(date)}: ${summary}"` : ''} title="${WEEKDAY_DATE(date)} · ${summary}"></i>`;
      if (date.getUTCDay() === 0 && date.getUTCMonth() !== lastMonth) {
        if (months.length && column - months.at(-1)[0] < 3) months.pop(); // too close: the newer month keeps its label
        months.push([column, MONTH(date).toLowerCase()]);
        lastMonth = date.getUTCMonth();
      }
    }
    // streaks over every day ever played, in any mode; today doesn't break it until it's over
    const played = Object.keys(daysOf('all')).map(Number).filter(day => daysOf('all')[day].scores.length).sort((a, b) => a - b);
    let run = 0, best = 0;
    played.forEach((day, i) => { run = i && day === played[i - 1] + 1 ? run + 1 : 1; best = Math.max(best, run); });
    el('cal').innerHTML = cells;
    el('cal-m').innerHTML = months.map(([column, label]) => `<span style="grid-column:${column + 1}">${label}</span>`).join('');
    el('streak').textContent = played.length && played.at(-1) >= today - 1 ? run : 0;
    el('cal-key').hidden = calendarColors !== 'results';
    el('cal-tag').textContent = `${mode === 'all' ? 'all modes' : mode} · every day · utc`;
    el('cal-sum').innerHTML = played.length ? `best <b>${best}</b> · <b>${played.filter(day => day >= today - 364).length}</b> days played this year` : 'play a ranked duel to start a streak.';
  }
  // the days outside the period fade back (a day, a week, a month; a longer period leaves every day as it is)
  function markPeriodDays() {
    const [first, last] = steppable() ? [view.since / DAY, view.until / DAY] : [-Infinity, Infinity];
    root.querySelectorAll('#pt-cal i').forEach((cell, i, cells) => {
      const day = utcToday() - (cells.length - 1 - i);
      cell.classList.toggle('pt-out', day < first || day >= last);
    });
  }
  const setPeriod = next => { period = next; duelPage = tablePage = practicePage = 0; renderAll(); savePrefs(); };
  const pickDay = cell => cell && setPeriod({ unit: 'day', back: utcToday() - +cell.dataset.day });

  // every month (utc) in this mode, newest first: one picks it as the period
  const monthName = back => MONTH_YEAR(new Date(monthStart(back) * 1e3)).toLowerCase();
  function renderMonths() {
    const now = new Date(), nowKey = now.getUTCFullYear() * 12 + now.getUTCMonth(), months = new Map();
    const bucket = time => { const d = new Date(time * 1e3), key = d.getUTCFullYear() * 12 + d.getUTCMonth(); return months.get(key) || (months.set(key, { back: nowKey - key, duels: [], scores: [] }), months.get(key)); };
    for (const rating of ratings) if (inMode(rating)) bucket(rating.time).duels.push(rating);
    for (const round of rounds) if (inMode(round)) bucket(round.time).scores.push(round.score);
    el('months-tag').textContent = `${mode === 'all' ? 'all modes' : mode} · every month · utc`;
    el('months').innerHTML = [...months.values()].sort((a, b) => a.back - b.back).map(({ back, duels: list, scores }) => {
      const won = list.filter(rating => rating.win).length, rated = list.filter(hasRating), end = rated.length ? ratingAfter(rated.at(-1)) : null;
      const change = rated.length ? end - ratingBefore(rated[0]) : null;
      return `<tr data-month="${back}" tabindex="0" role="button" class="${period.unit === 'month' && period.back === back ? 'pt-on' : ''}" title="look at ${monthName(back)}">
        <td>${monthName(back)}${back ? '' : ' <small class="pt-dim">now</small>'}</td><td class="pt-num">${formatInt(list.length)}</td>
        <td class="pt-num">${list.length ? `${won}–${list.length - won} <span class="pt-dim">${Math.round(100 * won / list.length)}%</span>` : '–'}</td>
        <td class="pt-num">${rated.length ? `${formatInt(ratingBefore(rated[0]))} → ${formatInt(end)} <span class="${tone(change)}">${signed(change)}</span>` : '<span class="pt-dim">–</span>'}</td>
        <td class="pt-num">${rated.length ? formatInt(maxOf(rated.map(ratingAfter))) : '<span class="pt-dim">–</span>'}</td>
        <td class="pt-num">${scores.length ? formatInt(mean(scores)) : '<span class="pt-dim">–</span>'}</td></tr>`;
    }).join('') || `<tr><td colspan="6" class="pt-dim">${emptyText()}</td></tr>`;
  }

  // map: every round in scope as a dot colored by how far off you were. 5ks are gold. a context (a duel, a country) shows
  // only its own rounds (a duel's carry their number); stepping back brings the rest back
  const contextRounds = () => selectedGame ? roundsOf[selectedGame] || [] : selectedCountry ? countryRounds() : [];
  const countryRounds = () => view.rounds.filter(round => (round.country || '') === selectedCountry).sort((a, b) => a.score - b.score); // worst first
  function renderMap() {
    const context = contextRounds();
    mapRounds = context.length ? context : view.rounds;
    el('map-empty').hidden = !!mapRounds.length;
    el('map-empty').firstChild.innerHTML = emptyText();
    mapPoints = mapRounds.map((round, i) => point([round.lng, round.lat],
      { c: dotColor(round), g: round.score >= 5000 ? 1 : 0, ...(selectedGame ? { n: round.number ?? i + 1 } : {}) }, i));
    put('pts', mapPoints); // the map can arrive after the charts; the sources simply fill in once it's there
    drawSelection();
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
    const row = (x, i, fill = metric.bar(metric.get(x), max), color = `rgb(${rampAt(fill)})`) => `<div class="pt-crow" ${countryAttrs(x.code)}><span class="pt-rank">${i + 1}</span>${flag(x.code)}
      <span class="pt-cname"><span class="pt-clip" title="${countryName(x.code)}">${countryName(x.code)}</span><small>${count(x.n, 'round')}</small></span>
      <span class="pt-meter"><span style="width:${100 * Math.min(1, fill)}%;background:${color}"></span></span><b class="tabular">${metric.format(metric.get(x))}</b></div>`;
    const bestCount = Math.min(5, Math.ceil(ranked.length / 2)); // split so a country never shows up in both lists
    const none = view.rounds.length ? emptyBox('play a few rounds in a country and it shows up here.') : scopeEmpty();
    el('best').innerHTML = ranked.slice(0, bestCount).map((x, i) => row(x, i)).join('') || none;
    // worst: only countries that are actually worse than the best list's weakest (one duel can make everything 100%)
    const bar = ranked[bestCount - 1] && metric.get(ranked[bestCount - 1]), worse = x => metric.higherIsBetter ? metric.get(x) < bar : metric.get(x) > bar;
    const worst = ranked.slice(bestCount).filter(worse).reverse().slice(0, 5);
    el('worst').innerHTML = worst.map((x, i) => row(x, i)).join('') || (ranked.length ? emptyBox('nothing stands out yet. play a few more rounds.') : none);
    el('minn').textContent = ranked.length ? `${metric.sub} · needs ${minRounds}+ rounds` : metric.sub;
    markSelection();
  }
  // a country anywhere in a list: click it to pick it (its rounds on the map, the rest dimmed)
  const countryAttrs = code => code ? `data-country="${escapeHtml(code)}" tabindex="0" role="button" title="show ${countryName(code)} on the map"` : '';

  // the "every country" table: sortable, paged
  let tableRows = [], tablePage = kept.tablePage | 0, duelRows = [], duelPage = kept.duelPage | 0, practicePage = kept.practicePage | 0, maxLost = 1;
  const TABLE_PAGE_SIZE = 12, DUEL_PAGE_SIZE = 10, PRACTICE_PAGE_SIZE = 10;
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
    const nav = (to, label, icon, off) => `<button data-p="${to}" aria-label="${label}"${off ? ' disabled' : ''}>${ICON[icon]}</button>`;
    box.innerHTML = nav('first', 'first page', 'chevrons-left', !page) + nav('prev', 'previous page', 'chevron-left', !page) + `<span class="pt-meta tabular">${page + 1} / ${pages}</span>` +
      nav('next', 'next page', 'chevron-right', page >= pages - 1) + nav('last', 'last page', 'chevrons-right', page >= pages - 1);
    if (focused) (box.querySelector(`[data-p="${focused}"]:not(:disabled)`) || box.querySelector('button:not(:disabled)'))?.focus(); // flipping by keyboard keeps working
    box.onclick = event => { const button = event.target.closest('[data-p]'); if (button && !button.disabled) goTo({ first: 0, prev: page - 1, next: page + 1, last: pages - 1 }[button.dataset.p]); };
    return page;
  }
  function renderTablePage() {
    tablePage = pager('cc-pages', tableRows.length, TABLE_PAGE_SIZE, tablePage, page => { tablePage = page; renderTablePage(); });
    const pageRows = tableRows.slice(tablePage * TABLE_PAGE_SIZE, (tablePage + 1) * TABLE_PAGE_SIZE);
    el('cc').innerHTML = pageRows.map(x => `<tr ${countryAttrs(x.code)}><td><span class="pt-cell">${flag(x.code)}<span class="pt-clip" title="${countryName(x.code)}">${countryName(x.code)}</span></span></td><td class="pt-num">${x.n}</td><td class="pt-losttd" title="wrong country ${formatInt(x.lostWrong)} · wrong region ${formatInt(x.lostRight)}"><span class="pt-lost"><span class="pt-split" style="width:${100 * x.lost / maxLost}%">${x.lostWrong ? `<span class="pt-sw-wrong" style="flex:${x.lostWrong}"></span>` : ''}${x.lostRight ? `<span class="pt-sw-right" style="flex:${x.lostRight}"></span>` : ''}</span></span><span class="pt-w tabular">${formatInt(x.lost)}</span></td>
      <td class="pt-num"><span class="pt-bar" style="--v:${x.avg / 50}%"></span><span class="pt-w">${formatInt(x.avg)}</span></td><td class="pt-num">${Math.round(100 * x.good)}%</td>
      <td class="pt-num">${x.roundWin == null ? '<span class="pt-dim">–</span>' : Math.round(100 * x.roundWin) + '%'}</td>
      <td class="pt-num">${x.hit == null ? '–' : Math.round(100 * x.hit) + '%'}</td><td class="pt-num">${x.region == null ? '<span class="pt-dim">–</span>' : formatInt(x.region) + ' km'}</td></tr>`).join('') +
      (tableRows.length ? '' : `<tr class="pt-emptyrow"><td colspan="8">${scopeEmpty()}</td></tr>`) +
      (tableRows.length > TABLE_PAGE_SIZE ? '<tr class="pt-pad"><td colspan="8">&nbsp;</td></tr>'.repeat(TABLE_PAGE_SIZE - pageRows.length) : '');
    markSelection();
  }

  // progress: one chart, rating or score
  function renderProgress() {
    // all modes: one rating chart with every mode's line plus overall, so 'mode rating' and 'overall rating' become one button
    const allView = mode === 'all', progressView = allView && progressViewPicked === 'overall' ? 'rating' : progressViewPicked;
    root.querySelector('[data-prog="overall"]').hidden = allView;
    root.querySelector('[data-prog="rating"]').textContent = allView ? 'rating' : 'mode rating';
    root.querySelectorAll('[data-prog]').forEach(button => button.classList.toggle('pt-on', button.dataset.prog === progressView));
    // rating and win rate follow the trajectory (mode + period: a rating line over wins only means nothing); avg score takes the whole scope
    const { since, until, track, rounds: shownRounds, scores } = view, shown = track.filter(hasRating); // rating lines: rated duels only
    const allModes = ratings.filter(rating => rating.time >= since && rating.time < until && rating.ratingAfter != null && rating.ratingBefore != null); // overall rating: every mode
    const pointCount = { score: shownRounds.length, overall: allModes.length, winrate: track.length }[progressView] ?? shown.length;
    const empty = pointCount < 2;
    el('prog-empty').hidden = !empty; el('prog').style.visibility = empty ? 'hidden' : '';
    el('prog-empty').firstChild.textContent = pointCount === 1 ? 'one more and there\'s a line to draw.' : emptyText();
    el('prog-tag').hidden = !filtered() || progressView === 'score';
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
          { ...line('overall', points.map(p => p.rating.ratingAfter), palette.modes.all), borderWidth: 2.5 }] } });
    } else if (progressView === 'winrate') { // rolling win rate over your last 20 duels in this mode
      const windowSize = 20, points = thin(track.map((rating, i) => ({ rating, i })), 400); // every duel, rated or not
      const rates = rollingMean(track.map(rating => rating.win ? 100 : 0), windowSize);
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
    const bookmarked = practiceSource === 'bookmarked', below = practiceSource === 'below';
    const pool = bookmarked ? view.rounds.filter(round => bookmarks.has(roundKey(round))) : below ? view.rounds.filter(round => round.score < practiceBelow) : view.rounds;
    const shown = Math.min(practiceCount, pool.length); // never "50 of 27", but your 50 comes back with a bigger pool
    worst = bookmarked ? pool : below ? pool.slice().sort((a, b) => a.score - b.score) : pool.slice().sort((a, b) => a.score - b.score).slice(0, shown);
    el('n').closest('.pt-field').hidden = bookmarked || below;
    el('below-field').hidden = !below;
    el('below').value = practiceBelow;
    el('n').disabled = !pool.length;
    el('n').max = Math.max(1, pool.length);
    el('n').value = pool.length ? shown : practiceCount;
    el('n-max').textContent = pool.length.toLocaleString();
    el('export').disabled = el('make').disabled = !worst.length;
    el('practice-note').textContent = bookmarked
      ? (pool.length ? `${count(pool.length, 'bookmarked round')} in ${scopeWords()}, as a map for the geoguessr map maker.` : `no bookmarked rounds in ${scopeWords()}. pick a round and hit bookmark (or press b).`)
      : below ? `${count(pool.length, 'round')} under ${formatInt(practiceBelow)} in ${scopeWords()}, as a map for the geoguessr map maker.${mode === 'all' ? ' pick a mode first to keep them apart.' : ''}`
      : `your worst rounds in ${scopeWords()}, as a map for the geoguessr map maker.${mode === 'all' ? ' pick a mode first to keep them apart.' : ''}`;
    renderPracticePage();
  }
  // the rounds that go into the map, worst first (bookmarks: newest first). each picks its round
  function renderPracticePage() {
    const list = practiceSource === 'bookmarked' ? worst.slice().reverse() : worst;
    practicePage = pager('pr-pages', list.length, PRACTICE_PAGE_SIZE, practicePage, page => { practicePage = page; renderPracticePage(); });
    el('practice').innerHTML = list.slice(practicePage * PRACTICE_PAGE_SIZE, (practicePage + 1) * PRACTICE_PAGE_SIZE).map(round => `<div class="pt-crow pt-rrow" data-key="${escapeHtml(roundKey(round))}" tabindex="0" role="button" title="show this round">
      ${flag(round.country)}<span class="pt-cname"><span class="pt-clip">${countryName(round.country)}</span><small>${when(round.time)} · ${escapeHtml(round.mode)}</small></span>
      <span class="pt-meta tabular">${formatInt(round.km)} km</span><b class="tabular">${round.score >= 5000 ? STAR : ''}${formatInt(round.score)}</b></div>`).join('')
      || (practiceSource === 'bookmarked' && view.rounds.length ? emptyBox('no bookmarks here yet.') : scopeEmpty());
    markSelection();
  }

  // duel history: hp by round. every duel fills the full width, one equal step per round (the duration is in the text);
  // hp drops where each round ends, and a faint tick marks every round boundary
  const opponentGap = duel => { const { mine, theirs } = ratingsOf(duel); return mine != null && theirs != null ? theirs - mine : null; }; // theirs minus yours
  function renderDuelList() {
    duelRows = view.duels.slice().reverse(); // newest first
    renderDuelPage();
  }
  const HP_WIDTH = 160;
  const duelLength = duel => duel.seconds ?? (list => list.length ? maxOf(list.map(round => round.time)) - duel.time : null)(roundsOf[duel.gameId] || []); // older duels: estimated from your last guess
  const hpY = (duel, hp) => (30 - Math.max(0, hp) / duel.startHp * 28).toFixed(1);
  const hpLine = (duel, side, xs) => duel.rounds.reduce((points, r, i) => points + ` ${xs[i]},${hpY(duel, i ? duel.rounds[i - 1][side] : duel.startHp)} ${xs[i]},${hpY(duel, r[side])}`, `0,${hpY(duel, duel.startHp)}`);
  function duelRow(duel) {
    const change = ratingChange(ratingOf[duel.gameId]), seconds = duelLength(duel);
    const xs = duel.rounds.map((_, i) => ((i + 1) / duel.rounds.length * HP_WIDTH).toFixed(1));
    return `<div class="pt-drow" data-game="${escapeHtml(duel.gameId)}" tabindex="0" role="button" title="show this duel on the map">
      <span class="pt-cname" title="${escapeHtml(duel.map)}">${when(duel.time)}<small>${count(duel.rounds.length, 'round')}${seconds ? ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : ''}</small></span>
      <svg viewBox="0 0 160 32" class="pt-hp" aria-hidden="true">${xs.slice(0, -1).map(x => `<line x1="${x}" y1="0" x2="${x}" y2="31" class="pt-hptick"/>`).join('')}
        <line x1="0" y1="30.5" x2="${xs.at(-1)}" y2="30.5" class="pt-hp0"/><polyline points="${hpLine(duel, 'theirHp', xs)}" stroke="${palette.pink}"/><polyline points="${hpLine(duel, 'myHp', xs)}" stroke="${palette.mint}"/></svg>
      <span class="pt-opp">${ratingsVs(duel)}</span>
      <b class="tabular ${tone(change)}">${signed(change)}</b></div>`;
  }
  function renderDuelPage() {
    duelPage = pager('duel-pages', duelRows.length, DUEL_PAGE_SIZE, duelPage, page => { duelPage = page; renderDuelPage(); });
    const focused = document.activeElement?.closest?.('#pt-duels [data-game]')?.dataset.game; // a keyboard user keeps their place
    const pageRows = duelRows.slice(duelPage * DUEL_PAGE_SIZE, (duelPage + 1) * DUEL_PAGE_SIZE);
    el('duels').innerHTML = pageRows.map(duelRow).join('') || scopeEmpty();
    el('duels').style.setProperty('--rows', Math.min(DUEL_PAGE_SIZE, Math.max(1, duelRows.length))); // a full page tall, so flipping to the last page doesn't jump
    if (focused) [...el('duels').querySelectorAll('[data-game]')].find(row => row.dataset.game === focused)?.focus({ preventScroll: true });
    markSelection();
  }

  // patterns: guess time, rating gap and guessing first, for the scope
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

  // ---------- selection: a context (a duel or a country) and maybe one round in focus ----------
  // one color per player everywhere a duel is drawn: you mint, them pink (the hp lines in duel history, the guess pins
  // and lines on the map, the dots in the round panel)
  const playerDot = who => `<i class="pt-pin pt-pin-${who}"></i>`;
  const firstBadge = who => `<i class="pt-fbadge pt-fb-${who}" title="guessed first">F</i>`; // next to the score of whoever guessed first
  const closeButton = `<button class="pt-pclose" data-unpick aria-label="close" title="close (esc)">${ICON.x}</button>`;
  // the panel, whatever is picked: a head (a way back, the title, one line of facts), a row of quiet links, then
  // numbers and a table. it never wraps into a wall of buttons
  const panelHead = (title, meta, back = '') => `<div class="pt-phead">${back ? `<button type="button" class="pt-back" data-unpick title="back (esc)">${ICON['chevron-left']}${back}</button>` : ''}
    <div class="pt-ptitle">${title}</div><span class="pt-label">${meta}</span></div>`;
  const panelLinks = links => `<div class="pt-plinks">${links.join('')}</div>`;
  const outLink = (href, label, title) => `<a class="pt-plink" target="_blank" rel="noopener" href="${href}" title="${title}">${label}${ICON['arrow-up-right']}</a>`;
  const gameLink = gameId => outLink(`https://www.geoguessr.com/duels/${encodeURIComponent(gameId)}/summary`, 'geoguessr', 'this duel on geoguessr');
  const showPanel = (kind, html) => {
    el('detail').classList.remove('pt-idle');
    el('pinfo').className = `pt-pinfo pt-${kind}`;
    el('pinfo').innerHTML = html + closeButton;
    el('detail').scrollTop = 0; // a new pick starts at its top, not wherever the last one was scrolled
  };
  // nothing picked: the hint, plus a line on why the last pick went, if it went on its own
  const showIdle = (note = '') => { el('detail').classList.add('pt-idle'); el('dnote').textContent = note; el('dnote').hidden = !note; };
  const bookmarkButton = round => bookmarks.has(roundKey(round))
    ? `<button class="pt-plink pt-marked" type="button" data-bookmark title="remove bookmark (b)">${ICON.star}bookmarked</button>`
    : `<button class="pt-plink" type="button" data-bookmark title="save it for a practice map (b)">${ICON.star}bookmark</button>`;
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
  const damageCell = duelRound => { // '+479', '−1,064 ×2'
    const gap = duelRound.myScore - duelRound.theirScore, multiplier = multiplierOf(duelRound);
    return `<span class="${tone(gap)}">${gap ? (gap > 0 ? '+' : '−') + formatInt(Math.abs(gap) * multiplier) : '0'}</span>${multiplier > 1 ? `<span class="pt-dim pt-mult"> ×${multiplier}</span>` : ''}`;
  };
  // what a round did to the duel, in one line: 'won the round · dealt 750' / 'lost the round · took 852 (568 × 1.5)'
  const verdict = duelRound => {
    const gap = duelRound.myScore - duelRound.theirScore, multiplier = multiplierOf(duelRound), damage = formatInt(Math.abs(gap) * multiplier);
    const how = multiplier > 1 ? ` <span class="pt-dim">(${formatInt(Math.abs(gap))} × ${multiplier})</span>` : '';
    return gap > 0 ? `<span class="pt-pos">won the round</span> · dealt ${damage}${how}` : gap < 0 ? `<span class="pt-neg">lost the round</span> · took ${damage}${how}` : '<span class="pt-dim">tied the round</span>';
  };
  // a two-column table, you against them, the better number of each row in bold
  const versus = (rows, solo) => `<div class="pt-tablewrap pt-rtable pt-vtable"><table><thead><tr><th></th><th class="pt-num">${playerDot('me')}you</th>${solo ? '' : `<th class="pt-num">${playerDot('them')}them</th>`}</tr></thead>
    <tbody>${rows.map(([label, mine, theirs, better]) => `<tr><td class="pt-dim">${label}</td><td class="pt-num${better === 'me' ? ' pt-best' : ''}">${mine}</td>${solo ? '' : `<td class="pt-num${better === 'them' ? ' pt-best' : ''}">${theirs}</td>`}</tr>`).join('')}</tbody></table></div>`;
  // a round: where and when, what it did to the duel, then you against them
  function showRound(round) {
    selectedRound = round;
    const duel = duelOf[round.gameId], duelRound = duelRoundOf(round), index = (round.number || 1) - 1;
    const streetView = `https://www.google.com/maps/@?api=1&map_action=pano&pano=${encodeURIComponent(round.pano || '')}&viewpoint=${round.lat},${round.lng}&heading=${round.heading || 0}`;
    const better = (a, b, lowWins = false) => a == null || b == null || a === b ? '' : (a > b) !== lowWins ? 'me' : 'them';
    const hp = key => {
      if (!duelRound || duelRound[key] == null) return '–';
      const before = index ? duel.rounds[index - 1][key] : duel.startHp, after = Math.max(0, duelRound[key]);
      return after < before ? `<span class="pt-dim">${formatInt(before)} →</span> <span class="pt-neg">${formatInt(after)}</span>` : formatInt(after);
    };
    const theirKm = duelRound?.theirLat != null ? kmBetween(round.lat, round.lng, duelRound.theirLat, duelRound.theirLng) : null;
    const rows = [
      ['score', `${duelRound?.first === 1 ? firstBadge('me') : ''}${round.score >= 5000 ? STAR : ''}${formatInt(round.score)}`, duelRound && `${duelRound.first === 0 ? firstBadge('them') : ''}${formatInt(duelRound.theirScore)}`, better(round.score, duelRound?.theirScore)],
      ['off by', `${formatInt(round.km)} km`, theirKm == null ? 'no guess' : `${formatInt(theirKm)} km`, better(round.km, theirKm, true)],
      ...(duelRound ? [['hp after', hp('myHp'), hp('theirHp'), '']] : []),
    ];
    const back = selectedGame ? 'all rounds' : selectedCountry ? countryName(selectedCountry) : '';
    showPanel('round', panelHead(`${flag(round.country)}${clip(countryName(round.country), countryName(round.country))}`,
      `${round.number ? `round ${round.number} · ` : ''}${when(round.time)} · ${escapeHtml(round.mode)} · ${round.seconds} s to guess`, back)
      + panelLinks([bookmarkButton(round), outLink(streetView, 'street view', 'the location in google street view'), gameLink(round.gameId)])
      + (duelRound ? `<p class="pt-verdict">${verdict(duelRound)}</p>` : '')
      + versus(rows, !duelRound)
      + (duelRound?.first != null ? `<p class="pt-meta">${firstBadge(duelRound.first ? 'me' : 'them')}guessed first, which starts the countdown</p>` : ''));
    drawSelection();
  }
  // a round as a row in the panel's tables: click it to put it in focus
  const roundRowAttrs = round => round ? ` data-key="${escapeHtml(roundKey(round))}" tabindex="0" role="button" title="show this round"` : '';
  // a whole duel: its numbers, then every round as a row, like geoguessr's own summary
  function showGame() {
    const duel = duelOf[selectedGame], change = ratingChange(ratingOf[selectedGame]), scores = (roundsOf[selectedGame] || []).map(round => round.score);
    if (!duel) return;
    const roundAt = Object.fromEntries((roundsOf[selectedGame] || []).map(round => [round.number, round]));
    const rows = duel.rounds.map((d, i) => {
      const round = roundAt[i + 1], better = d.myScore > d.theirScore ? 'me' : d.myScore < d.theirScore ? 'them' : '';
      return `<tr${roundRowAttrs(round)}><td class="pt-dim">${i + 1}</td>
        <td>${round ? `<span class="pt-cell" title="${countryName(round.country)}">${flag(round.country)}</span>` : '<span class="pt-dim" title="you didn\'t guess">–</span>'}</td>
        <td class="pt-num${better === 'me' ? ' pt-best' : ''}">${d.first === 1 ? firstBadge('me') : ''}${formatInt(d.myScore)}</td>
        <td class="pt-num${better === 'them' ? ' pt-best' : ''}">${d.first === 0 ? firstBadge('them') : ''}${formatInt(d.theirScore)}</td>
        <td class="pt-num">${damageCell(d)}</td></tr>`;
    }).join('');
    showPanel('game', panelHead(`${when(duel.time)}<span class="pt-pres ${duel.win ? 'pt-pos' : 'pt-neg'}">${duel.win ? 'won' : 'lost'}</span>`,
      `${escapeHtml(duel.mode)} · ${count(duel.rounds.length, 'round')} · <span class="pt-opp">${ratingsVs(duel)}</span>`)
      + panelLinks([gameLink(duel.gameId)])
      + `<div class="pt-pstats">${[stat('rating', signed(change), tone(change)), stat('avg score', scores.length ? formatInt(mean(scores)) : '–'), stat('guessed first', firstShare(duel.rounds))].join('')}</div>
      <div class="pt-tablewrap pt-rtable"><table><thead><tr><th>#</th><th></th><th class="pt-num">${playerDot('me')}you</th><th class="pt-num">${playerDot('them')}them</th><th class="pt-num" title="damage, + dealt and − taken">dmg</th></tr></thead><tbody>${rows}</tbody></table></div>`);
  }
  // a country: its numbers in this scope, then its rounds, worst first
  function showCountry() {
    const x = view.countries.find(country => country.code === selectedCountry), list = countryRounds(), percent = v => v == null ? '–' : Math.round(100 * v) + '%';
    if (!x) return;
    const rows = list.map(round => `<tr${roundRowAttrs(round)}><td>${shortDate(round.time)}</td>
      <td class="pt-num">${round.score >= 5000 ? STAR : ''}${formatInt(round.score)}</td><td class="pt-num pt-dim">${formatInt(round.km)} km</td></tr>`).join('');
    showPanel('country', panelHead(`${flag(x.code)}${clip(countryName(x.code), countryName(x.code))}`, `${count(x.n, 'round')} · ${scopeWords()}`)
      + `<div class="pt-pstats">${[stat('avg score', formatInt(x.avg)), stat('right country', percent(x.hit)), stat('rounds won', percent(x.roundWin)),
        stat('4,500+', percent(x.good)), stat('region miss', x.region == null ? '–' : formatInt(x.region) + ' km'), stat('points lost', formatInt(x.lost))].join('')}</div>
      <div class="pt-tablewrap pt-rtable"><table><thead><tr><th>your rounds, worst first</th><th class="pt-num">score</th><th class="pt-num">off by</th></tr></thead><tbody>${rows}</tbody></table></div>`);
  }
  const showContext = (fly = true) => {
    selectedGame ? showGame() : showCountry();
    drawSelection();
    if (fly) selectedGame ? focusGame() : focusCountry();
  };
  // a new context: every view shows it (the map shows only its rounds, its rows light up, duel history pages to it)
  function setContext(game, country) {
    selectedGame = game; selectedCountry = country; selectedRound = null;
    const at = duelRows.findIndex(duel => duel.gameId === game);
    if (at >= 0 && Math.floor(at / DUEL_PAGE_SIZE) !== duelPage) { duelPage = Math.floor(at / DUEL_PAGE_SIZE); renderDuelPage(); }
    renderMap();
  }
  // the same thing again steps back
  const selectGame = id => selectedGame === id && !selectedRound ? deselect() : (setContext(id, ''), showContext());
  const selectCountry = code => selectedCountry === code && !selectedRound ? deselect() : (setContext('', code), showContext());
  // a round: its context stays if it's in it (a duel's round, a country's round); otherwise its duel becomes the context.
  // a round with no duel row (older saves) is just itself
  function pickRound(round) {
    if (round === selectedRound) return deselect();
    if (round.gameId !== selectedGame && !(selectedCountry && (round.country || '') === selectedCountry)) setContext(duelOf[round.gameId] ? round.gameId : '', '');
    showRound(round); focusRound(round);
  }
  // every row that stands for the selection lights up, wherever it is: duel rows, country rows, round rows
  function markSelection() {
    const key = selectedRound && roundKey(selectedRound);
    root.querySelectorAll('[data-game],[data-country],[data-key]').forEach(row => row.classList.toggle('pt-on',
      row.dataset.game ? row.dataset.game === selectedGame : row.dataset.country ? row.dataset.country === selectedCountry : row.dataset.key === key));
  }
  // both guesses of a round, as [lngLat, color]: each drawn on the short way round from the location
  const guessesOf = round => {
    const d = duelRoundOf(round);
    return [round.guessLat != null && [guessPoint(round), palette.mint], d?.theirLat != null && [[near(round.lng, d.theirLng), d.theirLat], palette.pink]].filter(Boolean);
  };
  // the focused round gets a ring. guesses get a pin and a line in that player's color: every round of a picked duel
  // (a handful), otherwise only the focused round (a country's dozens of lines would be a tangle). drawn under the dots
  // so every dot stays clickable
  function drawSelection() {
    const round = selectedRound, shown = selectedGame ? contextRounds() : round ? [round] : [];
    const big = !!selectedGame; // a duel's dots are the numbered size
    put('ring', round ? [point([round.lng, round.lat], { c: round.score >= 5000 ? 'transparent' : dotColor(round), r: round.score >= 5000 ? (big ? 13 : 7.5) : big ? 10.5 : 6.5 })] : []);
    const lines = [], pins = [];
    for (const r of shown) {
      const focus = !round || r === round;
      for (const [lngLat, c] of guessesOf(r)) {
        lines.push({ type: 'Feature', properties: { c, o: focus ? .9 : .35, w: focus ? 2 : 1.25 }, geometry: { type: 'LineString', coordinates: [[r.lng, r.lat], lngLat] } });
        pins.push(point(lngLat, { c, r: focus ? 4.5 : 3.5 }));
      }
    }
    put('lines', lines); put('guesses', pins);
    renderLegend();
    markSelection();
  }
  // the legend follows what's drawn: the distance ramp while the dots are colored by it, a key for the players once guesses are drawn
  function renderLegend() {
    const guesses = selectedGame || selectedRound;
    el('legend').title = guesses ? '' : 'how far off you were';
    el('legend').innerHTML = guesses
      ? `<span class="pt-meta">${playerDot('me')}your guess</span><span class="pt-meta">${playerDot('them')}their guess</span><span class="pt-meta"><i class="pt-pin pt-pin-loc"></i>location</span>`
      : `<span class="pt-meta">2,500+ km</span><span class="pt-ramp"></span><span class="pt-meta">150 km</span><span class="pt-meta pt-gold">${STAR}5k</span>`;
  }
  // the duel row's entry for a round (scores, hp, multiplier, their guess)
  const duelRoundOf = round => round.number ? duelOf[round.gameId]?.rounds[round.number - 1] : null;
  function deselect() { // one step back: a round in a context → the context → nothing
    if (selectedRound && (selectedGame || selectedCountry)) { selectedRound = null; return showContext(); }
    selectedGame = selectedCountry = ''; selectedRound = null;
    showIdle();
    renderMap();
  }
  // the map's camera. stepping with the keys pans (never zooms) to a round whose location is off screen.
  // a round: the location and both guesses, centered, at a medium zoom (a country or two across).
  // a duel: all its rounds and guesses. a country: its rounds
  const roundPoints = round => [[round.lng, round.lat], ...guessesOf(round).map(([lngLat]) => lngLat)];
  const focusRound = round => fit(roundPoints(round), 4, .3);
  const focusGame = () => fit((roundsOf[selectedGame] || []).flatMap(roundPoints), 5, .08);
  const focusCountry = () => fit(countryRounds().map(round => [round.lng, round.lat]), 5, .15);
  // ← →: a context cycles overview → its first round → … → its last → overview, both ways. otherwise every round in
  // scope in time order, stopping at either end
  function stepRound(step) {
    if (!selectedRound && !selectedGame && !selectedCountry) return false; // nothing picked: the keys belong to the page
    const context = contextRounds(), stops = context.length ? context : mapRounds, i = selectedRound ? stops.indexOf(selectedRound) : -1;
    if (context.length) {
      const count = stops.length + 1, next = ((i + 1 + step) % count + count) % count - 1; // -1: the overview
      if (next < 0) { selectedRound = null; showContext(); return true; }
      showRound(stops[next]); focusRound(stops[next]);
      return true;
    }
    const next = stops[i + step];
    if (next) { showRound(next); focusRound(next); }
    return true;
  }
  // the map and the lists light each other up: a row under the pointer (or focused) lights its dots, a dot lights its rows
  let lit = [];
  const lightDots = test => {
    if (!map?.getSource('pts')) return;
    for (const i of lit) map.setFeatureState({ source: 'pts', id: i }, { hover: false });
    lit = test ? mapRounds.flatMap((round, i) => test(round) ? [i] : []) : [];
    for (const i of lit) map.setFeatureState({ source: 'pts', id: i }, { hover: true });
    // everything else goes grey while something is lit, like the calendar days outside the period
    if (map.getLayer('dots')) map.setPaintProperty('dots', 'circle-color', lit.length ? ['case', HOVER, ['get', 'c'], token('subtle')] : ['get', 'c']);
    if (map.getLayer('dots')) map.setPaintProperty('dots', 'circle-opacity', lit.length ? ['case', ['==', ['get', 'g'], 1], 0, HOVER, 1, .45] : ['case', ['==', ['get', 'g'], 1], 0, 1]);
  };
  const rowTest = row => !row ? null : row.dataset.game ? round => round.gameId === row.dataset.game
    : row.dataset.country ? round => (round.country || '') === row.dataset.country : round => roundKey(round) === row.dataset.key;
  const lightRows = round => {
    root.querySelectorAll('.pt-lit').forEach(row => row.classList.remove('pt-lit'));
    if (round) root.querySelectorAll(`.pt-views [data-game="${CSS.escape(round.gameId)}"],.pt-views [data-key="${CSS.escape(roundKey(round))}"],.pt-views [data-country="${CSS.escape(round.country || '-')}"]`)
      .forEach(row => row.classList.add('pt-lit'));
  };
  // esc steps back one thing at a time: a popup, options, the focused round, the context, then closes pinsight
  const escape = () => {
    const info = root.querySelector('details.pt-info[open]');
    if (info) return info.removeAttribute('open'), true;
    if (!el('opts').hidden) return setOptionsOpen(false), true;
    if (!el('detail').classList.contains('pt-idle')) return deselect(), true;
    return send({ pt: 'close' }), true;
  };
  // ↑ ↓ pick the previous / next row of a list, and the selection follows (like a list box). from the focused row, or
  // else from the open tab's picked row; with neither, they scroll as usual
  const ROW_KINDS = ['game', 'country', 'key', 'month'];
  const moveInList = (target, step) => {
    const from = target.closest?.('[data-list] [tabindex="0"]') || root.querySelector('.pt-panel:not([hidden]) [data-list] .pt-on');
    const list = from?.closest('[data-list]'), rows = list ? [...list.querySelectorAll('[tabindex="0"]')] : [], i = rows.indexOf(from);
    if (i < 0) return false;
    const next = rows[Math.max(0, Math.min(rows.length - 1, i + step))], kind = ROW_KINDS.find(name => next.dataset[name] != null);
    if (next === from || !kind) return true;
    activate(next);
    // picking can redraw the list (a new page, a new period): focus the row for the same thing in the list as it is now
    el(list.id.slice(3)).querySelector(`[data-${kind}="${CSS.escape(next.dataset[kind])}"]`)?.focus();
    return true;
  };
  const onKey = event => {
    if (closed || root.classList.contains('pt-away') || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape' && !el('syncpop').hidden) return; // the sync panel closes itself (userscript side)
    const typing = event.target.closest?.('input,textarea,select');
    if (typing && event.key !== 'Escape') return;
    if (event.target.closest?.('[role=tablist]') && event.key !== 'Escape') return; // the tabs have their own keys
    const handled = event.key === 'Escape' ? (typing ? (event.target.blur(), scroller.focus({ preventScroll: true }), true) : escape())
      : event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? stepRound(event.key === 'ArrowRight' ? 1 : -1)
      : event.key === 'ArrowUp' || event.key === 'ArrowDown' ? moveInList(event.target, event.key === 'ArrowDown' ? 1 : -1)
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
  // auto import lives in options; the top bar only says so when it's off, since that's when it matters
  const showLogging = () => {
    el('log').hidden = data.loggingOn;
    root.querySelectorAll('[data-log]').forEach(button => button.classList.toggle('pt-on', button.dataset.log === String(+data.loggingOn)));
  };
  const setLogging = on => { if (on !== data.loggingOn) { send({ pt: 'toggleLogging' }); data.loggingOn = on; } showLogging(); };
  showLogging();
  el('log').onclick = () => setLogging(true);
  root.querySelectorAll('[data-log]').forEach(button => button.onclick = () => setLogging(button.dataset.log === '1'));
  el('close').onclick = () => send({ pt: 'close' });
  // a segmented control: one button per value, the picked one highlighted (starting with the current value)
  const segmented = (attribute, current, onPick) => {
    const buttons = root.querySelectorAll(`[${attribute}]`), highlight = value => buttons.forEach(button => button.classList.toggle('pt-on', button.getAttribute(attribute) === value));
    highlight(String(current));
    buttons.forEach(button => button.onclick = () => { highlight(button.getAttribute(attribute)); onPick(button.getAttribute(attribute)); });
  };
  // the scope: a new one starts every list from its first page
  const rescope = change => { change(); duelPage = tablePage = practicePage = 0; renderAll(); savePrefs(); };
  el('modes').onclick = event => { const pill = event.target.closest('[data-pickmode]'); if (pill) rescope(() => { mode = pill.dataset.pickmode; }); };
  // a unit picks its current period; the one that's already picked goes back to now
  root.querySelectorAll('[data-unit]').forEach(button => button.onclick = () => setPeriod({ unit: button.dataset.unit, back: 0 }));
  el('older').onclick = () => setPeriod({ ...period, back: period.back + 1 });
  el('newer').onclick = () => setPeriod({ ...period, back: Math.max(0, period.back - 1) });
  root.querySelectorAll('[data-result]').forEach(button => button.onclick = () => rescope(() => { result = button.dataset.result; }));
  root.querySelectorAll('[data-opp]').forEach(button => button.onclick = () => rescope(() => { opponent = button.dataset.opp; }));
  const clearFilters = () => rescope(() => { result = 'all'; opponent = 'any'; });
  el('clear').onclick = clearFilters;
  // the duel filters sit behind one button, so the bar stays one row; its label says what's on
  segmented('data-prog', progressViewPicked, value => { progressViewPicked = value; renderProgress(); savePrefs(); });
  segmented('data-datefmt', dateFmt, value => { dateFmt = value; savePrefs(); });
  segmented('data-calcolor', calendarColors, value => { calendarColors = value; renderActivity(); savePrefs(); });
  segmented('data-practice', practiceSource, value => { practiceSource = value; practicePage = 0; renderPractice(); savePrefs(); });
  segmented('data-ccm', countryMetric, value => { countryMetric = value; renderBestWorst(); savePrefs(); });
  segmented('data-cb', +data.colorblind, value => { root.classList.toggle('pt-cb', value === '1'); send({ pt: 'colorblind', on: value === '1' }); forgetCharts(); activityKey = null; renderAll(); });

  // tabs (wai-aria tabs, activated on focus: every panel is already drawn). ← → home end move between them
  const tabButtons = [...root.querySelectorAll('[role=tab]')], tabScroll = {}; // each tab keeps its own scroll position
  function setTab(name, focus = false) {
    tab = name;
    for (const button of tabButtons) {
      const on = button.dataset.tab === name;
      button.setAttribute('aria-selected', on); button.tabIndex = on ? 0 : -1;
      el('panel-' + button.dataset.tab).hidden = !on;
      if (on && focus) button.focus();
    }
    scroller.scrollTop = tabScroll[name] || 0;
  }
  setTab(tab);
  el('tabs').onclick = event => { const button = event.target.closest('[role=tab]'); if (button) { setTab(button.dataset.tab); savePrefs(); } };
  el('tabs').onkeydown = event => {
    const i = tabButtons.findIndex(button => button.dataset.tab === tab), n = tabButtons.length;
    const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n, Home: 0, End: n - 1 }[event.key];
    if (next == null) return;
    event.preventDefault(); setTab(tabButtons[next].dataset.tab, true); savePrefs();
  };
  scroller.addEventListener('scroll', () => { tabScroll[tab] = scroller.scrollTop; }, { passive: true });

  // options: a sheet over the views, opened from the top bar
  function setOptionsOpen(open) {
    el('opts').hidden = !open; el('gear').setAttribute('aria-expanded', open); el('gear').classList.toggle('pt-on', open);
    (open ? el('opts').querySelector('button,[tabindex]') : el('gear')).focus({ preventScroll: true });
  }
  el('gear').onclick = () => setOptionsOpen(el('opts').hidden);
  el('opts-close').onclick = () => setOptionsOpen(false);

  // one set of rules for every row that stands for something, wherever it is: a duel picks the duel, a country picks
  // the country, a round picks the round, a calendar day or a month picks the period. enter and space do the same
  const activate = target => {
    const row = target.closest('[data-game],[data-country],[data-key],[data-day],[data-month],[data-unpick],[data-bookmark],[data-act]');
    if (!row) return false;
    if (row.dataset.game) selectGame(row.dataset.game);
    else if (row.dataset.country) selectCountry(row.dataset.country);
    else if (row.dataset.key) { if (roundOf[row.dataset.key]) pickRound(roundOf[row.dataset.key]); }
    else if (row.dataset.day) pickDay(row);
    else if (row.dataset.month) setPeriod({ unit: 'month', back: +row.dataset.month });
    else if (row.hasAttribute('data-unpick')) deselect();
    else if (row.hasAttribute('data-bookmark')) toggleBookmark(selectedRound);
    else if (row.dataset.act === 'clear') clearFilters();
    return true;
  };
  root.addEventListener('click', event => {
    root.querySelectorAll('details.pt-info[open]').forEach(details => details.contains(event.target) || details.removeAttribute('open')); // the chart's info popup
    if (!el('opts').hidden && !event.target.closest('#pt-opts,#pt-gear')) setOptionsOpen(false);
    activate(event.target);
  });
  root.addEventListener('keydown', event => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('[role=button]:not(button)') && activate(event.target)) event.preventDefault();
  });
  const hoverRow = event => {
    const row = event.target.closest?.('[data-game],[data-country],[data-key]');
    lightDots(row && !row.closest('.pt-detail') && rowTest(row)); // the panel's own rows are already the bright ones
  };
  for (const [type, handler] of [['mouseover', hoverRow], ['focusin', hoverRow], ['mouseleave', () => lightDots(null)], ['focusout', () => lightDots(null)]]) el('views').addEventListener(type, handler);
  el('detail').addEventListener('mouseover', event => { const row = event.target.closest('[data-key]'); lightDots(row && rowTest(row)); });
  el('detail').addEventListener('mouseleave', () => lightDots(null));
  root.querySelectorAll('th[data-s]').forEach(th => th.onclick = () => { // click again to flip
    sortDir = sortBy === th.dataset.s ? -sortDir : 1; sortBy = th.dataset.s; tablePage = 0;
    renderCountryTable(); savePrefs();
  });
  el('below').onchange = () => {
    const n = Math.round(+el('below').value);
    if (n > 0) { practiceBelow = n; savePrefs(); }
    practicePage = 0; renderPractice();
  };
  el('n').onchange = () => {
    const n = Math.round(+el('n').value);
    if (n > 0) { practiceCount = n; savePrefs(); }
    renderPractice(); // shows what's actually exported (a typo or 0 snaps back)
  };

  const practiceMap = () => { // map name: "NMPZ Worst 50 (11/01/26 - 11/30/26)": mode, source, rounds, then the dates of the first and last round in it (utc, in the format from options). the practice overlay recognizes it
    const order = dateFmt === 'auto' ? new Intl.DateTimeFormat(undefined).formatToParts(new Date(2026, 10, 30)).map(part => part.type).filter(type => ['day', 'month', 'year'].includes(type)) : dateFmt === 'dmy' ? ['day', 'month', 'year'] : dateFmt === 'ymd' ? ['year', 'month', 'day'] : ['month', 'day', 'year'];
    const stamp = seconds => {
      const d = new Date(seconds * 1e3), two = x => String(x).padStart(2, '0'), part = { day: two(d.getUTCDate()), month: two(d.getUTCMonth() + 1), year: order[0] === 'year' ? d.getUTCFullYear() : two(d.getUTCFullYear() % 100) };
      return order.map(type => part[type]).join(order[0] === 'year' ? '-' : '/');
    };
    const times = worst.map(round => round.time), source = practiceSource === 'below' ? 'Under ' + practiceBelow : practiceSource === 'bookmarked' ? 'Bookmarked' : 'Worst';
    const label = { moving: 'Moving', nm: 'NM', nmpz: 'NMPZ' }[mode] || 'All modes', dates = times.length ? `${stamp(Math.min(...times))} - ${stamp(Math.max(...times))}` : 'no rounds';
    const name = `${label} ${source} ${worst.length} (${dates})`;
    return { name: name.replace(/\//g, '-'), coordinates: worst.map(round => ({ lat: round.lat, lng: round.lng, heading: round.heading, pitch: round.pitch, zoom: round.zoom, panoId: round.pano })) };
  };
  el('export').onclick = () => { const { name, coordinates } = practiceMap(); download(`${name}.json`, { name, customCoordinates: coordinates }); };
  el('make').onclick = () => { const { name, coordinates } = practiceMap(); send({ pt: 'makeMap', name, coordinates }); };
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
  const loadFont = () => {
    if (document.getElementById('pt-font') || !document.head) return;
    const font = document.createElement('link');
    font.id = 'pt-font';
    font.rel = 'stylesheet';
    font.href = 'https://cdn.jsdelivr.net/npm/@fontsource-variable/geist@5.3.0/index.css';
    document.head.append(font);
  };
  loadFont();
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
        const star = new Path2D(/ d="([^"]+)"/.exec(ICON.star)[1]); // lucide's star, on its 24px grid
        context.translate(4, 4); context.scale(1.5, 1.5); // 36px of the 44, leaving room for the outline
        context.fillStyle = token('p-gold'); context.fill(star);
        context.lineJoin = 'round'; context.lineWidth = 2; context.strokeStyle = '#fff'; context.stroke(star);
        newMap.addImage('pt-star', context.getImageData(0, 0, size, size), { pixelRatio: 2 });
      });
      const hover = id => {
        if (shared.hover !== id) { if (shared.hover != null) setHover(shared.hover, false); if (id != null) setHover(id, true); shared.hover = id; shared.hovered?.(id); }
        newMap.getCanvas().style.cursor = id == null ? '' : 'pointer';
      };
      newMap.on('mousemove', event => hover(hit(event.point)?.id ?? null));
      newMap.on('mouseout', () => hover(null));
    } else { el('gmap').append(window.__pinsightMap.container); window.__pinsightMap.map.resize(); }
    map = window.__pinsightMap.map;
    window.__pinsightMap.app = appId;
    window.__pinsightMap.pick = i => mapRounds[i] && pickRound(mapRounds[i]); // the same dot again: one step back
    window.__pinsightMap.hovered = i => lightRows(mapRounds[i]);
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
<div class="pt-app">
  <header class="pt-top">
    <div class="pt-brand"><span class="pt-logo">pinsight</span><span class="pt-slash">/</span><span id="pt-nick"></span></div>
    <div class="pt-row">
      <button class="pt-chip pt-off" type="button" id="pt-log" title="pinsight isn't saving your duels as you play. click to turn it back on" hidden>auto import off</button>
      <div class="pt-syncwrap"><button class="pt-chip" id="pt-syncchip" aria-haspopup="dialog" aria-expanded="false"></button>
        <div class="pt-pop" id="pt-syncpop" role="dialog" aria-label="sync" hidden><header class="pt-ch"><h3>sync</h3><span class="pt-meta">optional</span></header><div class="pt-syncbox" id="pt-sync"></div></div></div>
      <button class="pt-btn" type="button" id="pt-import" title="grabs your ranked duels from the last 3 months">import duels</button>
      <button class="pt-iconbtn" type="button" id="pt-gear" aria-haspopup="dialog" aria-expanded="false" aria-controls="pt-opts" aria-label="options" title="options">${icon('settings')}</button>
      <button class="pt-iconbtn" type="button" id="pt-close" aria-label="close" title="close (\`)">${icon('x')}</button>
    </div>
  </header>

  <div class="pt-scope" role="group" aria-label="what the dashboard counts">
    <div class="pt-modes" id="pt-modes" role="radiogroup" aria-label="mode"></div>
    <div class="pt-row pt-period">
      <div class="pt-seg" role="group" aria-label="period"><button type="button" data-unit="day" title="one day, from 00:00 utc">day</button><button type="button" data-unit="week" title="from monday 00:00 utc">week</button><button type="button" data-unit="month" title="from the 1st of the month, utc">month</button><button type="button" data-unit="90">90d</button><button type="button" data-unit="all">all</button></div>
      <div class="pt-seg pt-stepper" id="pt-step"><button type="button" id="pt-older" aria-label="earlier" title="earlier">${icon('chevron-left')}</button><span class="pt-mname tabular" id="pt-period-name" aria-live="polite"></span><button type="button" id="pt-newer" aria-label="later" title="later">${icon('chevron-right')}</button></div>
    </div>
    <div class="pt-row pt-filters">
      <div class="pt-seg" role="group" aria-label="result"><button type="button" data-result="all">all</button><button type="button" data-result="win">wins</button><button type="button" data-result="loss">losses</button></div>
      <div class="pt-seg" role="group" aria-label="opponent"><button type="button" data-opp="any" title="any opponent">any</button><button type="button" data-opp="higher" title="opponents rated above you">higher</button><button type="button" data-opp="lower" title="opponents rated below you">lower</button></div>
      <button class="pt-clearbtn" type="button" id="pt-clear" title="clear filters">clear</button>
    </div>
  </div>

  <div class="pt-body">
    <section class="pt-views" id="pt-views" aria-label="stats">
      <div class="pt-tabbar"><div class="pt-tabs" id="pt-tabs" role="tablist" aria-label="views">
        <button type="button" role="tab" data-tab="overview" id="pt-tab-overview" aria-controls="pt-panel-overview">overview</button><button type="button" role="tab" data-tab="countries" id="pt-tab-countries" aria-controls="pt-panel-countries">countries</button><button type="button" role="tab" data-tab="calendar" id="pt-tab-calendar" aria-controls="pt-panel-calendar">calendar</button><button type="button" role="tab" data-tab="practice" id="pt-tab-practice" aria-controls="pt-panel-practice">practice</button>
      </div><span class="pt-meta tabular pt-stat" id="pt-stat" role="status">loading…</span></div>
      <div class="pt-scroller" tabindex="-1">

      <div class="pt-panel" role="tabpanel" id="pt-panel-overview" aria-labelledby="pt-tab-overview">
        <article class="pt-card">
          <header class="pt-ch"><h3 id="pt-elo-title">ranked rating</h3><span class="pt-tag" id="pt-elo-tag" hidden title="a rating line over some of your duels means nothing, so this follows the mode and period only">all results</span></header>
          <div class="pt-row pt-base"><div class="pt-xl tabular" id="pt-elo-now">–</div><div class="pt-muted tabular" id="pt-elo-d"></div></div>
          <div class="pt-duo" id="pt-elo-foot"></div>
        </article>
        <article class="pt-card pt-kpis" id="pt-stats"></article>
        <article class="pt-card">
          <header class="pt-ch"><div class="pt-row pt-titled"><h3>progress</h3><details class="pt-info"><summary aria-label="about this chart" title="about this chart">${icon('info')}</summary><div class="pt-tip">
              <p>each point is one duel, spaced evenly rather than by date.</p>
              <p><b>dotted lines</b> mean your rating changed between two duels, usually from decay, a new season, or a duel pinsight missed. it doesn't count as a win or loss.</p></div></details>
              <span class="pt-tag" id="pt-prog-tag" hidden title="a rating line over some of your duels means nothing, so this follows the mode and period only">all results</span></div>
            <div class="pt-seg pt-sm"><button type="button" data-prog="rating">mode rating</button><button type="button" data-prog="overall">overall</button><button type="button" data-prog="score">avg score</button><button type="button" data-prog="winrate">win rate</button></div></header>
          <div class="pt-chart"><canvas id="pt-prog"></canvas><p class="pt-overlay" id="pt-prog-empty" hidden><span></span></p></div>
        </article>
        <article class="pt-card">
          <header class="pt-ch"><h3>duel history</h3>
            <div class="pt-row"><div class="pt-row pt-key"><i class="pt-pin pt-pin-me"></i><span class="pt-meta">you</span><i class="pt-pin pt-pin-them"></i><span class="pt-meta">them</span></div>
            <div class="pt-pager" id="pt-duel-pages" hidden></div></div></header>
          <div id="pt-duels" data-list></div>
        </article>
        <article class="pt-card"><header class="pt-ch"><h3>avg score by guess time</h3><span class="pt-meta" id="pt-gt-meta"></span></header><div id="pt-gt"></div></article>
        <article class="pt-card"><header class="pt-ch"><h3>win rate by rating gap</h3><span class="pt-meta">their rating vs yours</span></header><div id="pt-gap"></div></article>
        <article class="pt-card"><header class="pt-ch"><h3>who guessed first</h3><span class="pt-meta">the first guess starts the countdown</span></header><div id="pt-first"></div></article>
      </div>

      <div class="pt-panel" role="tabpanel" id="pt-panel-countries" aria-labelledby="pt-tab-countries" hidden>
        <article class="pt-card">
          <header class="pt-ch"><h3>best and worst by</h3><div class="pt-seg pt-sm"><button type="button" data-ccm="hit">right country</button><button type="button" data-ccm="region">region</button><button type="button" data-ccm="s">avg</button><button type="button" data-ccm="good">4,500+</button><button type="button" data-ccm="won">rounds won</button><button type="button" data-ccm="vs">vs opp</button></div></header>
          <p class="pt-meta" id="pt-minn"></p>
          <div class="pt-bw"><div><div class="pt-label pt-bwh">best</div><div id="pt-best" data-list></div></div><div><div class="pt-label pt-bwh">worst</div><div id="pt-worst" data-list></div></div></div>
        </article>
        <article class="pt-card">
          <header class="pt-ch"><h3>every country</h3><div class="pt-row"><span class="pt-row pt-key"><i class="pt-sw-wrong"></i><span class="pt-meta">wrong country</span><i class="pt-sw-right"></i><span class="pt-meta">wrong region</span></span><div class="pt-pager" id="pt-cc-pages" hidden></div></div></header>
          <div class="pt-tablewrap pt-ctable"><table><thead><tr><th data-s="name">country</th><th data-s="n" class="pt-num">rounds</th><th data-s="lost" class="pt-lostth" title="all the points you didn't get in this country, split into wrong country and wrong region">points lost</th><th data-s="s" class="pt-num">avg</th><th data-s="good" class="pt-num">4,500+</th><th data-s="won" class="pt-num" title="how often you beat your opponent's score">won</th><th data-s="hit" class="pt-num" title="right country">country</th><th data-s="region" class="pt-num" title="how far off you usually are when you get the country right">region</th></tr></thead><tbody id="pt-cc" data-list></tbody></table></div>
        </article>
      </div>

      <div class="pt-panel" role="tabpanel" id="pt-panel-calendar" aria-labelledby="pt-tab-calendar" hidden>
        <article class="pt-card">
          <header class="pt-ch"><h3>activity</h3><div class="pt-row"><span class="pt-tag" id="pt-cal-tag" title="picks the period: shows every day whatever the period. days reset at midnight utc, like geoguessr's streak"></span>
            <div class="pt-seg pt-sm" title="shade days by how much you played, or by win rate"><button type="button" data-calcolor="games">games</button><button type="button" data-calcolor="results">results</button></div></div></header>
          <div class="pt-row pt-base"><div class="pt-xl tabular" id="pt-streak">0</div><div class="pt-muted">day streak <span class="pt-dim">· any mode</span></div></div>
          <div><div class="pt-calm" id="pt-cal-m"></div><div class="pt-cal" id="pt-cal"></div></div>
          <div class="pt-row pt-calfoot"><p class="pt-muted tabular" id="pt-cal-sum"></p>
            <span class="pt-row pt-meta" id="pt-cal-key" hidden>0% won<span class="pt-ramp pt-ramp-sm"></span>100%</span></div>
          <p class="pt-meta">click a day to look at just that day.</p>
        </article>
        <article class="pt-card">
          <header class="pt-ch"><h3>months</h3><span class="pt-tag" id="pt-months-tag" title="picks the period: lists every month whatever the period"></span></header>
          <div class="pt-tablewrap pt-months"><table><thead><tr><th>month</th><th class="pt-num">duels</th><th class="pt-num">won</th><th class="pt-num" title="your rating at the start and the end of the month">rating</th><th class="pt-num">peak</th><th class="pt-num" title="average round score">avg</th></tr></thead><tbody id="pt-months" data-list></tbody></table></div>
        </article>
      </div>

      <div class="pt-panel" role="tabpanel" id="pt-panel-practice" aria-labelledby="pt-tab-practice" hidden>
        <article class="pt-card">
          <header class="pt-ch"><h3>practice map</h3><div class="pt-seg pt-sm"><button type="button" data-practice="worst">worst rounds</button><button type="button" data-practice="below">under a score</button><button type="button" data-practice="bookmarked">bookmarked</button></div></header>
          <p class="pt-note" id="pt-practice-note"></p>
          <div class="pt-row pt-practicebar"><label class="pt-field" id="pt-below-field" hidden><span class="pt-meta">under</span><input id="pt-below" type="number" value="2000" min="1" max="5000" step="100" aria-label="export rounds scoring under"></label><label class="pt-field"><input id="pt-n" type="number" value="50" min="1" aria-label="how many rounds"><span class="pt-meta">of <span id="pt-n-max"></span></span></label>
            <button class="pt-btn pt-sm" type="button" id="pt-export">export map</button><button class="pt-btn pt-sm pt-sec" type="button" id="pt-make" title="creates the map in your geoguessr map maker and publishes it">create on geoguessr</button><div class="pt-pager" id="pt-pr-pages" hidden></div></div>
          <div id="pt-practice" data-list></div>
          <details class="pt-note pt-howto"><summary>how it works</summary>
            <p>1. <b>create on geoguessr</b> makes and publishes the map in your account for you (a new map each time; delete old ones in your map maker). or <b>export map</b> and import the file in the geoguessr map maker yourself. the map is named like <code>NMPZ Worst 50 (11/01/26 - 11/30/26)</code>: mode, source, rounds, then the dates of its first and last round (utc). the date order is a setting in options.</p>
            <p>2. maps pinsight creates are recognized by their id, so renaming them is fine. a map you import yourself is recognized by its name, so keep that name.</p>
            <p>3. play it as a normal solo game or challenge. after each guess, a card shows where you guessed on that same spot in your duels, with the score, the distance and how long it took. nothing shows before you guess.</p>
            <p>nothing is stored or uploaded for practice: it uses the duels already saved here, and the game data geoguessr already sends your browser (read as it arrives, like learnable meta does). a spot you never guessed in a ranked duel (or one logged before guesses were saved) shows no card.</p>
          </details>
        </article>
      </div>
      </div>

      <div class="pt-opts" id="pt-opts" role="dialog" aria-label="options" hidden>
        <header class="pt-ch"><h3>options</h3><button class="pt-pclose" type="button" id="pt-opts-close" aria-label="close options" title="close (esc)">${icon('x')}</button></header>
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>your data</h3></header>
          <div class="pt-set"><div><h3 id="pt-stored"></h3><p class="pt-note">saved in this browser. json loads back in, csv opens in a spreadsheet.</p></div>
            <div class="pt-row"><button class="pt-btn pt-sm pt-sec" type="button" id="pt-backup">json</button><button class="pt-btn pt-sm pt-sec" type="button" id="pt-csv-rounds" title="one row per round">rounds csv</button><button class="pt-btn pt-sm pt-sec" type="button" id="pt-csv-duels" title="one row per duel">duels csv</button></div></div>
          <div class="pt-set"><div><h3>load a file</h3><p class="pt-note">adds duels from a pinsight download. nothing gets overwritten.</p></div>
            <label class="pt-btn pt-sm pt-sec">load file<input type="file" id="pt-restore" accept=".json" hidden></label></div>
          <div class="pt-set"><div><h3>delete data in this browser</h3><p class="pt-note">clears this browser. your cloud copy stays, and sync now brings it back.</p></div>
            <button class="pt-btn pt-sm pt-danger-btn" type="button" id="pt-wipe">delete</button></div>
        </article>
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>import</h3></header>
          <div class="pt-set"><div><h3>auto import</h3><p class="pt-note">saves your ranked duels as you play, and picks up ones it missed.</p></div>
            <div class="pt-seg pt-sm"><button type="button" data-log="1">on</button><button type="button" data-log="0">off</button></div></div>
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
            <div class="pt-seg pt-sm"><button type="button" data-cb="0">default</button><button type="button" data-cb="1">colorblind</button></div></div>
          <div class="pt-set"><div><h3>date format</h3><p class="pt-note">for the dates in exported practice map names. auto follows your browser.</p></div>
            <div class="pt-seg pt-sm"><button type="button" data-datefmt="auto">auto</button><button type="button" data-datefmt="mdy">m/d/y</button><button type="button" data-datefmt="dmy">d/m/y</button><button type="button" data-datefmt="ymd">y-m-d</button></div></div>
        </article>
        <footer class="pt-foot">
          <p>made by <a href="https://www.geoguessr.com/user/62d815a0ed3393823c148f6b" target="_blank" rel="noopener">wz</a> with claude · questions or issues: wenzhong on discord</p>
          <p>not affiliated with geoguessr</p>
        </footer>
      </div>
    </section>

    <section class="pt-mapcard" aria-label="map">
      <div id="pt-mapbox">
        <div id="pt-gmap"><p class="pt-maploading pt-meta">loading map…</p></div>
        <p class="pt-overlay pt-mapnote" id="pt-map-empty" hidden><span></span></p>
        <div class="pt-float pt-tl pt-row">
          <div class="pt-legend" id="pt-legend" title="how far off you were"><span class="pt-meta">2,500+ km</span><span class="pt-ramp"></span><span class="pt-meta">150 km</span><span class="pt-meta pt-gold">${STAR}5k</span></div>
        </div>
      </div>
      <div class="pt-detail pt-idle" id="pt-detail" aria-live="polite">
        <div class="pt-pinfo" id="pt-pinfo"></div>
        <div class="pt-dempty"><div class="pt-hint">
          <p class="pt-dnote" id="pt-dnote" hidden></p>
          <b>nothing picked</b>
          <p>pick a dot, a duel, a country or a round. the map, the lists and this panel all show it.</p>
          <div class="pt-keys"><span><span class="pt-kbd">←</span><span class="pt-kbd">→</span></span>step through rounds<span><span class="pt-kbd">↑</span><span class="pt-kbd">↓</span></span>next / previous in a list<span><span class="pt-kbd">b</span></span>bookmark a round<span><span class="pt-kbd">esc</span></span>step back</div>
        </div></div>
      </div>
    </section>
  </div>
</div>`;


const CSS = `
/* tokens */
#pt{position:fixed;inset:0;z-index:2147483000;overflow:hidden;color-scheme:dark;
  --bg:rgb(8 8 12/.62);--surface:#141418;--raised:#1e1e24;--hover:#26262d;--wash:rgb(255 255 255/.06);--wash-2:rgb(255 255 255/.1);
  --line:rgb(255 255 255/.09);--line-strong:rgb(255 255 255/.16);--map-land:#232329;--map-water:#141418;--map-border:#3a3a41;
  --fg:#f4f4f6;--muted:#c2c3ca;--subtle:#8e909a;
  --p-blue:#7ea6ff;--p-lav:#b49bff;--p-pink:#ff8ab4;--p-peach:#ffb56b;--p-mint:#5fe8b0;--p-yellow:#ffdf4d;--p-gold:#ffc61a;--miss-country:#ff9a4d;
  --mode-moving:#7ea6ff;--mode-nm:#e3c08d;--mode-nmpz:#b49bff;--mode-all:#f4f4f6;
  --accent:#b49bff;--accent-hover:#c7b4ff;--accent-fg:#16122a;--pos:#5fe8b0;--wrong:#ff8ab4;
  --bg-solid:#101014;--sort-icon:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");--r-card:12px;--r-inner:8px;--r-ctl:8px;--r-in:6px;--h:36px;--drow-h:56px;--sh:0 1px 2px rgb(0 0 0/.25),0 8px 24px -12px rgb(0 0 0/.6);
  background:var(--bg);backdrop-filter:blur(14px) saturate(140%);color:var(--fg);font:400 14px/1.5 "Geist Variable",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
#pt *{box-sizing:border-box}
/* scrollbars: thin, rounded, on the theme's colors, everywhere in pinsight. chrome / safari draw the pseudo-elements, which
   they ignore once the standard properties are set, so those are for firefox only */
@supports not selector(::-webkit-scrollbar){#pt *{scrollbar-width:thin;scrollbar-color:var(--line-strong) transparent}}
#pt ::-webkit-scrollbar{width:10px;height:10px}#pt ::-webkit-scrollbar-track,#pt ::-webkit-scrollbar-corner{background:transparent}
#pt ::-webkit-scrollbar-thumb{border:3px solid transparent;border-radius:999px;background:var(--line-strong) padding-box}
#pt ::-webkit-scrollbar-thumb:hover{background:var(--subtle) padding-box}
#pt :is(button,input,select,textarea){font-family:inherit;line-height:normal}
#pt [hidden]{display:none!important}
#pt.pt-cb{--p-mint:#3fa9ff;--p-pink:#ff9330;--pos:#3fa9ff;--wrong:#ff9330;--miss-country:#b49bff;--mode-moving:#c3cedb} /* colorblind: blue/orange instead of mint/pink (and moving off blue) */
#pt.pt-away{visibility:hidden;pointer-events:none;backdrop-filter:none;opacity:0} /* opacity: nothing inside can show, whatever its own visibility says */
#pt.pt-away *,#pt.pt-away *::before,#pt.pt-away *::after{visibility:hidden!important} /* maplibre's attribution sets visibility:visible, which beats an inherited hidden */
#pt .pt-loader{display:none;position:absolute;z-index:30;top:50%;left:50%;transform:translate(-50%,-50%);align-items:center;gap:10px;height:var(--h);padding:0 16px;
  border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);box-shadow:var(--sh);font-size:13px;font-weight:500;color:var(--muted)}
#pt.pt-failed .pt-loader{display:flex;flex-direction:column;align-items:flex-start;gap:4px;height:auto;max-width:440px;padding:14px 16px;color:var(--fg)}
#pt.pt-failed .pt-loader small{font-size:12px;font-weight:400;color:var(--subtle)}
/* loading: every card is a shimmering placeholder of its real size */
#pt.pt-loading .pt-panel{pointer-events:none}
#pt.pt-loading .pt-panel .pt-card>*{visibility:hidden}
#pt.pt-loading .pt-panel .pt-card{background:linear-gradient(100deg,var(--surface) 35%,var(--raised) 50%,var(--surface) 65%) 0 0/300% 100%;animation:pt-shimmer 1.4s ease-in-out infinite}
#pt.pt-failed .pt-panel .pt-card{animation:none}
#pt.pt-loading #pt-stats{min-height:190px}#pt.pt-loading #pt-duels{min-height:336px}#pt.pt-loading :is(#pt-best,#pt-worst,#pt-gt,#pt-gap){min-height:200px}
#pt.pt-loading .pt-chart{min-height:220px}#pt.pt-loading #pt-cal{min-height:120px}
@keyframes pt-shimmer{from{background-position:100% 0}to{background-position:0 0}}
#pt .pt-spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--wash-2);border-top-color:var(--p-lav);animation:pt-spin .8s linear infinite}
@keyframes pt-spin{to{transform:rotate(360deg)}}
#pt .pt-maploading{position:absolute;inset:0;display:grid;place-items:center}
#pt h2,#pt h3,#pt p{margin:0}

/* layout */
/* one screen, no page scroll: top bar, scope bar, then the views (tabs, scrolling on their own) beside the map + detail panel.
   the stats column has a fixed range of widths and scrolls; the map and its panel take the rest */
#pt .pt-app{position:absolute;inset:0;display:grid;grid-template-rows:auto auto minmax(0,1fr);gap:12px;padding:16px 16px 16px}
#pt .pt-body{display:grid;grid-template-columns:clamp(540px,44vw,740px) minmax(0,1fr);gap:12px;min-height:0}
#pt .pt-views{position:relative;display:flex;flex-direction:column;gap:10px;min-width:0;min-height:0;container:views/inline-size}
#pt .pt-scroller{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;outline:none;container-type:inline-size;margin-right:-6px;padding-right:2px}
#pt .pt-panel{display:flex;flex-direction:column;gap:12px;padding-bottom:8px}

#pt .pt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
#pt .pt-practicebar .pt-pager{margin-left:auto} /* page arrows sit at the right edge, like the other lists */
#pt .pt-base{align-items:baseline;gap:12px}
#pt .pt-foot2{justify-content:space-between;margin-top:auto}
#pt .pt-field{display:flex;align-items:center;gap:8px}

/* header + filter bar */
#pt .pt-top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px 16px;position:relative;z-index:25}
#pt .pt-syncwrap{position:relative}
#pt .pt-pop{position:absolute;top:calc(100% + 8px);right:0;width:min(340px,calc(100vw - 32px));display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:var(--r-card);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh)}
#pt .pt-brand{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:20px;font-weight:600;letter-spacing:-.03em}
#pt .pt-slash{color:var(--subtle);font-weight:400}
#pt #pt-nick{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-weight:500}
/* the scope bar: everything that decides what gets counted, in one place */
#pt .pt-scope{position:relative;z-index:20;display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap;padding:6px;border-radius:var(--r-card);background:var(--surface);border:1px solid var(--line);box-shadow:var(--sh)}
#pt .pt-period{gap:6px;flex-wrap:nowrap}
#pt .pt-filters{gap:6px;flex-wrap:nowrap}#pt .pt-clearbtn{height:var(--h);padding:0 14px;border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);color:var(--fg);font:inherit;font-size:13px;font-weight:500;cursor:pointer}#pt .pt-clearbtn:hover{background:var(--hover)}#pt .pt-clearbtn:focus-visible{outline:2px solid var(--p-lav);outline-offset:2px}#pt .pt-filters .pt-seg button{padding:0 9px}#pt .pt-period .pt-seg:first-child button{padding:0 9px}
#pt .pt-tabbar{display:flex;align-items:center;gap:12px;flex:none;border-bottom:1px solid var(--line)}
#pt .pt-stat{margin-left:auto;padding-right:4px;white-space:nowrap}
#pt .pt-tag{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;border:1px dashed var(--line-strong);font-size:11px;font-weight:500;color:var(--subtle);white-space:nowrap} /* this card ignores part of the scope */
/* tabs */
#pt .pt-tabs{display:flex;gap:2px;min-width:0;overflow-x:auto;scrollbar-width:none}
#pt .pt-tabs [role=tab]{flex:none;height:34px;padding:0 9px;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;background:none;color:var(--subtle);font-size:13px;font-weight:500;cursor:pointer}
#pt .pt-tabs [role=tab]:hover{color:var(--fg)}
#pt .pt-tabs [aria-selected=true]{color:var(--fg);border-bottom-color:var(--accent)}
/* options: a sheet over the views */
#pt .pt-opts{position:absolute;inset:0;z-index:15;display:flex;flex-direction:column;gap:12px;overflow:auto;overscroll-behavior:contain;padding:16px;
  border-radius:var(--r-card);background:var(--bg-solid);border:1px solid var(--line-strong);box-shadow:var(--sh)}
#pt .pt-opts>.pt-ch{position:relative;min-height:30px}#pt .pt-opts>.pt-ch h3{font-size:15px;color:var(--fg)}#pt .pt-opts .pt-pclose{top:0;right:0}
#pt #pt-gear.pt-on{background:var(--hover);color:var(--fg)}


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
#pt .pt-bw{display:grid;gap:32px}
#pt .pt-bwh{margin-bottom:4px}
#pt #pt-minn{margin-top:-8px}
#pt .pt-btn.pt-mono{font-family:ui-monospace,monospace;min-width:64px}#pt .pt-btn.pt-mono.pt-on{border-color:var(--accent);color:var(--muted)} /* waiting for a key */
#pt .pt-foot{display:flex;flex-direction:column;gap:4px;padding:8px 0;font-size:12px;color:var(--subtle);text-align:center}#pt .pt-foot a{color:var(--muted)}
#pt .pt-settings{gap:0;padding:4px 20px}
#pt .pt-set{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-top:1px solid var(--line)}
#pt .pt-set:first-child{border-top:0}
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
#pt .pt-howto{margin-top:12px}#pt .pt-howto summary{cursor:pointer}#pt .pt-howto p{margin:6px 0 0}#pt .pt-howto code{font-family:ui-monospace,monospace}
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
#pt .pt-iconbtn{display:inline-grid;place-items:center;width:var(--h);height:var(--h);padding:0;border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);color:var(--muted);cursor:pointer}
/* icons (lucide): stroke icons sized by where they sit */
#pt .pt-icon{width:16px;height:16px;flex:none;display:block}
#pt :is(.pt-pager,.pt-stepper,.pt-pclose) .pt-icon{width:15px;height:15px}
#pt :is(.pt-plink,.pt-back,.pt-link,.pt-arrow) .pt-icon{display:inline-block;width:12px;height:12px;vertical-align:-1px}
#pt .pt-arrow{display:inline-flex;align-items:center;gap:2px}#pt .pt-arrow .pt-icon{stroke-width:2.5}
#pt .pt-plink.pt-marked .pt-icon{fill:currentColor}
#pt .pt-seg{display:flex;align-items:center;max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none;height:var(--h);padding:3px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-seg button{flex:none;white-space:nowrap;height:28px;padding:0 12px;border:0;border-radius:var(--r-in);background:transparent;color:var(--muted);font-size:13px;font-weight:500;cursor:pointer}
#pt .pt-seg button:hover{color:var(--fg)}
#pt .pt-seg .pt-on{background:var(--wash-2);color:var(--fg)}
#pt .pt-input,#pt input[type=number]{height:var(--h);padding:0 14px;border-radius:var(--r-ctl);border:1px solid var(--line-strong);background:var(--raised);color:var(--fg);
  font-size:13px;font-weight:500;outline:none;min-width:0}
#pt input[type=number]{-moz-appearance:textfield;appearance:textfield;width:72px;text-align:center;padding:0 8px}
#pt input::-webkit-inner-spin-button,#pt input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
#pt .pt-input:focus,#pt input:focus{border-color:var(--accent)}
#pt .pt-link{display:inline-flex;align-items:center;gap:2px;border:0;background:none;padding:0;font-size:12px;font-weight:500;color:var(--subtle);cursor:pointer;text-decoration:underline;text-underline-offset:3px}
#pt .pt-danger:hover{color:var(--wrong)}
#pt :is(.pt-btn,.pt-seg button,.pt-chip,.pt-iconbtn,.pt-link,.pt-pill,.pt-pager button,.pt-pclose,.pt-drow,.pt-crow,th,summary,[role=tab]):focus-visible{outline:2px solid var(--p-lav);outline-offset:2px}
#pt :is(tr,i)[role=button]:focus-visible{outline:2px solid var(--p-lav);outline-offset:-2px}

/* overview */
#pt .pt-modes{display:flex;gap:4px;flex-wrap:wrap}
#pt .pt-pill{display:flex;gap:6px;align-items:center;height:var(--h);padding:0 9px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);font-size:13px;color:var(--subtle)}
#pt .pt-pill::before{content:"";width:8px;height:8px;border-radius:2px;background:var(--k)}
#pt .pt-pill b{color:var(--fg);font-weight:600}
#pt .pt-stepper.pt-inert .pt-mname{color:var(--subtle)}
#pt button.pt-pill{font-family:inherit;cursor:pointer}#pt button.pt-pill:hover{background:var(--hover)}
#pt .pt-pill.pt-on{background:var(--wash-2);border-color:var(--k);color:var(--fg)}
#pt .pt-duo{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:auto;padding-top:14px;border-top:1px solid var(--line)}
#pt .pt-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:0;padding:4px 0}
#pt .pt-kpi{display:flex;flex-direction:column;gap:2px;min-width:0;padding:14px 20px}
#pt .pt-kpi:not(:nth-child(4n+1)){border-left:1px solid var(--line)}
#pt .pt-kpi:nth-child(n+5){border-top:1px solid var(--line)}
#pt .pt-kpi .pt-meta{min-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#pt .pt-seg.pt-sm{height:30px;padding:2px}#pt .pt-seg.pt-sm button{height:24px;padding:0 10px;font-size:12px}

/* activity */
#pt .pt-calm{display:grid;grid-template-columns:repeat(53,1fr);gap:2px;font-size:11px;color:var(--subtle);height:16px}
#pt .pt-calm span{white-space:nowrap}
#pt .pt-cal{display:grid;grid-template-rows:repeat(7,auto);grid-auto-flow:column;grid-auto-columns:1fr;gap:2px}
#pt .pt-cal i{position:relative;display:block;aspect-ratio:1;border-radius:2px;background:var(--wash)}
#pt .pt-cal i.pt-ml::before,#pt .pt-cal i.pt-mt::after{content:'';position:absolute;background:var(--subtle);pointer-events:none} /* a line in the gap */
#pt .pt-cal i.pt-ml::before{left:-1.5px;top:-1.5px;bottom:-1.5px;width:1px}
#pt .pt-cal i.pt-mt::after{top:-1.5px;left:-1.5px;right:-1.5px;height:1px}
#pt .pt-cal i[data-day]{cursor:pointer}#pt .pt-cal i[data-day]:hover{outline:1px solid var(--fg);outline-offset:1px}
#pt .pt-cal .pt-today{outline:1px solid var(--subtle);outline-offset:1px}
#pt .pt-cal i.pt-out{opacity:.3;filter:grayscale(1)} /* outside the period: faded, so the period stands out without a frame */
/* how much you played: one blue ramp: color, but neither the player colors nor good / bad */
#pt .pt-l1{background:rgb(126 166 255/.22)!important}#pt .pt-l2{background:rgb(126 166 255/.42)!important}#pt .pt-l3{background:rgb(126 166 255/.68)!important}
#pt .pt-l4{background:rgb(126 166 255)!important}
#pt #pt-cal-sum b{color:var(--fg);font-weight:600}

/* lists: duels + countries share one row rhythm */
#pt .pt-drow,#pt .pt-crow{display:grid;align-items:center;gap:12px;padding:8px;margin:0 -8px;border-radius:var(--r-inner);border-top:1px solid var(--line)}
#pt .pt-drow:first-child,#pt .pt-crow:first-child{border-top-color:transparent}
#pt .pt-drow{grid-template-columns:minmax(0,1fr) 160px 150px 48px;gap:16px;height:var(--drow-h);cursor:pointer}
#pt :is(.pt-crow,tr)[data-country],#pt [data-key]{cursor:pointer}
#pt #pt-duels{display:flex;flex-direction:column;min-height:calc(var(--rows,0) * var(--drow-h))} /* a full page tall whatever the filters in the card pick (see renderDuelPage) */
#pt #pt-duels>.pt-emptybox,#pt :is(#pt-best,#pt-worst)>.pt-emptybox{flex:1}
#pt :is(#pt-best,#pt-worst){display:flex;flex-direction:column;min-height:calc(5 * 50px)}#pt .pt-bw .pt-crow{height:50px} /* five rows each, whichever stat is picked */
#pt .pt-crow{grid-template-columns:16px 28px minmax(0,1fr) 72px 60px}
#pt .pt-crow.pt-rrow{grid-template-columns:28px minmax(0,1fr) auto 64px;height:50px}
#pt .pt-crow.pt-xrow{grid-template-columns:minmax(0,1fr) 96px 64px}
#pt .pt-gold{display:inline-flex;align-items:center;gap:4px;padding-left:6px;border-left:1px solid var(--line)}#pt .pt-gold .pt-star{width:13px;height:13px;margin:0}
#pt .pt-kbd{display:inline-block;min-width:18px;padding:0 5px;border-radius:4px;background:var(--wash-2);border:1px solid var(--line);font:500 11px/16px ui-monospace,monospace;color:var(--muted);text-align:center}
#pt .pt-clip{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pt .pt-cell .pt-clip{max-width:200px}
#pt #pt-cc td,#pt #pt-cc-head th,#pt .pt-ctable th,#pt .pt-ctable td{padding-left:6px;padding-right:6px} /* the country table has 8 columns: tighter cells so it fits the stats column */
#pt .pt-ctable .pt-cell{gap:8px}#pt .pt-ctable .pt-cell .pt-clip{max-width:120px}#pt .pt-ctable .pt-bar{width:32px;margin-right:6px}
#pt .pt-titled{flex-wrap:nowrap;gap:8px}
#pt .pt-overlay>span{padding:8px 14px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);box-shadow:var(--sh)}
#pt input[type=number]:disabled{opacity:.45}
#pt :is(.pt-drow,.pt-crow):hover,#pt :is(.pt-drow,.pt-crow).pt-lit{background:var(--wash)}
#pt :is(.pt-drow,.pt-crow).pt-on{background:var(--wash-2)} /* the selection, in every list */
#pt tbody tr.pt-lit td{background:var(--wash)}#pt tbody tr.pt-on td{background:var(--wash-2);color:var(--fg)}
#pt .pt-drow b,#pt .pt-crow b{text-align:right;font-weight:600;font-size:14px;white-space:nowrap}
#pt .pt-cname{display:flex;flex-direction:column;font-size:14px;font-weight:500;line-height:1.25;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pt .pt-cname small{font-size:12px;font-weight:400;color:var(--subtle)}
#pt .pt-drow .pt-cname small{overflow:hidden;text-overflow:ellipsis}
#pt .pt-pad{pointer-events:none}#pt .pt-pad td{border-top-color:transparent}
#pt .pt-pager{display:flex;align-items:center;gap:2px;height:30px;padding:0 2px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-pager button{display:grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--r-in);background:transparent;color:var(--muted);cursor:pointer}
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
#pt .pt-key{gap:6px}#pt .pt-ch .pt-key+.pt-pager{margin-left:16px} /* room between a legend and the page arrows (none when there's one page) */#pt .pt-key i{width:8px;height:8px;border-radius:2px}#pt .pt-key .pt-pin{border-radius:50%}
#pt .pt-flag{width:28px;height:20px;object-fit:contain;object-position:center;display:inline-block;flex:none} /* contain: nepal etc. keep their shape */
#pt .pt-cell{display:flex;align-items:center;gap:10px}
#pt .pt-cell .pt-flag{width:22px;height:16px}

/* points lost: wrong country in soft orange, wrong region in yellow; they differ in lightness too, not just hue. orange is its own token, not the pink that means "bad" */
#pt .pt-split{display:inline-flex;gap:2px;height:8px;vertical-align:middle}#pt .pt-split span{border-radius:2px;min-width:2px}
#pt .pt-sw-wrong{background:var(--miss-country)}#pt .pt-sw-right{background:var(--p-yellow)}
#pt .pt-losttd{width:1%;padding-left:6px!important;padding-right:6px!important}#pt .pt-lostth{padding-left:6px!important}
#pt .pt-lost{display:inline-flex;width:44px;height:8px;margin-right:8px;border-radius:2px;background:var(--wash);vertical-align:middle}
#pt .pt-losttd .pt-w{min-width:48px;text-align:right}
#pt .pt-info{position:relative}
#pt .pt-info summary{list-style:none;display:grid;place-items:center;width:20px;height:20px;border-radius:50%;color:var(--subtle);cursor:pointer;user-select:none}
#pt .pt-info summary::-webkit-details-marker{display:none}#pt .pt-info summary:hover,#pt .pt-info[open] summary{color:var(--fg)}
#pt .pt-tip{position:absolute;left:0;top:calc(100% + 8px);z-index:5;width:320px;display:flex;flex-direction:column;gap:8px;padding:14px 16px;border-radius:var(--r-card);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh);font-size:12px;color:var(--muted);line-height:1.5}#pt .pt-tip b{color:var(--fg);font-weight:600}

/* table */
#pt .pt-tablewrap{overflow-x:auto;overscroll-behavior-x:contain;margin:0 -8px} /* bleeds 8px so cell text lines up with the card and hovered rows have room */
#pt table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px}
#pt th{text-align:left;font-weight:500;color:var(--subtle);font-size:12px;padding:0 12px 10px;border-bottom:1px solid var(--line-strong);white-space:nowrap}
/* sortable headers: the arrow's space is always reserved, so sorting never shifts columns */
#pt th[data-s]{cursor:pointer;user-select:none}#pt th[data-s]:hover{color:var(--fg)}#pt th.pt-on{color:var(--p-lav)}
#pt th[data-s]::after{content:'';display:inline-block;width:11px;height:11px;margin-left:3px;vertical-align:-1px;background:currentColor;visibility:hidden;
  -webkit-mask:var(--sort-icon) center/contain no-repeat;mask:var(--sort-icon) center/contain no-repeat} /* lucide's chevron-down */
#pt th.pt-on::after{visibility:visible}
#pt th.pt-asc::after{transform:rotate(180deg)}
#pt td{padding:10px 12px;border-top:1px solid var(--line);color:var(--fg);white-space:nowrap}
#pt tbody tr:first-child td{border-top:0}
#pt tbody tr:not(.pt-pad,.pt-emptyrow):hover td{background:var(--wash)}
#pt th:first-child,#pt td:first-child{padding-left:8px}#pt th:last-child,#pt td:last-child{padding-right:8px}
#pt tbody tr:is(:hover,.pt-on,.pt-lit) td:first-child{border-radius:var(--r-inner) 0 0 var(--r-inner)}#pt tbody tr:is(:hover,.pt-on,.pt-lit) td:last-child{border-radius:0 var(--r-inner) var(--r-inner) 0}
#pt tbody tr:is(:hover,.pt-on) td,#pt tbody tr:is(:hover,.pt-on)+tr td{border-top-color:transparent}
#pt .pt-emptyrow td{padding:20px 8px;color:var(--muted);white-space:normal}
#pt .pt-num{text-align:right}#pt .pt-w{display:inline-block;min-width:44px}
#pt .pt-bar{display:inline-block;width:48px;height:4px;border-radius:2px;margin-right:8px;vertical-align:middle;
  background:linear-gradient(90deg,var(--p-blue) var(--v),var(--wash-2) var(--v))}

/* charts */
#pt .pt-chart{position:relative;height:220px}
#pt .pt-overlay{position:absolute;inset:0;display:grid;place-items:center;font-size:13px;color:var(--subtle);pointer-events:none}
#pt .pt-mapnote{top:60px;bottom:auto;height:calc(100% - 60px)}

/* map */
#pt .pt-mapcard{display:grid;grid-template-columns:minmax(0,1fr) 360px;min-width:0;min-height:0;border-radius:var(--r-card);border:1px solid var(--line);overflow:hidden;background:var(--map-water)}
#pt #pt-mapbox{position:relative;min-height:0}
#pt #pt-gmap{position:absolute;inset:0;background:var(--map-water)}
#pt .maplibregl-ctrl-attrib{background:rgb(20 20 24/.75)!important;color:var(--subtle);font-size:10px}
#pt .maplibregl-ctrl-attrib a{color:var(--subtle)}
#pt .maplibregl-ctrl-attrib-button{filter:invert(1);opacity:.6}
#pt .pt-empty{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;text-align:center;padding:24px}
#pt .pt-float{position:absolute;z-index:2}
#pt .pt-tl{top:12px;left:12px}
#pt .pt-legend{box-shadow:var(--sh);display:flex;align-items:center;gap:8px;height:var(--h);padding:0 14px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-calfoot{justify-content:space-between}#pt .pt-ramp.pt-ramp-sm{width:64px;height:4px}
#pt .pt-ramp{position:relative;width:112px;height:6px;border-radius:3px;background:linear-gradient(90deg,var(--p-pink),var(--p-peach),var(--p-yellow),var(--p-mint))}
#pt .pt-detail{min-height:0;border-left:1px solid var(--line);overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;background:var(--surface)} /* the summary sits beside the map, scrolling on its own (a long duel's table doesn't nudge it sideways) */
#pt .pt-dempty{display:none;height:100%;align-items:center;justify-content:center;padding:24px}
#pt .pt-hint{display:flex;flex-direction:column;gap:8px;max-width:260px;font-size:13px;color:var(--subtle)}
#pt .pt-hint b{font-size:14px;font-weight:600;color:var(--muted)}#pt .pt-hint p{line-height:1.5}
#pt .pt-dnote{padding:8px 12px;margin-bottom:8px;border-radius:var(--r-inner);background:var(--wash);color:var(--muted)}
#pt .pt-keys{display:grid;grid-template-columns:auto 1fr;align-items:center;gap:8px 12px;margin-top:8px;padding-top:16px;border-top:1px solid var(--line)}
#pt .pt-keys>span{display:flex;gap:4px}
#pt .pt-idle .pt-pinfo{display:none}
#pt .pt-idle .pt-dempty{display:flex}
/* the detail panel: head (a way back, title, one line of facts), quiet links, then numbers and a table */
#pt .pt-pinfo{position:relative;display:flex;flex-direction:column;gap:14px;padding:16px 18px}
#pt .pt-phead{display:flex;flex-direction:column;align-items:flex-start;gap:3px;min-width:0;padding-right:36px} /* clear of the close button */
#pt .pt-back{margin-bottom:6px;align-self:flex-start}
#pt .pt-ptitle{display:flex;align-items:center;gap:10px;max-width:100%;min-width:0;font-size:18px;font-weight:600;letter-spacing:-.02em}
#pt .pt-phead .pt-label{display:flex;flex-wrap:wrap;align-items:center;gap:0 6px}#pt .pt-phead .pt-opp{gap:6px}#pt .pt-phead .pt-opp .pt-flag{width:16px;height:12px}
#pt .pt-pres{font-size:12px;font-weight:600;letter-spacing:0}
#pt .pt-plinks{display:flex;flex-wrap:wrap;gap:6px;margin-top:0}
#pt :is(.pt-plink,.pt-back){display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border:1px solid var(--line);border-radius:var(--r-in);background:var(--raised);font:inherit;font-size:12px;font-weight:500;color:var(--muted);text-decoration:none;white-space:nowrap;cursor:pointer}
#pt :is(.pt-plink,.pt-back):hover{background:var(--hover);color:var(--fg)}#pt .pt-plink.pt-marked{color:var(--p-gold);border-color:var(--p-gold)}#pt :is(.pt-plink,.pt-back):focus-visible{outline:2px solid var(--p-lav);outline-offset:2px}
#pt .pt-verdict{font-size:14px;font-weight:500}#pt .pt-verdict>span:first-child{font-weight:600}
#pt .pt-pstats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px 16px}
#pt .pt-vtable td:first-child{width:auto}#pt .pt-vtable tbody tr:hover td{background:none}#pt .pt-vtable td.pt-num{width:38%}
/* players: you mint, them pink, the location white with the selection ring */
#pt .pt-pin{display:inline-block;width:9px;height:9px;border-radius:50%;flex:none;vertical-align:middle}
#pt :is(th,.pt-legend) .pt-pin{margin-right:6px}
#pt .pt-pin-me{background:var(--p-mint)}#pt .pt-pin-them{background:var(--p-pink)}#pt .pt-pin-loc{background:var(--fg);box-shadow:0 0 0 2px var(--accent)}
#pt .pt-legend .pt-meta{display:inline-flex;align-items:center}
/* a duel: its rounds */
#pt .pt-ftable td{padding:8px 12px;color:var(--muted)}
#pt .pt-rtable{margin:0}#pt .pt-rtable :is(td,th){padding:7px 6px;color:var(--muted)}#pt .pt-rtable :is(td,th):first-child{padding-left:0}#pt .pt-game .pt-rtable :is(td,th):first-child{width:18px}#pt .pt-rtable :is(td,th):last-child{padding-right:0}
#pt .pt-rtable .pt-mult{font-size:11px}#pt :is(.pt-rtable,.pt-ftable) td.pt-best{color:var(--fg);font-weight:600}
#pt .pt-ftable tbody tr:hover td{background:none}

#pt .pt-fbadge{display:inline-grid;place-items:center;width:16px;height:16px;margin-right:8px;border-radius:50%;font-size:10px;font-weight:700;line-height:1;font-style:normal;vertical-align:1px;color:var(--surface)}
#pt .pt-fb-me{background:var(--p-mint)}#pt .pt-fb-them{background:var(--p-pink)}
#pt .pt-star{width:.85em;height:.85em;margin-right:.3em;vertical-align:-.06em;fill:var(--p-gold);stroke:var(--p-gold)}
#pt .pt-stepper button{display:grid;place-items:center;padding:0 8px}#pt .pt-stepper .pt-mname{width:104px;padding:0 4px;overflow:hidden;text-overflow:ellipsis;text-align:center;font-size:13px;font-weight:500;color:var(--fg);white-space:nowrap}#pt .pt-stepper button:disabled{opacity:.35;cursor:default}
#pt .pt-months thead th{position:sticky;top:0;background:var(--surface)}#pt .pt-months tr.pt-on td{color:var(--fg)}
#pt .pt-months tbody tr{cursor:pointer}#pt .pt-months tbody tr.pt-on td{background:var(--wash-2)}
#pt .pt-pclose{position:absolute;top:14px;right:14px;display:grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:var(--r-in);background:transparent;color:var(--subtle);cursor:pointer}
#pt .pt-pclose:hover{background:var(--wash);color:var(--fg)}

/* data */
#pt .pt-syncbox{display:flex;flex-direction:column;gap:12px;flex:1}
#pt .pt-form{display:flex;flex-direction:column;gap:8px}

/* the views' own width, not the window's, decides how their cards lay out */
@container (max-width:560px){#pt .pt-kpis{grid-template-columns:1fr 1fr}#pt .pt-kpi:nth-child(n){border-left:0;border-top:1px solid var(--line)}#pt .pt-kpi:nth-child(even){border-left:1px solid var(--line)}#pt .pt-kpi:nth-child(-n+2){border-top:0}
  #pt .pt-bw{grid-template-columns:1fr;gap:16px}#pt .pt-set{flex-direction:column;align-items:flex-start;gap:10px}}
@container (max-width:640px){#pt .pt-ctable td,#pt .pt-ctable th{font-size:12px}#pt .pt-ctable .pt-bar{display:none}#pt .pt-ctable .pt-lost{width:24px;margin-right:4px}#pt .pt-ctable .pt-cell{gap:6px}#pt .pt-ctable .pt-cell .pt-flag{width:18px;height:13px}#pt .pt-ctable .pt-cell .pt-clip{max-width:76px}#pt #pt-cc td,#pt .pt-ctable th{padding-left:4px;padding-right:4px}}
@container (min-width:561px){#pt .pt-bw{grid-template-columns:1fr 1fr}}
/* a narrow panel: a duel row takes two lines (when + rating change, then hp + ratings), and the count steps aside for the tabs */
@container (max-width:500px){#pt #pt-duels{--drow-h:72px}#pt .pt-drow{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"when change" "hp ratings";gap:4px 12px}
  #pt .pt-drow>.pt-cname{grid-area:when}#pt .pt-drow>b{grid-area:change}#pt .pt-drow>.pt-hp{grid-area:hp;height:24px}#pt .pt-drow>.pt-opp{grid-area:ratings}}
@container views (max-width:560px){#pt .pt-stat{display:none}}
/* a narrower window: the detail panel goes under the map */
@media (max-width:1240px){#pt .pt-mapcard{grid-template-columns:1fr;grid-template-rows:minmax(0,1fr) minmax(0,44%)}#pt .pt-detail{border-left:0;border-top:1px solid var(--line)}}
/* narrower still: the map goes on top and the views below it */
@media (max-width:960px){#pt .pt-body{grid-template-columns:1fr;grid-template-rows:minmax(260px,42%) minmax(0,1fr)}#pt .pt-mapcard{grid-row:1;grid-template-columns:minmax(0,1fr) 300px;grid-template-rows:none}
  #pt .pt-detail{border-top:0;border-left:1px solid var(--line)}}
@media (prefers-reduced-motion:reduce){#pt *{transition:none!important;animation:none!important}}
`;
