// ==UserScript==
// @name         pinsight
// @namespace    pinsight
// @version      1.33.5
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
// 1. userscript (this scope): hooks game responses, tracks & imports duels, saves to
//    tampermonkey storage, syncs with supabase, renders notices & the practice overlay
// 2. dashboard app (dashboardApp below): runs in the page's real window so chart.js and
//    maplibre work natively. gets a json snapshot and talks back via postMessage

// --- 1. early fetch hook (needs to run at document-start before geoguessr's scripts) ---
// geoguessr answers every guess with the full game (/api/v3/games/<id>)
// a round is done once player.guesses.length === game.round
let gameHookSeen = false;

(function hookGameResponses() {
  try {
    const page = unsafeWindow;
    const original = page.fetch;
    if (original.isPinsightFetch) return;
    page.fetch = function (...args) {
      const result = original.apply(this, args);
      try {
        const url = String(args[0]?.url || args[0]);
        if (/\/api\/v3\/(?:games|challenges)(?:\/|$)/.test(url) && !url.includes('daily-challenge')) {
          result
            .then(response => response.clone().json())
            .then(game => {
              if (game?.round) {
                gameHookSeen = true;
                onGameResponse(game);
              }
            })
            .catch(() => {});
        }
      } catch {}
      return result;
    };
    page.fetch.isPinsightFetch = true;
  } catch {}
})();

addEventListener('load', () => {
  // challenge pages embed their game snapshot in __NEXT_DATA__ on initial load
  try {
    const game = unsafeWindow.__NEXT_DATA__?.props?.pageProps?.gameSnapshot;
    if (game?.round) {
      gameHookSeen = true;
      onGameResponse(JSON.parse(JSON.stringify(game)));
    }
  } catch {}
});

// --- 2. constants & schema ---
const CDN = {
  base: 'https://cdn.jsdelivr.net/npm/',
  font: 'https://cdn.jsdelivr.net/npm/@fontsource-variable/geist@5.3.0/index.css',
  chartJs: 'https://cdn.jsdelivr.net/npm/chart.js@4.6.2/dist/chart.umd.min.js',
  maplibreJs: 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.1/dist/maplibre-gl.js',
  maplibreCss: 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.1/dist/maplibre-gl.css',
};

// three compact array-based tables stored in tampermonkey, backups, and cloud sync
// R = rounds, E = rating changes, U = duels
const COLUMNS = {
  round: [
    'time', 'map', 'mode', 'kind', 'lat', 'lng', 'score', 'km', 'seconds',
    'country', 'pano', 'heading', 'pitch', 'zoom', 'gameId', 'guessLat', 'guessLng', 'guessCountry',
  ],
  rating: [
    'time', 'mode', 'ratingBefore', 'ratingAfter', 'modeRatingBefore',
    'modeRatingAfter', 'myRating', 'theirRating', 'win', 'map', 'gameId',
  ],
  duel: [
    'time', 'gameId', 'win', 'mode', 'map', 'startHp', 'rounds',
    'seconds', 'theirRating', 'theirCountry', 'myRating',
  ],
  // duel.rounds holds one tuple per round (theirLat/theirLng since 1.14, first since 1.15: 1 you, 0 them, null neither/tie)
  duelRound: ['myScore', 'theirScore', 'myHp', 'theirHp', 'multiplier', 'theirLat', 'theirLng', 'first'],
};

const columnIndexes = names => Object.fromEntries(names.map((name, i) => [name, i]));
const ROUND = columnIndexes(COLUMNS.round);
const RATING = columnIndexes(COLUMNS.rating);
const DUEL = columnIndexes(COLUMNS.duel);
const TABLES = ['R', 'E', 'U'];
const GAME_ID_COLUMN = { R: ROUND.gameId, E: RATING.gameId, U: DUEL.gameId };
const RANKED_MODES = { StandardDuels: 'moving', NoMoveDuels: 'nm', NmpzDuels: 'nmpz' };
const BACKUP_FORMAT = 1;

// public supabase project url + publishable key; rls scopes rows to the signed-in user
const SUPABASE_URL = 'https://kjngjwlofptfhitlnmlk.supabase.co';
const SUPABASE_KEY = 'sb_publishable_VwstwmvqeXc0ZeTCH-8_6g__dWwF4YD';
const MAPS_ROW_ID = '00000000-0000-0000-0000-000000000001';

// --- 3. shared utilities ---
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
const isNumber = x => typeof x === 'number' && isFinite(x);
const round5 = x => Math.round(x * 1e5) / 1e5;
const unixSeconds = isoTime => Date.parse(isoTime.slice(0, 19) + 'Z') / 1e3;
const movementMode = movement => (!movement.forbidMoving ? 'moving' : movement.forbidRotating ? 'nmpz' : 'nm');
const decodePanoId = id => (
  /^([0-9a-f]{2})+$/i.test(id)
    ? id.match(/../g).map(hex => String.fromCharCode(parseInt(hex, 16))).join('')
    : id
);
const escapeHtml = value => String(value ?? '').replace(
  /[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
);
const kmApart = (lat1, lng1, lat2, lng2) => {
  const rad = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
};
const wrapLng = (refLng, lng) => {
  let d = lng - refLng;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return refLng + d;
};
const formatKm = km => `${Math.round(km).toLocaleString()} km`;
const timeAgo = ms => {
  const minutes = Math.round((Date.now() - ms) / 6e4);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
};
const daysAgo = unixSec => {
  const days = Math.floor((Date.now() / 1e3 - unixSec) / 86400);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  return days < 60 ? `${days}d ago` : `${Math.round(days / 30)}mo ago`;
};
const toRow = (names, values) => {
  const row = names.map(name => values[name]);
  while (row.length && row.at(-1) === undefined) row.pop();
  return row;
};
const getResourceText = name => {
  try { return GM_getResourceText(name); } catch { return null; }
};
const loadFont = (doc = document) => {
  if (doc.getElementById('pt-font') || !doc.head) return;
  const font = doc.createElement('link');
  font.id = 'pt-font';
  font.rel = 'stylesheet';
  font.href = CDN.font;
  doc.head.append(font);
};
const injectResource = (doc, id, tag, resourceName, fallbackUrl) => {
  if (doc.getElementById(id) || !doc.head) return true;
  const text = getResourceText(resourceName);
  if (text) {
    doc.head.append(Object.assign(doc.createElement(tag), { id, textContent: text }));
    return true;
  }
  if (!fallbackUrl) return false;
  if (tag === 'style') {
    doc.head.append(Object.assign(doc.createElement('link'), { id, rel: 'stylesheet', href: fallbackUrl }));
  } else {
    doc.head.append(Object.assign(doc.createElement('script'), { id, src: fallbackUrl }));
  }
  return false;
};

// two-click inline confirmation helper so we don't use native window.confirm popups
function armConfirm(button, confirmLabel, action) {
  let resetTimer = null;
  button.onclick = () => {
    if (!button.classList.contains('pt-arm')) {
      const original = button.textContent;
      button.classList.add('pt-arm');
      button.textContent = confirmLabel;
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        if (button.isConnected) {
          button.classList.remove('pt-arm');
          button.textContent = original;
        }
      }, 4000);
      return;
    }
    clearTimeout(resetTimer);
    button.classList.remove('pt-arm');
    action();
  };
}

// --- 4. storage & account ---
// everything is namespaced by geoguessr account id so shared browsers never mix players
let account = GM_getValue('me', null); // { id, nick }
const getSaved = (name, fallback) => GM_getValue(`${account.id}:${name}`, fallback);
const setSaved = (name, value) => GM_setValue(`${account.id}:${name}`, value);
const deleteSaved = name => GM_deleteValue(`${account.id}:${name}`);
const readTables = () => ({ R: getSaved('R', []), E: getSaved('E', []), U: getSaved('U', []) });
const saveMaps = (maps, markDirty = true) => {
  setSaved('maps', maps);
  if (markDirty) {
    setSaved('mapsAt', Date.now());
    setSaved('mapsDirty', true);
    if (getSession()) syncSoon();
  }
};
const backupHeader = () => ({ app: 'pinsight', format: BACKUP_FORMAT, accountId: account?.id ?? null, nick: account?.nick ?? null });
const loggingOn = () => GM_getValue('on', true);
const colorblind = () => GM_getValue('cb', false);
const hotkey = () => GM_getValue('hotkey', '`');
const inGame = () => /^\/(duels|team-duels|game|challenge|battle-royale|live-challenge|bullseye|party|competitive)/.test(location.pathname);

// --- 5. http layer ---
function gmRequest({ method = 'GET', url, headers, data, timeout = 30000, errorText = 'request failed.', timeoutText = 'request timed out.' }) {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method,
      url,
      headers,
      data,
      timeout,
      onload: resolve,
      onerror: () => reject(new Error(errorText)),
      ontimeout: () => reject(new Error(timeoutText)),
    });
  });
}

function parseJsonSafe(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

// onDone gets '' on success or an error message string
function loadAccount(onDone) {
  const done = problem => onDone?.(problem);
  gmRequest({
    url: 'https://www.geoguessr.com/api/v3/profiles',
    timeout: 15000,
    errorText: "couldn't reach geoguessr. check your connection.",
    timeoutText: 'geoguessr is taking too long. try again in a minute.',
  })
    .then(response => {
      if (response.status === 401 || response.status === 403) return done('sign in to geoguessr first.');
      if (response.status >= 300) return done(`geoguessr isn't responding (${response.status}). try again in a minute.`);
      const user = parseJsonSafe(response.responseText)?.user;
      if (user?.id) {
        account = { id: user.id, nick: user.nick, country: String(user.countryCode || '').toLowerCase() };
        GM_setValue('me', account);
        return done('');
      }
      done('sign in to geoguessr first.');
    })
    .catch(err => done(err.message));
}

// rate-limited get for geoguessr: max 1 req/sec, retries 429 using retry-after or exponential backoff
const duelApiUrl = id => `https://game-server.geoguessr.com/api/duels/${id}`;
let nextRequestAt = 0;
let requestQueue = Promise.resolve();

const waitTurn = () => (requestQueue = requestQueue
  .then(() => new Promise(resolve => setTimeout(resolve, Math.max(0, nextRequestAt - Date.now()))))
  .then(() => { nextRequestAt = Date.now() + 1000; }));

async function geoguessrGet(url, tries = 0) {
  await waitTurn();
  const response = await gmRequest({
    url,
    timeout: 30000,
    errorText: "couldn't reach geoguessr.",
    timeoutText: 'geoguessr took too long to answer.',
  });
  if (response.status === 429 && tries < 5) {
    const retryAfter = +(/retry-after:\s*(\d+)/i.exec(response.responseHeaders || '') || [])[1];
    const waitSeconds = retryAfter || 2 ** (tries + 1);
    nextRequestAt = Math.max(nextRequestAt, Date.now() + waitSeconds * 1e3);
    return geoguessrGet(url, tries + 1);
  }
  if (response.status >= 300) {
    throw new Error(
      response.status === 429
        ? 'geoguessr is rate-limiting. try again in a few minutes.'
        : `geoguessr answered ${response.status}`,
    );
  }
  return JSON.parse(response.responseText);
}

async function geoguessrWrite(method, path, body, headers = {}) {
  const response = await gmRequest({
    method,
    url: 'https://www.geoguessr.com' + path,
    headers: { 'Content-Type': 'application/json', ...headers },
    data: body === undefined ? undefined : JSON.stringify(body),
    timeout: 120000,
    errorText: "couldn't reach geoguessr.",
    timeoutText: 'geoguessr took too long to answer.',
  });
  if (response.status >= 300) {
    const cleanPath = path.replace(/[0-9a-f]{24}/, '…');
    throw new Error(`${method} ${cleanPath} → ${response.status} ${String(response.responseText || '').slice(0, 120)}`);
  }
  return { json: parseJsonSafe(response.responseText) };
}

async function supabase(method, path, body, token, prefer) {
  const response = await gmRequest({
    method,
    url: SUPABASE_URL + path,
    data: body ? JSON.stringify(body) : undefined,
    headers: {
      apikey: SUPABASE_KEY,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    timeout: 30000,
    errorText: "couldn't reach the sync server.",
    timeoutText: 'the sync server took too long to answer.',
  });
  const json = parseJsonSafe(response.responseText);
  if (response.status < 300) return json;
  const message = json?.msg || json?.message || json?.error_description || `sync error ${response.status}`;
  throw Object.assign(new Error(message.toLowerCase()), { status: response.status });
}

// --- 6. duel parsing ---
// turns a finished ranked solo duel from the api into { id, R, E, U }, or null if we should skip it
// E stays empty while geoguessr hasn't written the rating change yet (first ~3 min after duel end)
function parseDuel(duel) {
  const isRankedSolo = duel.status === 'Finished'
    && duel.options?.isRated
    && !duel.options.isTeamDuels
    && duel.teams?.length === 2
    && duel.teams.every(team => team.players?.length === 1);
  if (!isRankedSolo) return null;

  const myTeam = duel.teams.find(team => team.players.some(player => player.playerId === account.id));
  if (!myTeam) return null; // someone else's replay

  const theirTeam = duel.teams.find(team => team !== myTeam);
  const me = myTeam.players[0];
  const them = theirTeam.players[0];
  const options = duel.options;
  const map = options.map.name;
  const mode = RANKED_MODES[options.competitiveGameMode]
    || movementMode(duel.movementOptions || options.movementOptions || {});

  const rounds = me.guesses.map(guess => {
    const round = duel.rounds.find(r => r.roundNumber === guess.roundNumber);
    const pano = round.panorama;
    const guessedAt = unixSeconds(guess.created);
    return toRow(COLUMNS.round, {
      time: guessedAt,
      map,
      mode,
      kind: 'duel',
      lat: round5(pano.lat),
      lng: round5(pano.lng),
      score: guess.score,
      km: Math.round(guess.distance / 1e3),
      seconds: guessedAt - unixSeconds(round.startTime), // includes the ~4 s countdown
      country: pano.countryCode,
      pano: decodePanoId(pano.panoId),
      heading: pano.heading,
      pitch: pano.pitch,
      zoom: pano.zoom,
      gameId: duel.gameId,
      guessLat: round5(guess.lat),
      guessLng: round5(guess.lng),
    });
  });

  const start = unixSeconds(duel.rounds[0].startTime);
  const won = +(duel.result?.winningTeamId === myTeam.id);
  const lastEnd = duel.rounds.map(round => round.endTime && unixSeconds(round.endTime)).filter(Boolean).at(-1);

  // bronze/silver divisions have null ratings; freshly finished duels can also have null ratings briefly
  const ranked = (me.progressChange || {}).rankedSystemProgress;
  const unrated = ranked
    && ranked.ratingAfter == null
    && ranked.ratingBefore == null
    && Date.now() / 1e3 - (lastEnd || start) > 180;

  const ratings = ranked && (ranked.ratingAfter != null || unrated)
    ? [toRow(COLUMNS.rating, {
      time: start,
      mode: RANKED_MODES[ranked.gameMode] || mode,
      ratingBefore: ranked.ratingBefore ?? null,
      ratingAfter: ranked.ratingAfter ?? null,
      modeRatingBefore: ranked.gameModeRatingBefore ?? null,
      modeRatingAfter: ranked.gameModeRatingAfter ?? null,
      myRating: me.rating ?? null,
      theirRating: them.rating ?? null,
      win: won,
      map,
      gameId: duel.gameId,
    })]
    : [];

  const theirs = theirTeam.roundResults || [];
  const guessIn = (player, number) => (player.guesses || []).find(guess => guess.roundNumber === number);
  const duelRounds = (myTeam.roundResults || []).map((mine, i) => {
    const number = mine.roundNumber ?? i + 1;
    const myGuess = guessIn(me, number);
    const theirGuess = guessIn(them, number);
    const myAt = myGuess && Date.parse(myGuess.created);
    const theirAt = theirGuess && Date.parse(theirGuess.created);
    const first = myGuess && theirGuess
      ? (myAt < theirAt ? 1 : theirAt < myAt ? 0 : null)
      : myGuess ? 1 : theirGuess ? 0 : null;
    return toRow(COLUMNS.duelRound, {
      myScore: mine.score,
      theirScore: theirs[i]?.score ?? 0,
      myHp: mine.healthAfter,
      theirHp: theirs[i]?.healthAfter ?? 0,
      multiplier: mine.multiplier ?? 1,
      theirLat: theirGuess ? round5(theirGuess.lat) : null,
      theirLng: theirGuess ? round5(theirGuess.lng) : null,
      first,
    });
  });

  const duels = [toRow(COLUMNS.duel, {
    time: start,
    gameId: duel.gameId,
    win: won,
    mode,
    map,
    startHp: options.initialHealth || 6000,
    rounds: duelRounds,
    seconds: lastEnd ? lastEnd - start : null,
    theirRating: them.rating ?? null,
    theirCountry: (them.countryCode || '').toLowerCase() || null,
    myRating: me.rating ?? null,
  })];

  return { id: duel.gameId, R: rounds, E: ratings, U: duels };
}

// --- 7. country lookup from bundled 1:50m borders ---
let countryShapes;

function getCountryShapes() {
  if (countryShapes !== undefined) return countryShapes;
  try {
    const topology = JSON.parse(getResourceText('borders'));
    const isoCodes = JSON.parse(getResourceText('isocodes'));
    const alpha2 = Object.fromEntries(isoCodes.map(code => [code[2], code[0].toLowerCase()])); // numeric id → 'fr'
    countryShapes = topojson
      .feature(topology, topology.objects.countries)
      .features
      .filter(feature => alpha2[feature.id] && feature.geometry)
      .map(feature => {
        const polygons = feature.geometry.type === 'Polygon'
          ? [feature.geometry.coordinates]
          : feature.geometry.coordinates;
        let west = 180, south = 90, east = -180, north = -90;
        for (const polygon of polygons) {
          for (const [lng, lat] of polygon[0]) {
            west = Math.min(west, lng);
            south = Math.min(south, lat);
            east = Math.max(east, lng);
            north = Math.max(north, lat);
          }
        }
        return { code: alpha2[feature.id], polygons, bounds: [west, south, east, north] };
      });
  } catch {
    countryShapes = null;
  }
  return countryShapes;
}

function inRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function countryAt(lng, lat) {
  for (const { code, polygons, bounds: [west, south, east, north] } of getCountryShapes() || []) {
    if (lng < west || lng > east || lat < south || lat > north) continue;
    for (const [outline, ...holes] of polygons) {
      if (inRing(lng, lat, outline) && !holes.some(hole => inRing(lng, lat, hole))) return code;
    }
  }
  return ''; // sea, or too small for 1:50m borders
}

function tagGuessCountries(rounds) {
  if (!getCountryShapes()) return 0;
  let changed = 0;
  for (const round of rounds) {
    if (round[ROUND.guessCountry] === undefined && round[ROUND.guessLat] != null) {
      round[ROUND.guessCountry] = countryAt(round[ROUND.guessLng], round[ROUND.guessLat]);
      changed++;
    }
  }
  return changed;
}

const regionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });
const countryNameAt = (lat, lng) => {
  const code = countryAt(lng, lat);
  return code ? regionDisplayNames.of(code.toUpperCase()) : 'the sea';
};

let offlineWorldGeoJson;
function getOfflineWorldGeoJson() {
  if (offlineWorldGeoJson !== undefined) return offlineWorldGeoJson;
  try {
    const topology = JSON.parse(getResourceText('borders'));
    const fc = topojson.feature(topology, topology.objects.countries);
    offlineWorldGeoJson = {
      type: 'FeatureCollection',
      features: fc.features
        .filter(feature => feature.geometry)
        .map(feature => ({ type: 'Feature', properties: {}, geometry: feature.geometry })),
    };
  } catch {
    offlineWorldGeoJson = null;
  }
  return offlineWorldGeoJson;
}

// --- 8. row validation & persistence ---
const IS_VALID_ROW = {
  R: row => Array.isArray(row) && row.length >= 15
    && isNumber(row[ROUND.time]) && isNumber(row[ROUND.lat]) && isNumber(row[ROUND.lng])
    && isNumber(row[ROUND.score]) && typeof row[ROUND.gameId] === 'string',
  E: row => Array.isArray(row) && row.length >= 11
    && isNumber(row[RATING.time]) && typeof row[RATING.gameId] === 'string'
    && ((isNumber(row[RATING.ratingBefore]) && isNumber(row[RATING.ratingAfter]))
      || (row[RATING.ratingBefore] == null && row[RATING.ratingAfter] == null)),
  U: row => Array.isArray(row) && row.length >= 7
    && isNumber(row[DUEL.time]) && typeof row[DUEL.gameId] === 'string' && Array.isArray(row[DUEL.rounds]),
};

// merges { R, E, U } into storage per table by gameId, returns how many new games were added
function saveRows(incoming) {
  let newGames = 0;
  for (const table of TABLES) {
    const saved = getSaved(table, []);
    const gameId = row => row[GAME_ID_COLUMN[table]];
    const known = new Set(saved.map(gameId));
    const list = Array.isArray(incoming[table]) ? incoming[table] : [];
    const added = list.filter(row => IS_VALID_ROW[table](row) && !known.has(gameId(row)));
    if (table === 'R') {
      tagGuessCountries(added);
      newGames = new Set(added.map(gameId)).size;
    }
    if (added.length) setSaved(table, saved.concat(added));
  }
  return newGames;
}

// --- 9. optional cloud sync (supabase) ---
const getSession = () => GM_getValue('sb', null);
const saveSession = auth => GM_setValue('sb', {
  access: auth.access_token,
  refresh: auth.refresh_token,
  exp: Date.now() / 1e3 + (auth.expires_in || 3600) - 60,
  uid: auth.user.id,
  email: auth.user.email,
});

async function freshSession() {
  const session = getSession();
  if (!session || Date.now() / 1e3 < session.exp) return session;
  try {
    const auth = await supabase('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: session.refresh });
    saveSession(auth);
    return getSession();
  } catch (error) {
    if (error.status === 400 || error.status === 401) GM_setValue('sb', null);
    throw error;
  }
}

async function signIn(email, password, createAccount) {
  if (createAccount) {
    const auth = await supabase('POST', '/auth/v1/signup', { email, password });
    if (!auth?.access_token) return 'check your email to confirm the account, then sign in.';
    saveSession(auth);
  } else {
    const auth = await supabase('POST', '/auth/v1/token?grant_type=password', { email, password });
    saveSession(auth);
  }
  setSaved('outbox', [...new Set(getSaved('R', []).map(row => row[ROUND.gameId]))]);
  setSaved('cursor', null);
  await sync();
  return '';
}

const queueUpload = gameId => {
  const outbox = getSaved('outbox', []);
  if (!outbox.includes(gameId)) setSaved('outbox', [...outbox, gameId]);
};

async function pushOutbox(session) {
  let outbox = getSaved('outbox', []);
  if (!outbox.length) return;
  const rowsByGame = {};
  for (const table of TABLES) {
    const byGame = (rowsByGame[table] = {});
    for (const row of getSaved(table, [])) {
      (byGame[row[GAME_ID_COLUMN[table]]] ??= []).push(row);
    }
  }
  for (; outbox.length; outbox = outbox.slice(200)) {
    const games = outbox.slice(0, 200).map(id => ({
      owner: session.uid,
      id,
      player: account.id,
      data: { R: rowsByGame.R[id] || [], E: rowsByGame.E[id] || [], U: rowsByGame.U[id] || [] },
    }));
    await supabase('POST', '/rest/v1/games?on_conflict=owner,id', games, session.access, 'resolution=merge-duplicates,return=minimal');
    setSaved('outbox', outbox.slice(200));
  }
}

async function pullUpdates(session) {
  const q = encodeURIComponent;
  for (;;) {
    const cursor = getSaved('cursor', null);
    const after = cursor
      ? `&or=(created_at.gt.${q(cursor[0])},and(created_at.eq.${q(cursor[0])},id.gt.${q(cursor[1])}))`
      : '';
    const path = `/rest/v1/games?select=id,data,created_at&owner=eq.${q(session.uid)}&player=eq.${q(account.id)}${after}&order=created_at.asc,id.asc&limit=500`;
    const page = await supabase('GET', path, null, session.access);
    const rows = { R: [], E: [], U: [] };
    for (const game of page) {
      for (const table of TABLES) {
        if (Array.isArray(game.data?.[table])) rows[table].push(...game.data[table]);
      }
    }
    saveRows(rows);
    if (page.length) setSaved('cursor', [page.at(-1).created_at, page.at(-1).id]);
    if (page.length < 500) break;
  }
}

async function syncMaps(session) {
  const q = encodeURIComponent;
  const path = `/rest/v1/games?select=data&owner=eq.${q(session.uid)}&player=eq.${q(account.id)}&id=eq.${MAPS_ROW_ID}`;
  const rows = await supabase('GET', path, null, session.access);
  const remote = rows?.[0]?.data;
  const remoteMaps = remote?.maps && typeof remote.maps === 'object' ? remote.maps : null;
  const remoteAt = Number(remote?.updatedAt) || 0;
  let localMaps = getSaved('maps', {});
  let localAt = getSaved('mapsAt', 0);
  let dirty = getSaved('mapsDirty', false);

  if (remoteMaps) {
    if (!localAt && Object.keys(localMaps).length) {
      // first sync on a device that already has local maps: merge both sides
      localMaps = { ...remoteMaps, ...localMaps };
      localAt = Math.max(Date.now(), remoteAt + 1);
      setSaved('maps', localMaps);
      setSaved('mapsAt', localAt);
      dirty = true;
      dashboardStale = true;
    } else if (!dirty || remoteAt > localAt) {
      const changed = JSON.stringify(localMaps) !== JSON.stringify(remoteMaps);
      localMaps = remoteMaps;
      localAt = remoteAt || Date.now();
      setSaved('maps', localMaps);
      setSaved('mapsAt', localAt);
      setSaved('mapsDirty', false);
      dirty = false;
      if (changed) {
        dashboardStale = true;
        updateMapBadge();
      }
    }
  } else if (Object.keys(localMaps).length) {
    dirty = true;
  }

  if (dirty) {
    const updatedAt = localAt || Date.now();
    await supabase(
      'POST',
      '/rest/v1/games?on_conflict=owner,id',
      [{ owner: session.uid, id: MAPS_ROW_ID, player: account.id, data: { maps: localMaps, updatedAt } }],
      session.access,
      'resolution=merge-duplicates,return=minimal',
    );
    setSaved('mapsAt', updatedAt);
    setSaved('mapsDirty', false);
  }
}

let syncRunning = null;
function sync() {
  if (!account || !getSession()) return Promise.resolve();
  return (syncRunning ||= (async () => {
    const session = await freshSession();
    if (!session) return;
    await pushOutbox(session);
    await pullUpdates(session);
    await syncMaps(session);
    setSaved('synced', Date.now());
  })()
    .catch(error => {
      setSaved('syncerr', error.message);
      throw error;
    })
    .finally(() => {
      syncRunning = null;
    }));
}

let syncTimer;
const syncSoon = (delayMs = 2000) => {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync().catch(() => {}), delayMs);
};

async function deleteCloudGames() {
  const session = await freshSession();
  if (session) {
    const q = encodeURIComponent;
    await supabase('DELETE', `/rest/v1/games?owner=eq.${q(session.uid)}&player=eq.${q(account.id)}`, null, session.access);
  }
  setSaved('cursor', null);
}

// --- 10. activity feed importer ---
function collectDuelIds(entry, ids) {
  const payload = typeof entry.payload === 'string' ? parseJsonSafe(entry.payload) : entry.payload;
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node.gameId === 'string' && /duel/i.test(node.gameMode || '') && !/team/i.test(node.gameMode)) {
      ids.add(node.gameId);
    }
    visit(node.payload);
  };
  visit(payload);
}

let importing = false;
let stopImport = false;
let importProgress = null;

async function importRecent({ maxDuels = Infinity, onProgress = () => {}, quick = false, days = 90, onlyIds = null } = {}) {
  if (importing || !account) return null;
  importing = true;
  stopImport = false;
  try {
    const cutoff = Date.now() - days * 864e5;
    const logged = new Set(getSaved('E', []).map(row => row[RATING.gameId]));
    const checked = getSaved('done', {});
    const seen = new Set();
    const missingRating = new Set(getSaved('U', []).map(row => row[DUEL.gameId]).filter(id => !logged.has(id)));
    const broken = new Set(getSaved('broken', []));

    let found = 0;
    let checkedCount = 0;
    let added = 0;
    let failed = 0;
    let pastCutoff = false;
    let pageToken = '';

    onProgress(0, maxDuels);

    const fetchDuelBatch = async ids => {
      const rows = { R: [], E: [], U: [] };
      const finished = [];
      let next = 0;

      const worker = async () => {
        while (next < ids.length && found < maxDuels && !stopImport) {
          const id = ids[next++];
          try {
            const duel = await geoguessrGet(duelApiUrl(id));
            broken.delete(id);
            if (duel.status !== 'Finished') continue;
            if (duel.rounds?.[0] && unixSeconds(duel.rounds[0].startTime) * 1e3 < cutoff && !missingRating.has(id)) {
              pastCutoff = true;
              continue;
            }
            const game = parseDuel(duel);
            if (game && !game.E.length) continue; // rating not written yet
            finished.push(id);
            if (game) {
              for (const table of TABLES) rows[table].push(...game[table]);
              found++;
              onProgress(Math.min(found, maxDuels), maxDuels);
            }
          } catch {
            broken.add(id);
            failed++;
          } finally {
            onProgress(Math.min(found, maxDuels), maxDuels, undefined, ++checkedCount);
          }
        }
      };

      await Promise.all([worker(), worker()]);
      added += saveRows(rows);
      setSaved('broken', [...broken]);
      const done = getSaved('done', {});
      for (const id of finished) done[id] = checked[id] = 1;
      setSaved('done', done);
      if (getSession()) new Set(rows.R.map(row => row[ROUND.gameId])).forEach(queueUpload);
    };

    if (onlyIds) {
      await fetchDuelBatch(onlyIds.filter(id => !logged.has(id)));
    } else {
      const maxPages = quick ? 10 : 1000;
      for (let page = 0; page < maxPages && !pastCutoff && found < maxDuels && !stopImport; page++) {
        const feedUrl = `https://www.geoguessr.com/api/v4/feed/private${pageToken ? `?paginationToken=${encodeURIComponent(pageToken)}` : ''}`;
        const feed = await geoguessrGet(feedUrl);
        const ids = new Set();
        for (const entry of feed.entries || []) {
          if (Date.parse(entry.time || '') < cutoff) {
            pastCutoff = true;
            break;
          }
          collectDuelIds(entry, ids);
        }
        const toFetch = [];
        for (const id of ids) {
          if (seen.has(id)) continue;
          seen.add(id);
          if (logged.has(id)) found++;
          else if (!checked[id] || missingRating.has(id)) toFetch.push(id);
        }
        await fetchDuelBatch(toFetch);
        onProgress(Math.min(found, maxDuels), maxDuels, page + 1);
        if (quick && ids.size && !toFetch.length) break;
        if (!feed.entries?.length || !feed.paginationToken || feed.paginationToken === pageToken) break;
        pageToken = feed.paginationToken;
      }
      if (!stopImport) {
        await fetchDuelBatch([...missingRating].filter(id => !seen.has(id)));
      }
    }

    if (!quick && !onlyIds) setSaved('imported500', Date.now());
    if (added && getSession()) syncSoon(0);
    return { added, failed, stopped: stopImport };
  } finally {
    importing = false;
    stopImport = false;
  }
}

async function catchUp() {
  if (importing || !account || !loggingOn() || inGame()) return;
  if (!getSaved('imported500', 0)) return runImport(null, { maxDuels: 100 });
  if (!getSaved('E', []).length || Date.now() - getSaved('caught', 0) < 3600e3) return;
  setSaved('caught', Date.now());
  const added = (await importRecent({ maxDuels: 500, quick: true }).catch(() => null))?.added;
  if (added) {
    toast(`found ${plural(added, 'duel')} pinsight missed`);
    dashboardStale = true;
    refreshDashboard();
  }
}

function showImportProgress() {
  if (!importProgress) return hideNote('imp');
  const { title, found, max, page, checked } = importProgress;
  const percent = !max
    ? 0
    : max === Infinity
      ? Math.min(95, Math.round(100 * found / (found + 200)))
      : Math.round(100 * found / max);
  const text = !max ? 'finding your duels…' : max === Infinity ? `${found} found` : `${found} of up to ${max}`;
  const meta = text
    + (page ? ` · activity page ${page}` : '')
    + (checked ? ` · ${checked.toLocaleString()} duels checked` : '');
  showNote(
    `<span>${title}</span><button type="button" class="x" data-stop>${stopImport ? 'stopping…' : 'stop'}</button>`,
    meta,
    { id: 'imp', ms: 0, bar: percent },
  );
}

const IMPORT_BUTTONS = '#pt-import,#pt-importall,#pt-retrybroken';
const setImportButtonsDisabled = disabled => {
  document.querySelectorAll(IMPORT_BUTTONS).forEach(button => { button.disabled = disabled; });
  if (!disabled) renderImportRows();
};

function renderImportRows() {
  const note = document.getElementById('pt-broken-note');
  if (!note) return;
  const broken = getSaved('broken', []).length;
  note.textContent = broken
    ? `${plural(broken, 'duel')} didn't load last time. retry tries just those.`
    : 'none. everything loaded fine.';
  document.getElementById('pt-retrybroken').disabled = !broken || importing;
}

function runWithProgress(button, title, task, summarize) {
  if (importing) return;
  const label = button?.textContent;
  if (button) button.style.minWidth = `${button.offsetWidth}px`;
  setImportButtonsDisabled(true);
  importProgress = { title, found: 0, max: 0 };
  showImportProgress();

  const onProgress = (found, max, page, checked) => {
    importProgress = {
      ...importProgress,
      found,
      max,
      page: page ?? importProgress?.page,
      checked: checked ?? importProgress?.checked,
    };
    showImportProgress();
    if (button) button.textContent = `${found}…`;
  };

  task(onProgress)
    .then(
      result => {
        if (result) {
          toast(!result.stopped ? summarize(result) : result.added ? `stopped · ${summarize(result)}` : 'stopped');
        }
        dashboardStale = true;
        refreshDashboard();
      },
      error => toast(`import stopped: ${error.message}`),
    )
    .finally(() => {
      importProgress = null;
      showImportProgress();
      setImportButtonsDisabled(false);
      if (button?.isConnected) {
        button.textContent = label;
        button.style.minWidth = '';
      }
    });
}

function runImport(button, { days = 90, maxDuels = Infinity, onlyIds = null } = {}) {
  runWithProgress(
    button,
    'importing ranked duels',
    onProgress => importRecent({ maxDuels, onProgress, days, onlyIds }),
    ({ added, failed }) => {
      const summary = added
        ? `imported ${plural(added, 'ranked duel')}`
        : onlyIds
          ? 'nothing new imported'
          : `no new ranked duels in the last ${days > 90 ? 'year' : '3 months'}`;
      return summary + (failed ? ` · ${failed} ${onlyIds ? 'still ' : ''}didn't load${onlyIds ? '' : ' (retry in options)'}` : '');
    },
  );
}

// --- 11. live duel tracker ---
function pendingDuelIds() {
  const pending = getSaved('pend', {});
  const checked = getSaved('done', {});
  const remember = id => checked[id] || pending[id] || (pending[id] = Date.now());

  const duelPage = location.pathname.match(/^\/duels\/([\w-]+)/);
  if (duelPage) remember(duelPage[1]);
  for (const entry of unsafeWindow.performance.getEntriesByType('resource')) {
    const match = entry.name.match(/\/api\/duels\/([\w-]+)/);
    if (match) remember(match[1]);
  }
  unsafeWindow.performance.clearResourceTimings();

  for (const [id, firstSeen] of Object.entries(pending)) {
    if (Date.now() - (firstSeen[1] ?? firstSeen) > 6 * 3600e3) delete pending[id];
  }
  setSaved('pend', pending);
  return Object.keys(pending);
}

function markChecked(id) {
  const checked = getSaved('done', {});
  const pending = getSaved('pend', {});
  checked[id] = 1;
  delete pending[id];
  setSaved('done', checked);
  setSaved('pend', pending);
}

const inFlight = new Set();
function checkPendingDuels() {
  if (!loggingOn()) return;
  if (!account) return loadAccount(() => account && checkPendingDuels());
  for (const id of pendingDuelIds()) {
    if (inFlight.has(id)) continue;
    inFlight.add(id);
    geoguessrGet(duelApiUrl(id))
      .then(duel => {
        if (duel.status !== 'Finished') return;
        const game = parseDuel(duel);
        if (game && !game.E.length) return;
        markChecked(id);
        const added = game && saveRows(game);
        if (!added) return;
        if (getSession()) {
          queueUpload(game.id);
          syncSoon();
        }
        showDuelResult(game);
      })
      .catch(() => {})
      .finally(() => inFlight.delete(id));
  }
}

function showDuelResult(game) {
  const rating = game.E[0];
  const mode = rating[RATING.mode];
  const won = rating[RATING.win];
  const signed = x => (x > 0 ? '+' : x < 0 ? '−' : '±') + Math.abs(x).toLocaleString();
  const tone = x => (x > 0 ? 'pos' : x < 0 ? 'neg' : '');
  const line = (label, before, after) => (before != null && after != null
    ? `<div class="r"><span>${label}</span><span class="tab"><span class="${tone(after - before)}">${signed(after - before)}</span> → ${after.toLocaleString()}</span></div>`
    : '');
  const lines = line(escapeHtml(mode), rating[RATING.modeRatingBefore], rating[RATING.modeRatingAfter])
    + line('overall', rating[RATING.ratingBefore], rating[RATING.ratingAfter]);
  showNote(
    `<span><span class="${won ? 'pos' : 'neg'}">${won ? 'win' : 'loss'}</span> · ${escapeHtml(mode)}</span><span class="dim">logged ✓</span>`,
    lines || 'no rating in this division',
    { ms: 9000 },
  );
}

// --- 12. notices ---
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

function showNote(head, meta = '', options = {}) {
  loadFont();
  let stack = document.getElementById('pt-notes');
  if (!stack) {
    document.documentElement.append(Object.assign(document.createElement('style'), { id: 'pt-notes-css', textContent: NOTE_CSS }));
    document.documentElement.append(stack = Object.assign(document.createElement('div'), { id: 'pt-notes' }));
    stack.setAttribute('aria-live', 'polite');
    stack.addEventListener('click', event => {
      if (!event.target.closest('[data-stop]') || !importing) return;
      stopImport = true;
      showImportProgress();
    });
  }
  stack.classList.toggle('cb', colorblind());
  let card = options.id && stack.querySelector(`[data-id="${options.id}"]`);
  if (!card) {
    card = document.createElement('div');
    card.className = 'n';
    if (options.id) card.dataset.id = options.id;
    stack.append(card);
  }
  card.innerHTML = `<div class="h">${head}</div>${meta ? `<div class="m">${meta}</div>` : ''}${options.bar != null ? `<div class="t"><i style="width:${options.bar}%"></i></div>` : ''}`;
  clearTimeout(card.dataset.t);
  if (options.ms !== 0) card.dataset.t = setTimeout(() => card.remove(), options.ms || 4000);
}

const hideNote = id => document.querySelector(`#pt-notes [data-id="${id}"]`)?.remove();
const toast = text => showNote(escapeHtml(text));

// --- 13. icons ---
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
const ICON = Object.fromEntries(Object.keys(LUCIDE).map(name => [name, icon(name)]));
const STAR = icon('star', 'pt-star');
// country outlines for the wrapped share cards: Natural Earth 1:50m admin-0 (public domain, naturalearthdata.com),
// simplified and packed as "iso2:ring|ring;..." where a ring is base-36 x,y pairs in tenths of a degree, delta-encoded
const WORLD_SHAPES = 'zw:8p,-68,-j,2,-4,4,-a,2,-3,5,0,6,-4,0,-1,4,-a,6,-9,h,h,-2,9,b,9,4,1,5,8,4,7,0,0,-4,8,0,h,-7,1,-h,-3,-5,3,-b,-5,-7,-1,-6;zm:8g,-4c,-9,-1,-6,-3,-1,-5,-9,-4,-b,-b,-l,5,-d,-1,-c,a,-2,3,0,x,k,0,0,l,4,-2,0,-3,9,2,0,-4,7,-3,8,-1,4,4,4,-6,8,-3,6,-9,6,2,2,-2,0,c,-3,-2,-4,1,-7,7,2,a,-2,e,5,7,j,3,2,-4,m,-a,5,-a,-4,-3,0,-c,2,-2,-5,-3,0,-6,-3,-4,5,-4,-u,-a;ye:er,4m,-8,-3,-1,-6,-6,-4,-n,-7,-6,-5,-7,-1,-c,-5,-b,-2,-7,-5,-a,-2,-5,1,-6,m,-2,3,1,c,4,3,1,8,y,-2,4,-4,b,d,a,4,s,4|ey,3i,7,0,-8,-3,-4,2;vn:u0,5z,-8,-6,-5,1,1,-3,-8,-8,-4,-9,9,-b,-1,-2,o,-n,6,-s,-2,0,1,-6,-3,-7,-h,-9,-3,3,-1,-3,-3,1,2,-2,-3,0,3,-2,-2,-2,-5,3,5,-6,-2,0,-6,4,4,-6,-e,-8,0,a,3,3,-7,5,5,1,1,4,8,1,4,-2,-3,8,5,1,0,2,b,5,1,a,-3,7,4,c,-5,5,2,2,-7,5,-2,5,-e,e,0,3,-c,6,1,4,6,-1,3,4,-5,4,2,2,-5,3,-5,-2,-5,2,-2,4,0,4,-2,0,-6,7,4,4,5,-4,3,4,6,-3,e,8,5,-4,a,-1,-2,-3,1,-5;ve:-hq,33,-1,-2,-5,1|-go,2d,2,-3,-9,-7,3,-5,-7,-3,0,-5,-3,-3,8,-a,-a,-6,-b,-3,-2,-4,-4,3,-7,0,-8,4,6,-7,2,-b,6,-1,0,-2,-m,-f,0,3,-7,-2,-6,4,-3,c,-7,4,6,6,-6,b,4,h,-j,-1,-7,9,-j,0,-5,5,1,8,-4,8,-6,1,7,g,7,9,7,2,-7,-3,4,-9,-5,-9,4,-7,5,1,1,5,-4,8,0,5,h,5,-5,4,3,3,4,-7,8,-1,4,-2,3,-7,j,1,3,-3,8,-2,e,4,-6,1,o,1,-a,-2,2,-4,1,1,3,-4,2,2,4,-4,1,3,8,-5,-4,-8,-4,0,3,-2;vu:1ab,-44,1,-4,3,3,0,-7,-3,0,-2,2,0,8|1ai,-4h,4,-3,-4,-2,-2,7;uz:jp,bq,3,0,-a,-7,c,-4,3,4,5,-5,9,-2,-e,-6,-b,0,-2,2,4,3,-4,3,-7,-3,-3,1,-2,-2,1,-4,-7,0,4,-1,-5,-5,-b,-1,0,-3,7,-3,0,-4,3,-3,-6,-a,-d,1,1,7,-a,2,-i,a,-d,8,-6,b,-i,3,1,4,-2,4,-e,6,-4,-2,3,-3,-5,2,-a,-6,0,-6,-a,0,0,11,q,6,o,-c,a,-9,t,2,9,-8,3,1,-1,-a,5,0,2,-8,c,0,1,-4,4,-2,8,8;uy:-eu,-9d,-4,-7,-b,-5,-d,0,-a,4,-7,1,-5,7,0,5,3,2,-1,b,6,h,8,1,8,-7,0,-3,4,2,i,-c,7,-6,-4,-5;vi:-i0,4y,2,0,-3,-1;pr:-id,54,5,-2,-4,-2,-c,0,0,5;us:-10v,fp,-2,1,1,2,2,-2|-1bn,ho,b,1,h,-4,-a,-3,-8,4,-d,0,1,3|-1a5,gs,4,-1,1,-4,-5,-1,-d,4|-16h,g2,5,0,2,-2,-7,-1,2,-2,-a,-2,-3,-3,2,2,-4,1,-1,-2,-4,4,6,4,4,-4,-1,6|-104,fj,0,-6,-6,-5,-4,4,3,1,-3,8,-b,-5,-1,2,6,4,-6,2,-6,7,-7,1,-1,4,5,0,-4,2,3,1,-5,-1,-3,3,1,4,-3,-3,-6,3,-6,9,-1,-2,4,-a,-8,2,-1,4,2,1,-4,1,0,-2,-8,2,-1,-1,a,-4,-5,-3,-w,d,3,5,2,-4,3,2,-4,2,-a,-3,-a,2,0,2,-r,-1,-8,3,2,4,-5,-3,-7,1,2,2,-9,0,2,1,-2,2,2,1,-e,-2,-2,1,2,2,-5,-1,-3,-3,3,-2,-3,-1,6,0,-4,-5,-a,1,-2,-3,-1,1,-c,-7,-a,1,9,5,-9,0,5,5,1,4,9,3,d,-1,-a,3,7,3,-f,-3,-8,-3,-7,-6,-6,0,3,-3,-a,-4,-5,-4,8,-2,0,-2,-8,-6,-m,-8,-2,-4,-i,-6,-2,-1,3,-1,-2,-1,-r,-7,-3,0,3,1,-3,1,-6,-5,-5,1,-1,-2,-4,1,-2,-3,0,3,g,8,e,-1,-2,2,2,3,e,6,2,-1,4,5,8,2,-2,2,1,4,4,1,-3,2,5,3,2,4,-e,-5,-3,3,4,1,-7,0,-2,-6,-7,5,-7,2,-h,-5,4,2,1,3,-4,0,2,5,-6,7,5,4,-8,-4,1,-3,-d,-2,-f,7,6,4,5,-1,-1,-2,4,2,3,-2,3,2,-5,1,3,0,-f,0,2,2,-4,2,-3,-2,-6,6,4,0,-3,1,5,1,-1,2,5,4,4,0,2,2,-2,-1,0,3,4,1,0,2,b,-2,a,5,e,2,1,1,-2,5,-5,1,6,2,0,2,-9,0,-9,-4,-5,3,1,-3,-u,2,-8,6,7,1,-j,4,h,4,8,0,-2,2,d,3,9,0,-3,0,-1,-4,3,-1,r,1,-8,2,-8,5,2,0,8,-4,e,-1,-2,2,-f,1,2,3,-i,1,-6,5,-r,8,4,0,2,5,j,0,8,3,g,b,-2,-1,k,4,2,-3,1,2,4,0,-7,1,4,2,i,1,e,5,9,-3,-5,-2,1,-1,b,3,7,-3,j,0,-2,-1,7,-1,-1,-1,q,0,1b,-5,e,1,m,-4,0,-2m,j,0,-1,-2,g,-9,2,-3,8,3,3,4,8,2,l,-e,g,-i,h,-5|-19f,fa,4,-3,-f,-3,-3,1,4,4|-111,ff,-4,-2,0,2|-10h,fb,1,-2,-4,1,0,2|-10p,fl,-3,-2,-3,3,3,3|-10e,ff,-2,-3,-2,2,-4,-2,2,6,3,2|-112,fu,4,-1,0,-3,-3,2,1,-3,-4,0,-4,5|-10x,f9,3,0,-1,-2,-7,6|-151,gm,5,6,2,-1|-1d7,ed,-6,0,6,2|-11i,fy,4,-7,-1,-5,-3,3,1,2,-4,1,1,2,-3,2,-3,-2,0,3,4,2|-11f,g6,5,-1,4,-5,-5,4,4,-6,-5,-3,-5,d|-11p,g6,1,-2,6,0,0,-2,-3,0,3,-1,1,-2,-7,2,-3,-3,-7,6,3,2|-114,fn,4,0,a,-8,-4,0,6,-3,0,-5,-b,6,1,3,-7,2,5,1,-5,1|-118,fs,3,-1,-2,-6,-3,0,1,4,-3,3|-16c,g8,4,-2,-e,-1,6,2,0,1|-1ao,et,-b,-5,8,7,5,0|-1aa,ez,4,0,-6,-4,-a,-2,b,4,-3,2|-1cj,eg,-6,0,d,3|-1d2,ef,1,-2,-5,-1,3,4|-1df,ec,-3,3,6,-1|-178,5a,-3,1,-1,6,2,6,a,-8|-17h,5t,5,-1,-4,-2,-3,3|-17u,5z,2,-2,-5,0,-2,3,3,1|-18a,63,-4,1,4,2|-kr,ci,w,0,2,3,4,0,6,6,3,8,8,8,3,-3,7,1,4,-2,0,-e,4,-1,-1,-3,4,-1,1,-4,-b,-4,-4,1,0,-2,-3,0,0,3,-3,-6,-c,-3,-5,-9,2,-2,-4,-3,6,-5,4,0,-1,3,2,-4,-8,-2,0,2,-5,-2,1,2,-3,1,-1,-4,-e,-1,-b,-5,0,4,1,-3,-4,-4,3,-1,-1,-6,0,2,-7,-a,-7,5,4,5,-5,-4,6,-c,-9,-c,2,8,-2,0,0,4,-4,0,3,2,-3,1,1,5,3,3,-7,-2,2,-9,-3,1,4,-4,-9,3,2,5,-3,-3,0,-2,a,-5,-2,-2,-6,5,8,-6,-2,-3,-3,2,5,-4,-a,2,8,-4,5,0,5,-b,-4,9,1,-6,-3,2,-5,-3,-1,2,0,-2,6,0,0,-3,3,1,-4,-4,-8,1,5,-2,-3,-3,-3,2,1,-2,6,-2,-a,-1,-5,-8,-1,3,0,-3,-8,-2,-b,-a,-7,-2,0,-2,-2,1,1,-2,-8,-b,3,-d,7,-d,0,-6,-3,9,7,-k,0,-a,-4,-6,-6,-1,0,2,2,0,-8,7,-3,5,2,2,-2,-1,0,4,-3,-1,-4,6,3,4,-4,-1,1,b,-a,a,-6,2,-a,-4,-3,6,-9,1,4,0,-2,1,-9,-2,2,3,-a,-4,2,1,-2,4,-1,-3,-m,-1,1,-3,8,0,0,-2,-3,-2,7,-4,-4,-2,-8,5,0,-4,-2,2,-4,-2,-5,2,1,3,-7,2,-4,-2,-f,1,0,3,-1,-3,-9,-3,3,1,-5,2,1,-3,-4,-4,-9,-5,2,1,-6,1,2,-2,-8,-4,1,-1,-3,-2,0,-5,-4,2,3,-3,1,-7,3,-5,-3,-1,-h,5,-4,b,-j,m,-9,2,-a,-9,-b,6,-5,a,-f,c,-i,0,0,-5,-s,0,-12,c,1,2,-o,-2,-4,8,-9,4,-1,3,-l,6,-1,5,-c,c,1,6,-6,3,-1,3,1,3,3,-3,-2,5,8,1,-9,0,-1,-3,-5,2,1,2,-8,7,-1,9,-5,5,2,c,-4,d,4,9,1,p,8,0,-9,1,2,4,-2,2,3,1,-3,0,-6,e,j,-3,1,-2,-4,-5,6,5,-1,-6,-4,-2,3,0,3,3,2,6,-3,2,1,1,-3,2,2,2,-3,3,7o,0,0,4,3,-1,3,-6,g,-1,f,-5,6,1,e,-2,b,3,z,-e,3,-4,5,0,1,-4,4,0,0,-3,a,-5,5,-h,-4,-a,-6,-5,4,-4,11,b,-2,7,4,1,k,0,6,7|-k5,be,6,1,-l,-5,h,6;gs:-ab,-f1,8,-2,5,-5,-3,-1,-8,6,-b,3;fk:-gd,-e9,6,-3,3,2,2,-2,-9,-3,0,-2,-5,1,1,-2,-4,0,-1,3,5,2|-gr,-eb,a,1,-b,-8,-6,1,8,3,-4,1,4,1,-4,2;im:-18,f2,-4,-1,4,3;gb:-r,ec,-9,-2,-h,5,c,4,1,2,-1,4,-6,-1,4,3,c,2,0,1,4,-1,-4,2,2,7,-3,-1,-4,5,6,4,-j,-3,-2,2,4,6,-2,2,3,2,-2,3,-4,-3,2,3,-4,-2,-2,-6,-2,0,6,e,-5,-3,-4,2,4,2,1,3,-2,2,2,1,-1,2,1,2,4,0,-2,2,4,2,0,3,j,0,-1,-3,-8,-3,1,-2,-2,-2,m,0,-6,-a,-8,-2,6,-1,-b,-2,h,-2,4,-3,5,-9,b,-6,2,-5,-8,1,a,-4,1,-1,-4,-3,d,0,4,-3,-4,-8,-9,-3,a,-1,-4,-5,-8,-1,-g,1,-6,-3,-a,1,-4,-1,-3,-4,-5,2,-9,-4,-6,1,f,b,b,0,7,5|-d,gt,2,-1,-2,-5,0,3,-4,1|-1m,fn,-5,0,2,2,-2,1,2,0|-1p,fj,0,-2,-4,0|-1q,g8,-2,-4,-7,-2,2,1,-1,3|-1p,fz,0,-2,4,-1,-3,-2,-8,4,4,3|-1q,f1,-4,0,-4,3,-6,-3,-5,4,9,6,b,1,4,-4,-2,-2,4,-1;ae:fn,75,1,-7,-3,-3,-1,3,-2,-1,0,-7,2,-1,-5,-2,-4,-d,-p,3,-a,c,0,2,3,-3,k,1,5,2,h,i;ua:am,d3,-o,-5,-8,-5,2,3,-4,-2,1,-5,-b,5,-d,-1,-7,2,2,1,-4,2,a,0,-6,0,-2,6,1,-6,-3,2,-8,-2,-6,-7,-6,-2,1,-4,-3,1,-6,-2,-6,3,7,5,1,5,b,-1,-a,b,0,5,-g,5,-q,-8,-4,2,-g,0,-8,7,4,5,3,-1,-1,6,e,9,-5,b,8,3,f,0,i,-4,5,1,5,-2,4,2,2,-2,9,1,3,-2,1,4,4,3,r,3,7,-5,-3,-1,1,-4,b,-3,3,-6,a,-2,8,2,6,-5,3,2,i,-5,0,-3,-4,-3,3,-2,-4,-2,4,-3,-2,-4,-e,-3;ug:9f,-a,-v,0,-9,-5,-3,1,3,m,e,c,-6,5,3,c,8,1,3,-3,9,4,5,-1,5,4,4,-5,6,-k,-b,-f;tm:fk,bh,a,0,0,6,a,6,5,-2,-3,3,4,2,e,-6,2,-4,-1,-4,i,-3,6,-b,d,-8,i,-a,a,-2,-1,-7,-7,3,-2,-3,-8,-2,-3,-8,-e,-5,0,-4,-8,-2,-a,4,-2,a,-8,0,-a,9,-a,2,-b,5,-i,-1,-7,-6,-8,-2,0,g,-2,3,-5,1,0,3,4,-1,-1,4,-5,1,0,-2,-3,6,2,6,a,-4,5,1,3,4,-6,4,-3,6,-8,-1,-1,-8,-4,6,6,3,a,2,8,-3,5,-7;tr:bj,bj,d,1,8,-7,1,-8,7,-1,4,-3,-2,1,-2,-4,-4,0,4,-b,-2,-4,4,-2,2,-6,-5,-1,-2,3,-d,1,-4,-3,-2,2,-f,-2,-d,-4,-c,2,-8,-3,-7,2,-1,-6,-5,-4,-3,5,4,4,-2,2,-6,-3,-7,2,-a,-6,-9,-2,-e,8,-8,1,-2,-6,-7,-1,-5,1,-2,4,-f,0,7,3,-9,0,2,2,-4,5,1,3,-9,3,1,3,3,-3,4,2,-3,2,2,2,-3,4,2,2,-8,0,1,5,5,4,n,0,-2,1,a,2,-7,2,0,3,m,-1,k,9,h,1,3,-4,8,0,3,-4,4,1,g,-5,a,2,9,-1|7s,bo,2,-4,9,-4,-1,-2,-f,0,-d,-9,6,5,-8,1,6,7,-3,4,9,3;tn:37,98,0,-8,-c,-7,-1,-9,-7,-6,-5,j,-7,4,-8,d,7,9,2,5,-2,d,4,4,b,4,1,-2,4,1,2,-5,7,4,0,-2,-6,-7,6,-a,-b,-b;tt:-gy,2t,-9,0,4,2,-2,4,8,1;tg:9,32,-1,-6,5,-4,3,-9,-1,-l,3,-7,-6,-2,-7,8,2,e,-3,5,1,6,-3,1,2,8,-5,4,0,4;tl:yr,-2n,-1,3,1,2,-2,1,3,3,l,2;th:rt,5n,4,-1,0,-6,7,-1,-2,-k,b,7,6,-4,6,6,6,-1,9,-a,0,-8,8,-8,-1,-c,-4,-3,-3,2,-g,-1,-9,-8,6,-i,-3,5,-8,4,-9,1,1,7,-4,2,-6,-2,0,-c,-8,-j,0,-6,1,-4,5,0,5,-a,2,-b,-2,6,-1,-2,2,-4,b,-3,6,-7,-2,-4,-3,1,-5,-3,0,6,-8,5,-2,-3,-4,5,-1,5,-2,0,-7,9,-3,-1,-2,2,6,n,8,b,-5,c,0,7,-9,d,7,e,-2,-1,-d,m,3,1,3,b,9,1,2,3,4,0,0,3;tz:az,-1q,0,-3,-3,3,1,5|b3,-1d,-2,-5,0,5|95,-2m,-j,8,-8,g,-7,7,-1,j,5,1,9,b,-4,4,5,7,-4,a,z,1,10,-k,0,-5,g,-c,-4,-e,7,-9,-2,-5,0,-9,4,-g,8,-5,-c,-6,-8,-3,-6,1,-5,-4,-b,0,-4,2,-9,-1,-4,5,-3,e,-3,2,-1,-2;tj:iu,ac,6,a,-3,3,0,4,-7,3,0,3,b,0,5,6,-4,1,7,0,1,6,3,-1,7,3,4,-3,-4,-3,5,-2,-4,-3,-5,3,-5,-1,-2,-2,0,-4,c,1,3,-2,7,2,7,-4,e,2,2,-8,a,-1,1,-9,2,-2,-e,-2,-3,3,-h,-8,-3,4,2,8,-3,0,0,4,-4,2,-7,-6,0,-3,-7,0,-2,-5,-4,2,-8,-4;tw:xm,6a,-3,-6,-6,b,0,6,9,d,6,3,3,-3,-5,-i;sy:9z,9z,3,-1,4,4,1,6,7,-2,8,3,c,-2,d,4,f,2,2,-2,-b,-7,1,-8,-4,-c,-16,-l,-a,4,2,a,4,1,2,4,-2,5,-4,-1,-2,a;ch:2n,d7,0,-4,a,-2,-1,-3,-3,0,0,-4,-8,3,-3,-7,-6,6,-6,-5,-7,0,-3,5,-8,-2,b,d,e,1,1,2;se:5b,g2,-3,-1,1,-3,-8,-5,0,7|4l,fn,-1,3,7,7|36,ge,2,-1,1,7,8,5,1,4,-3,5,4,1,2,3,-7,3,1,6,-3,a,8,7,d,2,0,3,-4,1,8,7,0,8,a,2,-1,2,a,6,-2,4,b,6,6,-1,3,5,i,-1,3,4,-2,2,8,0,r,-a,-1,-5,2,-1,-1,-3,4,-3,-3,-5,5,-5,-i,1,-1,-3,-9,-3,2,-2,-5,-3,4,-3,-7,-6,-m,-7,-3,-2,2,-1,-6,0,1,-3,-6,-1,2,-3,-1,-5,-4,-1,2,-9,7,-1,a,-8,-a,-4,6,-1,-3,-2,-d,-4,-8,-1,7,-1,-2,-1,-2,-d,-5,-9,-d,-1,-5,-3,1,-3,-1,-1,-d,0,1,3,-5,6,3,0,-1,1,2,2,-h,i,-1,6;sz:8v,-78,2,-8,-1,-5,-9,2,-3,6,3,5,3,3;sr:-f2,1i,-3,-4,1,-5,4,-9,-4,-b,-g,0,-1,-2,1,-4,-7,1,-6,e,-3,0,-4,6,1,9,6,1,3,a,b,-3,1,3,e,-1,3,-1;ss:9g,16,-5,-4,-5,1,-9,-4,-3,3,-6,0,-4,-3,-c,b,-4,-2,-a,0,-7,6,-4,7,-6,4,-1,5,-b,8,-4,7,-6,2,-1,4,3,2,6,e,7,1,9,-9,c,1,1,-3,8,0,c,a,8,-6,4,1,c,d,-3,9,b,2,-1,-f,8,-5,2,-f,-1,-3,-7,0,-3,-5,9,-4,8,-8,6,-c;sd:9h,2n,-2,0,0,7,-8,5,1,f,-5,0,0,-2,-6,0,3,-9,-c,-d,-4,-1,-8,6,-c,-a,-8,0,-1,3,-c,-1,-9,9,-7,-1,-6,-e,-4,-2,-6,1,1,a,-7,b,0,4,-3,3,-2,b,-6,1,4,5,-1,5,4,4,-1,4,5,6,0,3,b,2,0,17,a,0,0,k,1q,0,2,2,0,-2,1j,0,4,-9,-1,-a,3,-d,b,-8,-c,-9,-4,0,-6,-k,1,-8,-4,-f,-4,-2,-6,-8,-2,-9,-6,-2;lk:m8,2q,7,-4,c,-l,-3,-9,-9,-4,-6,2,-2,6,-2,e,1,-2,3,g,3,-1;es:v,b2,4,-1,-4,-4,-7,3,8,4|-i,c2,4,-2,0,-2,e,-3,7,1,6,-1,1,-3,i,0,0,-5,-p,-b,2,-1,-c,-c,1,-4,4,-3,-7,-5,-2,-7,-9,-2,-5,-6,-n,-1,-c,-7,-8,6,2,3,-2,-1,-5,5,-5,-1,0,5,4,5,-3,3,3,6,-5,6,5,1,1,c,7,5,-4,4,-g,-1,-1,3,-6,-2,2,4,-5,9,f,6,6,-2|-4j,7w,-4,-4,-2,3,8,3|-3y,7u,-3,-1,6,6,0,-4|-4a,7t,0,-3,-4,1,1,3;kr:z6,ai,5,5,9,0,4,3,a,-f,2,-c,-4,-7,-7,-1,-1,-2,-7,1,0,-3,-3,1,-1,-3,-1,3,-7,-5,-2,4,3,1,-3,4,5,7,-3,8,-3,1,3,2,5,-1|z3,98,-1,1,1,2,6,0;za:86,-66,j,-2,7,-k,-1,-g,-7,2,-4,-a,5,-4,4,-1,3,0,0,5,9,0,-5,-h,-b,-9,-a,-g,-o,-l,-d,-6,-8,0,-2,-3,-u,0,-8,-4,-d,-1,-5,-3,-c,4,0,3,-3,-2,-1,6,-5,9,4,3,-1,8,-i,v,5,5,5,-2,0,-4,i,-2,8,4,0,11,4,-3,4,-8,-1,-9,a,0,9,7,5,8,g,-5,7,1,5,a,9,5,3,6,b,9;so:bj,-h,-5,8,0,11,a,d,8,2,8,6,d,0,v,v,9,f,0,i,c,2,7,5,5,-2,-3,-e,4,0,-5,-1,-1,-9,-s,-1d,-j,-k,-q,-j;sb:17u,-2a,0,-4,-2,3,-4,0,3,3|18e,-2l,6,-1,4,-5,-a,1,-2,3|18f,-2d,-e,a,9,-5|17r,-21,-4,0,-6,7|18n,-2b,7,-d,-6,6,-2,6|18x,-2w,4,-1,3,-3,-6,1,-5,5;sk:69,dn,-4,-7,-g,1,-5,-4,-c,-1,-1,-2,-b,0,-7,6,2,4,7,1,8,6,5,-1,3,2,4,-4,g,2;si:4l,cx,-9,-3,1,-3,-4,-2,-1,-3,-6,3,-a,-2,3,1,-4,4,1,2,-2,1,3,2,8,-1,g,5;sl:-2v,2d,-3,-7,-9,-9,-a,5,0,4,-4,0,-4,6,4,2,-3,0,1,3,-2,1,9,9,b,1,6,-7,2,-6,-2,-4;rs:5y,cg,7,-3,6,1,-2,-1,2,-3,-3,-4,6,-6,-5,-4,-1,-5,-8,-1,2,5,-a,6,-5,-5,-b,6,3,2,-3,4,4,0,-5,4,2,5,-3,0,4,3,-4,2,-2,4,7,4,7,-1,6,-4,0,-2,7,-4;sn:-3f,44,2,-c,7,-7,0,-5,-12,3,-f,-3,-1,1,4,1,-4,0,2,6,8,0,6,4,a,-4,4,2,-d,4,-4,-2,-b,0,-2,3,2,1,-9,8,7,5,6,c,c,2,f,-6;sa:eg,5a,-u,-4,-8,-4,-b,-d,-4,4,-s,0,-5,2,-2,-1,0,-7,-4,-3,-5,a,-b,d,-4,b,-b,6,-4,6,-3,9,1,7,-6,b,-a,6,-4,a,-j,r,-6,1,4,d,b,-2,7,7,7,1,5,5,-a,a,l,6,d,-2,h,-8,q,-j,r,-2,3,-5,7,0,4,-8,d,-a,0,-7,8,-d,5,-1,-1,-3,3,0,a,-e,q,-2,4,-7,-6,-k;st:1v,1,-2,1,2,2;ws:-1bv,-3r,1,-3,-6,3;lc:-gx,3u,-2,1,2,2;rw:88,-e,3,-1,6,4,3,-5,0,-7,-9,0,-2,-5,-8,1,2,9;ru:-1dy,j5,9,-1,8,-5,3,0,-6,3,v,-9,-1,-3,6,-1,-1,-7,5,-3,3,2,0,-3,3,2,-4,2,1,3,-5,2,e,0,-1,-3,8,2,-5,1,c,-2,c,-7,9,-1,-8,-2,-2,-3,-8,2,3,-3,-g,2,6,-2,-5,-3,5,-2,-9,-2,7,-4,-5,1,-3,-2,-1,2,-4,-1,-h,4,-5,2,-2,5,-n,0,-5,5,4,4,-c,-2,-1,-3,4,-4,-6,-4,0,13|10b,br,-3,4,7,2,2,5,-3,e,9,5,c,-2,8,b,3,b,6,4,-1,6,-4,1,-c,-3,-6,-4,-f,0,-4,c,-b,5,-j,4,0,4,-g,p,-4,3,-k,5,-q,-2,-9,-5,0,-2,6,0,0,-6,-6,-4,-9,-c,1,-3,-e,-6,-10,8,-f,-8,-l,-4,-l,2,-6,4,-1,2,-7,1,-5,3,-d,2,-l,-3,-a,4,-2,8,-w,7,-b,-a,5,-8,-9,-6,-s,3,-3,6,-j,3,-n,-8,-a,-6,-9,0,-8,-4,-8,5,1,2,-5,-3,-a,1,-2,5,-7,1,-4,6,-5,2,-j,-3,-4,3,0,2,-4,1,-7,-5,-l,p,-e,7,3,4,-e,-3,-a,-6,-5,1,-5,-2,-1,3,4,3,-b,1,-2,-2,-2,4,-b,-1,1,4,-5,7,-5,-1,-c,2,-8,-4,-r,-4,-4,-3,-13,-3,-2,-4,5,-1,-3,-2,9,-3,-b,0,-2,-3,2,-4,-a,-4,g,-6,-2,-4,-5,-2,-8,2,-6,-4,-h,6,-4,-2,-9,1,-8,-4,-b,4,0,-5,-d,a,-7,0,-4,2,-9,-2,-5,2,-m,-b,2,-7,-5,0,-6,5,-3,0,-5,-7,-1,-3,2,-2,-3,-8,4,-2,2,-5,9,0,8,-9,-5,-2,7,-3,-5,-2,0,-2,-c,-2,-4,-9,-4,-2,6,-5,2,-5,1,3,-1,-9,b,-c,-7,-6,-4,0,-8,6,-b,4,1,3,-8,3,-b,-2,-a,6,-c,0,-a,3,-6,-1,-d,9,-k,8,2,2,-1,1,8,0,3,6,6,1,-7,5,7,1,-1,1,9,2,-1,3,-a,-2,0,2,6,5,a,1,2,4,-4,3,4,2,-3,2,4,3,0,3,-i,5,-3,-2,-6,5,-8,-2,-a,2,-3,6,-b,3,-1,4,3,1,-7,5,-j,-2,-5,9,1,2,7,-1,6,3,-2,3,-7,1,0,2,-a,8,1,8,-q,5,-4,7,-3,0,2,5,-4,3,4,3,-4,9,8,6,-1,4,l,2,-g,4,-1,3,-7,-2,y,k,3,4,-f,8,5,4,-5,4,1,2,-5,3,2,1,-2,1,1,4,4,2,-a,b,9,8,-d,5,-2,3,3,3,-4,1,g,5,2,2,7,-1,0,3,6,-1,5,3,a,-3,-9,-1,3,-1,b,-1,-4,-3,6,2,m,-1,1f,-f,4,-5,-2,-4,-b,-5,-e,-2,-16,5,-d,2,-3,3,-a,1,i,-8,-3,-1,d,-3,1,-2,-4,-4,6,-a,o,-6,7,3,-1,2,-8,1,-6,4,3,4,t,-6,6,2,-6,5,0,3,o,9,a,-1,9,-4,3,9,-6,4,4,a,-9,4,q,-2,8,-7,-c,0,-6,-4,g,-6,c,2,2,6,9,1,0,2,w,6,4,-1,3,1,-4,1,f,4,7,0,-7,-1,1,-5,-6,-1,g,-1,5,4,h,0,k,4,3,-3,-3,-3,6,0,2,3,a,3,-7,6,7,2,x,-3,17,-c,6,7,-6,0,-9,6,-7,0,0,4,3,1,1,6,-6,1,1,3,-2,0,h,6,b,d,l,-1,d,-2,-2,-7,-7,-5,8,-5,0,-5,-2,-2,1,-d,a,-5,-5,-3,0,-4,-d,-8,-4,0,1,-3,-8,-2,-3,1,3,1,-h,1,a,-4,l,-1,h,7,3,4,7,4,-4,6,2,4,5,1,e,1,7,-5,0,-7,h,-2,-d,2,1,4,3,1,-3,6,-h,3,-m,0,1,2,-3,4,7,8,-c,8,6,4,d,3,1,4,-3,3,8,-2,1,-3,-4,-3,2,-3,-2,-3,4,-1,x,-3,-q,6,-4,3,m,0,-8,2,b,3,9,0,n,-7,e,0,-1,-2,-7,-2,-1,-7,0,-2,4,5,4,0,0,-3,-3,-4,4,-1,0,2,6,2,-5,6,3,6,-r,8,-1,2,1,2,-4,3,2,4,1r,3,1,-1,-c,-4,9,-3,-8,3,h,4,-g,5,c,1,-e,2,b,1,6,3,-5,2,20,8,-d,0,4,1,n,0,5,0,-4,-2,8,0,m,3,b,-2,-3,-2,4,1,-1,2,-a,4,s,-1,-7,2,2,1,-2,2,v,8,l,-3,-j,-3,w,-2,-a,-4,1b,2,a,-2,-2,-1,7,0,1,-3,6,2,3,-4,3,0,-3,-3,-b,2,c,-3,-8,-5,-v,-7,-g,-6,-9,-1,-m,-8,1m,9,-c,1,6,2,d,0,-4,0,9,-3,9,2,4,-3,-2,-1,3,-2,0,-3,-4,-2,6,-2,-5,2,7,5,-4,2,6,1,18,0,4,-1,-4,0,-1,-3,e,-2,r,-1,b,3,-3,2,1,2,b,2,l,-5,4,2,7,0,e,-4,-5,-2,7,-2,-9,-2,9,-1,0,-3,-g,3,c,-6,3,1,3,-2,-7,0,a,-6,c,-4,6,2,b,a,a,-5,o,2,i,-5,4,2,-4,1,3,2,i,-1,-3,4,-3,1,8,2,-a,0,-1,1,k,3,-4,2,1,1,1j,-5,-l,-1,3,-1,n,1,-7,-4,1,2,-4,1,0,-3,-7,0,1,-2,9,1,c,5,m,-1,5,-3,-b,-2,i,-2,-6,-3,f,1,5,-3,-3,0,7,-2,y,3,s,-2,c,-4,-1,-7,b,-2,1,-5,3,-2,-4,-4,7,4,-1,5,h,3,10,-2,b,2,4,-4,a,-2,3,-3,9,0,5,3,-4,5,-4,0,3,3,0,2,s,-3,q,1,15,-9,0,-13,-f,-5,-g,5,-6,-1,9,-1,-b,1,-g,-3,g,2,3,-2,-3,-1,d,2,3,-5,5,1,5,-6,-2,-2,8,-4,0,-2,3,-2,-5,-5,-l,5,2,-2,-17,-b,0,-2,-5,-2,-i,-7,-2,-4,-c,6,-k,-2,-9,-5,-2,1,3,5,-d,-4,-1,-3,-5,3,-8,-1,-h,-j,4,-4,3,2,5,-1,-4,-6,0,-4,5,-1,0,-5,-5,-1,-2,1,4,3,-3,0,-6,-4,-4,-6,4,-7,-5,-3,-8,0,-7,-3,-3,-4,2,-7,-f,-1,0,-6,-4,-6,-e,-8,-b,16,4,f,8,6,0,5,f,2,12,p,g,4,-1,1,4,3,-2,2,4,8,c,2,-a,2,-b,-1,-2,-a,-7,1,-m,-b,2,4,-6,0,5,9,-w,-2,-s,-j,-2,-3,9,-1,2,-2,-i,0,-6,-3,-f,0,-2,2,c,1,-r,6,-5,-2,1,-1,-4,0,-1,-1,3,0,-3,-1,-m,2,-5,-3,-4,2,-h,0,-j,-4,-c,-7,-4,-5,-1g,-u,7,-2,9,0,0,-8,4,0,-1,4,6,1,-4,-2,5,-2,-5,-4,7,1,5,4,-3,-5,3,0,2,4,0,4,a,0,h,-a,-2,-3,-4,1,5,-3,-2,-4,4,-2,-a,-e,1,-7,-5,-h,-f,-d,-9,-d,-q,-n,-j,-8,-9,2,0,4,-4,-2,0,2,-7,-7,-5,1|d6,mh,d,-3,-a,2,-g,-4,-c,2|dz,mh,e,-2,-s,-3,-2,-1,3,-1,-6,-1,-i,2,p,2,1,3|iu,l6,-1s,-9,-h,-7,-c,-1,1,-3,-8,-2,0,-2,-5,0,2,-1,-9,-4,-n,1,-5,4,8,2,7,4,8,1,-5,1,9,4,-7,1,i,2,d,6,k,2,3,2,x,1,u,6,e,-3|fd,kd,b,-1,-3,-4,-7,-3,1,-3,-2,-3,c,-8,b,-4,-d,0,1,-1,-r,2,-3,1,8,2,-8,2,0,2,-f,0,-5,3,2,3,a,2,3,4,-3,1,8,1,-1,3|qt,mj,e,-4,-8,-1,3,-3,-2,-1,-x,-2,-o,4,d,2,5,2,-7,0,8,2,o,3|r5,ma,3,-2,-3,-2,9,3,d,-3,-2,-5,-7,0,9,-3,-n,-2,-s,3,-6,3,-b,1,j,6|sl,m1,-5,-5,e,3,f,-5,-6,-3,-1i,-3,b,8,6,0,1,3,5,3,f,-1|12w,l2,8,-2,2,4,5,1,13,-6,-e,-5,-c,3,-1,1,2,3,-6,0,-2,0,1,-3,9,-4,-y,0,-6,-3,-a,1,-c,5,4,0,0,4,4,1,-1,2,6,1,7,1|14s,ky,14,-2,-2,-3,-f,-1,-u,4,3,4|1dp,jo,-2,3,d,4,0,-5|13o,f4,5,-e,-1,-b,f,-x,-7,6,-9,0,-5,-f,6,-9,3,0,1,-4,-2,-4,-1,6,-7,1,-5,-8,-3,6,4,f,-3,8,2,8,1,g,-5,5,0,6,1,a,7,1,2,5,-4,4|-1dp,jw,e,-4,-p,-2,0,5|ep,ju,3,-2,-1,-2,-9,3|18v,j5,-4,5,4,2|qr,le,-a,0,d,2|kr,k9,-6,1,9,1|jg,ih,-5,2,6,0|ga,mi,3,-2,-h,2|dz,j8,-e,-5,-6,3,1,3,6,2|hm,mf,-9,1,l,4,8,-3|g4,m9,-7,1,-3,3,n,-2|ha,mg,-1,-2,-a,-2,-i,2,4,2|gz,mi,-a,0,f,1|ev,ma,-d,1,h,0|fv,mc,-1,-3,-d,0,3,2|g2,mn,8,-1,-b,-3,-k,2|f7,mj,u,-3,-i,-2,-i,2|pr,m5,-g,3,r,-1|136,kk,-6,-1,-3,3,8,1|13i,kj,b,-3,2,-4,-12,2,7,1,7,4|11r,ky,-4,0,2,4,5,-2|12b,fb,3,-1,-5,-3,-5,1,4,4|1b0,jc,-e,2,6,2,a,-1|19g,ga,-2,-1,4,5,8,2,0,-3|1ab,f8,-9,5,5,0|17b,dz,-5,-3,-2,3,9,5|15a,cl,-h,-9,a,a,4,-1,5,2|14m,cd,4,-1,-c,-7|vi,ko,-6,-3,-d,3,6,1|jn,kb,-8,0,1,3,4,1,6,0,6,-3|lk,k3,-7,0,7,3,8,-1|m3,k7,-9,2,6,2,3,-2|mu,ky,-2,-2,-5,2|gt,jf,-1,-2,-7,0,-c,6,5,2|5u,fd,-4,-3,6,-1,2,4,c,-2,2,-2,0,-5,-w,1,4,4|9c,ct,b,-1,8,-7,b,1,-2,-3,-9,0,-h,-7,-3,2,1,5,-b,3,c,5;ro:7u,cn,f,-2,-1,-5,-7,1,-3,-c,-f,5,-g,-5,-q,1,1,3,-5,3,2,2,-6,-1,-7,3,1,3,-7,4,0,2,-6,4,9,2,9,c,b,6,i,-4,i,6,e,-d;qa:e9,6u,-4,1,-1,7,5,8,2,-3,1,-8;pt:-2g,bn,5,2,1,-3,g,1,4,-4,-7,-5,-1,-c,-5,-1,5,-6,-3,-6,3,-3,-4,-5,0,-5,-4,-2,-c,0,2,4,-1,a,2,0,-5,0,-1,3,5,4,-7,-4,8,l;pl:6k,eb,5,-6,0,-4,-e,-9,1,-6,-c,4,-c,0,-3,-2,-7,4,-4,-2,-4,5,-a,2,1,2,-8,1,1,-2,-4,-1,-4,3,2,2,-1,1,-d,3,-2,-1,2,4,-4,5,0,7,-5,4,3,3,-1,5,3,-1,0,2,-4,1,13,9,7,-1,-4,0,6,-4,13,1,6,-3,4,-b,0,-3,-7,-4,5,-3;ph:xn,56,7,-3,5,2,-1,-8,3,-6,-4,-9,-5,-3,-2,-6,4,-b,4,-3,0,2,4,2,3,-1,2,-4,2,3,5,-3,-3,-2,3,-5,3,-1,0,-4,-2,3,-6,1,-7,9,0,-7,-8,7,-5,-3,-7,2,3,8,-3,3,-2,-4,-3,4,-3,e,6,-2,0,f,2,9|wl,2c,0,3,j,i,4,8,1,-8,-9,-6,-4,-6|y1,38,7,-1,-1,-2,-3,-5,-8,-4,1,c,-2,3|y7,2j,-7,7,5,3,1,8,3,1,3,-2,-4,-9,1,-6|ym,35,4,-1,3,-9,-3,1,0,-4,-2,2,0,6,-4,1,-1,6|ys,3h,3,-3,2,-c,-7,3,0,5,-6,4,-1,4|xj,3r,5,-1,3,-3,0,-5,-3,-4,-9,c|z0,2l,3,-3,-2,-4,4,-4,1,-a,-4,-3,0,-6,-4,a,-1,0,-3,-6,3,-7,-4,-4,-1,5,-3,-2,-8,5,-1,6,2,4,-5,4,-3,-4,-8,4,-6,-8,2,9,7,3,5,5,4,-3,0,-4,6,6,3,0,2,4,6,0,0,8|ya,2m,0,6,6,d,0,-9|ym,2q,-5,-2,-3,2,5,4|yd,3f,3,-5,-5,4,-3,-3,0,7|yk,3s,-4,1,2,4;pe:-jg,-16,-8,0,-l,-9,-3,-a,1,-4,-7,-4,1,-4,-3,-3,a,-e,-2,-4,8,-1,2,-5,a,0,7,6,-1,-g,a,0,9,-f,-3,-4,-1,-8,2,-5,-5,-6,2,-4,-2,-4,2,-5,4,-2,-8,-9,1,-3,-4,-2,0,-5,-5,-1,-b,a,-10,j,-8,8,-5,7,2,5,-e,l,-c,r,-c,i,-b,7,2,5,-4,9,1,5,9,8,1,-5,-3,-1,0,-4,9,-1,3,-4,3,-1,3,4,4,c,1,-1,3,5,c,4,b,b,3,9,-3,5,4,1,f,-c,8,-c,j,2,9,-5,-6,-b,4,0;py:-g6,-5m,4,-8,-2,-b,b,-2,5,2,6,-2,4,-h,8,2,4,-2,-6,-p,-9,-9,-5,1,-2,-3,-m,3,a,i,0,2,-n,c,-b,3,-h,g,4,g,5,a,r,3,9,-5;pg:16i,-1c,-7,c,-g,9,1,1,m,-f|167,-17,5,0,0,-5,-4,-3,1,-4,-6,-1,-a,-7,-8,0,-e,6,1,2,e,0,3,5,1,-5,7,1,8,5,-1,7|136,-2j,0,1t,z,-c,d,-a,-1,-6,j,-7,2,-6,-8,-1,2,-6,9,-7,5,-a,6,1,1,-5,7,-2,-2,-1,1,-2,9,-2,-4,-1,2,-2,-3,-2,-5,3,-k,3,-i,k,-f,5,-4,-2,-4,3,2,-4,-4,-1,1,-2,-e,0,9,-3,3,-5,-8,-3|14v,-k,3,-1,-9,-1,2,2|15t,-2l,4,-4,-5,1|17c,-1v,-3,-2,-4,2,-5,8,-1,5;pa:-li,2f,2,-7,-3,-4,-3,1,-1,-5,-5,9,3,3,3,-3,-3,4,-3,-1,-7,6,-4,0,-a,-8,5,-7,-7,-3,-2,1,-2,6,-2,-3,-4,5,-a,2,-2,-2,-1,2,3,6,-2,2,1,5,4,-2,3,-5,3,1,-1,1,5,-3,i,8,5,-1,a,-3;pk:lc,9x,2,-6,-4,-4,-9,-2,-h,2,-1,-6,4,-2,-3,-2,2,-2,-2,-3,4,-4,3,0,0,-3,6,-2,-7,-5,0,-8,-7,-6,-1,-3,-4,-2,-5,-9,-6,-2,-4,-8,-b,-3,-4,3,-9,-9,0,-4,6,-2,0,-6,5,-2,4,-d,-c,-2,-a,1,-1,-3,-6,-2,-6,1,-3,9,-5,1,0,3,-4,4,-2,-1,4,-1,-i,-2,-6,2,-p,-2,2,a,e,4,1,6,-5,1,0,9,-9,3,-b,e,h,-5,g,0,l,5,1,9,5,5,7,-1,7,6,7,-2,4,3,2,b,8,3,-4,7,c,0,-1,5,6,7,-4,8,a,7,t,3,8,-4,0,-6,2,-2,5,1;om:er,4m,-b,o,u,a,6,k,-4,a,3,9,5,2,-2,1,0,7,2,1,1,-3,3,3,7,-a,h,-5,6,-8,4,-2,0,-3,-d,-i,-3,2,-3,-4,-1,-c,-a,-2,-4,-8,-9,-2,-4,-8,-a,0|fn,75,-2,4,3,3;no:5q,j6,-5,0,2,-2,-3,-4,-h,2,-4,-6,-6,1,-5,-2,-7,-5,3,-3,-a,-6,1,-2,-a,-2,0,-8,-8,-7,4,-1,0,-4,-d,-1,-6,-4,-2,-3,3,-a,-1,-6,7,-3,-2,-3,-4,-1,3,-5,-1,-4,-8,-5,-1,-7,-8,3,-2,6,-4,-8,-6,1,1,-1,-f,-9,-c,-1,-f,7,1,3,8,0,-5,1,5,5,-d,-4,2,4,9,2,-5,1,4,3,4,2,0,-2,5,3,-8,-2,-b,-7,1,5,5,0,-6,3,5,3,-5,-1,-1,4,i,1,2,-1,6,2,-3,1,1,1,-2,-2,-l,0,-1,2,3,1,-4,4,i,0,-e,0,-2,3,g,3,-6,-1,3,2,h,1,-e,0,9,4,a,-3,-4,4,4,1,-2,2,2,1,m,-1,-1,1,8,4,-e,-5,-5,2,a,7,a,4,-3,0,2,2,e,3,-8,0,6,6,3,1,-2,1,c,2,-9,-1,1,4,8,2,-3,1,4,2,d,1,-a,1,6,3,6,-3,1,2,-9,3,c,4,3,-3,-1,4,e,1,-b,1,g,7,2,3,6,-2,-3,2,b,3,-1,-4,7,5,-2,-6,6,2,-1,4,e,-1,-6,4,d,2,7,-4,0,2,e,8,a,-2,-5,-2,-3,-5,f,8,2,0,-1,-5,4,1,5,3,-3,1,4,2,8,-1,-5,-3,4,0,-1,-5,6,7,m,-6,-7,-2,-f,0,8,-1,1,-3,5,2,7,-2,-7,-1,-c,-6,-2,2,5,3,-2,2,-e,4,-g,-4,-4,-7,-8,-4,-a,2,-f,-1,-8,6|6i,jo,-6,-3,-8,2|6k,jl,-3,-2,-4,1|48,j5,2,-1,-2,-2,-8,1|5d,jh,3,-1,-8,-4,-7,0,6,2,4,4|4v,jc,6,-2,-1,-2,-c,-1|4e,j2,5,3,2,-2,-5,-3,-h,-2,b,4,1,4,6,3,-3,-3|60,lu,4,0,3,-4,c,-1,-4,-1,i,-2,-l,-5,-4,0,3,3,-i,-1,8,4,-f,6|5t,ma,e,-2,2,4,5,1,3,-1,-2,-2,d,2,p,-2,3,-3,-g,-5,-h,-2,-12,3,-4,1,b,1,-l,1,-4,1,6,1,-a,1,e,0,2,1,-3,1,6,-1,-1,3|4o,m7,a,-1,-1,-4,7,2,4,-2,-1,-1,j,-2,2,0,-3,-1,9,-3,-m,-3,-2,-3,-6,-1,-2,-5,-a,-5,-1,-3,-4,-1,-r,9,u,3,-1,1,-s,-1,-4,2,z,4,-8,1,4,2,-e,-2,0,3,-7,-1,-3,-2,2,-1,-e,-2,-i,8,a,0,-4,0,0,3,-8,-2,-5,7,u,1,2,-1,-d,-2,e,-3,0,3,8,2,f,-8,-5,7,4,3|35,lu,8,-4,-a,3,-5,4;kp:zo,aq,-4,-3,-9,0,-5,-5,-5,-1,-3,3,-4,-3,-4,2,2,2,-5,0,4,5,5,1,-4,1,2,7,-6,3,-2,-2,-2,5,g,8,9,9,3,-3,9,-1,2,2,-3,4,9,0,8,4,2,6,2,0,6,-7,-9,-6,-1,-8,-m,-c,-1,-5;ng:3s,3t,5,-6,1,-7,4,-2,0,-7,-9,-6,-5,-d,-3,-2,-2,-7,-3,-1,-5,-f,-5,-6,-3,0,-5,6,-2,-2,-3,1,-a,-a,-5,-c,-4,1,1,-3,-c,1,1,-2,-3,-1,-1,3,1,-3,-7,-1,-6,3,-2,7,1,2,-3,0,3,1,-4,0,-7,7,-9,1,2,2,-a,-2,1,q,2,1,8,d,-3,a,1,b,8,b,b,3,8,-2,6,-7,9,3,a,-4,8,-1,9,5,k,-2;ne:3s,3t,-b,-6,-k,2,-9,-5,-8,1,-a,4,-9,-3,-6,7,-8,2,-8,-2,-6,-2,-1,-6,-4,-4,0,-8,-8,7,-4,-2,0,-3,-3,4,0,4,-5,-1,-6,4,0,4,2,0,-6,3,-4,8,0,5,7,0,4,3,m,1,7,c,0,p,g,4,h,e,19,q,f,-3,7,-6,8,4,2,-f,8,-c,-3,-4,-2,-u,-l,-p;ni:-n4,46,-2,-2,2,-5,-4,-a,1,-9,-1,3,-2,-2,1,-h,-k,3,-k,i,7,2,3,2,0,5,7,3,3,-2,7,9,5,-2;nz:1c3,-bh,8,4,-1,-4,2,3,3,0,-3,-2,4,1,-3,-3,1,-5,-h,-g,6,-3,-b,1,2,-2,-a,-4,-4,-g,-b,-7,-6,0,-7,0,-9,5,-7,-1,1,2,-4,0,5,3,-3,2,2,2,3,-1,-2,3,9,4,5,6,8,2,i,c,0,-2,5,b,4,3,4,7,6,3,-2,-2|1ap,-d1,1,-2,-7,-2,3,6|1c5,-9p,a,-3,3,-6,-2,0,4,-5,-1,-5,8,-4,0,7,6,-b,c,-4,7,4,5,-1,-6,-f,-4,1,-4,-1,-3,-a,-8,-a,-7,-4,-4,4,-3,-1,6,7,0,5,-e,8,8,5,3,a,-3,7,3,0,-4,2,-3,4,2,-1,0,4,-5,3,2,-5,-7,9,2,2,-3,-1,-6,9,3,1;nl:1o,e4,-4,0,2,4,-8,3,-g,0,9,0,-4,3,9,b,b,5,9,0,4,-1,-2,-6,-3,-2,3,-2,-3,-4,-8,-1,3,-3,-3,-5|16,ea,-3,-2,-5,2;np:oh,7r,0,-f,-8,0,-l,4,-b,7,-e,0,-q,e,5,b,d,4,h,-c,5,0,1,-3,a,-3,-1,-3,6,0,3,-4,1,2,3,-2,2,2,5,-3;na:6i,-4w,d,1,6,-3,-b,-2,-6,-5,-4,5,-m,-3,0,-11,-a,0,0,-1t,-8,-4,-b,0,-7,2,-3,7,-7,-6,-b,d,-8,v,0,i,-r,18,-1,8,e,2,9,-4,18,0,6,-4,h,-2;mz:8p,-68,b,b,1,6,5,7,-3,b,3,5,-1,h,-h,7,-8,0,-2,a,u,a,4,-6,8,2,2,-7,-4,-8,b,-c,-1,5,2,4,4,1,1,c,-7,a,-6,5,-2,c,2,6,d,1,4,-2,b,0,5,4,6,-1,8,3,c,6,1,-2,-2,-6,2,-d,-2,-4,2,-f,2,1,0,-3,-2,-8,-8,-9,-7,-6,-g,-6,-b,-c,-f,-a,-3,1,7,-r,2,3,0,-1,0,-j,-5,-6,-m,-9,-2,-4,2,-3,2,2,-1,-7,-8,0,-1,n;ma:-m,9r,4,-3,1,-f,6,-8,-1,-4,-h,0,-1,-3,-8,-1,1,-7,-d,-5,-4,-5,-h,-4,-c,-6,-4,-3,-1,-g,-a,-2,-a,1,-6,-1,-3,-8,-4,-1,-3,-c,-f,-b,-3,-e,-6,-8,-m,-1,b,o,a,9,5,g,8,4,7,c,d,4,e,b,5,7,-1,d,6,c,7,7,g,7,a,i,6,1,0,-3,7,-4,g,2,2,-3;eh:-2g,7p,1,-h,-x,0,0,-p,-c,-7,2,-f,-14,0,-1,-4,1,5,m,1,6,8,3,e,f,b,3,c,4,1,3,8,6,1,a,-1,a,2;me:5c,c3,b,-6,-4,-4,-2,1,-4,-4,0,-3,-9,6,1,5;mn:oe,do,1a,h,j,-3,3,-6,s,-3,9,6,-5,8,b,a,w,-7,2,-8,a,-4,l,3,d,-2,5,-3,7,-1,1,-2,6,-4,l,-2,l,4,f,8,b,-4,a,1,3,-2,-c,-h,1,-2,3,-2,9,2,6,-2,4,3,7,0,c,-8,2,-5,-p,-1,-1,-2,-7,-1,-9,-8,-b,-1,-a,-7,-h,4,-5,-7,5,-7,-9,-4,-6,-5,-b,-4,-p,-1,-i,-7,-5,1,0,2,-8,-1,-f,4,-7,3,-1f,2,-b,d,1,3,-j,6,-q,3,-2,3,3,5,0,6,-7,b,-n,9;md:7e,df,9,2,g,-5,0,-5,a,-b,-b,1,-1,-5,-7,-5,-1,f,-b,c;mx:-wj,91,o,2,-1,-2,12,-c,s,0,0,5,h,0,g,-c,5,-a,b,-6,7,8,c,0,j,-n,4,-b,k,-4,-6,-g,-1,-j,5,-9,-1,-3,-4,7,6,-d,d,-j,7,-1,7,-5,l,5,9,-2,2,1,-1,3,7,5,3,g,j,6,c,-2,-1,2,3,0,3,-4,-9,-g,3,0,-3,-2,2,-1,-3,-9,-3,4,-b,-a,-i,0,0,-5,-4,0,a,-9,0,-3,-d,0,-5,-8,0,-8,-m,i,4,-3,-9,4,-1,-1,2,-1,-h,-5,-17,f,-b,8,-f,3,-5,5,-a,5,-6,7,-2,4,4,2,-2,2,3,7,-4,5,-2,6,-k,j,3,0,-5,1,-3,5,2,0,-9,4,1,2,-5,0,0,3,3,3,-2,2,-c,8,0,6,-6,1,-b,a,-9,h,1,5,-j,7,3,-j,h,-g,2,-6,8,-b,2,-1,-1,3,2,-2,9,-i,0,-6,3,-2,1,2,9,-8,-4,-6,-2,0,-4,7,-h,c,-1,b,-8,7,-2,3,-4,-2,-e,a,7,2,2,-2,-2,2,3,5,-9,a,-8,4|-v6,82,-1,-2,-2,0,1,4|-v5,6t,-2,3,1,5;mu:g1,-5p,-4,1,4,4;mr:-3f,44,-b,d,-b,6,-h,-2,-3,-7,5,o,-5,c,3,8,-7,9,-1,-3,0,5,14,0,-2,f,c,7,0,p,x,0,0,d,13,-n,-i,0,a,-2c,2,-3,-1,-8,-11,0,-2,2,0,-2,-d,-1,-2,-2,-6,4,-4,-7;ml:-36,3g,0,5,-7,7,-2,c,4,1,4,7,6,-4,2,2,d,1,0,2,2,-2,11,0,1,8,-2,3,-a,2c,i,0,1n,-13,1,-3,6,-5,d,-4,2,-9,9,1,0,-p,-7,-c,-m,-1,-4,-3,-7,-1,-9,2,-d,-6,-1,-3,-5,0,-4,-6,-2,1,-1,-4,-6,1,-4,-3,-1,-8,-9,-5,-2,-e,-5,-2,-2,1,-1,4,-4,0,-3,-6,-5,3,-5,-2,-3,8,-4,0,3,4,-4,3,-3,7,-3,1,0,-2,-3,-3,-6,2,-4,-3,-2,3,-4,-2,-2,2;my:rt,1s,2,3,8,-5,0,-6,5,3,2,-1,5,4,8,-8,4,-7,-1,-i,4,-3,5,-c,-3,2,0,-1,-5,-2,-m,g,0,4,-6,7|wo,16,-b,2,-8,-2,-2,-c,-4,-1,1,-4,-4,-2,-3,-8,-9,-3,-b,4,-7,-6,-d,-1,-a,9,1,2,3,-2,d,-4,-2,2,2,8,2,0,2,4,e,4,a,e,7,-6,0,7,3,2,1,-5,2,0,-2,5,5,2,-2,3,5,2,9,e,0,-4,3,4,5,-5,-1,-6,5,2,0,-4,4,1,9,-4,-2,-3,-8,-1,2,-6;mw:98,-3w,-5,4,3,4,0,6,5,3,-2,2,0,c,4,3,-7,c,9,-3,1,2,5,-5,1,-b,4,-5,-4,0,-2,-6,2,-c,6,-5,7,-a,-1,-c,-4,-1,-2,-4,1,-5,-b,c,3,6,0,7,-2,2,-7,-2;mg:dr,-3g,4,-7,5,-p,-2,-4,-3,5,-2,0,1,-a,-4,-7,0,-b,-m,-1t,-5,-3,-g,-4,-b,5,-3,7,0,8,-4,b,2,a,3,2,6,d,-4,p,5,c,h,5,2,-2,1,4,4,3,2,-2,3,6,1,-2,5,3,-2,3,1,7,4,0,5,4,0,8,4,4;mk:60,bq,6,2,6,-4,1,-6,-d,-5,-9,0,-2,4,1,6;lu:1p,dx,4,-3,-2,-3,-5,0,-1,4;lt:6c,f4,0,5,-2,2,-e,2,-2,8,b,3,r,0,i,-7,-1,-4,3,0,-9,-4,-4,-6,2,-2,-2,2,-7,-3,-c,-1,-2,3;ly:2n,8e,7,6,1,9,c,7,0,8,8,-3,a,0,j,-5,5,-a,l,-5,d,-6,6,2,4,5,-1,b,b,7,b,1,9,-3,2,-4,h,-2,2,-3,-3,-4,1,-6,-3,-5,3,-a,0,-2k,-a,0,0,-5,-28,13,-i,-8,-7,6,-f,3,-5,8,-c,2,-9,g,5,7,-1,n,-5,a;lr:-37,1x,9,9,3,7,6,0,2,-b,6,-1,3,4,3,-6,-3,-6,b,-7,0,-e,-g,7;ls:7z,-8d,-3,0,-3,-5,-3,0,-7,a,6,7,9,3,8,-7,-3,-6;lb:a0,9m,4,1,2,-5,-b,-b,-4,0;lv:7e,fh,-i,7,-r,0,-b,-3,0,5,7,a,9,1,a,-7,8,3,-1,6,a,1,c,-5,a,0,3,-2,-2,-5,5,-3,0,-4,-5,-3;la:sd,68,6,-7,2,0,0,-4,2,-4,5,-2,5,2,5,-3,-2,-2,5,-4,-3,-4,-6,1,-1,-4,c,-6,0,-3,e,-e,2,-5,7,-5,-2,-2,5,-5,-3,-7,-6,-3,-3,3,-3,-1,-2,-2,1,-4,-9,3,4,f,-8,8,0,8,-9,a,-6,1,-6,-6,-6,4,-9,-7,-3,1,4,e,-1,5,-8,1,1,5,-2,3,-2,-1,1,3,9,a,1,-4,6,0,-3,b,2,2;kg:jq,b6,7,0,e,6,-9,2,-5,5,-3,-4,-c,4,a,7,-3,1,5,5,l,-4,1,6,6,2,c,-4,g,2,l,-2,b,-7,-f,-5,-6,-5,-c,-1,-6,-6,-6,-1,-1,3,-8,-1,-8,-5,-3,-5,-f,-3,-7,4,-7,-2,-3,2,-c,-1,0,4,2,2,5,1,5,-3;kw:dg,7x,-7,0,-3,5,-9,1,6,9,7,1,3,-5,-4,-2,4,0;xk:5n,bw,5,5,a,-6,-2,-5,-a,-3,-5,6,0,3;ki:-17p,j,1,-2,-4,2;ke:9f,-a,0,c,b,g,-6,j,-4,5,d,d,4,-2,3,-8,9,-1,c,-8,e,-1,d,8,3,-3,8,0,-9,-c,0,-11,5,-8,-d,-a,-8,-j,-g,9,-2,7;kz:jp,bq,-h,-8,-8,-8,-4,2,-1,4,-c,0,-2,8,-5,0,1,a,-3,-1,-9,8,-t,-2,-a,9,-o,c,-q,-6,0,-11,-6,0,-5,7,-8,3,-a,-2,-6,-3,1,a,-d,4,-5,a,-5,3,1,1,b,-1,-5,4,4,5,i,-1,-4,3,3,6,0,7,-6,1,-4,-2,-9,3,-k,-8,-6,3,-1,1,5,1,-8,9,-9,0,-2,5,-4,2,3,8,-2,3,7,9,8,-5,5,0,-2,7,m,b,5,-2,9,2,4,-2,7,0,d,-a,0,5,b,-4,8,4,9,-1,4,2,h,-6,6,4,8,-2,5,2,2,4,-g,6,a,4,-2,4,2,3,b,0,-9,3,3,2,-5,1,2,4,13,3,4,3,r,4,8,4,c,-2,5,1,5,-7,-1,-4,b,1,2,-4,2,2,b,-1,-4,-3,1,-3,5,2,5,-1,a,6,e,3,-3,-4,e,-7,l,-p,7,5,4,-1,0,-2,4,-3,j,3,5,-2,4,-6,7,-1,2,-5,a,-1,5,3,-1,-2,7,-5,-5,-1,-3,-5,-8,-1,-2,-d,-7,-3,-i,4,-7,-g,3,-2,-1,-3,-8,2,-i,-4,6,-2,-1,-6,4,-9,-6,-5,0,-5,-b,6,-l,2,-g,-2,-c,4,-6,-2,-1,-6,-h,4,-5,-1;jo:9y,93,a,-4,k,b,2,-b,3,-1,-n,-7,a,-a,-5,-5,-7,-1,-8,-7,-a,2,6,w;jp:13y,c9,9,-2,7,4,-3,-6,2,-4,5,1,-i,-5,-8,-9,-d,6,-9,-3,-5,3,-2,-3,9,-5,-5,0,-7,-3,-1,b,5,4,0,3,a,0,4,c,-1,9,2,1|10g,9c,5,0,-2,-3,4,0,1,-4,-7,-f,-2,0,-4,-4,1,7,-2,-1,0,-4,-5,2,4,e,-3,4,1,-5,-5,-1,-1,5,3,-2,-4,3,b,7|11c,9j,2,-1,1,-4,-5,-6,-6,3,-8,-7,-3,1,-1,5,-4,-1,9,8,3,-2,7,4|138,bi,3,0,-1,-7,4,-4,2,-9,-5,-a,-5,-3,0,-a,-4,-9,3,-5,-4,-2,-1,-3,-6,-3,0,4,3,3,-3,1,-1,-6,-5,2,-4,-7,1,4,-2,1,-5,-5,-b,0,2,2,-4,-1,-1,4,-3,-4,4,-4,-6,-1,-6,-7,-6,5,3,6,-7,2,-g,-5,-8,0,-2,-5,-4,3,-8,-1,1,4,4,0,f,b,n,2,1,-2,6,1,2,5,6,6,1,7,5,1,-4,-4,3,-3,b,4,b,9,4,8,3,7,-4,3,3,4,0,4,4,5,2,0,1,-4,4,1,1,3,-4,1,1,2|zn,7f,-6,-6,2,6,4,2;jm:-lh,55,b,-6,-7,1,-3,-3,-b,6,4,2;it:1y,cr,8,0,6,5,6,-6,3,7,8,-3,0,4,3,0,1,3,5,-1,c,3,2,-4,d,-2,-3,-2,2,-1,-1,-2,4,-4,-7,2,-9,-4,2,-4,-3,-3,2,-5,c,-6,4,-9,5,-5,7,-3,a,0,-3,-4,l,-8,5,-5,-1,-3,-3,0,-2,4,-a,2,-4,-8,6,-3,1,-4,-6,-2,-1,-4,-4,-5,-4,0,-1,3,6,7,-5,b,-7,2,-2,5,-5,-1,2,1,-5,1,-3,4,-6,0,-f,b,-5,1,-6,6,-5,a,-c,4,-d,-6,1,4,-7,1,1,5,-4,3,5,3,-3,3|4c,am,-5,-7,2,-4,-2,-4,-r,b,3,4,b,-2|2o,bd,2,-4,-2,-d,-5,0,-1,-2,-4,-1,-2,3,1,6,-3,b,4,0,6,4;il:9y,9a,1,-5,-3,-5,-4,1,-2,-3,0,-4,2,0,-3,-4,6,1,-6,-k,-7,h,9,j;ps:9w,90,-1,-9,-6,-1,3,4,-2,0,1,7;ie:-20,fb,-9,-6,5,-4,6,3,4,-3,4,0,-1,-2,3,-a,-5,-6,2,-1,-l,-3,0,-2,-9,-2,-5,0,2,2,-5,-1,5,3,-7,-1,4,3,-5,1,g,5,-b,-1,a,6,-c,2,5,4,-3,1,-2,4,g,-1,4,4,-7,1,5,4,6,2,0,-3,3,4,4,-2;iq:bs,ab,4,3,d,-1,2,-3,4,2,7,-c,9,-2,-3,-2,1,-5,-6,-5,-1,-6,6,-6,1,-4,d,-6,4,-6,-1,-8,3,0,0,-5,5,-5,-d,0,-7,-9,-i,1,-q,j,-h,8,-d,2,2,1,-3,1,-2,b,m,a,4,c,-1,8;ir:fm,7h,-9,-3,5,3|ez,ad,8,2,7,6,i,1,b,-5,a,-2,a,-9,9,0,1,-b,-6,-a,2,-2,-4,-2,0,-4,4,-2,-3,-4,2,-g,9,-1,1,-5,-a,-a,b,-e,9,-3,0,-9,5,-2,-1,-5,-e,-4,-2,-a,-17,6,-3,b,-6,3,-g,-7,-b,2,-c,9,-c,5,-c,l,-5,-2,-6,5,-1,-4,-5,-1,-4,5,0,5,-3,0,1,8,-4,6,-d,6,-1,4,-6,6,1,6,6,5,-1,5,3,2,-9,2,-3,5,-5,c,-4,2,2,4,-4,b,4,0,2,4,9,-8,7,-1,i,8,3,-3,-2,-2,2,-2,-3,-1,9,-5,2,-7,a,-3,a,-7,t,1;id:r3,f,4,-5,-1,-4,-7,8|rk,-i,-4,2,-1,6,2,0|we,-2e,0,-3,-7,1,5,6,3,-1|w2,-2a,3,-2,-6,-4,-6,6|tg,-h,4,-8,4,-1,-1,-5,-7,3,-2,6,-7,2,4,4|y8,-1a,-2,-5,2,-2,-6,-4,3,b,2,2|y2,-1h,-3,0,1,5,3,2|u3,11,-3,3,2,2|u2,-u,-1,-2,-5,0,1,6,5,-1|11m,-7,a,-4,-5,-1|11n,-g,e,-2,-7,-1|10c,0,5,-3,-3,-1,-4,3,3,-2,-1,-1,-6,2|zp,l,-3,2,4,3|zm,-h,-8,1,2,3|yq,-h,3,-2,-a,0,1,2|10h,-28,-2,0,0,3,5,6,0,-5|z8,-25,-3,-3,-7,0,2,3|ym,-29,5,-2,-7,-1|10e,-d,-3,3,3,1|qt,1g,a,0,8,-b,e,-9,8,-a,4,-3,-1,3,2,1,e,-f,6,-2,-4,-4,7,3,4,-2,1,-3,-4,-2,0,-4,3,-3,7,-1,1,-8,3,-3,-1,-5,7,2,6,-7,-3,-r,-4,3,-2,-2,-5,2,0,-4,-u,r,-7,a,-6,e,-6,8,-5,4,-6,f,-9,5,-1,4,-6,8,-e,b,-4,9|y4,-2e,-i,-3,-c,2,1,3,7,2,h,-4,6,5|xc,-2m,8,-7,-5,-1,-d,7|wu,-2b,7,0,2,-4,-n,-3,0,5,4,1,8,-3,2,1,-4,5|yp,a,-5,-5,-6,-2,-w,2,-4,-2,-1,-9,6,-8,4,1,5,5,4,-1,c,3,2,-2,0,-2,-5,1,-6,-7,-9,-3,9,-a,0,-7,5,-5,1,-3,-8,-1,-1,-3,-4,0,0,7,-7,6,2,7,-4,1,-4,-2,1,-r,-8,0,-2,3,2,d,-1,5,-6,1,-1,7,5,8,2,a,2,2,1,-2,-1,8,6,b,3,-1,5,4,h,-5,b,1,c,8,1,-2|tu,-1o,9,-3,4,-5,h,-1,4,5,4,-3,d,-2,5,-8,e,-1,2,-a,-d,5,-i,0,-m,6,-e,0,-e,3,0,3,-3,2,-9,1,8,9|ug,k,1,-4,8,-7,d,1,7,6,b,-4,9,3,3,8,4,2,-1,4,4,1,2,c,e,1,5,-1,2,-5,-7,-1,a,-d,-3,-3,c,-a,-5,-2,-6,3,-4,-9,1,-a,-7,-4,-2,2,1,-3,-5,-5,3,-5,-4,-6,1,-2,-3,-5,-d,-6,-4,a,-6,-3,-7,6,-2,-4,-9,-3,-2,7,-e,-1,-3,h,-7,5,0,8,-4,4,2,b|zh,8,a,8,0,-5,-4,-4,6,-5,-9,3,-1,-2,5,-c,-7,7,-3,d,2,7,4,4,0,-9,-3,-3|102,-t,8,-2,2,-8,-a,6,-3,-2,-6,3,-4,-2,-4,2,-2,-3,3,6|z9,-v,3,-5,-5,-2,-6,4,0,3|yp,-2h,2,-1,-1,-7,-6,-4,-8,-2,1,7|11f,-1l,0,-6,-3,0,-2,2,1,3,-1,1,4,3|11d,-1s,-2,-4,-2,0,0,6|12h,-2b,-8,-1,4,8,7,2,2,-3|136,-q,0,-1t,-a,9,1,3,-7,-3,-2,2,-3,-2,2,6,-4,3,5,1,-6,3,3,0,-7,b,1,1,-2,0,0,2,-8,6,-l,4,-5,4,2,2,-9,1,-3,3,1,4,-4,-8,-5,-2,-1,8,-8,5,7,0,5,4,5,-2,2,5,-g,-1,-4,6,-9,2,3,5,b,5,g,-3,3,-7,-1,-9,3,-5,1,3,3,-7,4,-2,6,4,5,7,7,2,0,3,7,3,k,-8|s9,l,0,-3,-2,-1,-1,3|sm,7,-5,2,0,2|t2,c,0,-4,-3,2|t4,-2,2,-1,-6,1,1,2|t1,-3,1,-2,-2,-2,-1,2|vm,-1z,-b,0,4,2,a,-1|zg,-3,2,-6,-5,4|108,-h,-2,-3,-5,1|y8,-c,3,-2,-3,-2,0,3,-3,-3,0,4|wb,-13,-2,-1,2,7|y5,-31,-1,1,6,3,0,-2|yf,-2b,-7,-2,2,2;in:iy,6n,5,1,1,3,a,-1,c,2,-4,d,-5,2,0,6,-6,2,0,4,9,9,4,-3,b,3,4,8,6,2,5,9,4,2,1,3,7,6,0,8,7,4,-6,3,0,3,-3,0,-4,4,2,3,-2,2,3,2,-4,2,1,6,h,-2,9,2,c,8,2,0,3,-9,7,-3,-3,-3,5,-f,-8,0,3,-5,0,-7,4,1,j,-c,-6,-5,-3,-9,q,-d,e,0,b,-7,s,-4,1,f,7,1,-1,-8,4,-4,t,1,1,4,-5,3,0,2,9,1,8,7,d,7,8,-3,6,4,4,-2,-3,-3,3,2,2,-3,-3,-4,a,-2,0,-3,-4,-3,2,-5,-4,2,-5,0,-b,-7,0,-6,-5,-7,1,-3,-6,-b,-8,2,1,-a,-2,-1,0,-8,-3,-2,-3,0,-4,h,-3,0,-3,-7,-3,1,-1,5,2,5,5,1,6,7,-5,3,-m,1,-1,9,-3,-2,-4,4,-2,-1,-4,3,-3,-7,9,-6,-5,-1,-5,-6,7,-3,-1,-6,3,-5,2,-f,-4,-1,-1,5,0,-4,-5,-1,1,5,-3,3,3,-3,-3,-3,-a,-6,1,-5,-2,-4,-6,-4,-a,-1,0,-2,2,0,-d,-d,-h,-c,-1,-5,-a,-3,-3,-5,-4,1,-3,-2,-2,-6,2,-g,-2,1,2,-2,-6,-l,1,-a,-5,0,-4,-7,5,-4,-a,-1,-3,-7,-6,-3,-9,8,-3,a,-e,r,-5,j,-b,k,-4,l,1,4,-2,1,2,2,-3,5,2,9,-3,8,5,3,-6,-1,2,3,-1,2,2,0,-6,1,-2,-5,3,-3,-3,-3,-a,-5,-5,1,-f,f,c,3,3,5,-8,-3,-5,0,-8,8,4,3,-6,-3|pr,37,-2,4,6,g;is:-4b,ie,9,2,-5,-3,4,-1,-1,-2,4,0,-1,-2,9,-1,-2,-1,2,-3,-8,-4,-2,-3,-15,-a,-f,2,-9,3,-g,-1,0,3,5,-1,7,4,-6,-1,5,3,-o,3,l,1,1,2,-7,0,7,2,-r,1,6,0,-2,3,8,0,-5,0,3,1,-3,1,3,2,b,-3,-5,3,4,1,-6,0,2,1,f,-4,0,-3,-3,0,6,-4,3,3,3,0,3,5,7,-3,1,3,6,1,7,-5,-2,5,7,-2,b,2,0,2,3,1;hu:65,dg,8,-5,-9,-4,-a,-d,-u,-4,-j,b,4,1,-1,4,3,1,-3,2,7,0,0,3,g,-2,1,2,c,1,5,4;hn:-n4,46,-d,-4,-5,2,-7,-9,-3,2,-8,-4,1,-4,-4,-3,-7,4,0,5,-7,0,-9,5,3,7,e,8,8,-1,9,2,a,0,7,-2,5,-4,-3,0;ht:-jy,5h,2,-5,-4,-6,2,-6,-g,3,-5,-3,-6,4,3,3,e,-3,4,2,-4,5,1,3,-7,3,1,2;gy:-gv,1g,-7,7,3,3,0,5,7,3,-3,5,9,7,-2,3,f,-b,-2,-a,4,5,b,-7,0,-a,-7,-3,-2,-8,5,-7,3,0,1,-5,7,-a,-8,1,-f,-8,-4,2,-5,3,-3,a,1,9,3,3,-1,5,-4,1,1,6,-1,1;gw:-4n,3g,f,3,f,0,0,-4,-2,-1,2,-5,-a,-2,-3,-6,-5,5,4,2,-4,1,4,3,-8,-2,-4,3,1,1;gn:-2v,2d,-4,-2,2,4,-7,d,-c,-1,-9,-9,-4,5,0,4,-7,3,-4,7,-3,-1,4,7,a,2,-2,5,2,1,0,4,d,-4,a,1,-1,-2,2,-2,4,2,2,-3,4,3,5,-2,4,3,0,2,4,-1,2,-7,4,-3,-3,-4,4,0,0,-5,3,-2,-1,-8,2,-1,-1,-6,3,-4,-5,1,2,-4,-2,-5,-5,1,-4,-5,-4,2,0,9;gt:-pm,41,0,8,5,8,d,0,0,3,-a,9,4,0,0,5,i,0,0,-j,6,-1,0,2,4,-3,-a,-7,0,-4,-9,-9,-d,3;gr:5q,ao,2,-3,-4,1|6i,au,7,-4,5,-6,-h,9|79,am,-2,0,-1,4,4,-1|7c,ax,1,-3,-7,2|7q,9z,-1,3,5,2|6n,9v,i,-2,1,-2,5,2,-1,-3,-e,-1,-c,4,0,2|7b,bl,3,-3,-5,-7,-a,3,-d,-3,1,-3,4,-3,-6,2,2,-3,-5,3,3,-3,-3,0,-5,6,-3,-1,0,-5,7,-8,-4,1,2,-3,-5,-1,e,-6,1,-6,-6,3,-5,-1,5,-5,-8,1,5,-b,-5,4,-3,-3,-3,5,-2,-3,-2,2,0,5,-6,5,3,3,6,1,9,-3,3,1,-8,3,-c,-1,-4,6,3,1,-8,3,-3,4,2,0,1,3,4,1,3,7,v,7,i,-2,2,1,0,3;gh:-1,33,0,-4,5,-4,-2,-8,3,-1,-1,-6,3,-4,-2,-f,7,-8,-3,-3,-6,0,-n,-a,-b,3,3,1,0,2,-4,e,7,e,-3,s,m,-1;de:2n,d7,-9,3,-2,-2,-8,0,0,6,5,8,-e,2,-4,3,2,3,-4,3,2,4,-4,5,3,5,-3,3,8,1,3,4,-3,2,5,5,0,7,8,0,5,-3,1,5,6,0,6,-3,-c,7,4,2,-3,4,9,0,4,-2,-1,-2,b,-1,-1,-4,5,-1,c,6,b,-3,6,-5,1,-5,-3,-3,5,-4,0,-7,4,-7,-2,-3,-5,2,-m,-7,5,-8,c,-7,0,-2,-a,-5,2,-6,-8,2,-c,-3,-6,2,-2,-3|3t,f4,-3,-2,-2,3,2,2;ge:c2,bf,-6,5,-d,-1,3,5,-3,7,-f,7,6,1,a,-3,c,0,a,-6,b,2,8,-3,-1,-3,8,-3,-2,-3,5,-3,-2,-2,-c,3,-5,-2;gm:-4m,3s,b,0,4,2,d,-4,-4,-2,-a,4,-6,-4,-a,-1,1,4,3,-2,a,2,-a,-2;ga:3p,m,-1,-a,a,2,2,-5,-5,-5,0,-6,6,-4,-1,-d,-4,-6,-3,4,-2,-3,-5,1,-4,5,-2,-5,-8,0,-1,-5,4,-5,0,-4,-4,2,-4,-4,-e,e,4,0,-5,1,-6,b,3,-3,2,0,-4,3,-4,7,2,-1,4,3,1,7,4,-3,2,2,-7,4,3,0,0,4,h,0,0,d;fr:2n,bw,1,-7,-4,-7,-4,2,-2,8,7,3,1,3|24,d8,-6,-1,-a,-d,8,2,2,-5,-2,-2,4,-3,-6,-3,4,-3,-1,-5,7,-1,-1,-4,-e,-7,-m,5,-8,-7,1,-5,-c,0,-c,4,-8,-1,-f,4,1,1,-4,2,3,2,4,b,-1,0,1,8,6,-5,-7,7,2,0,-1,6,-a,5,-1,4,5,0,-8,1,1,2,-4,1,-f,2,-4,2,4,2,-3,1,4,0,-6,2,g,3,5,-3,d,2,-5,a,6,0,2,-3,f,0,-3,1,1,2,e,6,1,6,8,2,3,-3,e,-6,0,-2,6,2,1,-4,6,-3,q,-5,-5,-8|fi,-5x,-4,0,-1,4,4,0|-h1,4i,-2,0,0,3,3,-2|-f6,n,4,5,2,8,-4,5,-1,8,6,9,a,-4,8,-7,1,-3,2,2,1,-5,-a,-h,-3,-2,-8,2,-3,-3;pf:-15h,-4x,1,-2,-4,3;nc:19m,-5m,a,-6,h,-d,1,-2,-5,0,-g,a,-9,b|1ai,-5w,-3,2,0,3,2,0;tf:j8,-dn,4,1,-1,-3,8,2,3,-1,-2,-2,-6,0,5,-2,-2,-1,-9,2,-4,-2,0,6,2,4;ax:5k,gs,3,-1,-6,-2,0,2;fi:6q,ia,-5,5,3,5,-4,3,1,3,-2,1,1,5,-u,a,a,3,8,-6,f,1,a,-2,8,4,3,7,5,2,e,2,c,-4,2,-2,-5,-3,2,-2,-6,-1,4,-1,-3,-3,2,-3,d,-5,-9,-8,a,-b,-4,-2,-1,-4,2,-1,-2,-1,5,-3,-1,-2,5,-4,-5,-4,f,-8,-3,-4,-y,-k,-d,-1,1,2,-8,-3,-s,-5,2,2,-3,2,-4,-2,1,4,-c,2,2,a,-5,a,6,4,-2,2,8,1,2,3,b,4,a,8,7,1,0,6,-7,4;fj:1e0,-4i,-4,-4,3,1,0,-2,-7,0,-5,-3,-2,2|1dj,-4u,4,-7,-7,-2,-7,2,2,6;et:9t,1j,-6,c,-8,8,-9,5,3,4,8,2,2,j,3,4,3,0,2,9,6,8,4,1,4,g,8,2,3,-4,3,8,5,-5,7,2,h,-5,g,-g,-6,-8,0,-7,b,0,-2,-4,1,-4,c,-c,u,-a,a,0,-v,-v,-d,0,-h,-9,-8,0,-3,3,-d,-8,-e,1,-c,8,-9,1,-3,8;ee:7m,fz,-9,0,-c,5,-a,-1,2,5,-7,0,-3,3,2,1,-3,1,1,3,k,4,p,-1,2,-1,-8,-6,4,-9|6a,ga,7,-1,-d,-6,2,3,-3,3|6d,gc,-4,-1,-4,2,5,2;er:a5,3z,-1,8,6,k,4,0,c,9,c,-t,1,4,3,-5,a,-4,j,-j,-4,-3,-3,1,-g,g,-7,4,-b,1,-6,-2,-5,5,-3,-8,-3,4;gq:2f,12,2,-2,-2,-4,-2,1|35,m,0,-c,-j,1,4,c;sv:-ou,40,9,-5,8,-1,-1,-5,-9,0,2,-1,-g,5;eg:a9,64,-1j,0,0,2,-2,-2,-1q,0,0,20,-3,a,3,5,-1,6,3,4,7,-1,w,-8,k,8,8,-1,2,-2,-2,2,-1,-2,3,-2,1,2,4,-2,g,2,7,-i,-7,-h,-a,8,-6,e,-2,-4,5,-a,6,-7,5,-d,c,-l,6,-6,-3,-1,2,-9;ec:-kx,-1,-3,0,3,-5,-3,-9,-b,-b,-c,-4,-3,-5,-1,1,-4,-c,-3,-4,-3,1,-3,4,-9,1,0,4,3,1,-1,5,3,2,3,6,-1,5,-1,-4,-1,1,-3,-3,-6,4,1,4,-1,8,6,5,-2,2,5,6,0,6,b,4,0,3,c,-7,3,-4,9,-2,2,2|-pd,0,5,-8,-3,-2,-4,1,4,3,-5,6;do:-jy,50,-2,6,3,1,-1,a,2,2,g,-2,3,-4,5,0,-4,-2,d,-5,-4,-4,-6,2,-h,-1,-4,-7;dj:c0,37,-3,-5,-b,0,0,7,7,8,2,-1,4,3,3,-6,-9,-5;gl:-8c,n8,16,-3,-1q,-3,1x,2,6,-3,u,-3,-g,-3,-1w,-2,1c,-1,8,-3,e,3,i,-1,-4,-5,-g,-6,z,8,l,-2,e,4,j,0,s,-3,-v,-5,3,-1,-3,-1,-n,-2,9,-2,-6,-1,-t,0,-8,-3,1,-2,7,-1,0,-4,4,-1,-l,-5,1,-1,-7,-9,8,2,e,-2,2,-1,-e,0,5,-2,i,-1,1,-4,-17,-2,b,-4,g,-2,5,-6,-1,-3,-a,1,-b,-3,-6,1,c,0,2,-3,-2,-1,1,-1,5,4,4,0,7,-7,-i,-2,-9,1,2,3,-2,1,-3,-3,2,-3,h,-2,-2,-3,-h,-2,-j,5,-5,-2,-8,3,7,-4,-d,-2,-c,1,8,-2,-b,-1,z,3,l,-5,-3,-8,-i,4,-5,5,-l,-3,j,2,1,-4,-5,-1,6,0,q,-7,-5,-3,7,1,3,-a,-9,0,0,4,-3,-5,-6,1,-7,1,-6,6,-p,4,d,-1,1,-2,-a,-3,-h,0,4,-2,-b,-4,q,0,-b,-4,2,0,j,4,x,-3,-h,-4,2,-1,-6,0,-m,-9,-16,-4,1,-2,-4,0,-d,3,1,-4,-9,-3,-f,-d,-6,-1,-7,1,3,-3,-m,-5,-2,1,7,6,-9,1,4,-1,-3,-4,-4,1,3,-3,-k,-1,6,-3,-7,-3,-8,0,9,-5,-6,-3,-8,1,a,-2,0,-4,-8,-6,-8,1,6,-2,-3,-3,-a,0,7,-1,-1,-4,2,-3,-5,-2,3,0,-7,-c,-9,1,7,-2,1,-3,-9,-1,3,-1,-2,-1,-5,1,2,4,-4,-3,-8,2,6,5,-6,-3,-6,2,1,6,-a,-4,-d,0,4,2,-6,0,-9,6,-1,3,6,2,-8,-1,0,2,-7,3,0,2,5,3,-6,-2,-b,8,0,4,c,2,-e,0,a,5,7,-3,-1,3,-9,5,3,-4,-6,0,-6,-6,-4,a,-2,1,e,5,-f,-3,-6,1,1,4,-3,0,m,9,-o,-7,2,4,a,3,-d,1,-2,1,1,3,d,4,j,-3,-6,2,2,1,-d,0,-e,-3,5,7,g,-1,4,3,-m,-1,4,3,j,0,3,2,-4,-1,1,4,8,1,-8,0,8,8,-k,1,-m,6,h,1,l,-4,-b,6,8,0,-l,3,d,4,-g,-1,3,2,-7,5,1,1,-2,-1,4,-4,-5,-2,0,-2,-g,1,3,5,5,3,-8,-2,3,2,-3,1,7,1,2,3,-a,1,4,3,-8,3,3,2,-4,3,-a,0,9,4,-n,9,4,1,-3,2,-1c,7,-12,-2,4,-2,-1,0,-f,1,-c,3,e,3,-i,1,2,2,-9,-2,-6,3,v,3,h,-1,1,2,-5,2,-q,-2,-c,2,5,1,-c,0,-f,4,3,3,8,1,1n,6,a,8,6,1,-q,0,-4,2,r,7,e,-1,-1,2,2,1,g,-1,3,3,-1,3,8,2,12,-5,-r,6,1c,4,8,-2,1,-5,6,2,0,4,l,-4,e,0,-f,6,a,0,1h,-7,4,7,-d,2,16,1,-1f,2,z,3,h,-2,9,2,m,-3,3,2,-8,2|-en,jf,8,-3,-j,-3,-4,1,5,1,-1,0,-b,2,1,2,5,0,-5,2,4,2|-e6,jc,-4,3,7,-1|-ev,jq,-5,1,4,2|-fa,k8,-6,-2,-6,1|-ch,mt,-p,5,p,-1,2,-1|-72,jp,0,-2,-8,-2,-i,0,4,4|-4w,m6,-f,1,g,1|-5a,lo,-3,3,4,1|-56,l4,-5,4,0,3,4,-1|-50,ky,6,-4,-f,1,0,2;fo:-1u,ha,-2,-1,1,-1,-5,3;dk:3i,fi,-4,-3,2,-2,-5,-5,-9,9,6,3,2,-3,1,3,3,1,4,0|2p,f8,-a,1,-1,5,-5,2,1,a,5,-1,5,2,-1,3,-3,-3,-5,1,n,9,-3,-b,6,-2,-6,-2,-1,-3,-6,-4,-1,-5|2y,fg,2,-3,-2,-2,-7,3,0,1|36,f9,4,-2,-8,1;cz:58,dr,-i,-9,-k,4,-3,-4,-5,0,-f,8,-6,9,2,-1,l,7,-1,1,4,-2,3,2,e,-4,-2,-2,4,-3,4,1,-1,2,8,-1,-1,-2,a,-2;cy:93,9s,e,-2,-c,-4,-6,4;cu:-mq,6g,k,-3,5,-5,i,-5,6,-6,c,-2,0,-4,8,0,7,-5,-9,-3,-q,0,6,5,-1,2,-9,2,-6,8,-7,0,-i,7,-6,-1,-3,2,4,1,-1,2,-9,0,-d,-8,-9,0,6,2,-1,3,4,3|-my,60,-6,0,2,0,0,3;hr:3s,cn,a,2,7,-2,0,2,4,2,-1,3,7,3,f,-7,b,1,1,-5,4,-2,-3,0,-2,-3,-2,2,-i,2,-6,-3,-5,2,-1,-4,j,-j,-7,5,-9,1,-8,7,3,1,-9,a,-3,0,-4,-5|54,bu,1,-2,-f,6;ci:-28,2u,5,2,5,-3,3,6,4,0,2,-5,5,2,a,-7,e,2,5,-4,2,-d,-7,-g,4,-e,-4,2,-1,-3,-k,1,2,-1,-o,-7,0,e,-b,7,3,5,-2,6,3,0,2,5,-2,4,5,-1,-3,4,1,6,-2,1;cr:-my,2o,-3,-2,2,-5,-3,-6,1,-2,-4,6,-2,0,2,-3,-3,1,-1,7,-9,4,-4,5,-3,2,4,-5,-2,-2,-5,3,-2,4,1,4,-2,2,3,3,h,-5,3,2;cd:8k,-2a,-j,-3,-5,-7,2,-6,-1,-k,6,-5,4,-1,3,2,0,-c,-2,2,-5,-2,-7,9,-9,3,-3,6,-4,-4,-8,1,-7,3,0,4,-9,-2,0,3,-4,2,-h,-3,0,9,-5,8,0,m,-c,0,0,4,-7,-1,-4,-1,-2,-9,-h,-1,-c,m,-y,1,-5,-2,-3,2,3,1,0,6,3,4,3,1,3,-2,3,3,7,2,0,-5,3,-1,d,b,2,g,7,a,9,7,3,p,5,d,0,a,5,6,6,2,9,-6,i,-4,5,6,m,3,4,3,d,-2,3,1,b,-8,f,2,c,-b,-2,-a,6,-4,-e,-d,-3,-m,-7,-a,3,-7,3,-w,7,-7;cg:33,-13,4,4,4,-2,0,4,-4,5,1,5,8,0,2,5,4,-5,5,-1,2,3,3,-4,4,6,1,d,-6,4,0,6,5,5,-2,5,-a,-2,1,a,d,0,f,-5,5,i,j,1,1,-3,-5,-d,-3,-p,-9,-7,-7,-a,-1,-d,-2,-4,-c,-a,-3,1,0,5,-7,-2,-3,-3,-6,4,-8,-6;km:c3,-3b,-3,1,1,4;co:-jt,3b,-7,-2,-7,-9,-7,-g,6,-1,4,-8,-1,-8,5,-5,j,0,7,-9,j,1,-4,-h,6,-b,-6,-6,7,-4,3,-a,-2,-2,-3,9,-5,-4,-3,3,0,-3,-g,0,-1,-6,6,0,1,-4,-9,-1,0,-7,5,-4,2,-7,-6,-u,-3,4,-4,0,6,b,-9,5,-j,-2,-8,c,-5,2,-6,8,-f,6,-2,-2,-9,2,-3,4,-d,8,4,2,0,6,8,3,7,c,-4,3,2,5,-2,8,3,3,-3,4,1,4,-5,6,1,5,3,-1,3,4,-2,6,6,-7,-1,7,d,9,1,7,-2,-1,9,a,5,-1,-1,-2,3,5,8,0,g,b,4,-1,2,-3;cn:u0,5z,-d,5,-1,5,2,3,-a,1,-5,4,-e,-8,-3,3,-6,-4,-5,4,-4,-4,-4,1,-2,-2,2,-b,-5,0,-1,6,-a,-3,-2,5,-7,2,3,8,-6,2,-2,7,1,2,-c,-2,1,3,-2,4,3,7,9,6,0,h,-4,0,-2,5,-4,4,-4,-3,-a,2,3,4,-2,3,-3,-2,3,3,-4,2,-6,-4,-8,3,-d,-7,-6,-7,-7,-2,-7,4,-e,2,-a,-a,-3,8,-a,-3,-a,3,-2,-2,-3,2,-1,-2,-3,4,-6,0,1,3,-a,3,-1,3,-5,0,-g,b,-6,0,-3,-3,-k,e,-3,-1,-1,7,-3,5,8,0,-5,f,3,3,-7,4,-3,8,-i,3,-3,2,-1,6,-e,5,7,3,-2,2,-1,8,-a,2,-2,8,3,2,1,4,8,5,8,1,1,-3,6,1,6,6,c,1,6,5,f,4,0,7,3,2,-1,1,4,2,-4,9,1,6,-6,2,i,4,8,-2,1,3,-3,2,7,g,i,-4,7,3,2,c,8,2,4,6,9,1,2,-6,n,-9,7,-b,0,-6,-3,-5,2,-3,q,-3,j,-6,-1,-3,b,-d,1f,-2,7,-3,f,-4,8,1,0,-2,5,-1,i,7,p,1,b,4,6,5,9,4,-5,7,5,7,h,-4,a,7,b,1,9,8,7,1,1,2,p,1,-2,5,-c,8,-7,0,-4,-3,-6,2,-9,-2,-4,4,c,h,c,-3,e,6,-1,3,9,c,6,5,0,5,-7,1,a,6,q,2,k,-5,7,-6,d,-m,0,-4,j,-4,b,-5,4,-c,f,0,6,4,c,3,4,-1,1,-6,-6,-4,-3,-b,-8,-b,-c,2,-9,-5,3,-e,-2,-5,-7,-2,1,-2,-6,5,-2,-6,-8,-4,-9,0,3,-4,-2,-2,-e,3,-7,-8,-b,-4,-6,-6,-f,-3,-g,-9,-1,2,6,2,1,3,-5,0,0,1,a,a,-5,5,-6,-1,-7,-7,-b,-4,-4,-6,-c,-1,-1,-7,c,-4,1,-7,3,-2,5,1,5,5,5,1,8,-3,b,-1,-4,-6,-4,2,-b,-4,-2,-5,-4,1,1,-2,-b,-c,b,-5,6,-g,9,-8,0,-2,-d,4,-5,-2,7,1,b,-9,-9,-7,-7,-2,b,1,8,-4,-6,-4,5,0,-1,-4,-5,0,3,-1,-2,-4,1,-3,-5,0,-4,-3,-7,-e,-4,2,3,-5,-4,-2,-4,0,5,-1,0,-6,-4,0,1,-2,-3,0,-3,-6,-9,-1,3,-3,-7,-6,-5,0,-4,-7,-p,-4,-5,6,-2,-2,2,-7,-4,0,-5,-4,-2,2,-1,-3,-4,1,-3,-2,-a,-4,-2,1,-2,-4,3,-4,-2,-2,-4,1,-2,5,2,6,-3,2,-5,-3,-6,5,0,-3|ut,5k,1,-3,-9,-d,-6,-2,-8,3,0,8,6,6,e,2;hk:vo,69,3,-1,-4,0;cl:-jk,-53,5,1,0,5,4,2,4,-6,1,-9,5,-4,-3,-a,6,-9,3,-f,9,-2,-4,-a,-c,-7,2,-4,-2,-3,2,-8,-2,-3,3,-5,-5,-2,-9,-c,-3,-9,2,-9,-7,-9,-1,-5,3,-4,2,-c,3,-1,-1,-9,-7,-a,2,-9,-8,-7,0,-a,4,-7,-6,-4,-1,-7,-2,0,0,-7,-2,-5,2,-c,-4,-3,0,-3,0,-5,3,-1,0,-c,6,-2,-1,-2,-8,0,7,-4,-3,-4,1,-4,-3,-2,2,-5,-8,-c,2,-3,-3,-6,-a,-8,4,-b,9,0,-1,-8,4,-5,z,-3,-7,1,-g,-6,-2,-a,-3,-1,-9,3,-2,2,5,2,1,-3,6,7,-b,-3,-2,-4,-6,3,4,4,c,2,-c,1,-4,-6,-5,3,5,3,-9,-1,-3,5,5,-1,a,3,2,-3,-1,-2,2,1,0,6,-7,2,6,-3,-9,-2,-7,3,3,1,0,3,-9,2,-3,4,4,0,1,3,8,-5,1,4,-3,-3,-2,2,2,1,-6,3,6,2,-3,4,5,0,-3,2,2,4,-3,-5,-2,1,1,8,3,1,-5,0,-1,5,c,-1,-3,4,-5,-3,-5,3,6,1,-4,2,3,2,-1,4,-7,1,0,2,-5,-2,1,-2,-3,2,8,5,-2,3,9,1,2,4,0,-7,-4,-1,4,0,3,4,-1,-8,2,7,-1,4,8,0,-5,4,7,5,-6,4,2,9,3,3,0,7,4,-1,-1,4,-3,1,5,4,-2,-2,-5,2,-2,-3,-5,1,1,1,-4,6,8,i,-5,j,5,1,a,l,7,o,-2,l,4,a,-2,7,9,q,2,r,-2,3,5,i|-j2,-en,-1,-m,-w,3,b,3,5,-2,-6,4,4,5,1,-4,-2,0,1,-1,c,-5,3,2,-c,5,8,5,-9,0,-1,3,3,2,-3,1,5,0,5,3|-in,-fc,-a,0,-2,2,b,0|-ki,-c1,-6,1,4,e,5,-1,1,-3,-1,-3,-3,-1,4,-3|-kp,-dn,-1,-9,-3,3,2,3,-4,-5,-4,1,2,3,-2,1,4,1,-1,2,3,4,4,-1|-kz,-dk,-2,2,3,6,2,-6|-ko,-ep,d,-5,-c,3,-4,4|-kq,-di,-3,0,-3,6,4,1|-k9,-ev,7,-3,-7,-3,1,2,-4,-1,-1,3,-5,2|-ks,-ec,3,-4,-2,-3,-4,5|-jd,-f9,c,-1,-1,-2,6,-4,-c,4,-2,-1,2,-2,-2,1,-6,3|-ju,-f0,4,-2,-9,-1,-3,3,2,1|-kh,-cc,-3,-2,2,-7,-3,0,-5,7,6,5|-ka,-cg,-4,0,1,4,5,-1|-kv,-dk,-5,-4,0,3|-kq,-e9,-7,-3,1,3|-kv,-dz,-3,0,1,3,4,-1|-kn,-cp,-4,0,4,5|-jq,-f9,6,0,1,-2,-b,2;td:6o,5f,0,-12,-b,-2,0,-3,-5,-6,1,-4,-4,-4,1,-5,-4,-5,6,-1,2,-b,3,-3,0,-4,-4,1,-7,-4,-1,-3,-e,-c,-d,-2,1,-2,-5,-7,-a,0,-8,-4,-3,3,-5,-4,-5,0,0,3,-4,8,-b,b,2,3,f,0,-6,6,-3,j,-3,5,-4,1,-7,d,l,p,2,u,3,4,-8,c,-2,f,a,4;cf:6p,2f,2,-4,6,-2,4,-7,b,-8,1,-5,6,-4,3,-6,-j,2,-4,-3,-m,-3,-5,-6,-i,4,-b,6,-9,-8,0,-8,-b,2,-9,-2,-4,-c,-1,6,-a,9,0,5,-4,3,-3,f,b,e,5,0,5,4,3,-3,8,4,a,0,5,7,-2,2,h,4,e,f,9,1,7,-b,-1,-a;cv:-6i,46,-3,0,0,3;ca:-10v,f1,5,-1,-3,-3,8,4,-3,-8,-7,0,3,0,-4,2,-3,5|-10m,es,2,-3,-4,0,5,-2,-1,-1,4,-4,-d,9|-zc,e2,h,-3,7,-8,8,-3,7,-7,-3,-2,-e,4,-1,1,3,4,-7,-2,-4,4,-6,0,4,3,-a,2,-1,2,-7,0,0,3,4,0,0,2,-6,-1,-2,2,4,2|-104,fj,-1,2,-h,5,-g,i,-l,e,-8,-2,-3,-4,-8,-3,-2,3,-g,9,1,2,-j,0,0,2m,i,-2,13,-8,-6,4,8,4,6,0,1,2,5,-2,-3,-2,z,8,c,0,-w,-8,-7,-5,2,-1,-1,1,7,0,-1,3,9,3,7,1,1,-3,9,5,c,3,-3,-2,3,0,c,5,-5,1,2,2,n,-c,5,0,-1,3,7,5,2,-4,3,-1,-4,-3,2,0,8,0,5,4,d,0,19,-9,i,0,e,-5,-e,-5,3,-1,q,-1,o,3,l,-7,0,-2,-5,0,c,-7,-4,6,5,-1,-8,9,2,2,e,2,6,4,-j,-4,-a,1,4,3,l,3,h,-8,a,0,c,-4,13,1,-2,3,b,-5,4,2,-b,1,-5,5,d,1,4,-2,6,0,-3,-3,7,2,-4,-7,a,-5,-a,1,6,-5,-2,3,6,0,1,4,-4,4,2,3,8,1,d,5,-5,4,-2,-2,-5,0,5,3,-2,2,7,1,-1,-2,2,3,-p,3,-6,4,3,3,4,0,-6,3,1,4,8,1,2,2,-5,1,d,4,g,-7,0,-4,e,-7,-7,0,-2,-1,5,-1,-9,-3,p,-2,-8,-2,7,-4,-1,-4,4,-2,9,a,d,-5,2,-5,-5,0,0,-3,9,-8,8,3,9,c,8,1,-2,0,2,3,-5,1,-1,6,v,-2,-4,-1,e,-3,-6,-3,7,-2,-d,-3,d,-9,-2,-4,-j,-7,-b,6,-6,-1,9,-2,3,-5,-7,0,-a,4,-b,-1,7,-4,-f,-8,-m,6,-h,0,f,-1,9,-5,k,-1,-b,-a,-b,-1,1,-1,-9,1,1,-1,-3,0,0,-3,-6,-1,-t,5,1,-2,e,-2,-3,-1,7,1,b,-4,-1,-3,-g,-2,5,-2,-7,-1,-2,-1,3,-2,-7,2,3,-2,-7,-3,3,-1,-6,-3,-9,-a,-2,-e,7,-4,0,-4,2,4,9,0,8,-e,-4,-4,m,3,i,-4,d,-8,i,-4,5,-3,-2,-2,3,2,c,0,f,-2,2,-3,-2,-6,3,-4,-2,-8,7,-6,-2,-2,b,-4,3,-4,-5,-3,8,2,8,-5,-4,5,4,3,4,-4,2,3,-3,3,6,5,-7,e,1,3,-7,7,j,6,a,7,3,5,-4,d,-g,8,7,8,1,3,4,-1,0,4,-3,1,-1,3,2,1,-3,1,2,2,-6,0,7,8,-5,2,-1,5,7,3,s,-5,9,4,a,-4,-1,-3,6,0,2,-1,-2,-1,6,0,-3,-2,5,-2,e,-3,5,1,-3,-5,1,-4,-a,-1,a,-1,0,-6,4,0,-2,-4,-7,-1,f,1,3,-2,0,-5,-6,-3,6,2,4,4,1,-2,-2,-2,3,3,1,-4,d,8,4,-4,0,4,6,3,-3,1,2,3,5,-1,-4,1,0,3,4,0,-2,1,4,4,3,0,-3,-3,5,1,1,-4,4,-2,-1,-1,5,-2,-6,-1,8,0,-1,-2,4,-2,-6,-4,9,2,-7,-5,8,2,5,-3,0,-3,-5,-1,6,-1,-1,-2,7,-2,-1,-3,-b,1,b,-4,-3,-2,3,0,0,-2,b,-2,1,-3,-4,-4,8,2,4,-1,-4,-4,5,4,5,-4,8,1,6,-3,-u,-9,3,-2,-2,-2,o,8,-4,1,9,0,3,-4,-4,-2,2,-1,8,3,5,-3,2,-9,-5,-1,6,0,-3,-1,3,-2,-d,-7,-f,-2,-g,-a,-1s,-1,-4,-2,-5,-7,-9,-1,-e,-a,-d,3,c,-4,-f,-d,-u,-d,3,-2,-e,-5,-e,-c,-k,0,-4,-1,2,-7,-11,-b,-4,4,6,5,4,a,-5,h,-a,5,0,3,-4,0,-1,4,-5,0,-3,4,-z,e,-b,-3,-e,2,-6,-1,-f,5,-g,1,-3,6,-3,1,0,-4,-7r,0,-1,3,3,1,-4,-1,1,4,-3,-3,-5,2,4,1,-3,0,1,4,-5,-3,-5,2,-3,4,2,5,-2,-4,-a,0,-3,1,5,1,-6,0,0,4,-6,-2,-6,3,3,4,7,1,-a,-2,-1,7,6,2,5,-3,-5,4,2,3,-b,-a,-3,4,5,3,-4,-1,2,5,-3,-1,-8,7,3,2,0,-1,a,-3,-8,3,-1,1,3,2,-5,-1,-6,-5,-7,4,3,4,4,1,-5,0,-3,2,8,b,-2,1,-2,-5|-ui,lv,4,-3,-13,-1,o,4|-up,lp,9,0,-d,-3,7,0,0,-3,-i,-2,-c,2,-1,3|-w4,li,-7,-3,5,-2,-5,0,4,-2,-b,-2,-2,-2,-8,1,1,4,-9,-3,2,-1,-4,-3,-6,2,-1,-2,2,-1,-4,-1,-5,-1,-4,4,-g,-3,-5,2,12,c,n,0,-2,2,5,0|-u3,l5,6,-1,-3,-2,8,1,3,-2,2,3,8,0,4,-3,-6,-6,-b,-2,-g,2,-11,-7,-j,3,y,5,-r,-1,-2,2,4,1,-5,0,-5,-1,0,-2,-c,-1,-j,3,p,4,-l,-1,m,3,-h,1,5,2,e,0,-a,1,8,2,n,-3,g,-7,k,0,2,2,-a,2,5,2,-9,3,f,4,3,-1,-1,-1,5,-4|-vt,k6,9,1,5,3,i,-3,-6,-3,2,-1,f,4,-5,3,7,0,c,-4,6,-9,4,-1,5,3,-4,2,-5,a,3,1,-1,1,f,-1,b,-4,a,-c,-1,-5,9,-5,p,-5,2,-3,-d,0,-4,-2,-8,1,4,-2,-1,-3,9,3,4,-3,-b,-4,-m,1,1,2,-b,1,-6,2,-7,-4,-l,-3,-z,-2,-6,3,-1,4,-s,2,-7,7,1k,2,-m,4,-12,-1,-8,4,v,5,-q,-1,-3,1,5,2,-d,1,1,2,7,3,-2,2,i,6,o,2,1,-4|-x9,kl,m,1,l,-7,-10,-8,-5,-4,-7,-1,-4,-7,-m,-4,-c,6,-i,3,8,6,0,2,4,1,-2,2,a,7,-9,5,w,2,j,-3|-jb,n2,v,-1,-l,-2,10,2,e,-1,-1,-1,5,-1,-1,-1,k,-2,-a,-3,-1t,-7,13,2,-1c,-b,-b,1,4,-3,-i,-1,f,0,-8,-3,-u,1,-3,-1,f,-2,-11,-1,o,-3,0,-1,-15,0,16,-4,-k,-2,c,-2,-8,-3,-k,-1,-1,-4,-4,-1,-l,-1,-b,2,4,-1,-8,-1,q,-1,3,-3,c,0,-3,-3,-p,-4,-2,3,-f,2,3,-2,-h,0,-3,2,-1,-3,-a,-1,-c,3,-2,-2,-8,2,0,-2,-9,0,-1,4,0,-4,-b,1,1,3,9,3,i,1,-9,2,-3,4,c,1,n,-5,9,0,a,6,-c,-5,-b,0,-4,1,-2,3,d,3,-7,0,1,3,-8,-4,-6,0,3,2,-h,-1,8,6,1e,2,-q,0,-2,1,a,0,-s,7,-1,5,s,-1,k,-5,c,-1,4,1,-9,0,-k,6,1p,6,-i,1,i,4,-15,-7,-j,-1,7,2,-t,-3,-f,1,x,5,-p,-1,-j,-3,-g,2,18,4,-1b,-3,-4,1,8,2,-5,0,3,1,i,1,-r,-1,-3,0,8,2,-j,0,10,5,v,-1,-g,2,h,2,1j,-5,-u,5,7,1,-4,1,d,0,-4,1,2,1,n,-1,-f,2,3,0,o,0,f,-4,4,1,-f,4,r,0,h,-3,-7,2|-qj,lm,o,-1,-7,-2,-p,1|-pz,ku,-1,-3,-9,-1,-l,4,6,4,b,2,a,-2|-rs,kj,8,-2,l,1,1,-1,-6,-2,3,-1,-b,-4,8,0,5,-4,6,1,0,-3,-3,-1,2,-1,-2,-2,2,-2,-a,-2,-7,3,-2,-1,3,-4,-a,0,-e,8,-b,1,-a,5,5,3,9,-4,c,2,-4,3,7,0,-h,3,a,-1,-5,4,a,0,-2,1|-nl,i5,4,2,p,-9,3,-4,-2,-2,b,1,5,-3,-7,-3,-e,2,-1,2,-8,2,-d,-8,-8,-2,-4,6,-e,-1,9,5,-1,5,6,c,6,0|-r5,l9,2,-4,-4,-3,5,-1,1,-3,-6,0,2,-2,-4,0,1,-2,-m,0,-3,2,4,0,-6,1,f,4,-10,-1,7,3,b,-1,-9,3,3,1,-5,1,3,2,j,-6,2,1,-4,1,6,0,-e,4,8,1,c,-1,-1,1,3,1|-sq,m1,5,-1,3,-3,9,2,7,-2,-1,-1,b,-1,4,-1,-2,-2,0,-1,8,-3,-a,-2,-b,4,-y,1,-5,2,e,0,-4,1,6,1,-8,1,3,1,-3,1,-7,-2,2,2,-9,1,2,2|-pj,mj,d,-5,e,-1,0,-2,3,-1,7,-1,-4,2,1,1,8,0,1,-2,-3,-1,9,-2,-3,-3,h,0,6,-3,-q,-6,-3,1,1,2,-2,0,-3,-3,3,-2,-7,1,1,-2,-2,-2,-c,4,5,-4,-a,1,-2,0,4,-1,-b,0,-e,3,9,0,-e,1,-3,2,4,0,-a,2,t,4,-12,-1,-6,1,d,3,-f,0,-9,4,p,1,-l,1,9,1,-7,2,3,1,k,-1,-g,2,2,2,l,1,-a,2|-q7,ld,b,-1,-3,-4,m,3,8,-2,-9,0,l,-2,-l,-1,l,-4,-3,-2,7,-1,3,2,q,-3,-1,1,m,3,h,0,p,-4,2,-1,-9,-3,a,-1,-9,0,2,-1,-2,-2,-g,-1,-a,1,-6,3,2,-1,-2,-2,-9,-1,-14,0,-2,1,3,2,-2,0,-b,-2,-d,2,-6,-1,-9,6,3,4,-1,1,-9,6,-m,-1,-7,2,3,1,-c,2,5,0,-4,2,a,1|-qq,lt,d,-1,-4,-2,4,-1,-l,-3,-7,3,8,1,-b,1,-3,5|-pw,km,s,-3,-h,-b,-l,0,7,-4,-6,-4,-b,0,-1,5,-3,4,0,8,9,0,-4,2,1,1|-r2,jc,l,-8,-d,-3,-u,5,b,3,0,3,5,-1,-3,2,2,1|-gz,cr,2,1,-2,-3,4,1,4,5,5,-3,-9,-4,-7,1,0,5,9,8,2,-2,-2,-5|-in,ck,-3,0,0,4,-4,1,0,e,-4,2,-7,-1,-3,3,-8,-8,-3,-8,-6,-6,-4,0,-2,-3,-w,0,b,4,4,6,b,6,g,4,h,e,x,9,9,-2,4,-2,-3,-1,2,-2,-a,-6,-6,2,-8,-2,9,-1,2,-2,9,0,-6,-6,5,0,3,-9,h,-6,8,3,6,-3,-1,-2,5,-1,-q,-6,0,-2,-7,1,0,-3,-c,-8,-6,3,-1,3,3,5,-2,-1,h,8,3,-3,0,2,7,2,-f,0,6,4,-3,1,-2,-3,-b,-4,-1,2,-4,-3|-ff,eb,-5,-2,2,-3,-9,-a,-1,-4,6,5,0,-2,7,1,-6,-4,2,1,-2,-2,9,0,-2,-4,9,4,1,-2,8,0,0,-2,-6,-3,5,-1,-4,-3,b,2,-9,-6,3,0,-3,-2,2,-2,8,5,-3,-6,4,3,1,-3,-4,-8,-5,-1,0,5,-6,-2,4,5,-4,5,-3,-5,-d,-5,-1,1,b,7,-8,-2,-5,0,2,3,-9,-2,-p,0,0,3,a,6,-9,1,4,1,1,-1,3,5,4,-1,-2,4,4,1,-1,2,9,d,a,6|-o2,jq,i,0,1,6,-c,4,6,2,a,-2,-d,7,3,3,a,-2,-c,3,l,5,i,1,d,-9,-9,-5,6,2,-3,-3,2,-1,-2,-2,a,3,-2,1,3,1,8,-1,0,-3,4,-1,-3,2,2,3,c,-2,-9,4,f,1,i,-4,-8,-6,8,4,8,-1,0,-2,-9,-1,5,0,-3,-5,5,4,6,2,2,-1,-5,-3,5,2,5,-3,-1,2,4,2,d,-2,4,-2,-e,-5,j,3,-1,-3,-b,-4,6,1,-1,-4,4,5,9,2,g,-2,0,-2,-g,-4,d,2,-2,-2,3,-1,8,4,7,-5,-l,-3,q,-2,-n,-2,c,-1,-1,-2,-e,1,q,-5,-3,-1,1,-2,7,2,-3,-4,6,2,4,-1,1,-3,0,2,4,1,0,-2,b,-2,-1,-3,-6,0,g,-1,-7,-4,g,2,8,-4,-8,0,5,-2,-3,-1,-7,1,6,-4,-6,0,2,-2,-3,-2,-8,3,-2,-2,4,-1,-1,-4,-2,-3,-7,3,0,2,-3,-3,-8,7,a,5,-e,-3,1,2,-4,-1,-9,5,-3,0,1,-3,-7,2,7,-5,-2,-1,-d,3,5,-1,3,-3,0,-2,8,-2,-2,-1,6,-5,1,2,4,-3,3,2,5,-2,1,-1,-2,-1,4,-1,-5,-1,9,-3,-1,-1,4,-2,-3,-5,-5,6,1,-5,4,-4,-5,0,1,-3,-g,7,0,-2,-c,6,2,-3,-c,3,t,-f,-1,-3,-2,0,-1e,c,-7,3,6,2,-b,2,-a,6,2,2,-8,-2,-6,4,-2,0,2,-3,-m,-3,-d,4,1,4,7,2,1,3,f,-3,3,-4,1,2,-4,3,m,2,-8,7,m,b,-b,b,-5,0,-1,3,-5,-1,-5,2,0,3,-h,-4,0,3,a,2,-9,3,3,2,-9,-1,2,2,-7,0,-2,4,-d,4,-3,-2,6,-2,-3,-3,-q,2,8,-4,-7,2,-16,1,-5,1,-1,4,-f,-2,-9,2,-7,6,o,-1,-q,4,-3,5,3,3,-1,3,b,9,j,4,i,0,-h,-a,4,-3,1,-6,c,-5|-h6,dn,-c,1,-f,7,g,-2,b,-4|-hq,cx,i,-1,-8,-4,-2,1,0,2,-6,-1,-8,5,4,4,-1,-3|-ms,hi,-1,-3,-9,-5,-7,0,-2,2,5,5|-m3,hc,2,-2,-4,-6,-6,2,3,5|-l1,iz,6,-1,-1,-7,-f,-3,-5,3,0,4,5,3|-m3,kh,n,-2,b,-6,-y,-1,-d,5,-1,4|-mf,en,-d,3,9,2|-lx,fn,-3,-4,0,3,-3,-3,-3,-1,3,3,-5,-2,5,6,0,-3,2,4|-oy,lh,-c,0,-2,3,a,0,5,-2|-t2,lf,-6,1,-9,5,8,-1,8,-3|-rg,m8,-1,-3,-c,3|-t9,k9,-g,6,e,3,9,-2,0,-3|-se,l4,2,-1,-d,-1,3,1,-e,2,h,2|-sw,la,a,-2,-e,-1,-2,3|-wv,l0,-b,0,j,5|-vm,lm,-c,2,7,1,7,-3|-102,es,-7,3,6,-1|-zq,ep,-1,-6,0,5,-2,-1,-3,3,2,3|-iy,gq,1,4,3,-2|-i0,h2,-6,2,6,1|-lz,l3,-6,0,9,2|-kg,iu,-9,0,-2,2,d,0|-ln,hn,4,-3,-4,-1,-6,3|-q9,l1,-4,2,4,1,2,-2|-rb,kj,-b,0,h,2|-kt,iz,-5,3,4,0|-lb,hm,-7,2,3,1|-m2,je,-6,-3,-8,2|-m0,j4,-2,1,7,5,5,-1|-le,j7,-3,1,0,2,6,0|-n9,ia,5,-1,-9,1,-4,3|-o2,it,-4,4,3,2,3,-1|-nj,i8,-4,2,0,2,3,-1|-s9,ll,-8,2,f,-2|-ox,l9,-9,3,7,0,2,-1|-qp,kz,-9,0,6,2|-sx,ku,-8,1,6,3,7,-2;cm:2e,1c,4,b,8,9,8,3,6,-6,7,6,3,c,6,5,9,l,9,6,0,7,-4,2,-1,7,4,-1,6,-c,0,-c,6,-6,-f,0,-2,-3,b,-b,5,-9,-c,-h,7,-l,a,-a,0,-c,-f,5,-1a,0,-2,1,1,9,-3,6,1,3,-7,0,-1,5,-3,-1;kh:tv,43,-2,-6,3,-7,-1,-a,-b,-5,0,-2,-5,-1,3,-8,-4,2,-8,-1,-1,-4,-5,-1,-8,2,1,3,-2,2,-3,-2,-9,q,7,8,i,1,d,-5,-1,4,2,2,3,1,4,-3;mm:rt,5n,-6,1,0,-3,-4,0,-2,-3,-9,-1,-3,-b,-3,-1,d,-m,2,1,-7,-e,9,-d,0,-7,5,-c,-8,-b,-2,-7,-1,7,4,a,-3,0,0,f,-4,8,-1,-3,-3,c,-2,b,1,6,-3,-1,-5,9,-1,-7,-4,-2,-2,3,1,-4,-9,-7,-1,4,-1,-3,-3,0,0,4,-2,-3,0,6,-5,-5,4,g,-6,h,-1,-4,-4,5,3,-2,2,2,-4,4,1,1,-4,2,-2,-2,0,5,-3,-2,1,2,-2,2,0,-3,-3,4,-2,6,1,1,3,-1,0,7,6,2,1,j,8,-2,6,b,-1,3,5,7,0,6,b,7,5,0,4,-2,-2,5,4,3,2,6,6,-4,2,-5,4,0,0,-9,0,-8,-9,-6,-2,-5,0,-9,c,2,-1,-2,2,-7,6,-2,-3,-9,7,-1,3,-5,9,2;bi:8i,-o,-2,-5,4,-1,0,-3,-9,-a,-5,-1,-3,i,6,-2,2,5;bf:9,32,-c,2,-3,-3,-m,1,0,-g,-4,5,-e,-2,-9,7,2,e,9,5,2,a,9,0,1,4,2,-1,4,6,5,0,1,3,d,6,9,-2,2,-9,8,-6,-2,0,0,-4,6,-4,5,1,1,-2,-1,-1,3,-5,-1,-2,-3,-3,-6,0;bg:7s,bo,-e,0,-5,-3,0,-3,-2,-1,-6,-1,-8,4,-g,-3,1,4,-7,6,2,5,5,4,-5,3,-1,5,3,2,3,-1,-1,-3,q,-1,g,5,f,-5,-b,-c;bn:vy,1d,-3,-2,0,-7,-6,6;br:-il,c,6,-4,6,2,2,-3,d,8,2,4,6,3,0,2,-6,1,-2,b,-6,7,8,-4,7,0,4,-3,2,4,h,5,4,4,-1,3,7,-1,-1,-6,4,-1,1,-5,-3,-3,-1,-9,3,-a,8,-5,i,8,b,-1,-1,4,1,2,a,1,9,-5,3,3,8,-2,f,l,3,-2,5,-k,7,-4,1,-5,-e,-d,-7,-d,-7,-2,8,0,a,7,2,-9,3,-2,b,3,-3,-a,4,8,5,4,4,0,-1,4,3,4,8,1,i,-8,2,-3,2,2,4,-2,2,-4,-3,-2,4,1,0,-2,-3,-8,5,7,0,-3,8,4,j,-5,f,0,f,-8,d,-c,h,-2,3,-5,4,-h,-2,-b,-6,-b,-i,-j,0,1,-8,-f,-3,-2,-2,4,-2,-2,-2,-8,2,-n,-3,-i,-5,-6,-1,-d,-c,-g,0,-8,-7,-3,-3,-6,-a,-1,-2,3,0,-3,-e,-1,0,-2,-9,-5,-5,0,-9,-4,-d,-c,-5,0,3,-2,-3,-7,1,-9,-2,-e,-9,-8,-c,-j,-b,-8,-1,3,8,3,7,b,0,1,-4,-1,-3,4,0,-8,-7,-6,-7,-h,-7,-6,-1,5,4,5,-7,6,-i,c,-4,-2,0,3,-8,7,-8,-1,j,k,j,b,1,9,-3,6,-6,0,4,g,-4,2,-8,-2,-4,g,-6,3,-5,-2,-b,3,2,a,-4,8,3,2,-2,3,6,f,-3,7,-6,3,1,9,-j,0,0,8,-4,4,3,0,-2,d,-6,3,-7,0,-d,8,-d,3,-6,4,-4,8,0,f,-c,-2,-k,-c,-k,1,1,g,-7,-6,-a,0,-2,5,-8,1,2,4,-a,e,3,3,-1,4,7,4,-1,4,3,a,l,9,8,-1,6,v,-2,7,-5,4,0,7,9,1,-1,4,-6,0,1,6,g,0,0,3,3,-3,5,4,3,-9|-ds,-2,c,-1,-4,-b,-a,-4,-7,0,-3,9,2,6|-dt,3,-2,-3,-4,0,0,2|-ee,-e,3,8,2,1,0,-5;bw:71,-4y,9,-h,a,-6,1,-4,4,0,0,-6,3,-5,a,-2,4,-4,-c,-5,-b,-9,-3,-6,-9,-5,-5,-a,-b,0,-c,4,-5,-8,-9,-7,-a,0,1,9,-4,8,-4,3,0,s,a,0,0,11,m,3,4,-5,6,5;ba:5d,ch,-2,-5,5,-4,-4,0,3,-4,-5,-1,0,-2,-6,-3,0,-4,-8,3,-j,j,1,4,5,-2,6,3;bo:-jb,-4v,-1,3,8,9,-4,2,-2,5,2,4,-2,4,5,6,-2,5,1,8,3,4,-9,f,a,-1,k,c,c,2,0,-f,4,-8,6,-4,d,-3,d,-8,7,0,6,-3,2,-d,-3,0,4,-4,0,-8,j,0,-1,-9,6,-3,3,-7,-6,-f,2,-3,-2,-2,-1,4,-9,5,-r,-3,-5,-a,-4,-g,-1,2,-b,0,-4,-8,-3,6,-c,1,-4,3,-a,-a,-5,-1,-5,g,-6,9,3,a,-5,4,-1,9;bt:pg,7q,0,-2,5,-3,-1,-4,-m,-2,-8,2,-3,3,8,9,5,2,4,-2,9,0;bj:g,1q,2,1,-3,7,1,l,-3,9,-5,4,0,3,6,7,6,0,4,4,0,4,4,2,8,-7,-1,-3,3,-8,-8,-f,-2,-1,-1,-q;bz:-os,4y,7,6,4,0,-2,-i,-6,-7,-3,0;be:16,ea,8,1,8,-4,-2,-3,6,-2,2,-3,-7,-4,1,-3,-9,2,-1,4,-7,-2,1,2,-e,6,-3,3;by:8u,eh,-a,-2,-3,-6,-3,2,-9,-1,-2,2,-4,-2,-5,2,-5,-1,-j,4,-e,0,-8,-4,1,5,-5,3,7,5,-4,b,8,0,c,4,2,-1,-2,1,4,6,9,4,-3,0,1,4,a,1,5,3,d,-2,1,-2,7,1,7,-2,-1,-8,a,-8,0,-2,7,-1,2,-3,-6,-3,-7,1,-1,-2;bd:or,65,-2,b,-3,5,1,6,-7,3,5,6,5,1,-9,6,3,7,4,-3,2,1,4,-4,3,2,1,-9,m,-1,5,-3,-3,0,-3,-7,-5,-1,-2,-4,1,-6,3,-1,3,7,3,0,4,-o,-4,1,1,-6,-4,g,-4,5,-6,-3,-3,a,-3,-1,3,-2,-2,-5,2,-4,-4,-6,-1,1,1,3,-3,-1,1,4,-4,-7,-1,5,-1,-6|p8,65,-3,0,1,8,3,-4;bs:-ll,6q,1,-5,-4,5|-lg,77,-2,1,2,6,-7,3,4,0,4,-4|-ka,5w,-2,-2,-5,0,2,2|-ll,6v,-3,-4,-4,3,2,1,0,5|-lt,7f,6,0,-8,-2,-3,2|-la,73,5,-4,-1,-5,-1,2,1,3|-ks,6d,-4,3,-1,5|-kx,6q,-2,-1,-2,6;az:cg,b1,a,-2,3,-6,-6,1|dl,ao,-9,5,3,1,-2,2,2,2,-3,3,-f,-8,0,7,-9,4,4,2,-5,3,1,3,-6,5,3,1,c,-3,2,2,-5,4,2,2,e,-7,9,6,8,-a,9,-5,-8,-1,-2,-9,-5,-5;at:2n,d5,0,2,2,1,5,-3,2,3,6,-2,c,3,8,-2,-2,7,a,6,9,-2,3,4,j,-3,2,-7,0,-3,-7,0,3,-2,-3,-1,1,-4,-5,-3,-f,-3,-k,3,-3,4,-d,-3,-6,2,-2,-1;au:13s,-3c,6,-n,7,1,8,-7,1,-f,5,-5,1,-e,4,-7,o,-d,1,-2,-2,-1,8,-a,2,-8,3,-2,0,4,5,-4,1,2,2,-b,a,-6,e,-j,-1,-c,5,-f,-7,-r,-4,-a,-c,-c,-5,-e,-6,-8,-3,-h,-4,-3,-g,-1,-a,-8,-7,0,3,-1,-1,-3,-a,6,1,3,-5,-3,-3,2,4,2,-2,2,-e,-9,-a,4,-b,0,-a,5,-6,7,-1,8,-7,8,3,0,0,2,-b,-2,3,6,-4,8,-4,-9,-8,-1,1,3,4,0,1,7,4,6,-1,a,-6,-a,-8,-4,-5,-7,1,-3,-4,1,-5,3,4,0,-3,6,-5,7,-4,1,-2,5,1,2,-v,a,-m,-2,-g,-6,-e,0,-h,-7,-7,-9,-10,-1,-4,-4,-g,-7,-e,1,-f,7,0,8,4,-1,3,4,0,f,-6,b,-2,f,-7,a,-2,8,-8,b,2,1,2,-5,2,1,-3,9,2,-5,5,-2,0,4,-8,f,4,a,-1,8,3,7,1,-6,6,7,k,b,7,0,h,7,j,4,d,f,0,a,7,7,6,-b,0,5,2,-1,1,2,-4,4,1,3,c,-2,-4,1,2,4,-1,-1,-1,2,0,3,3,2,4,-1,-3,2,6,1,-2,4,4,4,1,-2,3,0,1,5,5,-2,3,5,6,-3,7,-8,-1,-5,5,5,5,-1,1,-3,1,3,3,-2,0,2,2,1,-4,4,4,8,5,3,-1,3,4,6,3,-2,4,5,1,-2,d,2,0,5,-9,3,2,1,u,-a,9,4,-2,-4,3,0,1,-2,4,4,4,-3,-4,-9,-6,-1,1,-6,-5,-a,r,-i,8,-2,2,-4,8,-4,5,1,3,2,6,d,2,a,-1,d,1,9,3,2,-2,3,3,3,2,c,3,2,3,-4,1,-7|12r,-4m,-3,-1,1,2,4,0|11z,-3u,2,0,0,-5,-6,1,1,3|109,-39,1,-1,-6,0,3,5|10a,-36,7,2,2,-2,-5,-5,-5,3,-1,4|128,-9x,5,-2,-7,-2,-9,2,8,3|14a,-bc,d,-4,j,3,1,-d,-1,2,-2,-3,0,-9,-7,4,-4,-8,-9,1,2,2,-7,4,-3,7,3,-2,-7,a,-1,7|13z,-b5,1,5,1,-4|154,-b2,3,-4,-2,-1,-3,4;am:cg,b1,-b,4,0,6,-3,4,g,2,6,-5,-1,-3,5,-3,-4,-2,9,-4,0,-7,-4,0,-3,7;ar:-g0,-8e,-6,-h,0,-b,-2,-1,-1,-c,2,-4,b,-7,-2,-5,7,-5,0,-6,-8,-b,-7,-3,-t,-6,-c,2,0,-4,2,-2,-3,-8,2,-5,-2,-2,-c,-3,-f,4,1,-d,6,-3,6,3,2,-6,-4,-2,-5,4,-5,-2,7,-3,-a,-6,0,-7,-3,-4,0,-3,-d,-3,-7,-8,1,-3,7,-6,9,-2,1,-4,-4,-2,4,-1,-h,-b,-4,-a,-4,-1,-4,3,-3,-2,6,-2,-5,-2,-5,-6,2,0,1,-5,-4,-1,5,-1,6,-6,-10,3,-4,5,1,8,-9,0,-4,b,a,8,3,6,-2,3,8,c,-2,5,3,2,-1,4,3,4,-7,4,8,0,1,2,-6,2,0,c,-3,2,0,7,4,3,-2,d,5,i,5,3,-3,i,8,7,-2,9,7,a,1,9,-3,1,-5,j,4,9,4,2,-2,9,3,9,9,c,5,2,-3,5,2,3,-1,g,b,6,4,a,-2,2,a,a,4,-3,c,-1,3,-6,4,8,b,0,i,-i,b,-3,n,-c,0,-2,-a,-i,m,-3,2,3,5,-1,9,7,2,b,7,-1,2,-6,-1,-8,-j,-b|-j3,-f9,1,m,4,-4,-3,-2,c,-7,b,-5,a,-2,-3,-2,-a,-1;ao:3n,-1a,-6,-5,0,-6,-3,-1,-2,8,8,6|6o,-31,0,-l,-k,0,0,-x,2,-3,c,-a,-r,-4,-h,2,-6,4,-18,0,-9,4,-e,-2,1,e,2,3,6,l,a,b,2,c,-8,l,4,6,-b,n,9,2,w,0,c,-m,h,1,2,9,4,1,7,1,0,-4,c,0,0,-m,5,-8,-1,-8;dz:2e,a9,-4,-4,2,-d,-2,-5,-7,-9,8,-d,7,-4,5,-j,-2,-1,5,-9,1,-q,-5,-5,9,-f,c,-3,5,-8,-19,-q,-h,-e,-p,-5,-2,9,-d,4,-6,5,-1,3,-2q,1q,0,e,4,3,c,6,h,4,4,5,d,5,-1,7,8,1,1,3,h,0,1,4,-6,8,-1,f,-4,3,z,e,p,4,a,0,5,-3,c,5;al:5d,bn,0,3,4,4,8,-4,0,-9,5,-7,-8,-9,-9,7,3,c;af:ih,ad,c,-1,4,-3,8,4,4,-2,2,5,7,0,0,3,7,6,4,-2,0,-4,3,0,-2,-8,3,-4,h,8,3,-1,0,-2,6,2,6,-2,-5,0,1,-2,-5,-2,-i,-1,-a,-6,4,-9,-6,-7,1,-5,-c,0,4,-7,-8,-3,-2,-b,-4,-3,-7,2,-7,-6,-7,1,-5,-5,-1,-a,-l,-4,-g,0,-h,5,a,a,-1,5,-9,1,-2,g,3,4,-4,1,0,5,4,2,-2,2,4,4,2,7,a,-4,4,1,4,1,0,4,e,5,3,8,8,2,2,3';

// --- 14. dashboard lifecycle ---
const dashboard = () => document.getElementById('pt');
const dashboardOpen = () => !!dashboard() && !dashboard().classList.contains('pt-away');
let dashboardStale = true;
let returnFocus = null;

function destroyDashboard() {
  dashboard()?.dispatchEvent(new CustomEvent('pt-close'));
  dashboard()?.remove();
}

const setPageInert = inert => {
  for (const child of document.body.children) {
    if (child !== dashboard()) child.toggleAttribute('inert', inert);
  }
};

function closeDashboard() {
  setSyncOpen(false);
  const root = dashboard();
  if (root?.contains(document.activeElement)) document.activeElement.blur();
  root?.classList.add('pt-away');
  setPageInert(false);
  if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  returnFocus = null;
}

let countryTried = false;
function openDashboard() {
  // accounts saved before the share cards existed don't have a country yet: ask geoguessr once
  if (account && account.country === undefined && !countryTried) { countryTried = true; return loadAccount(() => openDashboard()); }
  if (!account) return loadAccount(problem => (account ? openDashboard() : toast(problem || 'sign in to geoguessr first.')));
  if (!dashboardOpen()) returnFocus = document.activeElement;
  if (dashboardStale || !dashboard()) buildDashboard();
  dashboard().classList.remove('pt-away');
  setPageInert(true);
  dashboard().querySelector('.pt-scroller').focus({ preventScroll: true });
  GM_setValue('opened', true);
  if (getSession()) sync().catch(() => {}).finally(renderSyncPanel);
  renderSyncPanel();
}

const refreshDashboard = () => (!dashboardStale ? null : dashboardOpen() ? buildDashboard() : prebuildDashboard());

function buildDashboard(hidden = false) {
  if (!document.body) return addEventListener('DOMContentLoaded', () => buildDashboard(hidden), { once: true });
  const rebuilding = !!dashboard();
  const syncWasOpen = document.getElementById('pt-syncpop')?.hidden === false;
  destroyDashboard();
  dashboardStale = false;

  const root = document.createElement('div');
  root.id = 'pt';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'pinsight');
  root.className = (hidden ? 'pt-away pt-loading' : 'pt-loading') + (colorblind() ? ' pt-cb' : '');

  const data = {
    ...readTables(),
    bookmarks: getSaved('marks', []),
    maps: getSaved('maps', {}),
    prefs: getSaved('prefs', {}),
    hotkey: hotkey(),
    loggingOn: loggingOn(),
    colorblind: colorblind(),
    nick: account.nick,
    country: account.country || '',
    backup: backupHeader(),
  };

  root.innerHTML = `<style>${CSS}</style>${HTML}
    <script type="application/json" id="pt-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
  root.querySelector('#pt-nick').textContent = account.nick || '';
  document.body.append(root);

  const wireButton = (id, action) => {
    const button = document.getElementById(id);
    button.onclick = () => action(button);
    button.disabled = importing;
  };
  wireButton('pt-import', button => runImport(button));
  wireButton('pt-importall', button => runImport(button, { days: 365 }));
  wireButton('pt-retrybroken', button => runImport(button, { days: 36500, onlyIds: getSaved('broken', []) }));
  renderImportRows();
  wireSyncPanel();
  if (syncWasOpen) setSyncOpen(true);
  else renderSyncPanel();

  if (rebuilding) startDashboardApp(root);
  else requestAnimationFrame(() => setTimeout(() => { if (root.isConnected) startDashboardApp(root); }));
  if (!hidden) root.querySelector('.pt-scroller').focus({ preventScroll: true });
}

function startDashboardApp(root) {
  injectResource(document, 'pt-lib-chart', 'script', 'chartjs');
  injectResource(document, 'pt-lib-map', 'script', 'maplibre');
  injectResource(document, 'pt-lib-mapcss', 'style', 'maplibrecss');
  if (!document.getElementById('pt-world-data') && document.head) {
    const world = getOfflineWorldGeoJson();
    if (world) {
      document.head.append(Object.assign(document.createElement('script'), {
        id: 'pt-world-data',
        type: 'application/json',
        textContent: JSON.stringify(world),
      }));
    }
  }
  const script = document.createElement('script');
  script.textContent = `try { (${dashboardApp})(${JSON.stringify(COLUMNS)}, ${showLoadError}, ${JSON.stringify(STAR)}, ${JSON.stringify(ICON)}, ${JSON.stringify(CDN)}, ${JSON.stringify(WORLD_SHAPES)}); } catch (error) { (${showLoadError})(error); }`;
  root.append(script);
}

// runs in page context if dashboardApp throws during boot
function showLoadError(error) {
  console.error('pinsight:', error);
  const root = document.getElementById('pt');
  const loader = root?.querySelector('.pt-loader');
  if (!loader) return;
  root.classList.add('pt-loading', 'pt-failed');
  loader.replaceChildren(
    Object.assign(document.createElement('div'), { textContent: "pinsight couldn't load your duels." }),
    Object.assign(document.createElement('small'), {
      textContent: `${error?.message || error}. your duels are safe. reload to try again, and if it keeps happening, send this to wenzhong on discord.`,
    }),
  );
}

function prebuildDashboard() {
  if (!account || (dashboard() && !dashboardStale) || dashboardOpen() || inGame()) return;
  (window.requestIdleCallback || setTimeout)(() => {
    if (!dashboardOpen() && !inGame() && (dashboardStale || !dashboard())) buildDashboard(true);
  }, { timeout: 4000 });
}

// --- 15. sync panel (rendered in userscript scope so credentials never touch page scope) ---
function renderSyncChip() {
  const chip = document.getElementById('pt-syncchip');
  if (!chip) return;
  const session = getSession();
  const lastSync = getSaved('synced', 0);
  const waiting = getSaved('outbox', []).length;
  chip.textContent = !session
    ? 'sign in to sync'
    : syncRunning
      ? 'syncing…'
      : waiting
        ? `${waiting} to upload`
        : lastSync
          ? `synced ${timeAgo(lastSync)}`
          : 'not synced yet';
  chip.classList.toggle('pt-off', !session);
  chip.title = session
    ? `signed in as ${session.email}`
    : 'your duels only live in this browser. sign in to back them up.';
}

function wireSyncPanel() {
  const chip = document.getElementById('pt-syncchip');
  const popup = document.getElementById('pt-syncpop');
  chip.onclick = () => setSyncOpen(popup.hidden);
  document.getElementById('pt-sync-close').onclick = () => {
    setSyncOpen(false);
    chip.focus();
  };
  dashboard().addEventListener('click', event => {
    if (!popup.hidden && !event.target.closest('.pt-syncwrap')) setSyncOpen(false);
  });
  popup.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      setSyncOpen(false);
      chip.focus();
    }
  });
}

function setSyncOpen(open) {
  const chip = document.getElementById('pt-syncchip');
  const popup = document.getElementById('pt-syncpop');
  if (!popup || popup.hidden === !open) return;
  popup.hidden = !open;
  chip.setAttribute('aria-expanded', open);
  renderSyncPanel();
  if (open) popup.querySelector('input,button:not(.pt-pclose)')?.focus();
}

let typedEmail = '';
function renderSyncPanel(message = '', isError = false) {
  renderSyncChip();
  const box = document.getElementById('pt-sync');
  if (!box) return;
  const session = getSession();
  const lastSync = getSaved('synced', 0);
  const waiting = getSaved('outbox', []).length;
  const error = getSaved('syncerr', '');

  if (!session) {
    // only mount the form while open so password managers don't pop up on every page
    if (document.getElementById('pt-syncpop')?.hidden) return box.replaceChildren();
    box.innerHTML = `<p class="pt-muted">everything's saved in this browser. make a free account to sync across devices and keep a backup in the cloud.</p>
      <form class="pt-form" id="pt-auth">
        <input class="pt-input" type="email" name="email" placeholder="email" autocomplete="email" value="${escapeHtml(typedEmail)}" required>
        <input class="pt-input" type="password" name="password" placeholder="password (8+ characters)" autocomplete="current-password" minlength="8" required>
        <div class="pt-row"><button class="pt-btn pt-sm" type="button" data-create>create account</button><button class="pt-btn pt-sm pt-sec" type="submit">sign in</button></div>
      </form><p class="pt-note${isError ? ' pt-neg' : ''}" id="pt-syncmsg">${escapeHtml(message)}</p>`;
    const form = box.querySelector('#pt-auth');
    form.email.oninput = () => { typedEmail = form.email.value; };
    if (isError) (typedEmail ? form.password : form.email).focus();
    const submit = async createAccount => {
      if (!form.reportValidity()) return;
      form.querySelectorAll('button').forEach(btn => { btn.disabled = true; });
      box.querySelector('#pt-syncmsg').textContent = createAccount ? 'creating your account…' : 'signing in…';
      try {
        renderSyncPanel(await signIn(form.email.value.trim(), form.password.value, createAccount));
      } catch (err) {
        renderSyncPanel(err.message, true);
      }
    };
    form.onsubmit = event => { event.preventDefault(); submit(false); };
    form.querySelector('[data-create]').onclick = () => submit(true);
    return;
  }

  const status = message || (
    syncRunning
      ? 'syncing…'
      : waiting
        ? `${plural(waiting, 'duel')} waiting to upload`
        : lastSync
          ? `last synced ${timeAgo(lastSync)}`
          : error
  );
  box.innerHTML = `<p class="pt-muted">signed in as <b>${escapeHtml(session.email)}</b>. new duels upload as you play, and your other devices grab them when you open pinsight.</p>
    <p class="pt-note ${isError || (error && !lastSync && !message) ? 'pt-neg' : ''}" id="pt-syncmsg">${escapeHtml(status)}</p>
    <div class="pt-row pt-foot2"><button class="pt-link pt-danger" type="button" data-wipe>delete my cloud data</button>
      <div class="pt-row"><button class="pt-btn pt-sm pt-sec" type="button" data-out>sign out</button><button class="pt-btn pt-sm" type="button" data-now${syncRunning ? ' disabled' : ''}>${syncRunning ? 'syncing…' : 'sync now'}</button></div></div>`;

  const syncBtn = box.querySelector('[data-now]');
  syncBtn.onclick = () => {
    if (syncRunning) return;
    const toUpload = getSaved('outbox', []).length;
    const had = getSaved('E', []).length;
    setSaved('cursor', null);
    syncBtn.disabled = true;
    syncBtn.textContent = 'syncing…';
    box.querySelector('#pt-syncmsg').textContent = 'syncing…';
    sync().then(() => {
      const downloaded = getSaved('E', []).length - had;
      if (downloaded) {
        dashboardStale = true;
        refreshDashboard();
      }
      renderSyncPanel(
        !toUpload && !downloaded
          ? 'all synced up.'
          : `uploaded ${plural(toUpload, 'duel')}, downloaded ${plural(downloaded, 'duel')}.`,
      );
    }, err => renderSyncPanel(err.message, true));
  };
  box.querySelector('[data-out]').onclick = () => {
    GM_setValue('sb', null);
    renderSyncPanel('signed out. your duels are still here.');
  };
  armConfirm(box.querySelector('[data-wipe]'), 'click again to delete cloud copy', async () => {
    try {
      await deleteCloudGames();
      renderSyncPanel('deleted your cloud copy. everything in this browser is still here.');
    } catch (err) {
      renderSyncPanel(err.message, true);
    }
  });
}

// --- 16. creating a practice map on geoguessr ---
let makingMap = false;
function setMakeMapButtonBusy(busy) {
  const button = document.getElementById('pt-make');
  if (!button) return;
  button.disabled = busy;
  button.textContent = busy ? 'creating…' : 'create on geoguessr';
}

async function makePracticeMap(name, coordinates) {
  if (makingMap) return;
  makingMap = true;
  setMakeMapButtonBusy(true);
  let slug = null;
  try {
    showNote('creating the map on geoguessr…', escapeHtml(name), { id: 'mk', ms: 0 });
    const { json: created } = await geoguessrWrite('POST', '/api/v4/user-maps/drafts', { name, mode: 'coordinates' });
    slug = created?.id || created?.slug;
    if (!/^[0-9a-f]{24}$/.test(slug || '')) throw new Error("geoguessr didn't say what the new map's id is.");

    const draftPath = `/api/v4/user-maps/drafts/${slug}`;
    showNote('uploading the rounds…', escapeHtml(name), { id: 'mk', ms: 0 });
    const { json: now } = await geoguessrWrite('GET', draftPath);
    const version = (Number.isInteger(now?.version) ? now.version : 0) + 1;
    await geoguessrWrite('PUT', draftPath, {
      name,
      description: '',
      avatar: { background: 'sunrise', decoration: 'palmtrees', ground: 'blue', landscape: 'forest' },
      regions: [],
      customCoordinates: coordinates,
      tags: [],
      maxErrorDistance: 17499125,
      hasCustomErrorDistance: false,
      version,
    });

    showNote('publishing…', escapeHtml(name), { id: 'mk', ms: 0 });
    await geoguessrWrite('PUT', `${draftPath}/publish/`, {});
    saveMaps({ ...getSaved('maps', {}), [slug]: name });
    dashboardStale = true;
    refreshDashboard();
    showNote('map ready ✓', escapeHtml(name), { id: 'mk', ms: 6000 });
    GM_openInTab(`https://www.geoguessr.com/maps/${slug}`, { active: true });
  } catch (error) {
    if (slug) saveMaps({ ...getSaved('maps', {}), [slug]: name });
    showNote(
      `couldn't finish the map${slug ? ' (the draft is in your map maker)' : ''}`,
      escapeHtml(error.message),
      { id: 'mk', ms: 20000 },
    );
  } finally {
    makingMap = false;
    setMakeMapButtonBusy(false);
  }
}

// --- 17. messages from the dashboard app ---
const MESSAGE_HANDLERS = {
  toggleLogging: () => GM_setValue('on', !loggingOn()),
  colorblind: msg => {
    GM_setValue('cb', !!msg.on);
    document.getElementById('pt-seen')?.classList.toggle('cb', !!msg.on);
    document.getElementById('pt-notes')?.classList.toggle('cb', !!msg.on);
    document.getElementById('pt-map-badge')?.classList.toggle('cb', !!msg.on);
  },
  close: () => closeDashboard(),
  hotkey: msg => {
    if (typeof msg.key === 'string' && msg.key.length === 1) GM_setValue('hotkey', msg.key);
  },
  restore: msg => {
    if (msg.format > BACKUP_FORMAT) {
      return toast('that backup is from a newer pinsight. update the script first.');
    }
    if (msg.accountId != null && String(msg.accountId) !== String(account.id)) {
      return toast(`that backup is from another geoguessr account${msg.nick ? ` (${String(msg.nick).slice(0, 40)})` : ''}. it wasn't loaded.`);
    }
    const gameIds = [...new Set((Array.isArray(msg.R) ? msg.R : []).map(row => row?.[ROUND.gameId]).filter(id => typeof id === 'string'))];
    const added = saveRows(msg);
    if (Array.isArray(msg.bookmarks)) {
      const validMarks = msg.bookmarks.filter(key => typeof key === 'string');
      setSaved('marks', [...new Set([...getSaved('marks', []), ...validMarks])]);
    }
    if (msg.maps && typeof msg.maps === 'object' && !Array.isArray(msg.maps)) {
      const merged = { ...getSaved('maps', {}) };
      let addedMaps = false;
      for (const [id, name] of Object.entries(msg.maps)) {
        const cleanId = String(id).trim().toLowerCase();
        if (/^[\w-]{1,80}$/.test(cleanId) && !merged[cleanId]) {
          merged[cleanId] = typeof name === 'string' && name.trim() ? name.trim().slice(0, 120) : cleanId;
          addedMaps = true;
        }
      }
      if (addedMaps) saveMaps(merged);
    }
    if (getSession()) {
      gameIds.forEach(queueUpload);
      syncSoon(0);
    }
    toast(added ? `added ${plural(added, 'duel')} from the file` : 'nothing new in that file. every duel in it is already here.');
    dashboardStale = true;
    refreshDashboard();
  },
  makeMap: msg => {
    const list = Array.isArray(msg.coordinates) ? msg.coordinates : [];
    const valid = list.length > 0 && list.length <= 5000 && typeof msg.name === 'string'
      && list.every(c => isNumber(c?.lat) && isNumber(c?.lng));
    if (!valid) return toast('nothing to put on a map.');
    const coordinates = list.map(c => ({
      heading: isNumber(c.heading) ? c.heading : 0,
      pitch: isNumber(c.pitch) ? c.pitch : 0,
      zoom: isNumber(c.zoom) ? c.zoom : 0,
      panoId: typeof c.panoId === 'string' ? c.panoId : null,
      lat: c.lat,
      lng: c.lng,
    }));
    makePracticeMap(msg.name.slice(0, 120), coordinates);
  },
  toast: msg => {
    if (typeof msg.text === 'string') toast(msg.text.slice(0, 200));
  },
  prefs: msg => {
    if (msg.prefs && typeof msg.prefs === 'object' && !Array.isArray(msg.prefs) && JSON.stringify(msg.prefs).length < 2000) {
      setSaved('prefs', msg.prefs);
    }
  },
  bookmark: msg => {
    const marks = new Set(getSaved('marks', []));
    if (typeof msg.key === 'string') msg.on ? marks.add(msg.key) : marks.delete(msg.key);
    setSaved('marks', [...marks]);
  },
  addMap: msg => {
    const id = typeof msg.id === 'string' ? msg.id.trim().toLowerCase() : '';
    if (!/^[\w-]{1,80}$/.test(id)) return;
    const customName = typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim().slice(0, 120) : '';
    const maps = { ...getSaved('maps', {}), [id]: customName || id };
    saveMaps(maps);
    updateMapBadge();
    if (!customName) {
      geoguessrGet(`https://www.geoguessr.com/api/maps/${encodeURIComponent(id)}`)
        .then(info => {
          const fetched = typeof info?.name === 'string' ? info.name.trim().slice(0, 120) : '';
          const current = getSaved('maps', {});
          if (fetched && current[id] === id) {
            saveMaps({ ...current, [id]: fetched });
            dashboardStale = true;
            refreshDashboard();
          }
        })
        .catch(() => {});
    }
  },
  removeMap: msg => {
    const id = typeof msg.id === 'string' ? msg.id.trim().toLowerCase() : '';
    if (!id) return;
    const maps = { ...getSaved('maps', {}) };
    delete maps[id];
    saveMaps(maps);
    updateMapBadge();
  },
  retrySkipped: () => {
    setSaved('done', {});
    toast('done. the next import will look at them again.');
  },
  deleteLocal: () => {
    // keep sync cursor so the cloud copy doesn't get pulled right back
    for (const name of ['R', 'E', 'U', 'done', 'pend', 'outbox', 'syncerr', 'lastbk', 'tagged', 'marks', 'broken', 'maps', 'mapsAt', 'mapsDirty']) {
      deleteSaved(name);
    }
    setSaved('imported500', Date.now());
    dashboardStale = true;
    refreshDashboard();
    toast(getSession() ? 'deleted everything in this browser. your cloud copy is untouched.' : 'deleted everything in this browser.');
  },
};

window.addEventListener('message', event => {
  if (event.origin !== location.origin || !event.data?.pt) return;
  const message = JSON.parse(JSON.stringify(event.data)); // unwrap Firefox Xray wrapper
  MESSAGE_HANDLERS[message.pt]?.(message);
});

// --- 18. practice overlay & map badge ---
const GAME_URL = /\/api\/v3\/(?:games|challenges)\/[\w-]+(?:\?|$)/;
const PRACTICE_CSS = `#pt-seen{all:initial;position:fixed;left:16px;top:76px;z-index:2147483646;width:420px;max-width:calc(100vw - 32px);padding:16px 18px;border-radius:12px;background:#141418;border:1px solid rgb(255 255 255/.16);
  box-shadow:0 0 0 1px rgb(0 0 0/.6),0 12px 32px -8px rgb(0 0 0/.8);pointer-events:auto;font:400 13px/1.5 "Geist Variable",system-ui,sans-serif;color:#f4f4f6;-webkit-font-smoothing:antialiased}
#pt-seen .h{display:flex;justify-content:space-between;align-items:center;gap:12px}#pt-seen .h b{font-weight:500}#pt-seen .dim{color:#8e909a}
#pt-seen .d{margin-top:6px;font-size:24px;font-weight:500;line-height:1.2;font-variant-numeric:tabular-nums}#pt-seen .d small{margin-left:6px;font-size:13px;font-weight:400;color:#8e909a}
#pt-seen{--now:#5fe8b0}#pt-seen.cb{--now:#3fa9ff}
#pt-seen .m{position:relative;width:100%;height:220px;margin-top:12px;border-radius:8px;overflow:hidden;border:1px solid rgb(255 255 255/.09);background:#141418}
#pt-seen .mload{position:absolute;inset:0;display:grid;place-items:center;font-size:12px;color:#8e909a;pointer-events:none}
#pt-seen .m .maplibregl-ctrl-attrib{background:rgb(20 20 24/.75)!important;color:#8e909a;font-size:10px}
#pt-seen .m .maplibregl-ctrl-attrib a{color:#8e909a}
#pt-seen .m .maplibregl-ctrl-attrib-button{filter:invert(1);opacity:.6}
#pt-seen .lg{display:flex;gap:14px;margin-top:8px;font-size:12px;color:#8e909a}#pt-seen .lg i{display:inline-block;width:8px;height:8px;margin-right:5px;border-radius:50%}
#pt-seen table{width:100%;margin-top:10px;border-collapse:collapse;font-variant-numeric:tabular-nums}#pt-seen th{text-align:left;font-weight:400;color:#8e909a;padding:0 0 5px}
#pt-seen td{padding:5px 0;border-top:1px solid rgb(255 255 255/.09)}#pt-seen td:first-child{color:#8e909a;width:84px}#pt-seen td+td,#pt-seen th+th{padding-left:10px}
#pt-seen td[title]{cursor:help}#pt-seen td[title] .pt-help{border-bottom:1px dotted rgb(255 255 255/.28)}
#pt-seen .f{margin-top:10px;font-size:12px;color:#8e909a}#pt-seen .r{display:flex;justify-content:space-between;gap:12px;margin-top:2px}
#pt-seen .pos{color:#5fe8b0}#pt-seen .neg{color:#ff8ab4}#pt-seen.cb .pos{color:#3fa9ff}#pt-seen.cb .neg{color:#ff9330}
#pt-seen .x{pointer-events:auto;width:28px;height:28px;display:grid;place-items:center;padding:0;border-radius:6px;border:0;background:transparent;color:#8e909a;cursor:pointer}
#pt-seen .x:hover{background:rgb(255 255 255/.06);color:#f4f4f6}#pt-seen .x:focus-visible{outline:2px solid #b49bff;outline-offset:2px}
#pt-seen .x svg{width:15px;height:15px;display:block}`;

let practiceShown = '';
let practiceMap = null;
let practiceGame = '';
let practiceCursor = 0;
let practiceAsking = false;

const hidePracticeOverlay = () => {
  try { practiceMap?.remove(); } catch {}
  practiceMap = null;
  document.getElementById('pt-seen')?.remove();
  practiceShown = '';
};

function spotHistory(spot) {
  const rows = getSaved('R', []);
  const found = [];
  const pano = spot.panoId ? decodePanoId(spot.panoId) : null;
  let duels;
  for (const row of rows) {
    const matchesSpot = (pano && row[ROUND.pano] === pano) || kmApart(spot.lat, spot.lng, row[ROUND.lat], row[ROUND.lng]) < 0.15;
    if (row[ROUND.guessLat] == null || !matchesSpot) continue;
    duels ||= new Map(getSaved('U', []).map(duel => [duel[DUEL.gameId], duel]));
    const gameId = row[ROUND.gameId];
    const duel = duels.get(gameId);
    const number = rows.filter(other => other[ROUND.gameId] === gameId && other[ROUND.time] < row[ROUND.time]).length;
    const detail = duel?.[DUEL.rounds]?.[number];
    found.push({
      time: row[ROUND.time],
      lat: row[ROUND.guessLat],
      lng: row[ROUND.guessLng],
      score: row[ROUND.score],
      km: row[ROUND.km],
      seconds: row[ROUND.seconds],
      mode: row[ROUND.mode],
      won: duel?.[DUEL.win],
      theirScore: detail?.[1],
      first: detail?.[7],
    });
  }
  return found.sort((a, b) => b.time - a.time);
}

function ensurePageMapLibre() {
  const pageWin = unsafeWindow;
  const pageDoc = pageWin.document;
  if (!pageDoc.getElementById('pt-lib-mapcss') && !pageDoc.getElementById('pt-mapcss')) {
    injectResource(pageDoc, 'pt-lib-mapcss', 'style', 'maplibrecss', CDN.maplibreCss);
  }
  if (pageWin.maplibregl) return Promise.resolve(pageWin.maplibregl);
  if (pageWin.__pinsightPracticeMapLibrePromise) return pageWin.__pinsightPracticeMapLibrePromise;

  pageWin.__pinsightPracticeMapLibrePromise = new Promise((resolve, reject) => {
    const jsText = getResourceText('maplibre');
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
    script.src = CDN.maplibreJs;
    script.onload = () => (pageWin.maplibregl ? resolve(pageWin.maplibregl) : reject(new Error('maplibre missing')));
    script.onerror = reject;
    pageDoc.head.append(script);
  });

  return pageWin.__pinsightPracticeMapLibrePromise;
}

function mountPracticeMap(containerId, spot, last, guess, isColorblind) {
  try { practiceMap?.remove(); } catch {}
  practiceMap = null;

  const spotCoord = [spot.lng, spot.lat];
  const lastCoord = [wrapLng(spot.lng, last.lng), last.lat];
  const guessCoord = [wrapLng(spot.lng, guess.lng), guess.lat];
  const nowColor = isColorblind ? '#3fa9ff' : '#5fe8b0';
  const lastColor = '#8e909a';
  const spotColor = '#f4f4f6';

  const offlineWorld = getOfflineWorldGeoJson();
  const style = {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
      ...(offlineWorld ? { offline: { type: 'geojson', data: offlineWorld } } : {}),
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
      ...(offlineWorld ? [
        { id: 'offline-land', type: 'fill', source: 'offline', layout: { visibility: 'none' }, paint: { 'fill-color': '#232329' } },
        { id: 'offline-borders', type: 'line', source: 'offline', layout: { visibility: 'none' }, paint: { 'line-color': '#3a3a41', 'line-width': ['interpolate', ['linear'], ['zoom'], 1, 0.5, 6, 1.1] } },
      ] : []),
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
    container.replaceChildren();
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
    let omtLoaded = false;
    m.on('sourcedata', e => {
      if (e.sourceId === 'omt' && e.isSourceLoaded) omtLoaded = true;
    });
    m.on('error', e => {
      if (!omtLoaded && offlineWorld && (!e?.sourceId || e.sourceId === 'omt') && m.getLayer('offline-land')) {
        m.setPaintProperty('land', 'background-color', '#141418');
        m.setLayoutProperty('offline-land', 'visibility', 'visible');
        m.setLayoutProperty('offline-borders', 'visibility', 'visible');
      }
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
  }).catch(() => {
    const container = document.getElementById(containerId);
    if (container?.isConnected) container.innerHTML = '<div class="mload">map unavailable</div>';
  });
}

function drawPracticeOverlay(spot, guess, past) {
  loadFont();
  const last = past[0];
  const size = last.score > 0 && last.score < 5000 && last.km > 0
    ? -10 * last.km / Math.log(last.score / 5000)
    : 18500;
  const asDuel = Math.round(guess.km < 0.025 ? 5000 : 5000 * Math.exp(-10 * guess.km / size));
  const closer = Math.round(last.km - guess.km);
  const kmTone = closer > 0 ? 'pos' : closer < 0 ? 'neg' : '';
  const scoreTone = asDuel > last.score ? 'pos' : asDuel < last.score ? 'neg' : '';

  const card = document.getElementById('pt-seen')
    || document.documentElement.appendChild(Object.assign(document.createElement('div'), { id: 'pt-seen' }));
  if (!document.getElementById('pt-seen-css')) {
    document.documentElement.append(Object.assign(document.createElement('style'), { id: 'pt-seen-css', textContent: PRACTICE_CSS }));
  }
  const isCb = colorblind();
  card.classList.toggle('cb', isCb);

  const row = (label, then, now, nowClass = '', title = '') =>
    `<tr><td>${label}</td><td>${then}</td><td class="${nowClass}"${title ? ` title="${title}"` : ''}>${now}</td></tr>`;
  const multiSummary = past.length > 1
    ? ` · ${past.length} guesses here, avg ${Math.round(past.reduce((sum, p) => sum + p.score, 0) / past.length).toLocaleString()}, best ${Math.max(...past.map(p => p.score)).toLocaleString()}`
    : '';

  card.innerHTML = `<div class="h"><span><b>you've been here</b> <span class="dim">· ${escapeHtml(countryNameAt(spot.lat, spot.lng))}</span></span><button class="x" type="button" data-close aria-label="close" title="close (esc)">${icon('x')}</button></div>
    <div class="d ${kmTone}">${closer === 0 ? 'same distance' : `${Math.abs(closer).toLocaleString()} km ${closer > 0 ? 'closer' : 'farther'}`}<small>than last time</small></div>
    <div class="m" id="pt-seen-map" aria-label="interactive map of the spot, your guess last time and your guess now"><div class="mload">loading map…</div></div>
    <div class="lg"><span><i style="background:#f4f4f6"></i>the spot</span><span><i style="background:#8e909a"></i>last time</span><span><i style="background:var(--now)"></i>now</span></div>
    <table><tr><th></th><th>last time</th><th>now</th></tr>
      ${row('distance', formatKm(last.km), formatKm(guess.km), kmTone)}
      ${row('score', last.score.toLocaleString(), `<span class="pt-help">${asDuel.toLocaleString()}</span> <span class="dim">(${guess.score.toLocaleString()} here)</span>`, scoreTone, 'what this guess would score on the duel map. this map is smaller, so it scores the same miss lower')}
      ${row('country', escapeHtml(countryNameAt(last.lat, last.lng)), escapeHtml(countryNameAt(guess.lat, guess.lng)))}
      ${last.seconds ? row('took', `${Math.max(1, Math.round(last.seconds - 4))}s`, '<span class="dim">–</span>') : ''}</table>
    <div class="f">${escapeHtml(last.mode || 'duel')} · ${daysAgo(last.time)}${multiSummary}</div>`;

  card.querySelector('[data-close]')?.addEventListener('click', () => hidePracticeOverlay());
  mountPracticeMap('pt-seen-map', spot, last, guess, isCb);
}

function onGameResponse(game) {
  const skip = reason => {
    console.log('[pinsight] practice card: no card,', reason);
    return hidePracticeOverlay();
  };
  const rawMapId = typeof game?.map === 'string' ? game.map : game?.map?.id;
  const mapId = typeof rawMapId === 'string' ? rawMapId.toLowerCase() : '';
  if (!account || !game || !Array.isArray(game.rounds)) return skip('not a game response');
  if (!mapId || !getSaved('maps', {})[mapId]) {
    return skip(`not a pinsight map (${mapId || 'no id'})`);
  }
  const guesses = game.player?.guesses || [];
  const index = guesses.length - 1;
  const spot = game.rounds[index];
  const raw = guesses[index];
  if (!spot || !raw || raw.lat == null || guesses.length < (game.round || game.rounds.length)) {
    return skip('this round is not guessed yet');
  }
  const past = spotHistory(spot);
  if (!past.length) return skip('no duel guess saved for this spot');

  const guess = {
    lat: raw.lat,
    lng: raw.lng,
    km: kmApart(spot.lat, spot.lng, raw.lat, raw.lng),
    score: raw.roundScoreInPoints ?? raw.roundScore?.amount ?? 0,
  };
  const key = `${game.token}:${index}`;
  if (practiceShown !== key || !document.getElementById('pt-seen')) {
    practiceShown = key;
    drawPracticeOverlay(spot, guess, past);
  }
}

function practiceTick() {
  const page = location.pathname.match(/^\/(game|challenge)\/([\w-]+)/);
  if (!page) {
    practiceGame = '';
    return hidePracticeOverlay();
  }
  if (!account || practiceAsking || gameHookSeen) return;

  let touched = practiceGame !== page[2];
  for (const entry of unsafeWindow.performance.getEntriesByType('resource')) {
    if (entry.responseEnd > practiceCursor && GAME_URL.test(entry.name) && entry.name.includes(page[2])) {
      touched = true;
    }
  }
  practiceCursor = unsafeWindow.performance.now();
  practiceGame = page[2];
  if (!touched) return;

  practiceAsking = true;
  console.log('[pinsight] practice card: reading the game');
  geoguessrGet(`https://www.geoguessr.com/api/v3/${page[1] === 'game' ? 'games' : 'challenges'}/${page[2]}`)
    .then(onGameResponse)
    .catch(error => console.log('[pinsight] practice card: reading the game failed:', error?.message || error))
    .finally(() => {
      practiceAsking = false;
      practiceCursor = unsafeWindow.performance.now();
    });
}

const MAP_BADGE_CSS = `#pt-map-badge{all:initial;position:absolute;right:12px;bottom:12px;z-index:20;display:inline-flex;align-items:center;gap:10px;
  padding:6px 8px 6px 12px;border-radius:10px;background:rgb(20 20 24/.92);backdrop-filter:blur(8px);border:1px solid rgb(255 255 255/.16);
  box-shadow:0 4px 16px rgb(0 0 0/.45);font:500 13px/1.2 "Geist Variable",system-ui,sans-serif;color:#f4f4f6;-webkit-font-smoothing:antialiased;pointer-events:auto}
#pt-map-badge.pt-fixed{position:fixed;right:16px;bottom:16px;z-index:2147483645}
#pt-map-badge .pt-dot{width:8px;height:8px;border-radius:50%;background:#5fe8b0;box-shadow:0 0 8px rgb(95 232 176/.65);flex:none}
#pt-map-badge.cb .pt-dot{background:#3fa9ff;box-shadow:0 0 8px rgb(63 169 255/.65)}
#pt-map-badge button{padding:5px 10px;border:0;border-radius:6px;background:#b49bff;color:#16122a;font:500 12px/1.2 "Geist Variable",system-ui,sans-serif;cursor:pointer}
#pt-map-badge button:hover{background:#c7b4ff}
#pt-map-badge button:focus-visible{outline:2px solid #b49bff;outline-offset:2px}`;

function findMapBannerHost() {
  const candidates = document.querySelectorAll(
    'main [class*="map-block"], main [class*="map-header"], main [class*="banner"], main [class*="hero"], [class*="map-block_root"], [class*="map-page_banner"]'
  );
  for (const node of candidates) {
    const rect = node.getBoundingClientRect();
    if (rect.width >= 260 && rect.height >= 100 && rect.height <= 600) return node;
  }
  return null;
}

let lastSyncedMapPage = '';
function applyMapName(mapId, name) {
  const clean = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  if (!clean) return false;
  const current = getSaved('maps', {});
  if (!current[mapId]) return false;
  if (current[mapId] !== clean) {
    saveMaps({ ...current, [mapId]: clean });
    dashboardStale = true;
    refreshDashboard();
  }
  return true;
}

function readMapPageTitle() {
  const h1 = document.querySelector('main h1, [class*="map-block"] h1, [class*="map-header"] h1')?.textContent?.trim();
  if (h1 && !/^geoguessr$/i.test(h1)) return h1;
  const docTitle = document.title.replace(/\s*[-–|·]\s*GeoGuessr.*$/i, '').trim();
  return docTitle && !/^geoguessr$/i.test(docTitle) ? docTitle : '';
}

function syncVisitedMapName(mapId) {
  const domName = readMapPageTitle();
  if (domName) {
    applyMapName(mapId, domName);
    lastSyncedMapPage = mapId;
    return;
  }
  if (lastSyncedMapPage === mapId) return;
  lastSyncedMapPage = mapId;
  geoguessrGet(`https://www.geoguessr.com/api/maps/${encodeURIComponent(mapId)}`)
    .then(info => {
      if (!applyMapName(mapId, info?.name)) lastSyncedMapPage = '';
    })
    .catch(() => { lastSyncedMapPage = ''; });
}

function updateMapBadge() {
  const match = location.pathname.match(/^\/maps\/([\w-]+)(?:\/|$)/i);
  const mapId = match?.[1]?.toLowerCase();
  const enabled = !!(account && mapId && getSaved('maps', {})[mapId]);
  const existing = document.getElementById('pt-map-badge');

  if (!enabled) {
    lastSyncedMapPage = '';
    existing?.remove();
    return;
  }
  syncVisitedMapName(mapId);

  loadFont();
  if (!document.getElementById('pt-map-badge-css') && document.head) {
    document.head.append(Object.assign(document.createElement('style'), {
      id: 'pt-map-badge-css',
      textContent: MAP_BADGE_CSS,
    }));
  }

  const host = findMapBannerHost();
  let badge = existing;
  if (!badge) {
    badge = document.createElement('div');
    badge.id = 'pt-map-badge';
    badge.title = 'pinsight will show your past duel guesses on repeat locations in this map';
    badge.innerHTML = `<i class="pt-dot" aria-hidden="true"></i><span>pinsight enabled</span><button type="button" data-open>dashboard</button>`;
    badge.querySelector('[data-open]').addEventListener('click', event => {
      event.stopPropagation();
      openDashboard();
    });
  }
  badge.classList.toggle('cb', colorblind());
  badge.classList.toggle('pt-fixed', !host);

  if (host) {
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    if (badge.parentElement !== host) host.append(badge);
  } else if (badge.parentElement !== document.body && document.body) {
    document.body.append(badge);
  }
}

// --- 19. startup & spa navigation watcher ---
const toggleDashboard = () => (dashboardOpen() ? closeDashboard() : openDashboard());

GM_registerMenuCommand('open / close pinsight', toggleDashboard);
GM_registerMenuCommand('update pinsight', () => {
  const script = typeof GM_info === 'object' ? GM_info.script : {};
  GM_openInTab(script.downloadURL || script.updateURL || 'https://greasyfork.org/en/scripts?q=pinsight', { active: true });
});

addEventListener('keydown', event => {
  if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
  if (event.target.closest?.('input,textarea,select') || event.target.isContentEditable) return;
  if (event.key === 'Escape' && !dashboardOpen() && document.getElementById('pt-seen')) {
    event.preventDefault();
    hidePracticeOverlay();
    return;
  }
  if (event.key !== hotkey()) return;
  event.preventDefault();
  toggleDashboard();
});

let refreshTimer;
function watchSavedTables() {
  for (const table of TABLES) {
    GM_addValueChangeListener(`${account.id}:${table}`, () => {
      dashboardStale = true;
      if (importing) return;
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refreshDashboard, 300);
    });
  }
}

loadAccount(problem => {
  if (!account) {
    return problem && !problem.startsWith('sign in') && toast(`can't log duels right now: ${problem}`);
  }
  watchSavedTables();
  prebuildDashboard();

  if (!GM_getValue('opened', false) && !inGame() && Date.now() - GM_getValue('hinted', 0) > 864e5) {
    GM_setValue('hinted', Date.now());
    setTimeout(() => {
      showNote(
        `<span>press <span class="k">${escapeHtml(hotkey())}</span> to open pinsight</span>`,
        'your ranked duels and stats. you can change the key in options.',
        { ms: 10000 },
      );
    }, 2500);
  }
  if (Date.now() - getSaved('synced', 0) > 600e3) syncSoon(3000);
  catchUp();

  // backfill guess countries for rounds saved before country tagging existed
  if (!getSaved('tagged', 0)) {
    setTimeout(() => {
      const rounds = getSaved('R', []);
      if (tagGuessCountries(rounds)) setSaved('R', rounds);
      if (countryShapes) setSaved('tagged', 1);
    }, 4000);
  }
});

let lastHref = '';
let ticks = 0;
setInterval(() => {
  practiceTick();
  updateMapBadge();
  if (++ticks % 30 === 0 && dashboardOpen()) renderSyncChip();
  if (location.href === lastHref) return;
  lastHref = location.href;
  checkPendingDuels();
  prebuildDashboard();
  catchUp();
}, 1000);

// --- 20. dashboard app (serialized & run in the page context) ---
function dashboardApp(COLUMNS, showLoadError, STAR, ICON, CDN, WORLD) {
  const data = JSON.parse(document.getElementById('pt-data').textContent);
  const root = document.getElementById('pt');
  const scroller = root.querySelector('.pt-scroller');
  const el = id => document.getElementById('pt-' + id);
  const send = message => window.postMessage(message, location.origin);

  // data normalization & indexing
  const toObject = (names, row) => {
    const obj = {};
    for (let i = 0; i < names.length; i++) obj[names[i]] = row[i];
    return obj;
  };

  function normalizeData(raw) {
    const allRatings = raw.E.map(row => toObject(COLUMNS.rating, row));
    const allDuels = raw.U.map(row => {
      const duel = toObject(COLUMNS.duel, row);
      duel.rounds = duel.rounds.map(r => toObject(COLUMNS.duelRound, r));
      return duel;
    });

    // ranked solo duels only (identified by having a rating row)
    const rankedIds = new Set(allRatings.map(rating => rating.gameId));
    const rounds = raw.R
      .map(row => toObject(COLUMNS.round, row))
      .filter(round => round.kind === 'duel' && rankedIds.has(round.gameId));
    const loggedIds = new Set(rounds.map(round => round.gameId));
    const ratings = allRatings.filter(rating => loggedIds.has(rating.gameId));
    const duels = allDuels.filter(duel => loggedIds.has(duel.gameId));

    // ranked mode from the rating row overrides movement-option guesses from older saves
    const modeOf = Object.fromEntries(ratings.map(rating => [rating.gameId, rating.mode]));
    for (const round of rounds) {
      round.mode = modeOf[round.gameId] || round.mode;
      round.guessCountry = round.guessCountry === undefined ? undefined : round.guessCountry || null;
    }
    for (const duel of duels) {
      duel.mode = modeOf[duel.gameId] || duel.mode;
    }

    // compute round.vs (your score minus theirs) and 1-based round.number
    const resultsOf = Object.fromEntries(allDuels.map(duel => [duel.gameId, duel.rounds]));
    const nextIndex = {};
    for (const round of rounds) {
      const results = resultsOf[round.gameId];
      if (!results) continue;
      let j = nextIndex[round.gameId] ?? 0;
      while (j < results.length && results[j].myScore !== round.score) j++;
      if (j < results.length) {
        round.vs = round.score - results[j].theirScore;
        round.number = j + 1;
        nextIndex[round.gameId] = j + 1;
      }
    }

    const byTime = (a, b) => a.time - b.time;
    duels.sort(byTime);
    rounds.sort(byTime);
    ratings.sort(byTime);

    const ratingOf = Object.fromEntries(ratings.map(rating => [rating.gameId, rating]));
    const duelOf = Object.fromEntries(duels.map(duel => [duel.gameId, duel]));
    const roundsOf = {};
    for (const round of rounds) (roundsOf[round.gameId] ??= []).push(round);

    return { rounds, ratings, duels, ratingOf, duelOf, roundsOf };
  }

  const { rounds, ratings, duels, ratingOf, duelOf, roundsOf } = normalizeData(data);

  // formatting & math helpers
  const integer = new Intl.NumberFormat();
  const formatInt = x => integer.format(Math.round(x));
  const mean = values => values.reduce((sum, x) => sum + x, 0) / (values.length || 1);
  const median = values => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? sorted[sorted.length >> 1] : 0;
  };
  const maxOf = (values, start = -Infinity) => {
    let max = start;
    for (const x of values) max = Math.max(max, x);
    return max;
  };
  const escapeHtml = value => String(value ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
  const isCountryCode = code => typeof code === 'string' && /^[a-z]{2}$/i.test(code);
  const dateFormat = options => new Intl.DateTimeFormat(undefined, options).format;
  const utcFormat = options => dateFormat({ ...options, timeZone: 'UTC' });
  const SHORT_DATE = dateFormat({ month: 'short', day: 'numeric' });
  const WEEKDAY_DATE = utcFormat({ weekday: 'short', month: 'short', day: 'numeric' });
  const MONTH = utcFormat({ month: 'short' });
  const CLOCK = dateFormat({ hour: 'numeric', minute: '2-digit' });
  const shortDate = seconds => SHORT_DATE(seconds * 1e3);
  const when = seconds => `${shortDate(seconds)} · ${CLOCK(seconds * 1e3)}`;
  const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
  const countryNames = {};
  const countryName = code => (countryNames[code] ??= (() => {
    try { return isCountryCode(code) ? escapeHtml(regionNames.of(code.toUpperCase())) : 'unknown'; }
    catch { return escapeHtml(code); }
  })());
  const count = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
  const playSeconds = duel => (duel.seconds > 0 ? duel.seconds
    : (roundsOf[duel.gameId] || []).reduce((sum, round) => sum + (round.seconds > 0 ? round.seconds : 0), 0));
  const formatDuration = s => {
    const m = Math.round(s / 60);
    return m < 60 ? `${m} m` : m < 6000 ? `${Math.floor(m / 60)} h ${m % 60} m` : `${Math.round(m / 60)} h`;
  };
  const kmBetween = (lat1, lng1, lat2, lng2) => {
    const rad = Math.PI / 180;
    const a = Math.sin((lat2 - lat1) * rad / 2) ** 2
      + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(a));
  };

  // shared markup helpers
  const tone = d => (d > 0 ? 'pt-pos' : d < 0 ? 'pt-neg' : 'pt-dim');
  const signed = d => (d == null ? '–' : (d > 0 ? '+' : '') + d);
  const arrow = d => `<span class="pt-arrow ${tone(d)}">${ICON[d >= 0 ? 'arrow-up' : 'arrow-down']}${formatInt(Math.abs(d))}</span>`;
  const emptyBox = text => `<div class="pt-emptybox">${text}</div>`;
  const kpi = (label, value, sub = '') =>
    `<div class="pt-kpi"><div class="pt-label">${label}</div><div class="pt-lg tabular">${value}</div><div class="pt-meta tabular">${sub}</div></div>`;
  const stat = (label, value, cls = '') =>
    `<div><div class="pt-label">${label}</div><div class="pt-md tabular ${cls}">${value}</div></div>`;
  const flag = code => (isCountryCode(code)
    ? `<img class="pt-flag" src="https://flagcdn.com/w40/${code.toLowerCase()}.png" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`
    : '<span class="pt-flag"></span>');
  const token = name => getComputedStyle(root).getPropertyValue('--' + name).trim();
  const ratingsOf = duel => {
    const rating = ratingOf[duel.gameId];
    return { mine: duel.myRating ?? rating?.ratingBefore, theirs: duel.theirRating ?? rating?.theirRating };
  };
  const ratingsVs = duel => {
    const { mine, theirs } = ratingsOf(duel);
    return `${mine ? formatInt(mine) : '–'}<span class="pt-dim">vs</span>${flag(duel.theirCountry)}${theirs ? formatInt(theirs) : '–'}`;
  };
  const ratingChange = rating => (rating && rating.ratingAfter != null && rating.ratingBefore != null
    ? rating.ratingAfter - rating.ratingBefore
    : null);

  const loads = (window.__pinsightScripts ||= {});
  const loadScript = src => (loads[src] ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => {
      delete loads[src];
      script.remove();
      reject();
    };
    document.head.append(script);
  }));

  // state & preferences
  const appId = Math.random();
  let closed = false;
  let mapNote = '';
  let map;
  let charts = {};
  let worst = [];

  const prefs = data.prefs && typeof data.prefs === 'object' ? data.prefs : {};
  const oneOf = (value, options, fallback) => (options.includes(value) ? value : fallback);
  const UNITS = ['day', 'week', 'month', '90', 'all'];
  const TABS = ['overview', 'countries', 'calendar', 'practice', 'wrapped'];
  const OLD_RANGE = { today: 'day', week: 'week', month: 'month', season: 'month', 90: '90', all: 'all' };

  let sortBy = oneOf(prefs.sortBy, ['name', 'n', 's', 'good', 'hit', 'region', 'lost', 'won'], 'lost');
  let sortDir = prefs.sortDir === -1 ? -1 : 1;
  let countryMetric = oneOf(prefs.countryMetric, ['hit', 'region', 's', 'good', 'won', 'vs'], 'hit');
  let progressViewPicked = oneOf(prefs.progressView, ['rating', 'overall', 'score', 'winrate'], 'rating');
  let progressScale = oneOf(prefs.progressScale, ['order', 'time'], 'order');
  let result = oneOf(prefs.result ?? prefs.duelResult, ['all', 'win', 'loss'], 'all');
  let opponent = oneOf(prefs.opponent ?? prefs.duelOpponent, ['any', 'higher', 'lower'], 'any');
  let practiceSource = oneOf(prefs.practiceSource, ['worst', 'bookmarked', 'below'], 'worst');
  let practiceBelow = Number.isInteger(prefs.below) && prefs.below > 0 ? prefs.below : 2000;
  let practiceCount = Number.isInteger(prefs.n) && prefs.n > 0 ? prefs.n : 50;
  let dateFmt = oneOf(prefs.dateFormat, ['auto', 'mdy', 'dmy', 'ymd'], 'auto');
  let calendarColors = oneOf(prefs.calendarColors, ['games', 'results'], 'games');
  let wrappedYear = Number.isInteger(prefs.wrappedYear) ? prefs.wrappedYear : null;
  let wrappedMap = oneOf(prefs.wrappedMap, ['country', 'world'], 'country');

  const kept = window.__pinsightState || {};
  let period = { unit: oneOf(kept.period?.unit ?? prefs.period ?? OLD_RANGE[prefs.range], UNITS, 'month'), back: 0 };
  if (Number.isInteger(kept.period?.back) && kept.period.back >= 0) period.back = kept.period.back;
  let tab = oneOf(kept.tab ?? prefs.tab, TABS, 'overview');
  let selectedGame = duelOf[kept.selectedGame] ? kept.selectedGame : '';
  let selectedCountry = typeof kept.selectedCountry === 'string' ? kept.selectedCountry : '';
  let selectedRound = null;

  const savePrefs = () => send({
    pt: 'prefs',
    prefs: {
      period: period.unit, tab, result, opponent, sortBy, sortDir, countryMetric,
      progressView: progressViewPicked, progressScale, practiceSource, calendarColors, dateFormat: dateFmt,
      n: practiceCount, below: practiceBelow, wrappedYear, wrappedMap,
    },
  });

  // utc period math
  const DAY = 86400;
  const utcToday = () => Math.floor(Date.now() / 864e5);
  const weekday = day => (new Date(day * 864e5).getUTCDay() + 6) % 7; // Monday = 0
  const monthStart = back => {
    const now = new Date();
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1) / 1e3;
  };
  const periodBounds = ({ unit, back }) => {
    const today = utcToday();
    const open = end => (back ? end : Infinity);
    if (unit === 'day') return [(today - back) * DAY, open((today - back + 1) * DAY)];
    if (unit === 'week') {
      const monday = today - weekday(today) - 7 * back;
      return [monday * DAY, open((monday + 7) * DAY)];
    }
    if (unit === 'month') return [monthStart(back), open(monthStart(back - 1))];
    return [unit === '90' ? Date.now() / 1e3 - 90 * DAY : 0, Infinity];
  };
  const steppable = () => ['day', 'week', 'month'].includes(period.unit);
  const DATE_WORDS = utcFormat({ weekday: 'short', month: 'short', day: 'numeric' });
  const MONTH_YEAR = utcFormat({ month: 'short', year: 'numeric' });
  const UTC_SHORT = utcFormat({ month: 'short', day: 'numeric' });
  const periodName = ({ unit, back } = period) => {
    const [start] = periodBounds({ unit, back });
    if (unit === 'day') return back === 0 ? 'today' : back === 1 ? 'yesterday' : DATE_WORDS(start * 1e3).toLowerCase();
    if (unit === 'week') return back === 0 ? 'this week' : back === 1 ? 'last week' : `${UTC_SHORT(start * 1e3)} – ${UTC_SHORT((start + 6 * DAY) * 1e3)}`.toLowerCase();
    if (unit === 'month') return back === 0 ? 'this month' : MONTH_YEAR(start * 1e3).toLowerCase();
    return unit === '90' ? 'last 90 days' : 'all time';
  };
  const periodPhrase = () => ({
    day: period.back > 1 ? ` on ${periodName()}` : ` ${periodName()}`,
    week: period.back > 1 ? ` in ${periodName()}` : ` ${periodName()}`,
    month: period.back ? ` in ${periodName()}` : ' this month',
    90: ' in the last 90 days',
    all: '',
  })[period.unit];

  const bookmarks = new Set(data.bookmarks || []);
  const savedMaps = { ...(data.maps && typeof data.maps === 'object' ? data.maps : {}) };
  const roundKey = round => `${round.gameId}:${round.time}`;
  const roundOf = Object.fromEntries(rounds.map(round => [roundKey(round), round]));
  const MODES = ['moving', 'nm', 'nmpz'];
  const latestId = ratings.at(-1)?.gameId;
  let mode = (kept.last === latestId ? oneOf(kept.mode, [...MODES, 'all'], null) : null) || ratings.at(-1)?.mode || 'moving';
  const inMode = row => mode === 'all' || row.mode === mode;
  const modeWord = () => (mode === 'all' ? '' : mode + ' ');
  const filtered = () => result !== 'all' || opponent !== 'any';
  const FILTER_WORDS = { win: 'wins', loss: 'losses', higher: 'vs higher rated', lower: 'vs lower rated' };
  const filterPhrase = () => [FILTER_WORDS[result], FILTER_WORDS[opponent]].filter(Boolean).join(' ');
  const firstTime = Math.min(ratings[0]?.time ?? Infinity, rounds[0]?.time ?? Infinity);
  let view = null;

  // charts
  const spacedLabels = (labels, max = 6) => {
    const shown = labels.map(() => '');
    const step = Math.max(1, Math.ceil(labels.length / max));
    for (let i = 0, last = -Infinity; i < labels.length; i++) {
      if (i - last >= step && (last < 0 || labels[i] !== labels[last])) {
        shown[i] = labels[i];
        last = i;
      }
    }
    return shown;
  };
  const formatTimeTick = (seconds, span) => {
    if (span <= 2 * DAY) return CLOCK(seconds * 1e3);
    if (span <= 10 * DAY) return WEEKDAY_DATE(seconds * 1e3).toLowerCase();
    return shortDate(seconds);
  };
  const timeScaleX = times => {
    const first = times[0] ?? 0;
    const last = times.at(-1) ?? first;
    const nowSec = Date.now() / 1e3;
    const min = steppable() ? Math.min(view.since, first) : first;
    const maxRaw = steppable()
      ? (view.until === Infinity ? Math.max(last, nowSec) : Math.max(view.until, last))
      : last;
    const max = maxRaw > min ? maxRaw : min + 60;
    const span = max - min;
    return {
      ...CHART_OPTIONS.scales.x,
      type: 'linear',
      min,
      max,
      ticks: {
        maxTicksLimit: 6,
        maxRotation: 0,
        callback: value => formatTimeTick(value, span),
      },
      title: { display: true, text: 'date / time', color: token('subtle'), font: { size: 11 } },
    };
  };
  const chart = (id, key, config) => {
    if (charts[id]?.key === key) return;
    const x = config.options.scales.x;
    if (x.type !== 'linear') {
      const shown = spacedLabels(config.data.labels);
      config.options.scales.x = { ...x, ticks: { ...x.ticks, autoSkip: false, maxRotation: 0, callback: (_, i) => shown[i] } };
    }
    charts[id]?.destroy();
    charts[id] = Object.assign(new Chart(el(id), config), { key });
  };
  const forgetCharts = () => { for (const c of Object.values(charts)) c.key = null; };
  const thin = (values, n = 300) => (
    values.length <= n ? values : values.filter((_, i) => i % Math.ceil(values.length / n) === 0 || i === values.length - 1)
  );
  const CHART_OPTIONS = {
    maintainAspectRatio: false,
    animation: false,
    layout: { padding: { left: 4, right: 4 } },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: token('raised'),
        borderColor: token('line-strong'),
        borderWidth: 1,
        padding: 10,
        cornerRadius: 8,
        boxPadding: 4,
        titleFont: { weight: 500 },
      },
    },
    scales: {
      x: { ticks: { maxTicksLimit: 6 }, grid: { display: false }, border: { display: false } },
      y: { grid: { display: false }, border: { display: false }, ticks: { maxTicksLimit: 4 } },
    },
  };
  const axes = (x, y, yExtra = {}) => {
    const title = text => ({ display: true, text, color: token('subtle'), font: { size: 11 } });
    return { x: { ...CHART_OPTIONS.scales.x, title: title(x) }, y: { ...CHART_OPTIONS.scales.y, ...yExtra, title: title(y) } };
  };
  const line = (label, values, color, fill) => ({
    label,
    data: values,
    borderColor: color,
    backgroundColor: fill || color,
    fill: !!fill,
    pointRadius: 0,
    pointHoverRadius: 4,
    borderWidth: 2,
    tension: progressScale === 'time' ? 0 : 0.35,
    spanGaps: true,
  });
  const rollingMean = (values, windowSize) => {
    let total = 0;
    return values.map((x, i) => (total += x - (i >= windowSize ? values[i - windowSize] : 0)) / Math.min(i + 1, windowSize));
  };

  const closeApp = () => {
    if (rendered) {
      window.__pinsightState = {
        mode, last: latestId, period, tab,
        scroll: scroller.scrollTop, detailScroll: el('detail').scrollTop,
        selectedGame, selectedCountry, round: selectedRound && roundKey(selectedRound),
        tablePage, duelPage, practicePage,
      };
    }
    for (const c of Object.values(charts)) c.destroy();
    charts = {};
    ['pts', 'lines', 'guesses', 'ring'].forEach(source => put(source, []));
    if (window.__pinsightMap?.app === appId) window.__pinsightMap.pick = null;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
  };
  root.addEventListener('pt-close', closeApp);

  // map helpers & color ramp
  const collection = features => ({ type: 'FeatureCollection', features });
  const put = (source, features) => map?.getSource(source)?.setData(collection(features));
  const point = (lngLat, properties = {}, id) => ({ type: 'Feature', id, properties, geometry: { type: 'Point', coordinates: lngLat } });
  const near = (lng, guessLng) => (guessLng - lng > 180 ? guessLng - 360 : lng - guessLng > 180 ? guessLng + 360 : guessLng);
  const guessPoint = round => [near(round.lng, round.guessLng), round.guessLat];
  const HOVER = ['boolean', ['feature-state', 'hover'], false];

  const offlineWorld = (() => {
    try { return JSON.parse(document.getElementById('pt-world-data')?.textContent || 'null'); } catch { return null; }
  })();

  const mapStyle = () => ({
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
      ...(offlineWorld ? { offline: { type: 'geojson', data: offlineWorld } } : {}),
      ...Object.fromEntries(['pts', 'lines', 'guesses', 'ring'].map(source => [source, { type: 'geojson', data: collection([]) }])),
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': token('map-land') } },
      ...(offlineWorld ? [
        { id: 'offline-land', type: 'fill', source: 'offline', layout: { visibility: 'none' }, paint: { 'fill-color': token('map-land') } },
        { id: 'offline-borders', type: 'line', source: 'offline', layout: { visibility: 'none' }, paint: { 'line-color': token('map-border'), 'line-width': ['interpolate', ['linear'], ['zoom'], 1, 0.5, 6, 1.1] } },
      ] : []),
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': token('map-water') } },
      {
        id: 'borders',
        type: 'line',
        source: 'omt',
        'source-layer': 'boundary',
        filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]],
        paint: { 'line-color': token('map-border'), 'line-width': ['interpolate', ['linear'], ['zoom'], 1, 0.5, 6, 1.2] },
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
        paint: { 'text-color': token('subtle'), 'text-halo-color': token('map-land'), 'text-halo-width': 1 },
      },
      { id: 'glow', type: 'circle', source: 'pts', paint: { 'circle-radius': 6, 'circle-color': ['get', 'c'], 'circle-opacity': 0.16 } },
      { id: 'lines', type: 'line', source: 'lines', layout: { 'line-cap': 'round' }, paint: { 'line-color': ['get', 'c'], 'line-opacity': ['get', 'o'], 'line-width': ['get', 'w'] } },
      { id: 'guesses', type: 'circle', source: 'guesses', paint: { 'circle-radius': ['get', 'r'], 'circle-color': ['get', 'c'], 'circle-stroke-color': token('surface'), 'circle-stroke-width': 1.5 } },
      { id: 'ring', type: 'circle', source: 'ring', paint: { 'circle-radius': ['get', 'r'], 'circle-color': ['get', 'c'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } },
      {
        id: 'dots',
        type: 'circle',
        source: 'pts',
        layout: { 'circle-sort-key': ['+', ['get', 'g'], ['case', ['has', 'n'], 2, 0]] },
        paint: {
          'circle-radius': ['case', ['has', 'n'], ['case', HOVER, 9, 8], ['==', ['get', 'g'], 1], 5, HOVER, 5.5, 3.5],
          'circle-color': ['get', 'c'],
          'circle-opacity': ['case', ['==', ['get', 'g'], 1], 0, 1],
          'circle-stroke-width': 0,
        },
      },
      {
        id: 'stars',
        type: 'symbol',
        source: 'pts',
        filter: ['==', ['get', 'g'], 1],
        layout: {
          'icon-image': 'pt-star',
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'icon-size': ['case', ['has', 'n'], 1, 0.5],
        },
      },
      {
        id: 'nums',
        type: 'symbol',
        source: 'pts',
        filter: ['has', 'n'],
        layout: {
          'icon-image': ['concat', 'pt-n', ['to-string', ['get', 'n']]],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
        },
      },
    ],
  });

  const fit = (lngLats, maxZoom, margin = 0) => {
    if (!map || !lngLats.length) return;
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    for (const [lng, lat] of lngLats) {
      west = Math.min(west, lng);
      south = Math.min(south, lat);
      east = Math.max(east, lng);
      north = Math.max(north, lat);
    }
    const { clientWidth: width, clientHeight: height } = map.getContainer();
    const x = Math.max(60, width * margin);
    const y = Math.max(60, height * margin);
    map.fitBounds([[west, south], [east, north]], {
      padding: { top: y, bottom: y, left: x, right: x },
      maxZoom,
      duration: 500,
      linear: true,
    });
  };

  let palette = {};
  let ramp = [];
  const readPalette = () => {
    palette = Object.fromEntries(['blue', 'lav', 'pink', 'peach', 'mint', 'yellow', 'gold'].map(name => [name, token('p-' + name)]));
    palette.fg = token('fg');
    palette.modes = Object.fromEntries([...MODES, 'all'].map(m => [m, token('mode-' + m)]));
    ramp = [palette.pink, palette.peach, palette.yellow, palette.mint].map(hex => hex.match(/\w\w/g).map(x => parseInt(x, 16)));
  };

  const NEAR_KM = 150;
  const FAR_KM = 2500;
  const colorCache = new Map();
  const rampAt = goodness => {
    const t = Math.min(1, Math.max(0, goodness)) * 3;
    const i = Math.min(2, t | 0);
    const f = t - i;
    return ramp[i].map((c, j) => Math.round(c + (ramp[i + 1][j] - c) * f));
  };
  const goodnessOf = round => Math.min(1, Math.max(0, Math.log(FAR_KM / Math.max(round.km, 1)) / Math.log(FAR_KM / NEAR_KM)));
  const roundRgb = round => {
    if (round.score >= 5000) return palette.gold;
    let rgb = colorCache.get(round.km);
    if (!rgb) colorCache.set(round.km, (rgb = `rgb(${rampAt(goodnessOf(round))})`));
    return rgb;
  };
  const dotColor = round => (selectedGame === round.gameId && round.score < 5000 ? palette.fg : roundRgb(round));

  let mapRounds = [];
  let mapPoints = [];

  // core render loop
  let rendered = false;
  const opponentGap = duel => {
    const { mine, theirs } = ratingsOf(duel);
    return mine != null && theirs != null ? theirs - mine : null;
  };
  const gapOf = gameId => {
    const duel = duelOf[gameId];
    const rating = ratingOf[gameId];
    if (duel) return opponentGap(duel);
    return rating?.theirRating != null && rating.ratingBefore != null ? rating.theirRating - rating.ratingBefore : null;
  };
  const DUEL_FILTERS = {
    all: () => true,
    win: rating => rating.win,
    loss: rating => !rating.win,
    any: () => true,
    higher: rating => gapOf(rating.gameId) > 0,
    lower: rating => gapOf(rating.gameId) < 0,
  };

  function renderAll() {
    if (!window.Chart || closed) return;
    readPalette();
    colorCache.clear();
    const [since, until] = periodBounds(period);
    const track = ratings.filter(rating => inMode(rating) && rating.time >= since && rating.time < until);
    const matching = track.filter(rating => DUEL_FILTERS[result](rating) && DUEL_FILTERS[opponent](rating));
    const ids = new Set(matching.map(rating => rating.gameId));

    view = {
      since,
      until,
      track,
      ratings: matching,
      ids,
      rounds: rounds.filter(round => ids.has(round.gameId)),
      duels: duels.filter(duel => ids.has(duel.gameId)),
    };
    view.scores = view.rounds.map(round => round.score);
    view.countries = countryStats(view.rounds);
    view.key = `${since}|${until}|${mode}|${result}|${opponent}`;

    if (!mapNote) el('stat').textContent = `${count(view.ratings.length, 'duel')} · ${count(view.rounds.length, 'round')}`;
    dropStaleSelection();
    renderScopeBar();
    renderRatingCard();
    renderKpis();
    renderPlaytime();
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
    if (!rendered) {
      rendered = true;
      restoreKept();
    }
  }

  function restoreKept() {
    const round = kept.round && roundOf[kept.round];
    if (round && view.ids.has(round.gameId)) {
      showRound(round);
      markSelection();
    } else if (selectedGame || selectedCountry) {
      showContext(false);
    }
    el('detail').scrollTop = kept.detailScroll || 0;
    scroller.scrollTop = kept.scroll || 0;
  }

  function dropStaleSelection() {
    const gone = selectedGame && !view.ids.has(selectedGame)
      ? 'that duel'
      : selectedCountry && !view.rounds.some(round => (round.country || '') === selectedCountry)
        ? countryName(selectedCountry)
        : selectedRound && !view.ids.has(selectedRound.gameId)
          ? 'that round'
          : '';
    if (!gone) return;
    selectedGame = '';
    selectedCountry = '';
    selectedRound = null;
    showIdle(`${gone} isn't in ${scopeWords()}, so it was unpicked.`);
  }

  const scopeWords = () => `${modeWord()}duels${periodPhrase()}${filtered() ? `, ${filterPhrase()}` : ''}`;
  const emptyText = () => (!ratings.length ? 'no duels yet. hit import duels (top right) to grab your recent ones.' : `no ${scopeWords()}.`);
  const scopeEmpty = () => emptyBox(
    emptyText() + (filtered() && ratings.length ? ' <button type="button" class="pt-plink" data-act="clear">clear filters</button>' : ''),
  );

  // rating card & scope bar
  const ratingAfter = rating => (mode === 'all' ? rating.ratingAfter : rating.modeRatingAfter ?? rating.ratingAfter);
  const ratingBefore = rating => (mode === 'all' ? rating.ratingBefore : rating.modeRatingBefore ?? rating.ratingBefore);
  const hasRating = rating => ratingAfter(rating) != null && ratingBefore(rating) != null;

  function renderRatingCard() {
    const shown = view.track.filter(hasRating);
    const last = shown.at(-1);
    const overAll = period.unit === 'all';
    const change = !last ? 0 : overAll ? ratingAfter(last) - ratingBefore(last) : ratingAfter(last) - ratingBefore(shown[0]);
    const wins = view.track.filter(rating => rating.win).length;
    const overall = view.track.length && ratings.findLast(rating => rating.time < view.until && rating.ratingAfter != null);

    el('elo-title').textContent = mode === 'all' ? 'overall rating' : `${mode} rating`;
    el('elo-now').textContent = last ? formatInt(ratingAfter(last)) : '–';
    el('elo-d').innerHTML = last
      ? `${arrow(change)} ${overAll ? 'last duel' : periodName()}`
      : view.track.length
        ? 'no rating yet. geoguessr only shows it from gold up.'
        : emptyText();
    el('elo-foot').innerHTML = stat('peak', shown.length ? formatInt(maxOf(shown.map(ratingAfter))) : '–')
      + stat('record', view.track.length ? `${wins}–${view.track.length - wins}` : '–')
      + (mode === 'all'
        ? stat('duels', formatInt(view.track.length))
        : stat('overall rating', overall ? formatInt(overall.ratingAfter) : '–'));
    el('elo-tag').hidden = !filtered();
  }

  const ratingAt = (m, until) => {
    const value = rating => (m === 'all' ? rating.ratingAfter : rating.modeRatingAfter);
    for (let i = ratings.length - 1; i >= 0; i--) {
      if (ratings[i].time < until && (m === 'all' || ratings[i].mode === m) && value(ratings[i]) != null) {
        return value(ratings[i]);
      }
    }
    return null;
  };

  function setPressedGroup(selector, activeValue, dataKey) {
    root.querySelectorAll(selector).forEach(button => {
      const on = button.dataset[dataKey] === activeValue;
      button.classList.toggle('pt-on', on);
      button.setAttribute('aria-pressed', on);
    });
  }

  function renderScopeBar() {
    el('modes').innerHTML = [...MODES, 'all'].map(m => {
      const list = ratings.filter(rating => (m === 'all' || rating.mode === m) && rating.time >= view.since && rating.time < view.until);
      const wins = list.filter(rating => rating.win).length;
      const now = ratingAt(m, view.until);
      const title = `${m === 'all' ? 'every mode, with your overall rating' : m}${list.length ? ` · ${periodName()}: ${count(list.length, 'duel')}, ${wins}–${list.length - wins}` : ''}`;
      return `<button type="button" class="pt-pill${mode === m ? ' pt-on' : ''}" role="radio" aria-checked="${mode === m}" data-pickmode="${m}" style="--k:${palette.modes[m]}" title="${title}">
        <span>${m}</span><b class="tabular">${now != null ? formatInt(now) : '–'}</b></button>`;
    }).join('');
    setPressedGroup('[data-unit]', period.unit, 'unit');
    el('step').classList.toggle('pt-inert', !steppable());
    el('period-name').textContent = periodName();
    el('older').disabled = !steppable() || periodBounds(period)[0] <= firstTime;
    el('newer').disabled = !steppable() || !period.back;
    setPressedGroup('[data-result]', result, 'result');
    setPressedGroup('[data-opp]', opponent, 'opp');
    el('clear').style.visibility = filtered() ? '' : 'hidden';
  }

  // kpis
  const firstKnown = duelRounds => duelRounds.filter(r => r.first === 0 || r.first === 1);
  const firstShare = duelRounds => {
    const known = firstKnown(duelRounds);
    return known.length ? Math.round(100 * known.filter(r => r.first).length / known.length) + '%' : '–';
  };

  function renderKpis() {
    const { rounds: shown, scores, duels: shownDuels } = view;
    const average = mean(scores);
    const percent = (n, of) => (of ? Math.round(100 * n / of) + '%' : '–');
    const wins = shownDuels.filter(duel => duel.win).length;
    const duelRounds = shownDuels.flatMap(duel => duel.rounds);
    const tagged = shown.filter(round => round.guessCountry != null && round.country);
    const recentChange = mean(scores.slice(-50)) - average;
    const known = firstKnown(duelRounds);
    const fives = scores.filter(x => x >= 5000).length;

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

  // playtime
  const SESSION_GAP = 1800;
  function renderPlaytime() {
    const list = [...view.duels].sort((a, b) => a.time - b.time);
    if (!list.length) { el('time').innerHTML = `<header class="pt-ch"><h3>time played</h3></header>${scopeEmpty()}`; return; }
    const lens = list.map(playSeconds);
    const total = lens.reduce((a, b) => a + b, 0);
    const timed = lens.filter(x => x > 0);
    const guesses = view.rounds.filter(round => round.seconds > 0).map(round => Math.max(0, round.seconds - 4));
    const sessions = [];
    let prevEnd = -Infinity;
    list.forEach((duel, i) => {
      const end = duel.time + lens[i];
      if (duel.time - prevEnd > SESSION_GAP) sessions.push({ start: duel.time, end, duels: 0 });
      const session = sessions.at(-1);
      session.end = Math.max(session.end, end);
      session.duels++;
      prevEnd = Math.max(prevEnd, end);
    });
    const longest = sessions.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
    el('time').innerHTML = `<header class="pt-ch"><h3>time played</h3><span class="pt-meta">ranked duels pinsight has saved</span></header>
      <div class="pt-timegrid">${[
        kpi('total', formatDuration(total), count(list.length, 'duel')),
        kpi('avg duel', timed.length ? formatDuration(mean(timed)) : '–', timed.length ? 'start to finish' : ''),
        kpi('avg guess', guesses.length ? `${formatInt(mean(guesses))} s` : '–', guesses.length ? 'per round' : ''),
        kpi('sessions', formatInt(sessions.length), 'breaks over 30 m'),
        kpi('longest session', formatDuration(longest.end - longest.start), count(longest.duels, 'duel')),
      ].join('')}</div>`;
  }

  // calendar & months
  const daysCache = {};
  const daysOf = m => (daysCache[m] ??= (() => {
    const days = {};
    const at = time => (days[Math.floor(time / DAY)] ??= { scores: [], duels: [] });
    for (const round of rounds) if (m === 'all' || round.mode === m) at(round.time).scores.push(round.score);
    for (const duel of duels) if (m === 'all' || duel.mode === m) at(duel.time).duels.push(duel);
    return days;
  })());

  const WEEKS_SHOWN = 53;
  let activityKey = null;

  function renderActivity() {
    const today = utcToday();
    const key = `${today} ${mode} ${calendarColors} ${palette.mint}`;
    if (key !== activityKey) drawActivity(today, key);
    markPeriodDays();
  }

  function drawActivity(today, key) {
    activityKey = key;
    const days = daysOf(mode);
    const start = today - 7 * WEEKS_SHOWN + 7 - new Date(today * 864e5).getUTCDay();
    const counts = Object.keys(days).map(Number).filter(day => day >= start).map(day => days[day].scores.length).sort((a, b) => a - b);
    const quantile = f => counts[Math.floor(f * (counts.length - 1))] || 1;
    const level = n => (!n ? 0 : n <= quantile(0.25) ? 1 : n <= quantile(0.5) ? 2 : n <= quantile(0.75) ? 3 : 4);

    let cells = '';
    let lastMonth = -1;
    const months = [];

    for (let day = start; day <= today; day++) {
      const { scores = [], duels: dayDuels = [] } = days[day] || {};
      const date = new Date(day * 864e5);
      const column = (day - start) / 7 | 0;
      const newMonth = other => date.getUTCMonth() !== new Date(other * 864e5).getUTCMonth();
      const edges = (column && newMonth(day - 7) ? ' pt-ml' : '') + (date.getUTCDay() && newMonth(day - 1) ? ' pt-mt' : '');
      const wins = dayDuels.filter(duel => duel.win).length;
      const shade = calendarColors === 'games' ? `pt-l${level(scores.length)}` : '';
      const fill = !shade && dayDuels.length ? ` style="background:rgb(${rampAt(wins / dayDuels.length)})"` : '';
      const dayTime = dayDuels.reduce((sum, duel) => sum + playSeconds(duel), 0);
      const summary = scores.length
        ? `${dayDuels.length ? `${wins}–${dayDuels.length - wins} · ` : ''}${count(scores.length, 'round')} · avg ${formatInt(mean(scores))}${dayTime ? ` · ${formatDuration(dayTime)} played` : ''}`
        : 'no games';
      const pickable = scores.length || day === today;
      cells += `<i class="${shade}${edges}${day === today ? ' pt-today' : ''}"${fill}${pickable ? ` data-day="${day}" role="button" tabindex="-1" aria-label="${WEEKDAY_DATE(date)}: ${summary}"` : ''} title="${WEEKDAY_DATE(date)} · ${summary}"></i>`;
      if (date.getUTCDay() === 0 && date.getUTCMonth() !== lastMonth) {
        if (months.length && column - months.at(-1)[0] < 3) months.pop();
        months.push([column, MONTH(date).toLowerCase()]);
        lastMonth = date.getUTCMonth();
      }
    }

    const played = Object.keys(daysOf('all')).map(Number).filter(day => daysOf('all')[day].scores.length).sort((a, b) => a - b);
    let run = 0;
    let best = 0;
    played.forEach((day, i) => {
      run = i && day === played[i - 1] + 1 ? run + 1 : 1;
      best = Math.max(best, run);
    });

    const yearTime = duels.filter(duel => duel.time >= (today - 364) * DAY).reduce((sum, duel) => sum + playSeconds(duel), 0);
    el('cal').innerHTML = cells;
    el('cal-m').innerHTML = months.map(([column, label]) => `<span style="grid-column:${column + 1}">${label}</span>`).join('');
    el('streak').textContent = played.length && played.at(-1) >= today - 1 ? run : 0;
    el('cal-key').hidden = calendarColors !== 'results';
    el('cal-tag').textContent = `${mode === 'all' ? 'all modes' : mode} · every day · utc`;
    el('cal-sum').innerHTML = played.length
      ? `best <b>${best}</b> · <b>${played.filter(day => day >= today - 364).length}</b> days played this year${yearTime ? ` · <b>${formatDuration(yearTime)}</b> played this year` : ''}`
      : 'play a ranked duel to start a streak.';
  }

  function markPeriodDays() {
    const [first, last] = steppable() ? [view.since / DAY, view.until / DAY] : [-Infinity, Infinity];
    root.querySelectorAll('#pt-cal i').forEach((cell, i, cells) => {
      const day = utcToday() - (cells.length - 1 - i);
      cell.classList.toggle('pt-out', day < first || day >= last);
    });
  }

  const setPeriod = next => {
    period = next;
    duelPage = tablePage = practicePage = 0;
    renderAll();
    savePrefs();
  };
  const pickDay = cell => cell && setPeriod({ unit: 'day', back: utcToday() - +cell.dataset.day });

  const monthName = back => MONTH_YEAR(new Date(monthStart(back) * 1e3)).toLowerCase();
  function renderMonths() {
    const now = new Date();
    const nowKey = now.getUTCFullYear() * 12 + now.getUTCMonth();
    const months = new Map();
    const bucket = time => {
      const d = new Date(time * 1e3);
      const key = d.getUTCFullYear() * 12 + d.getUTCMonth();
      if (!months.has(key)) months.set(key, { back: nowKey - key, duels: [], scores: [] });
      return months.get(key);
    };
    for (const rating of ratings) if (inMode(rating)) bucket(rating.time).duels.push(rating);
    const timeOf = list => formatDuration(list.reduce((sum, rating) => sum + (duelOf[rating.gameId] ? playSeconds(duelOf[rating.gameId]) : 0), 0));
    for (const round of rounds) if (inMode(round)) bucket(round.time).scores.push(round.score);

    el('months-tag').textContent = `${mode === 'all' ? 'all modes' : mode} · every month · utc`;
    el('months').innerHTML = [...months.values()].sort((a, b) => a.back - b.back).map(({ back, duels: list, scores }) => {
      const won = list.filter(rating => rating.win).length;
      const rated = list.filter(hasRating);
      const end = rated.length ? ratingAfter(rated.at(-1)) : null;
      const change = rated.length ? end - ratingBefore(rated[0]) : null;
      return `<tr data-month="${back}" tabindex="0" role="button" class="${period.unit === 'month' && period.back === back ? 'pt-on' : ''}" title="look at ${monthName(back)}">
        <td>${monthName(back)}${back ? '' : ' <small class="pt-dim">now</small>'}</td>
        <td class="pt-num">${formatInt(list.length)}</td>
        <td class="pt-num">${list.length ? timeOf(list) : '<span class="pt-dim">–</span>'}</td>
        <td class="pt-num">${list.length ? `${won}–${list.length - won} <span class="pt-dim">${Math.round(100 * won / list.length)}%</span>` : '–'}</td>
        <td class="pt-num">${rated.length ? `${formatInt(ratingBefore(rated[0]))} → ${formatInt(end)} <span class="${tone(change)}">${signed(change)}</span>` : '<span class="pt-dim">–</span>'}</td>
        <td class="pt-num">${rated.length ? formatInt(maxOf(rated.map(ratingAfter))) : '<span class="pt-dim">–</span>'}</td>
        <td class="pt-num">${scores.length ? formatInt(mean(scores)) : '<span class="pt-dim">–</span>'}</td></tr>`;
    }).join('') || `<tr><td colspan="7" class="pt-dim">${emptyText()}</td></tr>`;
  }

  // map rendering
  const countryRounds = () => view.rounds.filter(round => (round.country || '') === selectedCountry).sort((a, b) => a.score - b.score);
  const contextRounds = () => (selectedGame ? roundsOf[selectedGame] || [] : selectedCountry ? countryRounds() : []);

  function renderMap() {
    const context = contextRounds();
    mapRounds = context.length ? context : view.rounds;
    el('map-empty').hidden = !!mapRounds.length;
    el('map-empty').firstChild.innerHTML = emptyText();
    mapPoints = mapRounds.map((round, i) => point(
      [round.lng, round.lat],
      { c: dotColor(round), g: round.score >= 5000 ? 1 : 0, ...(selectedGame ? { n: round.number ?? i + 1 } : {}) },
      i,
    ));
    put('pts', mapPoints);
    drawSelection();
  }

  // country stats & tables
  function countryStats(shown) {
    const byCountry = {};
    for (const round of shown) (byCountry[round.country || ''] ??= []).push(round);
    return Object.entries(byCountry).map(([code, list]) => {
      let scoreSum = 0, good = 0, lost = 0, lostWrong = 0, lostRight = 0, tagged = 0, right = 0, roundsWon = 0;
      const rightKm = [];
      const vs = [];
      for (const round of list) {
        const roundLost = 5000 - round.score;
        scoreSum += round.score;
        lost += roundLost;
        if (round.score >= 4500) good++;
        if (round.guessCountry !== undefined && round.guessCountry !== code) lostWrong += roundLost;
        if (round.guessCountry === code) {
          lostRight += roundLost;
          if (round.guessCountry != null) rightKm.push(round.km);
        }
        if (round.guessCountry != null) {
          tagged++;
          if (round.guessCountry === code) right++;
        }
        if (round.vs != null) {
          vs.push(round.vs);
          if (round.vs > 0) roundsWon++;
        }
      }
      return {
        code,
        n: list.length,
        avg: scoreSum / list.length,
        good: good / list.length,
        lost,
        lostWrong,
        lostRight,
        hit: tagged ? right / tagged : null,
        region: rightKm.length >= 3 ? median(rightKm) : null,
        vs: vs.length ? mean(vs) : null,
        roundWin: vs.length ? roundsWon / vs.length : null,
      };
    });
  }

  const METRICS = {
    hit: { get: x => x.hit, format: v => Math.round(100 * v) + '%', bar: v => v, higherIsBetter: true, sub: 'how often you guess the right country' },
    region: { get: x => x.region, format: v => formatInt(v) + ' km', bar: (v, max) => 1 - v / (max * 1.1), higherIsBetter: false, sub: 'how far off you usually are when you get the country' },
    s: { get: x => x.avg, format: formatInt, bar: v => v / 5000, higherIsBetter: true, sub: 'your average score' },
    good: { get: x => x.good, format: v => Math.round(100 * v) + '%', bar: v => v, higherIsBetter: true, sub: 'how often you score 4,500+' },
    won: { get: x => x.roundWin, format: v => Math.round(100 * v) + '%', bar: v => v, higherIsBetter: true, sub: "how often you beat your opponent's score" },
    vs: { get: x => x.vs, format: v => signed(Math.round(v)), bar: v => (v + 2000) / 4000, higherIsBetter: true, sub: 'how many points you win or lose rounds by, on average' },
  };
  const countryAttrs = code => (code ? `data-country="${escapeHtml(code)}" tabindex="0" role="button" title="show ${countryName(code)} on the map"` : '');

  function renderBestWorst() {
    const metric = METRICS[countryMetric];
    const countries = view.countries;
    const minRounds = Math.min(maxOf(countries.map(x => x.n), 1), Math.max(5, Math.round(Math.sqrt(view.rounds.length) / 2)));
    const ranked = countries
      .filter(x => x.n >= minRounds && x.code && metric.get(x) != null)
      .sort((a, b) => (metric.higherIsBetter ? 1 : -1) * (metric.get(b) - metric.get(a)) || b.n - a.n);
    const max = maxOf(ranked.map(metric.get), 1);

    const row = (x, i) => {
      const fill = metric.bar(metric.get(x), max);
      const color = `rgb(${rampAt(fill)})`;
      return `<div class="pt-crow" ${countryAttrs(x.code)}><span class="pt-rank">${i + 1}</span>${flag(x.code)}
        <span class="pt-cname"><span class="pt-clip" title="${countryName(x.code)}">${countryName(x.code)}</span><small>${count(x.n, 'round')}</small></span>
        <span class="pt-meter"><span style="width:${100 * Math.min(1, fill)}%;background:${color}"></span></span><b class="tabular">${metric.format(metric.get(x))}</b></div>`;
    };

    const bestCount = Math.min(5, Math.ceil(ranked.length / 2));
    const none = view.rounds.length ? emptyBox('play a few rounds in a country and it shows up here.') : scopeEmpty();
    el('best').innerHTML = ranked.slice(0, bestCount).map(row).join('') || none;

    const bar = ranked[bestCount - 1] && metric.get(ranked[bestCount - 1]);
    const worse = x => (metric.higherIsBetter ? metric.get(x) < bar : metric.get(x) > bar);
    const worstCountries = ranked.slice(bestCount).filter(worse).reverse().slice(0, 5);
    el('worst').innerHTML = worstCountries.map(row).join('') || (ranked.length ? emptyBox('nothing stands out yet. play a few more rounds.') : none);
    el('minn').textContent = ranked.length ? `${metric.sub} · needs ${minRounds}+ rounds` : metric.sub;
    markSelection();
  }

  let tableRows = [];
  let tablePage = kept.tablePage | 0;
  let duelRows = [];
  let duelPage = kept.duelPage | 0;
  let practicePage = kept.practicePage | 0;
  let maxLost = 1;
  const TABLE_PAGE_SIZE = 12;
  const DUEL_PAGE_SIZE = 10;
  const PRACTICE_PAGE_SIZE = 10;
  const SORT_KEYS = {
    name: x => countryName(x.code),
    n: x => -x.n,
    s: x => -x.avg,
    good: x => -x.good,
    hit: x => -(x.hit ?? -1),
    region: x => x.region ?? 1e9,
    lost: x => -x.lost,
    won: x => -(x.roundWin ?? -1),
  };

  function pager(id, total, perPage, page, goTo) {
    const pages = Math.max(1, Math.ceil(total / perPage));
    const box = el(id);
    const focused = box.contains(document.activeElement) && document.activeElement.dataset.p;
    box.hidden = pages < 2;
    page = Math.max(0, Math.min(page, pages - 1));
    const nav = (to, label, iconName, off) => `<button data-p="${to}" aria-label="${label}"${off ? ' disabled' : ''}>${ICON[iconName]}</button>`;
    box.innerHTML = nav('first', 'first page', 'chevrons-left', !page)
      + nav('prev', 'previous page', 'chevron-left', !page)
      + `<span class="pt-meta tabular">${page + 1} / ${pages}</span>`
      + nav('next', 'next page', 'chevron-right', page >= pages - 1)
      + nav('last', 'last page', 'chevrons-right', page >= pages - 1);
    if (focused) (box.querySelector(`[data-p="${focused}"]:not(:disabled)`) || box.querySelector('button:not(:disabled)'))?.focus();
    box.onclick = event => {
      const button = event.target.closest('[data-p]');
      if (button && !button.disabled) goTo({ first: 0, prev: page - 1, next: page + 1, last: pages - 1 }[button.dataset.p]);
    };
    return page;
  }

  function renderCountryTable() {
    const key = SORT_KEYS[sortBy];
    tableRows = view.countries.slice().sort((a, b) => {
      const p = key(a);
      const q = key(b);
      return sortDir * (typeof p === 'string' ? p.localeCompare(q) : p - q);
    });
    maxLost = maxOf(tableRows.map(x => x.lost), 1);
    renderTablePage();
    root.querySelectorAll('th[data-s]').forEach(th => {
      const active = th.dataset.s === sortBy;
      th.classList.toggle('pt-on', active);
      th.classList.toggle('pt-asc', active && sortDir < 0);
      th.setAttribute('aria-sort', !active ? 'none' : sortDir < 0 ? 'ascending' : 'descending');
    });
  }

  function renderTablePage() {
    tablePage = pager('cc-pages', tableRows.length, TABLE_PAGE_SIZE, tablePage, page => {
      tablePage = page;
      renderTablePage();
    });
    const pageRows = tableRows.slice(tablePage * TABLE_PAGE_SIZE, (tablePage + 1) * TABLE_PAGE_SIZE);
    el('cc').innerHTML = pageRows.map(x => `<tr ${countryAttrs(x.code)}>
      <td><span class="pt-cell">${flag(x.code)}<span class="pt-clip" title="${countryName(x.code)}">${countryName(x.code)}</span></span></td>
      <td class="pt-num">${x.n}</td>
      <td class="pt-losttd" title="wrong country ${formatInt(x.lostWrong)} · wrong region ${formatInt(x.lostRight)}"><span class="pt-lost"><span class="pt-split" style="width:${100 * x.lost / maxLost}%">${x.lostWrong ? `<span class="pt-sw-wrong" style="flex:${x.lostWrong}"></span>` : ''}${x.lostRight ? `<span class="pt-sw-right" style="flex:${x.lostRight}"></span>` : ''}</span></span><span class="pt-w tabular">${formatInt(x.lost)}</span></td>
      <td class="pt-num"><span class="pt-bar" style="--v:${x.avg / 50}%"></span><span class="pt-w">${formatInt(x.avg)}</span></td>
      <td class="pt-num">${Math.round(100 * x.good)}%</td>
      <td class="pt-num">${x.roundWin == null ? '<span class="pt-dim">–</span>' : Math.round(100 * x.roundWin) + '%'}</td>
      <td class="pt-num">${x.hit == null ? '–' : Math.round(100 * x.hit) + '%'}</td>
      <td class="pt-num">${x.region == null ? '<span class="pt-dim">–</span>' : formatInt(x.region) + ' km'}</td></tr>`).join('')
      + (tableRows.length ? '' : `<tr class="pt-emptyrow"><td colspan="8">${scopeEmpty()}</td></tr>`)
      + (tableRows.length > TABLE_PAGE_SIZE ? '<tr class="pt-pad"><td colspan="8">&nbsp;</td></tr>'.repeat(TABLE_PAGE_SIZE - pageRows.length) : '');
    markSelection();
  }

  // progress chart (split by view mode)
  const progScales = (xLabel, yLabel, times, yExtra = {}) => {
    const base = axes(xLabel, yLabel, yExtra);
    return progressScale === 'time' ? { ...base, x: timeScaleX(times) } : base;
  };
  const timeTitleCallback = () => (progressScale === 'time'
    ? { title: items => (items[0]?.parsed?.x != null ? when(items[0].parsed.x) : '') }
    : {});

  function renderAllModesProgress(key, allModes) {
    const byTime = progressScale === 'time';
    const MODE_GAP = 5;
    const step = Math.max(1, Math.ceil(allModes.length / 400));
    const points = [];
    for (let start = 0; start < allModes.length; start += step) {
      const end = Math.min(allModes.length, start + step);
      const pt = { rating: allModes[end - 1], at: {} };
      for (let i = start; i < end; i++) {
        const rating = allModes[i];
        if (rating.modeRatingAfter != null) {
          pt[rating.mode] = rating.modeRatingAfter;
          pt.at[rating.mode] = i;
        }
      }
      points.push(pt);
    }

    const modeLine = m => {
      const own = points.map((p, j) => (p[m] != null ? j : -1)).filter(j => j >= 0);
      const values = points.map(p => p[m] ?? null);
      const broken = (a, b) => points[b].at[m] - points[a].at[m] > MODE_GAP;
      own.forEach((j, k) => {
        const next = own[k + 1];
        if (next != null && !broken(j, next)) {
          for (let x = j + 1; x < next; x++) {
            values[x] = values[j] + (values[next] - values[j]) * (x - j) / (next - j);
          }
        }
      });
      const lone = new Set(own.filter((j, k) => (k === 0 || broken(own[k - 1], j)) && (k === own.length - 1 || broken(j, own[k + 1]))));
      const series = byTime ? values.map((y, j) => ({ x: points[j].rating.time, y })) : values;
      return { ...line(m, series, palette.modes[m]), borderWidth: 1.5, tension: 0, spanGaps: false, pointRadius: ctx => (lone.has(ctx.dataIndex) ? 2.5 : 0) };
    };

    const legend = {
      display: true,
      position: 'top',
      align: 'end',
      labels: { usePointStyle: true, pointStyle: 'circle', boxWidth: 6, boxHeight: 6, color: token('muted'), font: { size: 11 } },
    };
    const tooltip = {
      ...CHART_OPTIONS.plugins.tooltip,
      filter: item => item.dataset.label === 'overall' || points[item.dataIndex]?.[item.dataset.label] != null,
      callbacks: { ...timeTitleCallback(), label: item => ` ${item.dataset.label} ${formatInt(item.parsed.y)}` },
    };
    const overallSeries = byTime
      ? points.map(p => ({ x: p.rating.time, y: p.rating.ratingAfter }))
      : points.map(p => p.rating.ratingAfter);
    chart('prog', key, {
      type: 'line',
      options: {
        ...CHART_OPTIONS,
        plugins: { ...CHART_OPTIONS.plugins, legend, tooltip },
        scales: progScales('duels, oldest → newest', 'rating', points.map(p => p.rating.time)),
      },
      data: {
        ...(byTime ? {} : { labels: points.map(p => shortDate(p.rating.time)) }),
        datasets: [...MODES.map(modeLine), { ...line('overall', overallSeries, palette.modes.all), borderWidth: 2.5 }],
      },
    });
  }

  function renderWinRateProgress(key, track) {
    const byTime = progressScale === 'time';
    const windowSize = 20;
    const points = thin(track.map((rating, i) => ({ rating, i })), 400);
    const rates = rollingMean(track.map(rating => (rating.win ? 100 : 0)), windowSize);
    const tooltip = {
      ...CHART_OPTIONS.plugins.tooltip,
      callbacks: {
        ...timeTitleCallback(),
        label: item => ` ${Math.round(item.parsed.y)}% of the last ${Math.min(points[item.dataIndex].i + 1, windowSize)} duels`,
      },
    };
    const series = byTime ? points.map(p => ({ x: p.rating.time, y: rates[p.i] })) : points.map(p => rates[p.i]);
    chart('prog', key, {
      type: 'line',
      options: {
        ...CHART_OPTIONS,
        plugins: { ...CHART_OPTIONS.plugins, tooltip },
        scales: progScales('duels, oldest → newest', `win rate, last ${windowSize} duels`, points.map(p => p.rating.time), {
          min: 0,
          max: 100,
          ticks: { ...CHART_OPTIONS.scales.y.ticks, callback: v => v + '%' },
        }),
      },
      data: {
        ...(byTime ? {} : { labels: points.map(p => shortDate(p.rating.time)) }),
        datasets: [line('win rate', series, palette.mint, palette.mint + '1c')],
      },
    });
  }

  function renderSingleRatingProgress(key, source, overall) {
    const byTime = progressScale === 'time';
    const after = overall ? rating => rating.ratingAfter : ratingAfter;
    const before = overall ? rating => rating.ratingBefore : ratingBefore;
    const points = thin(source.map((rating, i) => ({ rating, y: after(rating), gap: i ? before(rating) - after(source[i - 1]) : 0 })), 400);
    const color = palette.modes[overall ? 'all' : mode];
    const tooltip = {
      ...CHART_OPTIONS.plugins.tooltip,
      filter: item => item.datasetIndex === 1,
      callbacks: {
        ...timeTitleCallback(),
        footer: ([item]) => {
          const p = item && points[item.dataIndex];
          return p?.gap ? `${signed(p.gap)} since the last duel pinsight saw\n(decay, a new season, or a missed duel)` : '';
        },
      },
    };
    const values = byTime ? points.map(p => ({ x: p.rating.time, y: p.y })) : points.map(p => p.y);
    const label = overall || mode === 'all' ? 'overall rating' : `${mode} rating`;
    chart('prog', key, {
      type: 'line',
      options: {
        ...CHART_OPTIONS,
        plugins: { ...CHART_OPTIONS.plugins, tooltip },
        scales: progScales('duels, oldest → newest', 'rating', points.map(p => p.rating.time)),
      },
      data: {
        ...(byTime ? {} : { labels: points.map(p => shortDate(p.rating.time)) }),
        datasets: [
          { ...line(label, values, 'transparent', color + '1c'), borderWidth: 0, pointHoverRadius: 0 },
          { ...line(label, values, color), segment: { borderDash: s => (points[s.p1DataIndex]?.gap ? [3, 4] : undefined) } },
        ],
      },
    });
  }

  function renderAvgScoreProgress(key, shownRounds, scores) {
    const byTime = progressScale === 'time';
    const windowSize = Math.min(50, Math.max(5, shownRounds.length >> 2));
    const rolled = rollingMean(scores, windowSize);
    const points = thin(shownRounds.map((round, i) => ({ time: round.time, y: rolled[i] })));
    const series = byTime ? points.map(p => ({ x: p.time, y: p.y })) : points.map(p => p.y);
    const tooltip = {
      ...CHART_OPTIONS.plugins.tooltip,
      callbacks: { ...timeTitleCallback() },
    };
    chart('prog', key, {
      type: 'line',
      options: {
        ...CHART_OPTIONS,
        plugins: { ...CHART_OPTIONS.plugins, tooltip },
        scales: progScales('rounds, oldest → newest', `avg score (last ${windowSize} rounds)`, points.map(p => p.time), { min: 0, max: 5000 }),
      },
      data: {
        ...(byTime ? {} : { labels: points.map(p => shortDate(p.time)) }),
        datasets: [line(`avg score · rolling ${windowSize} rounds`, series, palette.blue, palette.blue + '22')],
      },
    });
  }

  function renderProgress() {
    const allView = mode === 'all';
    const progressView = allView && progressViewPicked === 'overall' ? 'rating' : progressViewPicked;
    root.querySelector('[data-prog="overall"]').hidden = allView;
    root.querySelector('[data-prog="rating"]').textContent = allView ? 'rating' : 'mode rating';
    root.querySelector('[data-progscale="order"]').textContent = progressView === 'score' ? 'by round' : 'by duel';
    setPressedGroup('[data-prog]', progressView, 'prog');
    setPressedGroup('[data-progscale]', progressScale, 'progscale');

    const { since, until, track, rounds: shownRounds, scores } = view;
    const shown = track.filter(hasRating);
    const allModes = ratings.filter(rating => rating.time >= since && rating.time < until && rating.ratingAfter != null && rating.ratingBefore != null);
    const pointCount = { score: shownRounds.length, overall: allModes.length, winrate: track.length }[progressView] ?? shown.length;
    const empty = pointCount < 2;
    const unratedOnly = (progressView === 'rating' || progressView === 'overall') && pointCount === 0 && track.length > 0;

    el('prog-empty').hidden = !empty;
    el('prog').style.visibility = empty ? 'hidden' : '';
    el('prog-empty').firstChild.textContent = pointCount === 1
      ? "one more and there's a line to draw."
      : unratedOnly
        ? 'no rating yet (gold and up). try avg score or win rate.'
        : emptyText();
    el('prog-tag').hidden = !filtered() || progressView === 'score';

    const key = `${view.key}|${progressView}|${progressScale}`;
    if (allView && progressView === 'rating') renderAllModesProgress(key, allModes);
    else if (progressView === 'winrate') renderWinRateProgress(key, track);
    else if (progressView === 'score') renderAvgScoreProgress(key, shownRounds, scores);
    else renderSingleRatingProgress(key, progressView === 'overall' ? allModes : shown, progressView === 'overall');
  }

  // practice tab
  function renderPractice() {
    const bookmarked = practiceSource === 'bookmarked';
    const below = practiceSource === 'below';
    const pool = bookmarked
      ? view.rounds.filter(round => bookmarks.has(roundKey(round)))
      : below
        ? view.rounds.filter(round => round.score < practiceBelow)
        : view.rounds;
    const shown = Math.min(practiceCount, pool.length);
    worst = bookmarked
      ? pool
      : below
        ? pool.slice().sort((a, b) => a.score - b.score)
        : pool.slice().sort((a, b) => a.score - b.score).slice(0, shown);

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
      : below
        ? `${count(pool.length, 'round')} under ${formatInt(practiceBelow)} in ${scopeWords()}, as a map for the geoguessr map maker.${mode === 'all' ? ' pick a mode first to keep them apart.' : ''}`
        : `your worst rounds in ${scopeWords()}, as a map for the geoguessr map maker.${mode === 'all' ? ' pick a mode first to keep them apart.' : ''}`;
    renderPracticePage();
  }

  function renderPracticePage() {
    const list = practiceSource === 'bookmarked' ? worst.slice().reverse() : worst;
    practicePage = pager('pr-pages', list.length, PRACTICE_PAGE_SIZE, practicePage, page => {
      practicePage = page;
      renderPracticePage();
    });
    el('practice').innerHTML = list.slice(practicePage * PRACTICE_PAGE_SIZE, (practicePage + 1) * PRACTICE_PAGE_SIZE).map(round => `
      <div class="pt-crow pt-rrow" data-key="${escapeHtml(roundKey(round))}" tabindex="0" role="button" title="show this round">
        ${flag(round.country)}<span class="pt-cname"><span class="pt-clip">${countryName(round.country)}</span><small>${when(round.time)} · ${escapeHtml(round.mode)}</small></span>
        <span class="pt-meta tabular">${formatInt(round.km)} km</span><b class="tabular">${round.score >= 5000 ? STAR : ''}${formatInt(round.score)}</b></div>`).join('')
      || (practiceSource === 'bookmarked' && view.rounds.length ? emptyBox('no bookmarks here yet.') : scopeEmpty());
    markSelection();
    renderSavedMaps();
  }

  let editingMapId = '';
  function renderSavedMaps() {
    const entries = Object.entries(savedMaps).reverse();
    el('maps-count').textContent = entries.length ? count(entries.length, 'map') : '';
    el('maps-list').innerHTML = entries.map(([id, name]) => (editingMapId === id
      ? `<form class="pt-mrow pt-medit" data-savemap="${escapeHtml(id)}">
          <input class="pt-input" type="text" name="name" value="${escapeHtml(name)}" maxlength="120" aria-label="map label" required>
          <div class="pt-row pt-macts">
            <button class="pt-plink" type="submit">save</button>
            <button class="pt-plink" type="button" data-cancelmap>cancel</button>
          </div>
        </form>`
      : `<div class="pt-mrow">
          <span class="pt-cname"><span class="pt-clip" title="${escapeHtml(name)}">${escapeHtml(name)}</span><small class="pt-mono">${escapeHtml(id)}</small></span>
          <div class="pt-row pt-macts">
            <a class="pt-plink" target="_blank" rel="noopener" href="https://www.geoguessr.com/maps/${encodeURIComponent(id)}" title="open map in new tab">open${ICON['arrow-up-right']}</a>
            <button class="pt-plink" type="button" data-editmap="${escapeHtml(id)}" title="edit label">edit</button>
            <button class="pt-plink pt-danger" type="button" data-rmmap="${escapeHtml(id)}" title="remove from pinsight">remove</button>
          </div>
        </div>`)).join('') || emptyBox('no saved maps yet. create one above or paste a map link below.');
    if (editingMapId) {
      const input = el('maps-list').querySelector('.pt-medit input');
      if (input) { input.focus(); input.select(); }
    }
  }

  // duel history & patterns
  const HP_WIDTH = 160;
  const duelLength = duel => duel.seconds ?? (list => (list.length ? maxOf(list.map(r => r.time)) - duel.time : null))(roundsOf[duel.gameId] || []);
  const hpY = (duel, hp) => (30 - Math.max(0, hp) / duel.startHp * 28).toFixed(1);
  const hpLine = (duel, side, xs) => duel.rounds.reduce(
    (pts, r, i) => pts + ` ${xs[i]},${hpY(duel, i ? duel.rounds[i - 1][side] : duel.startHp)} ${xs[i]},${hpY(duel, r[side])}`,
    `0,${hpY(duel, duel.startHp)}`,
  );

  function duelRow(duel) {
    const change = ratingChange(ratingOf[duel.gameId]);
    const seconds = duelLength(duel);
    const xs = duel.rounds.map((_, i) => ((i + 1) / duel.rounds.length * HP_WIDTH).toFixed(1));
    return `<div class="pt-drow" data-game="${escapeHtml(duel.gameId)}" tabindex="0" role="button" title="show this duel on the map">
      <span class="pt-cname" title="${escapeHtml(duel.map)}">${when(duel.time)}<small>${count(duel.rounds.length, 'round')}${seconds ? ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : ''}</small></span>
      <svg viewBox="0 0 160 32" class="pt-hp" aria-hidden="true">${xs.slice(0, -1).map(x => `<line x1="${x}" y1="0" x2="${x}" y2="31" class="pt-hptick"/>`).join('')}
        <line x1="0" y1="30.5" x2="${xs.at(-1)}" y2="30.5" class="pt-hp0"/><polyline points="${hpLine(duel, 'theirHp', xs)}" stroke="${palette.pink}"/><polyline points="${hpLine(duel, 'myHp', xs)}" stroke="${palette.mint}"/></svg>
      <span class="pt-opp">${ratingsVs(duel)}</span>
      <b class="tabular ${tone(change)}">${signed(change)}</b></div>`;
  }

  function renderDuelList() {
    duelRows = view.duels.slice().reverse();
    renderDuelPage();
  }

  function renderDuelPage() {
    duelPage = pager('duel-pages', duelRows.length, DUEL_PAGE_SIZE, duelPage, page => {
      duelPage = page;
      renderDuelPage();
    });
    const focused = document.activeElement?.closest?.('#pt-duels [data-game]')?.dataset.game;
    const pageRows = duelRows.slice(duelPage * DUEL_PAGE_SIZE, (duelPage + 1) * DUEL_PAGE_SIZE);
    el('duels').innerHTML = pageRows.map(duelRow).join('') || scopeEmpty();
    el('duels').style.setProperty('--rows', Math.min(DUEL_PAGE_SIZE, Math.max(1, duelRows.length)));
    if (focused) [...el('duels').querySelectorAll('[data-game]')].find(row => row.dataset.game === focused)?.focus({ preventScroll: true });
    markSelection();
  }

  const xrow = (label, sub, fill, value) => `<div class="pt-crow pt-xrow"><span class="pt-cname"><span class="pt-clip">${label}</span><small>${sub}</small></span>
    <span class="pt-meter"><span style="width:${fill == null ? 0 : 100 * Math.min(1, Math.max(0, fill))}%;background:rgb(${rampAt(fill ?? 0)})"></span></span><b class="tabular${fill == null ? ' pt-dim' : ''}">${value}</b></div>`;
  const TIME_BUCKETS = [[0, 10, 'under 10 s'], [10, 20, '10–20 s'], [20, 40, '20–40 s'], [40, Infinity, '40 s or more']];
  const GAP_BUCKETS = [[-Infinity, -150, '150+ lower'], [-150, -50, '50–150 lower'], [-50, 50, 'within 50'], [50, 150, '50–150 higher'], [150, Infinity, '150+ higher']];

  function renderMore() {
    const timed = view.rounds.filter(round => isFinite(round.seconds) && round.seconds >= 0);
    el('gt-meta').textContent = timed.length
      ? `median ${formatInt(median(timed.map(round => round.seconds)))} s · includes the ~4 s countdown`
      : 'includes the ~4 s countdown';
    el('gt').innerHTML = TIME_BUCKETS.map(([low, high, label]) => {
      const list = timed.filter(round => round.seconds >= low && round.seconds < high);
      const avg = list.length ? mean(list.map(round => round.score)) : null;
      return xrow(
        label,
        list.length ? `${count(list.length, 'round')} · ${Math.round(100 * list.filter(r => r.score >= 4500).length / list.length)}% 4,500+` : 'no rounds',
        avg == null ? null : avg / 5000,
        avg == null ? '–' : formatInt(avg),
      );
    }).join('');

    const gapped = view.duels.map(duel => ({ duel, gap: opponentGap(duel) })).filter(x => x.gap != null);
    el('gap').innerHTML = GAP_BUCKETS.map(([low, high, label]) => {
      const list = gapped.filter(x => x.gap >= low && x.gap < high);
      const rate = list.length ? list.filter(x => x.duel.win).length / list.length : null;
      const changes = list.map(x => ratingChange(ratingOf[x.duel.gameId])).filter(c => c != null);
      return xrow(
        label,
        list.length ? `${count(list.length, 'duel')}${changes.length ? ` · avg ${signed(Math.round(mean(changes)))} rating` : ''}` : 'no duels',
        rate,
        rate == null ? '–' : Math.round(100 * rate) + '%',
      );
    }).join('');
  }

  function renderFirst() {
    const known = firstKnown(view.duels.flatMap(duel => duel.rounds));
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

  // selection & detail panel
  const playerDot = who => `<i class="pt-pin pt-pin-${who}"></i>`;
  const firstBadge = who => `<i class="pt-fbadge pt-fb-${who}" title="guessed first">F</i>`;
  const closeButton = `<button class="pt-pclose" data-unpick aria-label="close" title="close (esc)">${ICON.x}</button>`;
  const panelHead = (title, meta, back = '') => `<div class="pt-phead">${back ? `<button type="button" class="pt-back" data-unpick title="back (esc)">${ICON['chevron-left']}${back}</button>` : ''}
    <div class="pt-ptitle">${title}</div><span class="pt-label">${meta}</span></div>`;
  const panelLinks = links => `<div class="pt-plinks">${links.join('')}</div>`;
  const outLink = (href, label, title) => `<a class="pt-plink" target="_blank" rel="noopener" href="${href}" title="${title}">${label}${ICON['arrow-up-right']}</a>`;
  const gameLink = gameId => outLink(`https://www.geoguessr.com/duels/${encodeURIComponent(gameId)}/summary`, 'geoguessr', 'this duel on geoguessr');
  const clip = (html, title) => `<span class="pt-clip" title="${title}">${html}</span>`;
  const duelRoundOf = round => (round.number ? duelOf[round.gameId]?.rounds[round.number - 1] : null);
  const multiplierOf = duelRound => +(duelRound.multiplier || 1).toFixed(1);

  const showPanel = (kind, html) => {
    el('detail').classList.remove('pt-idle');
    el('pinfo').className = `pt-pinfo pt-${kind}`;
    el('pinfo').innerHTML = html + closeButton;
    el('detail').scrollTop = 0;
  };
  const showIdle = (note = '') => {
    el('detail').classList.add('pt-idle');
    el('dnote').textContent = note;
    el('dnote').hidden = !note;
  };
  const bookmarkButton = round => (bookmarks.has(roundKey(round))
    ? `<button class="pt-plink pt-marked" type="button" data-bookmark title="remove bookmark (b)">${ICON.star}bookmarked</button>`
    : `<button class="pt-plink" type="button" data-bookmark title="save it for a practice map (b)">${ICON.star}bookmark</button>`);

  function toggleBookmark(round) {
    const key = roundKey(round);
    const on = !bookmarks.has(key);
    on ? bookmarks.add(key) : bookmarks.delete(key);
    send({ pt: 'bookmark', key, on });
    el('pinfo').querySelector('[data-bookmark]').outerHTML = bookmarkButton(round);
    renderPractice();
  }

  const damageCell = duelRound => {
    const gap = duelRound.myScore - duelRound.theirScore;
    const multiplier = multiplierOf(duelRound);
    return `<span class="${tone(gap)}">${gap ? (gap > 0 ? '+' : '−') + formatInt(Math.abs(gap) * multiplier) : '0'}</span>${multiplier > 1 ? `<span class="pt-dim pt-mult"> ×${multiplier}</span>` : ''}`;
  };
  const verdict = duelRound => {
    const gap = duelRound.myScore - duelRound.theirScore;
    const multiplier = multiplierOf(duelRound);
    const damage = formatInt(Math.abs(gap) * multiplier);
    const how = multiplier > 1 ? ` <span class="pt-dim">(${formatInt(Math.abs(gap))} × ${multiplier})</span>` : '';
    if (gap > 0) return `<span class="pt-pos">won the round</span> · dealt ${damage}${how}`;
    if (gap < 0) return `<span class="pt-neg">lost the round</span> · took ${damage}${how}`;
    return '<span class="pt-dim">tied the round</span>';
  };
  const versus = (rows, solo) => `<div class="pt-tablewrap pt-rtable pt-vtable"><table><thead><tr><th></th><th class="pt-num">${playerDot('me')}you</th>${solo ? '' : `<th class="pt-num">${playerDot('them')}them</th>`}</tr></thead>
    <tbody>${rows.map(([label, mine, theirs, better]) => `<tr><td class="pt-dim">${label}</td><td class="pt-num${better === 'me' ? ' pt-best' : ''}">${mine}</td>${solo ? '' : `<td class="pt-num${better === 'them' ? ' pt-best' : ''}">${theirs}</td>`}</tr>`).join('')}</tbody></table></div>`;
  const roundRowAttrs = round => (round ? ` data-key="${escapeHtml(roundKey(round))}" tabindex="0" role="button" title="show this round"` : '');

  function showRound(round) {
    selectedRound = round;
    const duel = duelOf[round.gameId];
    const duelRound = duelRoundOf(round);
    const index = (round.number || 1) - 1;
    const streetView = `https://www.google.com/maps/@?api=1&map_action=pano&pano=${encodeURIComponent(round.pano || '')}&viewpoint=${round.lat},${round.lng}&heading=${round.heading || 0}`;
    const better = (a, b, lowWins = false) => (a == null || b == null || a === b ? '' : (a > b) !== lowWins ? 'me' : 'them');
    const hp = key => {
      if (!duelRound || duelRound[key] == null) return '–';
      const before = index ? duel.rounds[index - 1][key] : duel.startHp;
      const after = Math.max(0, duelRound[key]);
      return after < before ? `<span class="pt-dim">${formatInt(before)} →</span> <span class="pt-neg">${formatInt(after)}</span>` : formatInt(after);
    };
    const theirKm = duelRound?.theirLat != null ? kmBetween(round.lat, round.lng, duelRound.theirLat, duelRound.theirLng) : null;
    const rows = [
      ['score', `${duelRound?.first === 1 ? firstBadge('me') : ''}${round.score >= 5000 ? STAR : ''}${formatInt(round.score)}`, duelRound && `${duelRound.first === 0 ? firstBadge('them') : ''}${formatInt(duelRound.theirScore)}`, better(round.score, duelRound?.theirScore)],
      ['off by', `${formatInt(round.km)} km`, theirKm == null ? 'no guess' : `${formatInt(theirKm)} km`, better(round.km, theirKm, true)],
      ...(duelRound ? [['hp after', hp('myHp'), hp('theirHp'), '']] : []),
    ];
    const back = selectedGame ? 'all rounds' : selectedCountry ? countryName(selectedCountry) : '';
    showPanel(
      'round',
      panelHead(`${flag(round.country)}${clip(countryName(round.country), countryName(round.country))}`,
        `${round.number ? `round ${round.number} · ` : ''}${when(round.time)} · ${escapeHtml(round.mode)} · ${round.seconds} s to guess`, back)
      + panelLinks([bookmarkButton(round), outLink(streetView, 'street view', 'the location in google street view'), gameLink(round.gameId)])
      + (duelRound ? `<p class="pt-verdict">${verdict(duelRound)}</p>` : '')
      + versus(rows, !duelRound)
      + (duelRound?.first != null ? `<p class="pt-meta">${firstBadge(duelRound.first ? 'me' : 'them')}guessed first, which starts the countdown</p>` : ''),
    );
    drawSelection();
  }

  function showGame() {
    const duel = duelOf[selectedGame];
    if (!duel) return;
    const change = ratingChange(ratingOf[selectedGame]);
    const scores = (roundsOf[selectedGame] || []).map(round => round.score);
    const roundAt = Object.fromEntries((roundsOf[selectedGame] || []).map(round => [round.number, round]));
    const rows = duel.rounds.map((d, i) => {
      const round = roundAt[i + 1];
      const better = d.myScore > d.theirScore ? 'me' : d.myScore < d.theirScore ? 'them' : '';
      return `<tr${roundRowAttrs(round)}><td class="pt-dim">${i + 1}</td>
        <td>${round ? `<span class="pt-cell" title="${countryName(round.country)}">${flag(round.country)}</span>` : '<span class="pt-dim" title="you didn\'t guess">–</span>'}</td>
        <td class="pt-num${better === 'me' ? ' pt-best' : ''}">${d.first === 1 ? firstBadge('me') : ''}${formatInt(d.myScore)}</td>
        <td class="pt-num${better === 'them' ? ' pt-best' : ''}">${d.first === 0 ? firstBadge('them') : ''}${formatInt(d.theirScore)}</td>
        <td class="pt-num">${damageCell(d)}</td></tr>`;
    }).join('');
    showPanel(
      'game',
      panelHead(`${when(duel.time)}<span class="pt-pres ${duel.win ? 'pt-pos' : 'pt-neg'}">${duel.win ? 'won' : 'lost'}</span>`,
        `${escapeHtml(duel.mode)} · ${count(duel.rounds.length, 'round')} · <span class="pt-opp">${ratingsVs(duel)}</span>`)
      + panelLinks([gameLink(duel.gameId)])
      + `<div class="pt-pstats">${[stat('rating', signed(change), tone(change)), stat('avg score', scores.length ? formatInt(mean(scores)) : '–'), stat('guessed first', firstShare(duel.rounds))].join('')}</div>
      <div class="pt-tablewrap pt-rtable"><table><thead><tr><th>#</th><th></th><th class="pt-num">${playerDot('me')}you</th><th class="pt-num">${playerDot('them')}them</th><th class="pt-num" title="damage, + dealt and − taken">dmg</th></tr></thead><tbody>${rows}</tbody></table></div>`,
    );
  }

  function showCountry() {
    const x = view.countries.find(country => country.code === selectedCountry);
    if (!x) return;
    const list = countryRounds();
    const percent = v => (v == null ? '–' : Math.round(100 * v) + '%');
    const rows = list.map(round => `<tr${roundRowAttrs(round)}><td>${shortDate(round.time)}</td>
      <td class="pt-num">${round.score >= 5000 ? STAR : ''}${formatInt(round.score)}</td><td class="pt-num pt-dim">${formatInt(round.km)} km</td></tr>`).join('');
    showPanel(
      'country',
      panelHead(`${flag(x.code)}${clip(countryName(x.code), countryName(x.code))}`, `${count(x.n, 'round')} · ${scopeWords()}`)
      + `<div class="pt-pstats">${[
        stat('avg score', formatInt(x.avg)),
        stat('right country', percent(x.hit)),
        stat('rounds won', percent(x.roundWin)),
        stat('4,500+', percent(x.good)),
        stat('region miss', x.region == null ? '–' : formatInt(x.region) + ' km'),
        stat('points lost', formatInt(x.lost)),
      ].join('')}</div>
      <div class="pt-tablewrap pt-rtable"><table><thead><tr><th>your rounds, worst first</th><th class="pt-num">score</th><th class="pt-num">off by</th></tr></thead><tbody>${rows}</tbody></table></div>`,
    );
  }

  const showContext = (fly = true) => {
    selectedGame ? showGame() : showCountry();
    drawSelection();
    if (fly) selectedGame ? focusGame() : focusCountry();
  };

  function setContext(game, country) {
    selectedGame = game;
    selectedCountry = country;
    selectedRound = null;
    const at = duelRows.findIndex(duel => duel.gameId === game);
    if (at >= 0 && Math.floor(at / DUEL_PAGE_SIZE) !== duelPage) {
      duelPage = Math.floor(at / DUEL_PAGE_SIZE);
      renderDuelPage();
    }
    renderMap();
  }

  const selectGame = id => (selectedGame === id && !selectedRound ? deselect() : (setContext(id, ''), showContext()));
  const selectCountry = code => (selectedCountry === code && !selectedRound ? deselect() : (setContext('', code), showContext()));

  function pickRound(round) {
    if (round === selectedRound) return deselect();
    if (round.gameId !== selectedGame && !(selectedCountry && (round.country || '') === selectedCountry)) {
      setContext(duelOf[round.gameId] ? round.gameId : '', '');
    }
    showRound(round);
    focusRound(round);
  }

  function markSelection() {
    const key = selectedRound && roundKey(selectedRound);
    root.querySelectorAll('[data-game],[data-country],[data-key]').forEach(row => row.classList.toggle(
      'pt-on',
      row.dataset.game
        ? row.dataset.game === selectedGame
        : row.dataset.country
          ? row.dataset.country === selectedCountry
          : row.dataset.key === key,
    ));
  }

  const guessesOf = round => {
    const d = duelRoundOf(round);
    return [
      round.guessLat != null && [guessPoint(round), palette.mint],
      d?.theirLat != null && [[near(round.lng, d.theirLng), d.theirLat], palette.pink],
    ].filter(Boolean);
  };

  function drawSelection() {
    const round = selectedRound;
    const shown = selectedGame ? contextRounds() : round ? [round] : [];
    const big = !!selectedGame;
    put('ring', round ? [point([round.lng, round.lat], {
      c: round.score >= 5000 ? 'transparent' : dotColor(round),
      r: round.score >= 5000 ? (big ? 13 : 7.5) : big ? 10.5 : 6.5,
    })] : []);

    const lines = [];
    const pins = [];
    for (const r of shown) {
      const focus = !round || r === round;
      for (const [lngLat, c] of guessesOf(r)) {
        lines.push({
          type: 'Feature',
          properties: { c, o: focus ? 0.9 : 0.35, w: focus ? 2 : 1.25 },
          geometry: { type: 'LineString', coordinates: [[r.lng, r.lat], lngLat] },
        });
        pins.push(point(lngLat, { c, r: focus ? 4.5 : 3.5 }));
      }
    }
    put('lines', lines);
    put('guesses', pins);
    renderLegend();
    markSelection();
  }

  function renderLegend() {
    const guesses = selectedGame || selectedRound;
    el('legend').title = guesses ? '' : 'how far off you were';
    el('legend').innerHTML = guesses
      ? `<span class="pt-meta">${playerDot('me')}your guess</span><span class="pt-meta">${playerDot('them')}their guess</span><span class="pt-meta"><i class="pt-pin pt-pin-loc"></i>location</span>`
      : `<span class="pt-meta">2,500+ km</span><span class="pt-ramp"></span><span class="pt-meta">150 km</span><span class="pt-meta pt-gold">${STAR}5k</span>`;
  }

  function deselect() {
    if (selectedRound && (selectedGame || selectedCountry)) {
      selectedRound = null;
      return showContext();
    }
    selectedGame = '';
    selectedCountry = '';
    selectedRound = null;
    showIdle();
    renderMap();
  }

  const roundPoints = round => [[round.lng, round.lat], ...guessesOf(round).map(([lngLat]) => lngLat)];
  const focusRound = round => fit(roundPoints(round), 4, 0.3);
  const focusGame = () => fit((roundsOf[selectedGame] || []).flatMap(roundPoints), 5, 0.08);
  const focusCountry = () => fit(countryRounds().map(round => [round.lng, round.lat]), 5, 0.15);
  const resetMapView = () => {
    if (!map) return;
    if (selectedRound) return focusRound(selectedRound);
    if (selectedGame) return focusGame();
    if (selectedCountry) return focusCountry();
    map.easeTo({ center: [10, 20], zoom: 1.2, duration: 400 });
  };

  function stepRound(step) {
    if (!selectedRound && !selectedGame && !selectedCountry) return false;
    const context = contextRounds();
    const stops = context.length ? context : mapRounds;
    const i = selectedRound ? stops.indexOf(selectedRound) : -1;
    if (context.length) {
      const total = stops.length + 1;
      const next = ((i + 1 + step) % total + total) % total - 1;
      if (next < 0) {
        selectedRound = null;
        showContext();
        return true;
      }
      showRound(stops[next]);
      focusRound(stops[next]);
      return true;
    }
    const next = stops[i + step];
    if (next) {
      showRound(next);
      focusRound(next);
    }
    return true;
  }

  // hover cross-highlighting & keyboard navigation
  let lit = [];
  const lightDots = test => {
    if (!map?.getSource('pts')) return;
    for (const i of lit) map.setFeatureState({ source: 'pts', id: i }, { hover: false });
    lit = test ? mapRounds.flatMap((round, i) => (test(round) ? [i] : [])) : [];
    for (const i of lit) map.setFeatureState({ source: 'pts', id: i }, { hover: true });
    if (map.getLayer('dots')) {
      map.setPaintProperty('dots', 'circle-color', lit.length ? ['case', HOVER, ['get', 'c'], token('subtle')] : ['get', 'c']);
      map.setPaintProperty('dots', 'circle-opacity', lit.length ? ['case', ['==', ['get', 'g'], 1], 0, HOVER, 1, 0.45] : ['case', ['==', ['get', 'g'], 1], 0, 1]);
    }
  };
  const rowTest = row => (!row
    ? null
    : row.dataset.game
      ? round => round.gameId === row.dataset.game
      : row.dataset.country
        ? round => (round.country || '') === row.dataset.country
        : round => roundKey(round) === row.dataset.key);

  const lightRows = round => {
    root.querySelectorAll('.pt-lit').forEach(row => row.classList.remove('pt-lit'));
    if (round) {
      root.querySelectorAll(
        `.pt-views [data-game="${CSS.escape(round.gameId)}"],.pt-views [data-key="${CSS.escape(roundKey(round))}"],.pt-views [data-country="${CSS.escape(round.country || '-')}"]`,
      ).forEach(row => row.classList.add('pt-lit'));
    }
  };

  const escape = () => {
    const info = root.querySelector('details.pt-info[open]');
    if (info) return info.removeAttribute('open'), true;
    if (!el('opts').hidden) return setOptionsOpen(false), true;
    if (!el('detail').classList.contains('pt-idle')) return deselect(), true;
    return send({ pt: 'close' }), true;
  };

  const ROW_KINDS = ['game', 'country', 'key', 'month'];
  const moveInList = (target, step) => {
    const from = target.closest?.('[data-list] [tabindex="0"]') || root.querySelector('.pt-panel:not([hidden]) [data-list] .pt-on');
    const list = from?.closest('[data-list]');
    const rows = list ? [...list.querySelectorAll('[tabindex="0"]')] : [];
    const i = rows.indexOf(from);
    if (i < 0) return false;
    const next = rows[Math.max(0, Math.min(rows.length - 1, i + step))];
    const kind = ROW_KINDS.find(name => next.dataset[name] != null);
    if (next === from || !kind) return true;
    activate(next);
    el(list.id.slice(3)).querySelector(`[data-${kind}="${CSS.escape(next.dataset[kind])}"]`)?.focus();
    return true;
  };

  const onKey = event => {
    if (closed || root.classList.contains('pt-away') || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape' && !el('syncpop').hidden) return;
    const typing = event.target.closest?.('input,textarea,select');
    if (typing && event.key !== 'Escape') return;
    if (event.target.closest?.('[role=tablist]') && event.key !== 'Escape') return;

    const handled = event.key === 'Escape'
      ? (typing
        ? (editingMapId && event.target.closest('.pt-medit') ? (editingMapId = '', renderSavedMaps()) : event.target.blur(), scroller.focus({ preventScroll: true }), true)
        : escape())
      : event.key === 'ArrowLeft' || event.key === 'ArrowRight'
        ? stepRound(event.key === 'ArrowRight' ? 1 : -1)
        : event.key === 'ArrowUp' || event.key === 'ArrowDown'
          ? moveInList(event.target, event.key === 'ArrowDown' ? 1 : -1)
          : event.key.toLowerCase() === 'b' && selectedRound && data.hotkey.toLowerCase() !== 'b'
            ? (toggleBookmark(selectedRound), true)
            : false;

    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  document.addEventListener('keydown', onKey, true);

  root.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === data.hotkey && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey && !event.target.closest('input,textarea,select')) {
      event.preventDefault();
      send({ pt: 'close' });
    }
  });

  // controls & ui wiring
  const showLogging = () => {
    el('log').hidden = data.loggingOn;
    setPressedGroup('[data-log]', String(+data.loggingOn), 'log');
  };
  const setLogging = on => {
    if (on !== data.loggingOn) {
      send({ pt: 'toggleLogging' });
      data.loggingOn = on;
    }
    showLogging();
  };
  showLogging();
  el('log').onclick = () => setLogging(true);
  root.querySelectorAll('[data-log]').forEach(button => { button.onclick = () => setLogging(button.dataset.log === '1'); });
  el('close').onclick = () => send({ pt: 'close' });
  el('map-reset').onclick = resetMapView;

  const segmented = (attribute, current, onPick) => {
    const buttons = root.querySelectorAll(`[${attribute}]`);
    const highlight = value => buttons.forEach(button => {
      const on = button.getAttribute(attribute) === value;
      button.classList.toggle('pt-on', on);
      button.setAttribute('aria-pressed', on);
    });
    highlight(String(current));
    buttons.forEach(button => {
      button.onclick = () => {
        highlight(button.getAttribute(attribute));
        onPick(button.getAttribute(attribute));
      };
    });
  };

  const rescope = change => {
    change();
    duelPage = tablePage = practicePage = 0;
    renderAll();
    savePrefs();
  };
  el('modes').onclick = event => {
    const pill = event.target.closest('[data-pickmode]');
    if (pill) rescope(() => { mode = pill.dataset.pickmode; });
  };
  root.querySelectorAll('[data-unit]').forEach(button => { button.onclick = () => setPeriod({ unit: button.dataset.unit, back: 0 }); });
  el('older').onclick = () => setPeriod({ ...period, back: period.back + 1 });
  el('newer').onclick = () => setPeriod({ ...period, back: Math.max(0, period.back - 1) });
  root.querySelectorAll('[data-result]').forEach(button => { button.onclick = () => rescope(() => { result = button.dataset.result; }); });
  root.querySelectorAll('[data-opp]').forEach(button => { button.onclick = () => rescope(() => { opponent = button.dataset.opp; }); });
  const clearFilters = () => rescope(() => { result = 'all'; opponent = 'any'; });
  el('clear').onclick = clearFilters;

  segmented('data-prog', progressViewPicked, value => { progressViewPicked = value; renderProgress(); savePrefs(); });
  segmented('data-progscale', progressScale, value => { progressScale = value; renderProgress(); savePrefs(); });
  segmented('data-datefmt', dateFmt, value => { dateFmt = value; savePrefs(); });
  segmented('data-wmap', wrappedMap, value => { wrappedMap = value; savePrefs(); if (wcards.length) buildWrappedShare(wcards[0].w).catch(() => {}); });
  segmented('data-calcolor', calendarColors, value => { calendarColors = value; renderActivity(); savePrefs(); });
  segmented('data-practice', practiceSource, value => { practiceSource = value; practicePage = 0; renderPractice(); savePrefs(); });
  segmented('data-ccm', countryMetric, value => { countryMetric = value; renderBestWorst(); savePrefs(); });
  segmented('data-cb', +data.colorblind, value => {
    root.classList.toggle('pt-cb', value === '1');
    send({ pt: 'colorblind', on: value === '1' });
    forgetCharts();
    activityKey = null;
    renderAll();
  });

  // wrapped
  const wrappedCache = {};

  function wrappedYears() {
    const years = new Set(duels.map(duel => new Date(duel.time * 1e3).getUTCFullYear()));
    return [...years].sort((a, b) => b - a);
  }

  function wrappedStats(year) {
    if (year in wrappedCache) return wrappedCache[year];
    const since = Date.UTC(year, 0, 1) / 1e3;
    const until = Date.UTC(year + 1, 0, 1) / 1e3;
    const yearDuels = duels.filter(duel => duel.time >= since && duel.time < until);
    if (!yearDuels.length) return (wrappedCache[year] = null);

    const avg = list => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
    const monthOf = time => new Date(time * 1e3).getUTCMonth();
    const dayOf = time => Math.floor(time / DAY);
    const yearRounds = yearDuels.flatMap(duel => roundsOf[duel.gameId] || []);
    const wins = yearDuels.filter(duel => duel.win).length;

    // days
    const byDay = {};
    for (const duel of yearDuels) {
      const day = (byDay[dayOf(duel.time)] ??= { duels: 0, seconds: 0 });
      day.duels++;
      day.seconds += playSeconds(duel);
    }
    const dayList = Object.keys(byDay).map(Number).sort((a, b) => a - b);
    let streak = { days: 0, from: dayList[0], to: dayList[0] };
    let runFrom = dayList[0];
    dayList.forEach((day, i) => {
      if (i && day !== dayList[i - 1] + 1) runFrom = day;
      if (day - runFrom + 1 > streak.days) streak = { days: day - runFrom + 1, from: runFrom, to: day };
    });
    const busiestEntry = dayList.reduce((best, day) => (!best || byDay[day].duels > byDay[best].duels ? day : best), null);

    // months + hours
    const monthly = Array.from({ length: 12 }, (_, month) => {
      const list = yearDuels.filter(duel => monthOf(duel.time) === month);
      const scores = list.flatMap(duel => (roundsOf[duel.gameId] || []).map(round => round.score));
      return {
        month,
        duels: list.length,
        wins: list.filter(duel => duel.win).length,
        avgScore: scores.length ? Math.round(avg(scores)) : null,
        seconds: list.reduce((sum, duel) => sum + playSeconds(duel), 0),
      };
    });
    const busiestMonth = monthly.reduce((best, m) => (m.duels > best.duels ? m : best), monthly[0]);
    const hours = Array(24).fill(0);
    for (const duel of yearDuels) hours[new Date(duel.time * 1e3).getHours()]++;
    const hour = hours.indexOf(Math.max(...hours));

    // ratings
    const ratingSpan = (list, before, after) => {
      const rated = list.filter(r => r[before] != null && r[after] != null);
      if (!rated.length) return { start: null, end: null, peak: null };
      return {
        start: rated[0][before],
        end: rated[rated.length - 1][after],
        peak: Math.max(rated[0][before], ...rated.map(r => r[after])),
      };
    };
    const yearRatings = yearDuels.map(duel => ratingOf[duel.gameId]).filter(Boolean);
    const modes = [...new Set(yearDuels.map(duel => duel.mode))].map(m => {
      const list = yearDuels.filter(duel => duel.mode === m);
      return {
        mode: m,
        duels: list.length,
        wins: list.filter(duel => duel.win).length,
        seconds: list.reduce((sum, duel) => sum + playSeconds(duel), 0),
        ...ratingSpan(yearRatings.filter(r => r.mode === m), 'modeRatingBefore', 'modeRatingAfter'),
      };
    }).sort((a, b) => b.duels - a.duels);

    // countries
    const tagged = yearRounds.filter(round => round.guessCountry != null && round.country);
    const byCountry = {};
    for (const round of yearRounds) if (round.country) (byCountry[round.country] ??= []).push(round);
    const countryList = Object.entries(byCountry).map(([code, list]) => ({ code, rounds: list.length, avg: Math.round(avg(list.map(round => round.score))) }));
    const enough = countryList.filter(c => c.rounds >= 10);
    const pick = (list, better) => list.reduce((best, c) => (!best || better(c, best) ? c : best), null);
    const mostSeen = pick(countryList, (c, best) => c.rounds > best.rounds);

    // highlights
    const bestRoundRow = pick(yearRounds.filter(round => round.km != null), (r, best) => r.km < best.km || (r.km === best.km && r.score > best.score));
    const margin = duel => {
      const last = duel.rounds[duel.rounds.length - 1];
      return last ? last.myHp - last.theirHp : 0;
    };
    const biggest = pick(yearDuels.filter(duel => duel.win), (d, best) => margin(d) > margin(best));
    const gap = duel => (duel.theirRating ?? 0) - (duel.myRating ?? 0);
    const upset = pick(yearDuels.filter(duel => duel.win && duel.theirRating != null && duel.myRating != null && gap(duel) > 0), (d, best) => gap(d) > gap(best));
    const theirCountries = {};
    for (const duel of yearDuels) if (duel.theirCountry) theirCountries[duel.theirCountry] = (theirCountries[duel.theirCountry] || 0) + 1;

    return (wrappedCache[year] = {
      year, since, until,
      duels: yearDuels.length,
      wins,
      losses: yearDuels.length - wins,
      rounds: yearRounds.length,
      seconds: yearDuels.reduce((sum, duel) => sum + playSeconds(duel), 0),
      daysPlayed: dayList.length,
      streak,
      busiestDay: { day: busiestEntry, duels: byDay[busiestEntry].duels, seconds: byDay[busiestEntry].seconds },
      busiestMonth: { month: busiestMonth.month, duels: busiestMonth.duels },
      favoriteHour: { hour, duels: hours[hour] },
      modes,
      overall: ratingSpan(yearRatings, 'ratingBefore', 'ratingAfter'),
      avgScore: Math.round(avg(yearRounds.map(round => round.score))),
      fives: yearRounds.filter(round => round.score >= 5000).length,
      rightCountryPct: tagged.length ? (100 * tagged.filter(round => round.guessCountry === round.country).length) / tagged.length : null,
      countries: {
        mostSeen: mostSeen && { code: mostSeen.code, rounds: mostSeen.rounds },
        best: pick(enough, (c, best) => c.avg > best.avg),
        worst: pick(enough, (c, best) => c.avg < best.avg),
      },
      bestRound: bestRoundRow && { gameId: bestRoundRow.gameId, time: bestRoundRow.time, score: bestRoundRow.score, km: bestRoundRow.km, country: bestRoundRow.country },
      biggestWin: biggest && { gameId: biggest.gameId, time: biggest.time, margin: margin(biggest), theirRating: biggest.theirRating },
      bestUpset: upset && { gameId: upset.gameId, time: upset.time, gap: gap(upset), theirRating: upset.theirRating, myRating: upset.myRating },
      opponents: {
        countries: Object.entries(theirCountries).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([code, n]) => ({ code, duels: n })),
        beatenHigher: yearDuels.filter(duel => duel.win && gap(duel) > 0).length,
      },
      monthly,
    });
  }

  // wrapped tab
  let wrappedKey = '';
  const MODE_LABEL = { moving: 'moving', nm: 'no move', nmpz: 'nmpz' };
  const HOUR = hour => `${hour % 12 || 12} ${hour < 12 ? 'am' : 'pm'}`;
  const plainCountry = code => {
    try { return isCountryCode(code) ? regionNames.of(code.toUpperCase()) : 'unknown'; } catch (e) { return String(code); }
  };
  // the stats worth sharing: the dashboard tab and the saved image both show exactly these
  function wrappedHighlights(w) {
    const day = WEEKDAY_DATE(w.busiestDay.day * 864e5).toLowerCase();
    const o = w.overall;
    const top = w.modes[0];
    const climb = o && o.start != null ? { label: 'rating', value: `${signed(o.end - o.start)}`, sub: `${formatInt(o.start)} → ${formatInt(o.end)}` }
      : top && top.start != null ? { label: `${MODE_LABEL[top.mode] || top.mode} rating`, value: signed(top.end - top.start), sub: `${formatInt(top.start)} → ${formatInt(top.end)}` }
        : { label: 'rounds played', value: formatInt(w.rounds), sub: 'across every duel' };
    const best = w.countries.best;
    return [
      { label: 'longest streak', value: count(w.streak.days, 'day'), sub: 'in a row' },
      { label: 'busiest day', value: count(w.busiestDay.duels, 'duel'), sub: day },
      climb,
      { label: 'beat higher rated', value: `${formatInt(w.opponents.beatenHigher)}×`, sub: w.bestUpset ? `best upset +${formatInt(w.bestUpset.gap)} rating` : 'wins over better players' },
      { label: 'avg score', value: formatInt(w.avgScore), sub: w.rightCountryPct == null ? '' : `${Math.round(w.rightCountryPct)}% right country` },
      { label: '5ks', value: formatInt(w.fives), sub: w.bestRound ? `closest guess ${w.bestRound.km < 1 ? '< 1' : formatInt(w.bestRound.km)} km` : '' },
      { label: 'best country', value: best ? plainCountry(best.code) : '–', sub: best ? `avg ${formatInt(best.avg)}` : 'not enough rounds', code: best?.code },
      { label: 'favorite hour', value: HOUR(w.favoriteHour.hour), sub: `${count(w.favoriteHour.duels, 'duel')} · your time` },
    ];
  }
  function renderWrapped(force = false) {
    const years = wrappedYears();
    if (!years.includes(wrappedYear)) wrappedYear = years[0] ?? null;
    const key = `${wrappedYear}|${years.length}`;
    if (!force && key === wrappedKey) return;
    wrappedKey = key;
    const i = years.indexOf(wrappedYear);
    el('wrapped-year').textContent = wrappedYear ?? '–';
    el('wrapped-older').disabled = i < 0 || i >= years.length - 1;
    el('wrapped-newer').disabled = i <= 0;
    const w = wrappedYear == null ? null : wrappedStats(wrappedYear);
    if (!w) { el('wrapped-hero').innerHTML = emptyBox('no saved duels that year yet.'); el('wrapped').innerHTML = ''; buildWrappedShare(null); return; }
    const peak = Math.max(1, ...w.monthly.map(m => m.duels));
    const bars = w.monthly.map(m => {
      const name = MONTH(Date.UTC(w.year, m.month, 1)).toLowerCase();
      const title = `${name}: ${count(m.duels, 'duel')}${m.duels ? `, ${m.wins} won, avg ${formatInt(m.avgScore)}, ${formatDuration(m.seconds)}` : ''}`;
      return `<div class="pt-wbar${m.duels ? '' : ' pt-wzero'}" title="${title}" aria-label="${title}"><span class="pt-meta tabular">${m.duels ? formatInt(m.duels) : ''}</span><div class="pt-wtrack"><i style="height:${m.duels ? Math.max(4, Math.round(100 * m.duels / peak)) : 0}%"></i></div><span class="pt-meta">${name}</span></div>`;
    }).join('');
    const tiles = wrappedHighlights(w).map(h => `<div class="pt-kpi"><div class="pt-label">${h.label}</div><div class="pt-lg tabular">${h.code ? `<span class="pt-row">${flag(h.code)}<span class="pt-clip">${escapeHtml(h.value)}</span></span>` : escapeHtml(h.value)}</div><div class="pt-meta">${escapeHtml(h.sub)}</div></div>`).join('');
    el('wrapped-hero').innerHTML = [
      kpi('duels', formatInt(w.duels), count(w.rounds, 'round')),
      kpi('time played', formatDuration(w.seconds), 'ranked duels'),
      kpi('record', `${w.wins}–${w.losses}`, `${Math.round(100 * w.wins / w.duels)}% won`),
      kpi('days played', formatInt(w.daysPlayed), `${Math.round(100 * w.daysPlayed / ((w.until - w.since) / DAY))}% of the year`),
    ].join('');
    el('wrapped').innerHTML = `<article class="pt-card"><header class="pt-ch"><h3>duels per month</h3><span class="pt-meta">hover a bar for details</span></header>
      <div class="pt-wbars" role="img" aria-label="duels per month">${bars}</div></article>
      <article class="pt-card pt-wcard"><header class="pt-ch"><h3>highlights</h3></header>
      <div class="pt-wgrid">${tiles}</div></article>`;
    buildWrappedShare(w).catch(error => console.error('pinsight: wrapped cards failed', error));
  }
  const stepWrapped = delta => {
    const years = wrappedYears();
    const next = years[years.indexOf(wrappedYear) - delta];
    if (next == null) return;
    wrappedYear = next;
    renderWrapped();
    savePrefs();
  };
  // share cards: procedural art (domain-warped noise) behind a dark stat panel
  const WRAPPED_PALETTES = {
    lavender: { name: 'lavender', accent: '#b49bff', stops: ['#15153a', '#5b3df5', '#b49bff', '#4f9dff', '#7a5cff', '#9bd35a', '#2a1f6b'] },
    coral: { name: 'coral', accent: '#ff8a73', stops: ['#2a1210', '#ff5a4d', '#ffb199', '#2fd47c', '#3aa6ff', '#7a1f3d'] },
    lime: { name: 'lime', accent: '#d4f56a', stops: ['#10200f', '#8be03a', '#d4f56a', '#35d9d0', '#ff6f8e', '#4a6cff'] },
    sky: { name: 'sky', accent: '#7ad7ff', stops: ['#0b1a2e', '#1f7bff', '#7ad7ff', '#e9f6ff', '#7a5cff', '#12c6b0'] },
  };
  const WRAPPED_PALETTE_KEYS = Object.keys(WRAPPED_PALETTES);
  const noiseHash = (x, y, s) => {
    let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(s | 0, 1274126177);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const valueNoise = (x, y, s) => {
    const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = noiseHash(xi, yi, s), b = noiseHash(xi + 1, yi, s), c = noiseHash(xi, yi + 1, s), d = noiseHash(xi + 1, yi + 1, s);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
  const fbm = (x, y, s) => {
    let total = 0, amp = 0.5;
    for (let i = 0; i < 4; i++) { total += amp * valueNoise(x, y, s + i * 17); x = x * 2.03 + 11.7; y = y * 2.03 + 3.1; amp *= 0.5; }
    return total;
  };
  const hexRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  function drawArt(g, x0, y0, width, height, palette, seed) {
    const sw = 480, sh = Math.round(480 * height / width);
    const small = document.createElement('canvas');
    small.width = sw; small.height = sh;
    const sg = small.getContext('2d');
    const image = sg.createImageData(sw, sh);
    const stops = palette.stops.map(hexRgb);
    const dark = stops[0];
    const n = stops.length;
    for (let py = 0; py < sh; py++) {
      for (let px = 0; px < sw; px++) {
        const u = px / sw * 2.2, v = py / sw * 2.2;
        const q0 = fbm(u, v, seed), q1 = fbm(u + 5.2, v + 1.3, seed);
        const r = fbm(u + 3.2 * q0, v + 3.2 * q1, seed + 3);
        const pos = r * 11 + q0 * 2.5;
        const i = Math.floor(pos), f = smooth(0, 1, pos - i);
        const a = stops[((i % n) + n) % n], b = stops[(((i + 1) % n) + n) % n];
        const lit = 0.5 + 0.5 * smooth(0.28, 0.62, q1);
        const o = (py * sw + px) * 4;
        for (let k = 0; k < 3; k++) image.data[o + k] = dark[k] + ((a[k] + (b[k] - a[k]) * f) - dark[k]) * lit;
        image.data[o + 3] = 255;
      }
    }
    sg.putImageData(image, 0, 0);
    g.imageSmoothingQuality = 'high';
    g.drawImage(small, x0, y0, width, height);
  }
  function drawGrain(g, W, H, strength = 0.22) {
    const tile = document.createElement('canvas');
    tile.width = tile.height = 256;
    const tg = tile.getContext('2d');
    const image = tg.createImageData(256, 256);
    for (let i = 0; i < image.data.length; i += 4) {
      const v = Math.random() * 255;
      image.data[i] = image.data[i + 1] = image.data[i + 2] = v;
      image.data[i + 3] = 255;
    }
    tg.putImageData(image, 0, 0);
    g.save();
    g.globalAlpha = strength;
    g.globalCompositeOperation = 'overlay';
    g.fillStyle = g.createPattern(tile, 'repeat');
    g.fillRect(0, 0, W, H);
    g.restore();
  }
  // outlines
  let worldShapes;
  const shapesOf = () => (worldShapes ??= Object.fromEntries(WORLD.split(';').map(entry => {
    const at = entry.indexOf(':');
    return [entry.slice(0, at), entry.slice(at + 1).split('|').map(ring => {
      const nums = ring.split(',').map(n => parseInt(n, 36));
      const points = [];
      let x = 0, y = 0;
      for (let k = 0; k < nums.length; k += 2) { x += nums[k]; y += nums[k + 1]; points.push([x / 10, y / 10]); }
      return points;
    })];
  })));
  const ringArea = ring => Math.abs(ring.reduce((sum, [x1, y1], i) => { const [x2, y2] = ring[(i + 1) % ring.length]; return sum + x1 * y2 - x2 * y1; }, 0)) / 2;
  const ringBox = ring => ring.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
  // the rings to draw: one country (its main landmass and big nearby islands), or the whole world
  function mapRings(code, world) {
    const all = shapesOf();
    if (!world && all[code]) {
      const rings = all[code];
      const main = rings.reduce((a, b) => (ringArea(b) > ringArea(a) ? b : a));
      const mb = ringBox(main), reach = 1.2 * Math.max(mb[2] - mb[0], mb[3] - mb[1]);
      const mx = (mb[0] + mb[2]) / 2, my = (mb[1] + mb[3]) / 2;
      return { country: true, rings: rings.filter(ring => {
        if (ring === main) return true;
        const b = ringBox(ring);
        return ringArea(ring) >= 0.06 * ringArea(main) && Math.hypot((b[0] + b[2]) / 2 - mx, (b[1] + b[3]) / 2 - my) <= reach;
      }) };
    }
    return { country: false, rings: Object.values(all).flat() };
  }
  function mapPath(code, world, cx, cy, boxW, boxH) {
    const { country, rings } = mapRings(code, world);
    let box = [-180, -56, 180, 84];
    if (country) box = rings.map(ringBox).reduce((b, r) => [Math.min(b[0], r[0]), Math.min(b[1], r[1]), Math.max(b[2], r[2]), Math.max(b[3], r[3])]);
    const midLat = (box[1] + box[3]) / 2, midLon = (box[0] + box[2]) / 2;
    const stretch = country ? Math.cos(midLat * Math.PI / 180) : 1;
    const scale = Math.min(boxW / ((box[2] - box[0]) * stretch), boxH / (box[3] - box[1]));
    const path = new Path2D();
    for (const ring of rings) {
      ring.forEach(([lon, lat], i) => {
        const x = cx + (lon - midLon) * stretch * scale, y = cy - (lat - midLat) * scale;
        if (i) path.lineTo(x, y); else path.moveTo(x, y);
      });
      path.closePath();
    }
    return path;
  }
  function wrappedCardDefs(w) {
    const h = Object.fromEntries(wrappedHighlights(w).map(item => [item.label, item]));
    const o = w.overall;
    const top = w.modes[0];
    const rating = h.rating || h[Object.keys(h).find(k => k.endsWith('rating') && k !== 'beat higher rated')];
    const month = w.busiestMonth ? MONTH(Date.UTC(w.year, w.busiestMonth.month, 1)).toLowerCase() : '–';
    const pick = (label, sub) => ({ label, value: h[label].value, sub: sub ?? h[label].sub });
    return [
      {
        key: 'duels', title: 'your year in duels', palette: 'lavender',
        big: { value: formatInt(w.duels), label: 'duels played' },
        stats: [
          { label: 'time played', value: formatDuration(w.seconds), sub: 'in ranked duels' },
          { label: 'record', value: `${w.wins}–${w.losses}`, sub: `${Math.round(100 * w.wins / w.duels)}% won` },
          { label: 'days played', value: formatInt(w.daysPlayed), sub: `${Math.round(100 * w.daysPlayed / ((w.until - w.since) / DAY))}% of the year` },
          { label: 'avg duel', value: formatDuration(w.seconds / w.duels), sub: 'start to finish' },
        ],
        chart: true,
      },
      {
        key: 'moments', title: 'your top moments', palette: 'coral',
        big: { value: String(w.streak.days), label: 'day streak' },
        stats: [
          pick('busiest day'),
          pick('favorite hour'),
          { label: 'best country', value: h['best country'].value, sub: h['best country'].sub },
          { label: 'most seen country', value: w.countries.mostSeen ? plainCountry(w.countries.mostSeen.code) : '–', sub: w.countries.mostSeen ? count(w.countries.mostSeen.rounds, 'round') : '' },
          { label: 'busiest month', value: month, sub: w.busiestMonth ? count(w.busiestMonth.duels, 'duel') : '' },
          { label: 'rounds played', value: formatInt(w.rounds), sub: 'every guess counts' },
        ],
      },
      {
        key: 'style', title: 'your play style', palette: 'lime',
        big: o && o.start != null ? { value: signed(o.end - o.start), label: 'rating this year' } : { value: formatInt(w.avgScore), label: 'avg score' },
        stats: [
          pick('avg score', 'per round'),
          { label: 'right country', value: w.rightCountryPct == null ? '–' : `${Math.round(w.rightCountryPct)}%`, sub: 'of your guesses' },
          pick('5ks'),
          pick('beat higher rated'),
          { label: 'top mode', value: top ? MODE_LABEL[top.mode] || top.mode : '–', sub: top ? count(top.duels, 'duel') : '' },
          rating ? { label: rating.label, value: rating.sub, sub: 'start to end' } : { label: 'rating', value: '–', sub: '' },
        ],
      },
    ];
  }
  async function drawWrappedCard(w, def, paletteKey, seed) {
    const W = 1080, H = 1920, P = 84, ART = 1040;
    const palette = WRAPPED_PALETTES[paletteKey] || WRAPPED_PALETTES.lavender;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const g = canvas.getContext('2d');
    const family = '"Geist Variable", system-ui, sans-serif';
    try { await Promise.all([400, 600, 700].map(wt => document.fonts.load(`${wt} 20px "Geist Variable"`))); } catch (e) { /* system sans */ }
    const text = (str, x, y, color, weight, size, align = 'left', maxWidth = Infinity) => {
      while (size > 16) { g.font = `${weight} ${size}px ${family}`; if (g.measureText(str).width <= maxWidth) break; size -= 2; }
      g.font = `${weight} ${size}px ${family}`; g.fillStyle = color; g.textAlign = align; g.textBaseline = 'alphabetic'; g.fillText(str, x, y);
    };
    const panel = '#17171b';
    g.fillStyle = panel; g.fillRect(0, 0, W, H);
    const swirl = document.createElement('canvas');
    swirl.width = W; swirl.height = ART;
    drawArt(swirl.getContext('2d'), 0, 0, W, ART, palette, seed);
    const code = data.country || '';
    const useWorld = wrappedMap === 'world' || !shapesOf()[code];
    const land = mapPath(code, useWorld, W / 2, 540, useWorld ? W - 40 : 940, useWorld ? 600 : 560);
    // ocean: the art, dimmed; land: the art at full strength, lifted a little, with a light outline
    g.save(); g.globalAlpha = 0.2; g.drawImage(swirl, 0, 0); g.restore();
    g.save(); g.clip(land); g.drawImage(swirl, 0, 0);
    g.globalCompositeOperation = 'screen'; g.fillStyle = 'rgb(255 255 255 / .1)'; g.fillRect(0, 0, W, ART); g.restore();
    g.lineJoin = 'round'; g.strokeStyle = 'rgb(255 255 255 / .75)'; g.lineWidth = 3; g.stroke(land);
    const fade = g.createLinearGradient(0, ART - 260, 0, ART);
    fade.addColorStop(0, 'rgb(23 23 27 / 0)'); fade.addColorStop(1, panel);
    g.fillStyle = fade; g.fillRect(0, ART - 260, W, 260);
    g.fillStyle = panel; g.fillRect(0, ART, W, H - ART);

    g.save();
    g.shadowColor = 'rgb(0 0 0 / .45)'; g.shadowBlur = 50;
    text('geoguessr wrapped', P, 150, '#ffffff', 600, 44);
    text(String(w.year), W - P, 150, '#ffffff', 600, 44, 'right');
    text('ranked duels only', P, 202, 'rgb(255 255 255 / .8)', 400, 32);
    text(def.big.value, W / 2, 1010, '#ffffff', 700, 230, 'center', W - 2 * P);
    text(def.big.label, W / 2, 1078, '#ffffff', 600, 50, 'center', W - 2 * P);
    g.restore();

    const colX = [P, W / 2 + 24], colW = W / 2 - P - 24;
    const rows = def.chart ? 2 : 3;
    def.stats.slice(0, rows * 2).forEach((s, i) => {
      const x = colX[i % 2], y = 1170 + Math.floor(i / 2) * 215;
      text(s.label, x, y, '#a2a2ae', 400, 34, 'left', colW);
      text(s.value, x, y + 78, palette.accent, 700, 68, 'left', colW);
      if (s.sub) text(s.sub, x, y + 124, '#a2a2ae', 400, 30, 'left', colW);
    });
    if (def.chart) {
      const top = 1610, chartH = 100, gap = 12, barW = (W - 2 * P - 11 * gap) / 12;
      const peak = Math.max(1, ...w.monthly.map(m => m.duels));
      w.monthly.forEach((m, i) => {
        const x = P + i * (barW + gap);
        g.fillStyle = m.duels ? palette.accent : '#34343c';
        const bh = m.duels ? Math.max(8, chartH * m.duels / peak) : 4;
        g.beginPath(); g.roundRect(x, top + chartH - bh, barW, bh, 6); g.fill();
        text(MONTH(Date.UTC(w.year, m.month, 1)).toLowerCase().slice(0, 1), x + barW / 2, top + chartH + 38, '#a2a2ae', 400, 26, 'center');
      });
    }

    const nick = (root.querySelector('#pt-nick')?.textContent || '').trim();
    text(nick || 'player', P, 1838, palette.accent, 700, 50, 'left', 560);
    if (code && isCountryCode(code)) text(plainCountry(code), P, 1884, '#a2a2ae', 400, 32, 'left', 560);
    text('generated by pinsight', W - P, 1884, '#a2a2ae', 400, 32, 'right');
    drawGrain(g, W, H);
    return canvas;
  }
  const nickSlug = () => (root.querySelector('#pt-nick')?.textContent || '').trim().replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40);
  async function saveCanvas(canvas, name) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1e4);
  }
  // preview carousel
  let wcards = [], wIndex = 0, wToken = 0;
  const wFileName = card => `${nickSlug() ? nickSlug() + '-' : ''}pinsight-wrapped-${wrappedYear}-${card.def.key}.png`;
  const SLIDE = 300;
  // halve the bitmap until it is about display size so the preview stays sharp, at the screen's pixel density
  function previewOf(full) {
    const target = Math.round(SLIDE * Math.max(1, window.devicePixelRatio || 1));
    let source = full;
    while (source.width / 2 >= target) {
      const half = document.createElement('canvas');
      half.width = Math.round(source.width / 2); half.height = Math.round(source.height / 2);
      const hg = half.getContext('2d');
      hg.imageSmoothingQuality = 'high';
      hg.drawImage(source, 0, 0, half.width, half.height);
      source = half;
    }
    const out = document.createElement('canvas');
    out.width = target; out.height = Math.round(target * full.height / full.width);
    const og = out.getContext('2d');
    og.imageSmoothingQuality = 'high';
    og.drawImage(source, 0, 0, out.width, out.height);
    return out;
  }
  async function redrawWrappedCard(i, token) {
    const card = wcards[i];
    const full = await drawWrappedCard(card.w, card.def, card.palette, card.seed);
    if (token !== wToken) return;
    const preview = previewOf(full);
    preview.className = 'pt-wcanvas';
    preview.setAttribute('aria-label', card.def.title);
    card.canvas = full;
    card.slide.querySelector('.pt-wcanvas').replaceWith(preview);
  }
  function showWrappedControls() {
    const card = wcards[wIndex];
    el('wdots').querySelectorAll('button').forEach((dot, i) => dot.classList.toggle('pt-on', i === wIndex));
    el('wpal').querySelectorAll('button').forEach(button => button.classList.toggle('pt-on', !!card && button.dataset.pal === card.palette));
    el('wcar').querySelectorAll('.pt-wslide').forEach((slide, i) => slide.classList.toggle('pt-on', i === wIndex));
  }
  async function buildWrappedShare(w) {
    const token = ++wToken;
    el('wshare').hidden = !w;
    if (!w) return;
    const defs = wrappedCardDefs(w);
    const seedBase = Math.floor(Math.random() * 1e6);
    wcards = defs.map((def, i) => ({ w, def, palette: def.palette, seed: seedBase + i * 101, canvas: null, slide: null }));
    wIndex = 0;
    el('wcar').innerHTML = wcards.map(card => `<figure class="pt-wslide"><figcaption>${card.def.title}</figcaption><div class="pt-wcanvas pt-wblank"></div></figure>`).join('');
    wcards.forEach((card, i) => { card.slide = el('wcar').children[i]; });
    el('wdots').innerHTML = wcards.map((card, i) => `<button type="button" data-dot="${i}" aria-label="${card.def.title}"></button>`).join('');
    el('wpal').innerHTML = WRAPPED_PALETTE_KEYS.map(key => `<button type="button" data-pal="${key}" aria-label="${key}" title="${key}" style="background:${WRAPPED_PALETTES[key].accent}"></button>`).join('');
    showWrappedControls();
    el('wcar').scrollLeft = 0;
    for (let i = 0; i < wcards.length; i++) {
      await redrawWrappedCard(i, token);
      if (token !== wToken) return;
      await new Promise(resolve => setTimeout(resolve));
    }
  }
  el('wcar').addEventListener('scroll', () => {
    const first = el('wcar').firstElementChild;
    if (!first) return;
    const step = first.getBoundingClientRect().width + 16;
    const i = Math.max(0, Math.min(wcards.length - 1, Math.round(el('wcar').scrollLeft / step)));
    if (i !== wIndex) { wIndex = i; showWrappedControls(); }
  }, { passive: true });
  const slideStep = () => (el('wcar').firstElementChild?.getBoundingClientRect().width || SLIDE) + 16;
  const goToSlide = i => el('wcar').scrollTo({ left: Math.max(0, Math.min(wcards.length - 1, i)) * slideStep(), behavior: 'smooth' });
  el('wdots').onclick = event => {
    const dot = event.target.closest('[data-dot]');
    if (dot) goToSlide(+dot.dataset.dot);
  };
  // drag with the mouse (touch already scrolls and snaps natively)
  let wDrag = null;
  el('wcar').addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    wDrag = { x: event.clientX, left: el('wcar').scrollLeft };
    el('wcar').classList.add('pt-drag');
    el('wcar').setPointerCapture(event.pointerId);
  });
  el('wcar').addEventListener('pointermove', event => {
    if (wDrag) el('wcar').scrollLeft = wDrag.left - (event.clientX - wDrag.x);
  });
  const endDrag = event => {
    if (!wDrag) return;
    const moved = event.clientX - wDrag.x;
    wDrag = null;
    el('wcar').classList.remove('pt-drag');
    const raw = el('wcar').scrollLeft / slideStep();
    goToSlide(Math.abs(moved) > 40 ? (moved < 0 ? Math.ceil(raw - 0.4) : Math.floor(raw + 0.4)) : Math.round(raw));
  };
  el('wcar').addEventListener('pointerup', endDrag);
  el('wcar').addEventListener('pointercancel', endDrag);
  el('wcar').addEventListener('dragstart', event => event.preventDefault());
  el('wpal').onclick = event => {
    const button = event.target.closest('[data-pal]');
    const card = wcards[wIndex];
    if (!button || !card) return;
    card.palette = button.dataset.pal;
    showWrappedControls();
    redrawWrappedCard(wIndex, wToken).catch(error => console.error('pinsight: wrapped card failed', error));
  };
  el('wshuffle').onclick = () => {
    const card = wcards[wIndex];
    if (!card) return;
    card.seed = Math.floor(Math.random() * 1e6);
    redrawWrappedCard(wIndex, wToken).catch(error => console.error('pinsight: wrapped card failed', error));
  };
  el('wsave').onclick = () => {
    const card = wcards[wIndex];
    if (card?.canvas) saveCanvas(card.canvas, wFileName(card)).catch(error => console.error('pinsight: wrapped save failed', error));
  };
  // one png with every card side by side
  el('wsave-all').onclick = () => {
    const cards = wcards.filter(card => card.canvas);
    if (!cards.length) return;
    const gap = 60, cw = cards[0].canvas.width, ch = cards[0].canvas.height;
    const sheet = document.createElement('canvas');
    sheet.width = cards.length * cw + (cards.length + 1) * gap;
    sheet.height = ch + 2 * gap;
    const sg = sheet.getContext('2d');
    sg.fillStyle = '#0e0e11'; sg.fillRect(0, 0, sheet.width, sheet.height);
    cards.forEach((card, i) => sg.drawImage(card.canvas, gap + i * (cw + gap), gap));
    saveCanvas(sheet, `${nickSlug() ? nickSlug() + '-' : ''}pinsight-wrapped-${wrappedYear}.png`).catch(error => console.error('pinsight: wrapped save failed', error));
  };
  el('wrapped-older').onclick = () => stepWrapped(-1);
  el('wrapped-newer').onclick = () => stepWrapped(1);

  const tabButtons = [...root.querySelectorAll('[role=tab]')];
  const tabScroll = {};
  function setTab(name, focus = false) {
    tab = name;
    for (const button of tabButtons) {
      const on = button.dataset.tab === name;
      button.setAttribute('aria-selected', on);
      button.tabIndex = on ? 0 : -1;
      el('panel-' + button.dataset.tab).hidden = !on;
      if (on && focus) button.focus();
    }
    if (name === 'wrapped') renderWrapped();
    scroller.scrollTop = tabScroll[name] || 0;
  }
  setTab(tab);
  el('tabs').onclick = event => {
    const button = event.target.closest('[role=tab]');
    if (button) { setTab(button.dataset.tab); savePrefs(); }
  };
  el('tabs').onkeydown = event => {
    const i = tabButtons.findIndex(button => button.dataset.tab === tab);
    const n = tabButtons.length;
    const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n, Home: 0, End: n - 1 }[event.key];
    if (next == null) return;
    event.preventDefault();
    setTab(tabButtons[next].dataset.tab, true);
    savePrefs();
  };
  scroller.addEventListener('scroll', () => { tabScroll[tab] = scroller.scrollTop; }, { passive: true });

  function setOptionsOpen(open) {
    el('opts').hidden = !open;
    el('gear').setAttribute('aria-expanded', open);
    el('gear').classList.toggle('pt-on', open);
    (open ? el('opts').querySelector('button:not(.pt-pclose),[tabindex]') : el('gear')).focus({ preventScroll: true });
  }
  el('gear').onclick = () => setOptionsOpen(el('opts').hidden);
  el('opts-close').onclick = () => setOptionsOpen(false);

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
    root.querySelectorAll('details.pt-info[open]').forEach(details => details.contains(event.target) || details.removeAttribute('open'));
    if (!el('opts').hidden && !event.target.closest('#pt-opts,#pt-gear')) setOptionsOpen(false);
    activate(event.target);
  });
  root.addEventListener('keydown', event => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('[role=button]:not(button)') && activate(event.target)) {
      event.preventDefault();
    }
  });

  const hoverRow = event => {
    const row = event.target.closest?.('[data-game],[data-country],[data-key]');
    lightDots(row && !row.closest('.pt-detail') && rowTest(row));
  };
  for (const [type, handler] of [['mouseover', hoverRow], ['focusin', hoverRow], ['mouseleave', () => lightDots(null)], ['focusout', () => lightDots(null)]]) {
    el('views').addEventListener(type, handler);
  }
  el('detail').addEventListener('mouseover', event => {
    const row = event.target.closest('[data-key]');
    lightDots(row && rowTest(row));
  });
  el('detail').addEventListener('mouseleave', () => lightDots(null));

  const toggleSort = th => {
    sortDir = sortBy === th.dataset.s ? -sortDir : 1;
    sortBy = th.dataset.s;
    tablePage = 0;
    renderCountryTable();
    savePrefs();
  };
  root.querySelectorAll('th[data-s]').forEach(th => {
    th.tabIndex = 0;
    th.onclick = () => toggleSort(th);
    th.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggleSort(th);
      }
    };
  });

  const commitOnEnter = input => input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      input.blur();
    }
  });
  commitOnEnter(el('below'));
  commitOnEnter(el('n'));
  el('below').onchange = () => {
    const n = Math.round(+el('below').value);
    if (n > 0) { practiceBelow = n; savePrefs(); }
    practicePage = 0;
    renderPractice();
  };
  el('n').onchange = () => {
    const n = Math.round(+el('n').value);
    if (n > 0) { practiceCount = n; savePrefs(); }
    renderPractice();
  };

  // exports, backups, csv & options
  function downloadText(name, text, type) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type }));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1e4);
  }
  const downloadJson = (name, object) => downloadText(name, JSON.stringify(object), 'application/json');
  const csvCell = value => (value == null ? '' : /[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value));
  const toCsv = (header, rows) => [header, ...rows].map(row => row.map(csvCell).join(',')).join('\n') + '\n';
  const isoTime = seconds => new Date(seconds * 1e3).toISOString().replace('.000', '');

  const practiceMap = () => {
    const order = dateFmt === 'auto'
      ? new Intl.DateTimeFormat(undefined).formatToParts(new Date(2026, 10, 30)).map(part => part.type).filter(t => ['day', 'month', 'year'].includes(t))
      : dateFmt === 'dmy'
        ? ['day', 'month', 'year']
        : dateFmt === 'ymd'
          ? ['year', 'month', 'day']
          : ['month', 'day', 'year'];
    const stamp = seconds => {
      const d = new Date(seconds * 1e3);
      const two = x => String(x).padStart(2, '0');
      const part = {
        day: two(d.getUTCDate()),
        month: two(d.getUTCMonth() + 1),
        year: order[0] === 'year' ? d.getUTCFullYear() : two(d.getUTCFullYear() % 100),
      };
      return order.map(type => part[type]).join('/');
    };
    const times = worst.map(round => round.time);
    const source = practiceSource === 'below' ? 'Under ' + practiceBelow : practiceSource === 'bookmarked' ? 'Bookmarked' : 'Worst';
    const label = { moving: 'Moving', nm: 'NM', nmpz: 'NMPZ' }[mode] || 'All modes';
    const dates = times.length ? `${stamp(Math.min(...times))} - ${stamp(Math.max(...times))}` : 'no rounds';
    const name = `${label} ${source} ${worst.length} (${dates})`;
    return {
      name,
      coordinates: worst.map(round => ({
        lat: round.lat, lng: round.lng, heading: round.heading, pitch: round.pitch, zoom: round.zoom, panoId: round.pano,
      })),
    };
  };

  el('export').onclick = () => {
    const { name, coordinates } = practiceMap();
    downloadJson(`${name.replace(/\//g, '-')}.json`, { name, customCoordinates: coordinates });
  };
  el('make').onclick = () => {
    const { name, coordinates } = practiceMap();
    send({ pt: 'makeMap', name, coordinates });
  };
  el('maps-list').onclick = event => {
    const rm = event.target.closest('[data-rmmap]');
    if (rm) {
      const id = rm.dataset.rmmap;
      if (editingMapId === id) editingMapId = '';
      delete savedMaps[id];
      send({ pt: 'removeMap', id });
      return renderSavedMaps();
    }
    const edit = event.target.closest('[data-editmap]');
    if (edit) {
      editingMapId = edit.dataset.editmap;
      return renderSavedMaps();
    }
    if (event.target.closest('[data-cancelmap]')) {
      editingMapId = '';
      return renderSavedMaps();
    }
  };
  el('maps-list').onsubmit = event => {
    const form = event.target.closest('[data-savemap]');
    if (!form) return;
    event.preventDefault();
    const id = form.dataset.savemap;
    const name = form.name.value.trim().slice(0, 120);
    if (!name) return;
    savedMaps[id] = name;
    editingMapId = '';
    send({ pt: 'addMap', id, name });
    renderSavedMaps();
  };
  el('addmap-form').onsubmit = event => {
    event.preventDefault();
    const raw = el('addmap-id').value.trim();
    const urlMatch = raw.match(/geoguessr\.com\/maps\/([\w-]+)/i);
    const id = (urlMatch ? urlMatch[1] : raw).toLowerCase();
    if (!/^[\w-]{1,80}$/.test(id)) {
      return send({ pt: 'toast', text: 'paste a geoguessr map url or map id.' });
    }
    const customName = el('addmap-name').value.trim();
    savedMaps[id] = customName || savedMaps[id] || id;
    send({ pt: 'addMap', id, name: customName });
    el('addmap-id').value = '';
    el('addmap-name').value = '';
    renderSavedMaps();
    send({ pt: 'toast', text: 'map added to pinsight' });
  };
  el('backup').onclick = () => downloadJson(`pinsight-${new Date().toISOString().slice(0, 10)}.json`, {
    ...data.backup, exportedAt: Date.now(), R: data.R, E: data.E, U: data.U, bookmarks: [...bookmarks], maps: savedMaps,
  });
  el('backup').disabled = !rounds.length;

  el('csv-rounds').onclick = () => downloadText(`pinsight-rounds-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(
    ['time_utc', 'mode', 'map', 'country', 'guess_country', 'score', 'km', 'seconds', 'vs_opponent', 'guessed_first', 'duel_won', 'lat', 'lng', 'guess_lat', 'guess_lng', 'pano', 'game_id'],
    rounds.map(round => [
      isoTime(round.time), round.mode, round.map, round.country, round.guessCountry, round.score, round.km,
      round.seconds, round.vs, duelRoundOf(round)?.first, duelOf[round.gameId] ? +!!duelOf[round.gameId].win : null,
      round.lat, round.lng, round.guessLat, round.guessLng, round.pano, round.gameId,
    ]),
  ), 'text/csv');

  el('csv-duels').onclick = () => downloadText(`pinsight-duels-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(
    ['time_utc', 'mode', 'map', 'won', 'rounds', 'seconds', 'avg_score', 'my_rating', 'their_rating', 'their_country', 'mode_rating_before', 'mode_rating_after', 'overall_before', 'overall_after', 'game_id'],
    duels.map(duel => {
      const rating = ratingOf[duel.gameId] || {};
      const list = roundsOf[duel.gameId] || [];
      return [
        isoTime(duel.time), duel.mode, duel.map, +!!duel.win, duel.rounds.length, duel.seconds,
        list.length ? Math.round(mean(list.map(r => r.score))) : null,
        duel.myRating ?? rating.ratingBefore, duel.theirRating ?? rating.theirRating, duel.theirCountry,
        rating.modeRatingBefore, rating.modeRatingAfter, rating.ratingBefore, rating.ratingAfter, duel.gameId,
      ];
    }),
  ), 'text/csv');
  el('csv-rounds').disabled = el('csv-duels').disabled = !rounds.length;

  const showHotkey = () => {
    el('hotkey').textContent = data.hotkey === ' ' ? 'space' : data.hotkey;
    el('close').title = `close (${data.hotkey}, esc)`;
  };
  showHotkey();

  let stopCapture = null;
  el('hotkey').onclick = () => {
    if (stopCapture) return stopCapture();
    el('hotkey').textContent = 'press a key…';
    el('hotkey').classList.add('pt-on');
    const captureKey = event => {
      if (closed || root.classList.contains('pt-away')) return stopCapture();
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        data.hotkey = event.key;
        send({ pt: 'hotkey', key: event.key });
      }
      stopCapture();
    };
    stopCapture = () => {
      removeEventListener('keydown', captureKey, true);
      el('hotkey').removeEventListener('blur', stopCapture);
      stopCapture = null;
      el('hotkey').classList.remove('pt-on');
      showHotkey();
    };
    addEventListener('keydown', captureKey, true);
    el('hotkey').addEventListener('blur', stopCapture);
  };

  const confirmFirst = (button, question, action) => {
    let resetTimer = null;
    button.onclick = () => {
      if (!button.classList.contains('pt-arm')) {
        const label = button.textContent;
        button.classList.add('pt-arm');
        button.textContent = question;
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          if (button.isConnected) {
            button.classList.remove('pt-arm');
            button.textContent = label;
          }
        }, 4000);
        return;
      }
      clearTimeout(resetTimer);
      button.classList.remove('pt-arm');
      action();
    };
  };
  confirmFirst(el('wipe'), 'confirm', () => send({ pt: 'deleteLocal' }));
  el('wipe').disabled = !data.R.length && !data.E.length;
  el('forget').onclick = () => {
    send({ pt: 'retrySkipped' });
    el('forget').textContent = 'done';
    el('forget').disabled = true;
  };
  el('restore').onchange = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    let backup = null;
    try { backup = JSON.parse(await file.text()); } catch {}
    if (!Array.isArray(backup?.R)) {
      return send({ pt: 'toast', text: "that doesn't look like a pinsight backup. load the .json from your data → json." });
    }
    send({
      pt: 'restore',
      format: backup.format,
      accountId: backup.accountId,
      nick: backup.nick,
      R: backup.R,
      E: backup.E,
      U: backup.U,
      bookmarks: backup.bookmarks,
      maps: backup.maps,
    });
  };
  el('stored').textContent = `${count(duels.length, 'ranked duel')} · ${count(rounds.length, 'round')}`;

  // external libraries & shared maplibre singleton
  if (!document.getElementById('pt-font') && document.head) {
    document.head.append(Object.assign(document.createElement('link'), { id: 'pt-font', rel: 'stylesheet', href: CDN.font }));
  }
  if (!document.getElementById('pt-mapcss') && !document.getElementById('pt-lib-mapcss')) {
    document.head.append(Object.assign(document.createElement('link'), { id: 'pt-mapcss', rel: 'stylesheet', href: CDN.maplibreCss }));
  }

  const chartJs = window.Chart ? Promise.resolve() : loadScript(CDN.chartJs);
  const maplibreJs = window.maplibregl ? Promise.resolve() : loadScript(CDN.maplibreJs);

  const applyTheme = () => {
    Chart.defaults.color = token('muted');
    Chart.defaults.borderColor = 'transparent';
    Chart.defaults.font.family = '"Geist Variable", system-ui';
    forgetCharts();
    renderAll();
  };

  chartJs.then(() => {
    applyTheme();
    const font = '500 12px "Geist Variable"';
    if (!document.fonts.check(font)) document.fonts.load(font).then(applyTheme).catch(() => {});
  }, () => {
    root.classList.remove('pt-loading');
    el('stat').textContent = "charts didn't load. you might be offline, or something blocked them.";
  }).catch(showLoadError);

  maplibreJs.then(async () => {
    if (closed) return;
    if (!window.__pinsightMap) {
      const container = document.createElement('div');
      container.style.cssText = 'position:absolute;inset:0';
      el('gmap').append(container);
      const newMap = new maplibregl.Map({
        container,
        style: mapStyle(),
        center: [10, 20],
        zoom: 1.2,
        minZoom: 0.5,
        dragRotate: false,
        pitchWithRotate: false,
        attributionControl: { compact: true },
      });
      let omtLoaded = false;
      newMap.on('sourcedata', e => {
        if (e.sourceId === 'omt' && e.isSourceLoaded) omtLoaded = true;
      });
      newMap.on('error', e => {
        if (!omtLoaded && offlineWorld && (!e?.sourceId || e.sourceId === 'omt') && newMap.getLayer('offline-land')) {
          newMap.setPaintProperty('land', 'background-color', token('map-water'));
          newMap.setLayoutProperty('offline-land', 'visibility', 'visible');
          newMap.setLayoutProperty('offline-borders', 'visibility', 'visible');
        }
      });
      newMap.touchZoomRotate.disableRotation();
      const shared = (window.__pinsightMap = { container, map: newMap, pick: null, hover: null });
      const setHover = (id, on) => newMap.setFeatureState({ source: 'pts', id }, { hover: on });
      const hit = ({ x, y }) => {
        let best = null;
        let bestDistance = Infinity;
        for (const feature of newMap.queryRenderedFeatures([[x - 6, y - 6], [x + 6, y + 6]], { layers: ['dots'] })) {
          const at = newMap.project(feature.geometry.coordinates);
          const distance = (at.x - x) ** 2 + (at.y - y) ** 2;
          if (distance < bestDistance) {
            best = feature;
            bestDistance = distance;
          }
        }
        return best;
      };
      newMap.on('click', event => {
        const feature = hit(event.point);
        if (feature) shared.pick?.(feature.id);
        else shared.clear?.();
      });
      newMap.on('styleimagemissing', event => {
        const number = /^pt-n(\d+)$/.exec(event.id)?.[1];
        if (number && !newMap.hasImage(event.id)) {
          const canvas = Object.assign(document.createElement('canvas'), { width: 36, height: 36 });
          const context = canvas.getContext('2d');
          context.font = '600 21px "Geist Variable", system-ui, sans-serif';
          context.textAlign = 'center';
          context.textBaseline = 'middle';
          context.fillStyle = '#141418';
          context.fillText(number, 18, 19.5);
          return newMap.addImage(event.id, context.getImageData(0, 0, 36, 36), { pixelRatio: 2 });
        }
        if (event.id !== 'pt-star' || newMap.hasImage('pt-star')) return;
        const size = 44;
        const canvas = Object.assign(document.createElement('canvas'), { width: size, height: size });
        const context = canvas.getContext('2d');
        const star = new Path2D(/ d="([^"]+)"/.exec(ICON.star)[1]);
        context.translate(4, 4);
        context.scale(1.5, 1.5);
        context.fillStyle = token('p-gold');
        context.fill(star);
        context.lineJoin = 'round';
        context.lineWidth = 2;
        context.strokeStyle = '#fff';
        context.stroke(star);
        newMap.addImage('pt-star', context.getImageData(0, 0, size, size), { pixelRatio: 2 });
      });
      const hover = id => {
        if (shared.hover !== id) {
          if (shared.hover != null) setHover(shared.hover, false);
          if (id != null) setHover(id, true);
          shared.hover = id;
          shared.hovered?.(id);
        }
        newMap.getCanvas().style.cursor = id == null ? '' : 'pointer';
      };
      newMap.on('mousemove', event => hover(hit(event.point)?.id ?? null));
      newMap.on('mouseout', () => hover(null));
    } else {
      el('gmap').append(window.__pinsightMap.container);
      window.__pinsightMap.map.resize();
    }

    map = window.__pinsightMap.map;
    window.__pinsightMap.app = appId;
    window.__pinsightMap.pick = i => mapRounds[i] && pickRound(mapRounds[i]);
    window.__pinsightMap.hovered = i => lightRows(mapRounds[i]);
    window.__pinsightMap.clear = () => { if (!el('detail').classList.contains('pt-idle')) deselect(); };

    await new Promise(resolve => {
      const wait = () => (map.getSource('pts') ? resolve() : setTimeout(wait, 30));
      wait();
    });
    if (!closed) {
      put('pts', mapPoints);
      drawSelection();
    }
  }, () => {
    mapNote = "the map didn't load. you might be offline, or something blocked it.";
    el('stat').textContent = mapNote;
    el('gmap').innerHTML = `<div class="pt-empty"><div class="pt-lg">map's off</div><p class="pt-muted">${mapNote}</p></div>`;
  });
}

// --- 21. dashboard markup & styles ---
const HTML = `
<div class="pt-loader" role="status"><span class="pt-spin"></span>loading your duels…</div>
<div class="pt-app">
  <header class="pt-top">
    <div class="pt-brand"><span class="pt-logo">pinsight</span><span class="pt-slash">/</span><span id="pt-nick"></span></div>
    <div class="pt-row">
      <button class="pt-chip pt-off" type="button" id="pt-log" title="pinsight isn't saving your duels as you play. click to turn it back on" hidden>auto import off</button>
      <div class="pt-syncwrap"><button class="pt-chip" id="pt-syncchip" aria-haspopup="dialog" aria-expanded="false"></button>
        <div class="pt-pop" id="pt-syncpop" role="dialog" aria-label="sync" hidden><header class="pt-ch"><h3>sync <span class="pt-meta">· optional</span></h3><button class="pt-pclose" type="button" id="pt-sync-close" aria-label="close sync" title="close (esc)">${icon('x')}</button></header><div class="pt-syncbox" id="pt-sync"></div></div></div>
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
        <button type="button" role="tab" data-tab="overview" id="pt-tab-overview" aria-controls="pt-panel-overview">overview</button><button type="button" role="tab" data-tab="countries" id="pt-tab-countries" aria-controls="pt-panel-countries">countries</button><button type="button" role="tab" data-tab="calendar" id="pt-tab-calendar" aria-controls="pt-panel-calendar">calendar</button><button type="button" role="tab" data-tab="practice" id="pt-tab-practice" aria-controls="pt-panel-practice">practice</button><button type="button" role="tab" data-tab="wrapped" id="pt-tab-wrapped" aria-controls="pt-panel-wrapped">wrapped</button>
      </div><span class="pt-meta tabular pt-stat" id="pt-stat" role="status">loading…</span></div>
      <div class="pt-scroller" tabindex="-1">

      <div class="pt-panel" role="tabpanel" id="pt-panel-overview" aria-labelledby="pt-tab-overview">
        <article class="pt-card">
          <header class="pt-ch"><h3 id="pt-elo-title">ranked rating</h3><span class="pt-tag" id="pt-elo-tag" hidden title="a rating line over some of your duels means nothing, so this follows the mode and period only">all results</span></header>
          <div class="pt-row pt-base"><div class="pt-xl tabular" id="pt-elo-now">–</div><div class="pt-muted tabular" id="pt-elo-d"></div></div>
          <div class="pt-duo" id="pt-elo-foot"></div>
        </article>
        <article class="pt-card pt-kpis" id="pt-stats"></article>
        <article class="pt-card" id="pt-time"></article>
        <article class="pt-card">
          <header class="pt-ch"><div class="pt-row pt-titled"><h3>progress</h3><details class="pt-info"><summary aria-label="about this chart" title="about this chart">${icon('info')}</summary><div class="pt-tip">
              <p><b>by duel</b> spaces each duel evenly; <b>by time</b> spaces points by actual date and time so you can see where good and bad days fall.</p>
              <p><b>dotted lines</b> mean your rating changed between two duels, usually from decay, a new season, or a duel pinsight missed. it doesn't count as a win or loss.</p></div></details>
              <span class="pt-tag" id="pt-prog-tag" hidden title="a rating line over some of your duels means nothing, so this follows the mode and period only">all results</span></div>
            <div class="pt-row"><div class="pt-seg pt-sm" role="group" aria-label="x-axis scale" title="space points evenly by duel/round, or by actual date and time"><button type="button" data-progscale="order">by duel</button><button type="button" data-progscale="time">by time</button></div>
              <div class="pt-seg pt-sm"><button type="button" data-prog="rating">mode rating</button><button type="button" data-prog="overall">overall</button><button type="button" data-prog="score">avg score</button><button type="button" data-prog="winrate">win rate</button></div></div></header>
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
          <div class="pt-tablewrap pt-months"><table><thead><tr><th>month</th><th class="pt-num">duels</th><th class="pt-num" title="time spent in duels that month">time</th><th class="pt-num">won</th><th class="pt-num" title="your rating at the start and the end of the month">rating</th><th class="pt-num">peak</th><th class="pt-num" title="average round score">avg</th></tr></thead><tbody id="pt-months" data-list></tbody></table></div>
        </article>
      </div>

      <div class="pt-panel" role="tabpanel" id="pt-panel-wrapped" aria-labelledby="pt-tab-wrapped" hidden>
        <article class="pt-card">
          <header class="pt-ch"><h3>your year</h3><div class="pt-row"><span class="pt-tag" title="ignores the mode and period above, and counts days in utc">every mode · utc year</span>
            <div class="pt-seg pt-stepper"><button type="button" id="pt-wrapped-older" aria-label="earlier year" title="earlier year">${icon('chevron-left')}</button><span class="pt-mname tabular" id="pt-wrapped-year" aria-live="polite"></span><button type="button" id="pt-wrapped-newer" aria-label="later year" title="later year">${icon('chevron-right')}</button></div></div></header>
          <div class="pt-whero" id="pt-wrapped-hero"></div>
          <p class="pt-meta">ranked duels only. covers the duels pinsight has saved.</p>
        </article>
        <article class="pt-card" id="pt-wshare" hidden>
          <header class="pt-ch"><h3>share</h3><div class="pt-row"><button type="button" class="pt-btn pt-sm pt-sec" id="pt-wshuffle" title="redraw the art on this card">shuffle art</button><button type="button" class="pt-btn pt-sm pt-sec" id="pt-wsave-all" title="download every card side by side in one png">save all</button><button type="button" class="pt-btn pt-sm" id="pt-wsave" title="download this card as a png">save this card</button></div></header>
          <div class="pt-wcar" id="pt-wcar" tabindex="0" aria-label="share cards, swipe or scroll sideways"></div>
          <div class="pt-wctl"><div class="pt-wdots" id="pt-wdots"></div><div class="pt-wpal" id="pt-wpal" role="group" aria-label="color scheme for this card"></div></div>
        </article>
        <div class="pt-panel" id="pt-wrapped"></div>
      </div>

      <div class="pt-panel" role="tabpanel" id="pt-panel-practice" aria-labelledby="pt-tab-practice" hidden>
        <article class="pt-card">
          <header class="pt-ch"><h3>practice map</h3><div class="pt-seg pt-sm"><button type="button" data-practice="worst">worst rounds</button><button type="button" data-practice="below">under a score</button><button type="button" data-practice="bookmarked">bookmarked</button></div></header>
          <p class="pt-note" id="pt-practice-note"></p>
          <div class="pt-row pt-practicebar"><label class="pt-field" id="pt-below-field" hidden><span class="pt-meta">under</span><input id="pt-below" type="number" value="2000" min="1" max="5000" step="100" aria-label="export rounds scoring under"></label><label class="pt-field"><input id="pt-n" type="number" value="50" min="1" aria-label="how many rounds"><span class="pt-meta">of <span id="pt-n-max"></span></span></label>
            <button class="pt-btn pt-sm" type="button" id="pt-export">export map</button><button class="pt-btn pt-sm pt-sec" type="button" id="pt-make" title="creates the map in your geoguessr map maker and publishes it">create on geoguessr</button><div class="pt-pager" id="pt-pr-pages" hidden></div></div>
          <div id="pt-practice" data-list></div>
          <details class="pt-note pt-howto"><summary>how it works</summary>
            <p>1. <b>create on geoguessr</b> makes and publishes the map in your account for you (a new map each time; delete old ones in your map maker). or <b>export map</b>, import it in the geoguessr map maker, and paste its link below.</p>
            <p>2. practice maps are recognized strictly by their <b>map id</b>, so you can rename them to whatever you want. enabled maps show a <b>pinsight enabled</b> badge on their map page.</p>
            <p>3. play it as a normal solo game or challenge. after each guess, a card shows where you guessed on that same spot in your duels, with the score, the distance and how long it took. nothing shows before you guess.</p>
            <p>nothing is stored or uploaded for practice: it uses the duels already saved here, and the game data geoguessr already sends your browser (read as it arrives, like learnable meta does). a spot you never guessed in a ranked duel (or one logged before guesses were saved) shows no card.</p>
          </details>
        </article>
        <article class="pt-card">
          <header class="pt-ch"><h3>your practice maps</h3><span class="pt-meta tabular" id="pt-maps-count"></span></header>
          <p class="pt-note">any map here shows the practice card whenever you hit a repeat location from your duels (matched by map id, synced to the cloud if signed in). paste any geoguessr map id or url below.</p>
          <div id="pt-maps-list"></div>
          <form class="pt-row pt-addmap" id="pt-addmap-form">
            <input class="pt-input" id="pt-addmap-id" type="text" placeholder="paste geoguessr map url or id…" aria-label="map url or id" required>
            <input class="pt-input" id="pt-addmap-name" type="text" placeholder="label (optional)" aria-label="map label">
            <button class="pt-btn pt-sm pt-sec" type="submit">add map</button>
          </form>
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
            <div class="pt-seg pt-sm"><button type="button" data-datefmt="auto">auto</button><button type="button" data-datefmt="mdy">m/d/y</button><button type="button" data-datefmt="dmy">d/m/y</button><button type="button" data-datefmt="ymd">y/m/d</button></div></div>
          <div class="pt-set"><div><h3>wrapped map</h3><p class="pt-note">the shape behind your wrapped cards: your country, or the whole world. falls back to the world if geoguessr has no country for you.</p></div>
            <div class="pt-seg pt-sm"><button type="button" data-wmap="country">my country</button><button type="button" data-wmap="world">world</button></div></div>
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
          <button class="pt-mapbtn" type="button" id="pt-map-reset" title="recenter map">reset view</button>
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
@supports not selector(::-webkit-scrollbar){#pt *{scrollbar-width:thin;scrollbar-color:var(--line-strong) transparent}}
#pt ::-webkit-scrollbar{width:10px;height:10px}#pt ::-webkit-scrollbar-track,#pt ::-webkit-scrollbar-corner{background:transparent}
#pt ::-webkit-scrollbar-thumb{border:3px solid transparent;border-radius:999px;background:var(--line-strong) padding-box}
#pt ::-webkit-scrollbar-thumb:hover{background:var(--subtle) padding-box}
#pt :is(button,input,select,textarea){font-family:inherit;line-height:normal}
#pt [hidden]{display:none!important}
#pt.pt-cb{--p-mint:#3fa9ff;--p-pink:#ff9330;--pos:#3fa9ff;--wrong:#ff9330;--miss-country:#b49bff;--mode-moving:#c3cedb}
#pt.pt-away{visibility:hidden;pointer-events:none;backdrop-filter:none;opacity:0}
#pt.pt-away *,#pt.pt-away *::before,#pt.pt-away *::after{visibility:hidden!important}
#pt .pt-loader{display:none;position:absolute;z-index:30;top:50%;left:50%;transform:translate(-50%,-50%);align-items:center;gap:10px;height:var(--h);padding:0 16px;
  border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);box-shadow:var(--sh);font-size:13px;font-weight:500;color:var(--muted)}
#pt.pt-failed .pt-loader{display:flex;flex-direction:column;align-items:flex-start;gap:4px;height:auto;max-width:440px;padding:14px 16px;color:var(--fg)}
#pt.pt-failed .pt-loader small{font-size:12px;font-weight:400;color:var(--subtle)}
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
#pt .pt-app{position:absolute;inset:0;display:grid;grid-template-rows:auto auto minmax(0,1fr);gap:12px;padding:16px 16px 16px}
#pt .pt-body{display:grid;grid-template-columns:clamp(540px,44vw,740px) minmax(0,1fr);gap:12px;min-height:0}
#pt .pt-views{position:relative;display:flex;flex-direction:column;gap:10px;min-width:0;min-height:0;container:views/inline-size}
#pt .pt-scroller{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;outline:none;container-type:inline-size;margin-right:-6px;padding-right:2px}
#pt .pt-panel{display:flex;flex-direction:column;gap:12px;padding-bottom:8px}

#pt .pt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
#pt .pt-practicebar .pt-pager{margin-left:auto}
#pt .pt-mrow{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px;margin:0 -8px;border-radius:var(--r-inner);border-top:1px solid var(--line)}
#pt .pt-mrow:first-child{border-top-color:transparent}
#pt .pt-mrow:hover{background:var(--wash)}
#pt .pt-mrow .pt-mono{font-family:ui-monospace,monospace}
#pt .pt-macts{flex:none;flex-wrap:nowrap;gap:6px}
#pt .pt-medit .pt-input{height:28px;padding:0 10px;font-size:12px;border-radius:var(--r-in);flex:1}
#pt .pt-addmap{flex-wrap:nowrap;margin-top:4px}
#pt .pt-addmap .pt-input{height:30px;padding:0 10px;font-size:12px;border-radius:var(--r-in);flex:1}
#pt .pt-addmap #pt-addmap-name{max-width:160px;flex:0 1 160px}
#pt .pt-base{align-items:baseline;gap:12px}
#pt .pt-foot2{justify-content:space-between;margin-top:auto}
#pt .pt-field{display:flex;align-items:center;gap:8px}

/* header + filter bar */
#pt .pt-top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px 16px;position:relative;z-index:25}
#pt .pt-syncwrap{position:relative}
#pt .pt-pop{position:absolute;top:calc(100% + 8px);right:0;width:min(340px,calc(100vw - 32px));display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:var(--r-card);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh)}
#pt .pt-pop>.pt-ch{position:relative;padding-right:32px}#pt .pt-pop .pt-pclose{top:-3px;right:-4px}
#pt .pt-brand{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:20px;font-weight:600;letter-spacing:-.03em}
#pt .pt-slash{color:var(--subtle);font-weight:400}
#pt #pt-nick{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-weight:500}
#pt .pt-scope{position:relative;z-index:20;display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap;padding:6px;border-radius:var(--r-card);background:var(--surface);border:1px solid var(--line);box-shadow:var(--sh)}
#pt .pt-period{gap:6px;flex-wrap:nowrap}
#pt .pt-filters{gap:6px;flex-wrap:nowrap}#pt .pt-clearbtn{height:var(--h);padding:0 14px;border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);color:var(--fg);font:inherit;font-size:13px;font-weight:500;cursor:pointer}#pt .pt-clearbtn:hover{background:var(--hover)}#pt .pt-clearbtn:focus-visible{outline:2px solid var(--p-lav);outline-offset:2px}#pt .pt-filters .pt-seg button{padding:0 9px}#pt .pt-period .pt-seg:first-child button{padding:0 9px}
#pt .pt-tabbar{display:flex;align-items:center;gap:12px;flex:none;border-bottom:1px solid var(--line)}
#pt .pt-stat{margin-left:auto;padding-right:4px;white-space:nowrap}
#pt .pt-tag{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;border:1px dashed var(--line-strong);font-size:11px;font-weight:500;color:var(--subtle);white-space:nowrap;cursor:help}
#pt .pt-tabs{display:flex;gap:2px;min-width:0;overflow-x:auto;scrollbar-width:none}
#pt .pt-tabs [role=tab]{flex:none;height:34px;padding:0 9px;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;background:none;color:var(--subtle);font-size:13px;font-weight:500;cursor:pointer}
#pt .pt-tabs [role=tab]:hover{color:var(--fg)}
#pt .pt-tabs [aria-selected=true]{color:var(--fg);border-bottom-color:var(--accent)}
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
#pt .pt-btn.pt-mono{font-family:ui-monospace,monospace;min-width:64px}#pt .pt-btn.pt-mono.pt-on{border-color:var(--accent);color:var(--muted)}
#pt .pt-foot{display:flex;flex-direction:column;gap:4px;padding:8px 0;font-size:12px;color:var(--subtle);text-align:center}#pt .pt-foot a{color:var(--muted)}
#pt .pt-settings{gap:0;padding:4px 20px}
#pt .pt-set{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-top:1px solid var(--line)}
#pt .pt-set:first-child{border-top:0}
#pt .pt-sh{padding:16px 0 4px}
#pt .pt-sh+.pt-set{border-top:0}
#pt .pt-emptybox{display:grid;place-items:center;min-height:72px;padding:16px;border:1px solid var(--line);border-radius:var(--r-inner);background:var(--wash);font-size:13px;color:var(--subtle);text-align:center}
#pt .pt-set h3{font-size:14px;font-weight:500;color:var(--fg);margin-bottom:2px}
#pt .pt-set>div:first-child{flex:1;min-width:0}#pt .pt-set>.pt-row{flex:none;flex-wrap:nowrap}
#pt .pt-set>.pt-btn{flex:none;min-width:88px}#pt .pt-set .pt-row .pt-btn{flex:none}
#pt .pt-set input[type=number]{height:30px;width:64px;border-radius:var(--r-in)}
#pt .pt-btn.pt-danger-btn{background:transparent;color:var(--wrong);border:1px solid color-mix(in srgb,var(--wrong) 35%,transparent)}
#pt .pt-btn.pt-danger-btn:hover,#pt .pt-btn.pt-danger-btn.pt-arm{background:var(--wrong);color:var(--surface)}
#pt .pt-muted{font-size:14px;color:var(--muted)}
#pt .pt-note{font-size:12px;color:var(--subtle)}
#pt .pt-howto{margin-top:12px}#pt .pt-howto summary{cursor:pointer}#pt .pt-howto p{margin:6px 0 0}#pt .pt-howto code{font-family:ui-monospace,monospace}
#pt .pt-muted b{color:var(--fg);font-weight:500}
#pt .tabular,#pt td{font-variant-numeric:tabular-nums}
#pt .pt-pos{color:var(--pos)}#pt .pt-neg{color:var(--wrong)}#pt .pt-dim{color:var(--subtle)}

/* controls */
#pt .pt-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:var(--h);padding:0 16px;border-radius:var(--r-ctl);border:0;cursor:pointer;
  font-size:13px;font-weight:500;letter-spacing:-.01em;background:var(--accent);color:var(--accent-fg);text-decoration:none;white-space:nowrap;
  transition:transform .15s cubic-bezier(.2,0,0,1),background .15s}
#pt .pt-btn:hover{background:var(--accent-hover)}
#pt .pt-btn:disabled{opacity:.45;cursor:not-allowed}
#pt .pt-btn.pt-sm{height:30px;padding:0 12px;font-size:12px;border-radius:var(--r-in)}
#pt .pt-btn.pt-sec{background:var(--raised);color:var(--fg);border:1px solid var(--line)}
#pt .pt-btn.pt-sec:hover{background:var(--hover)}
#pt .pt-btn:active,#pt .pt-chip:active,#pt .pt-iconbtn:active,#pt .pt-mapbtn:active{transform:scale(.97)}
#pt .pt-chip{display:inline-flex;align-items:center;gap:8px;height:var(--h);padding:0 14px 0 28px;border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);
  color:var(--fg);font-size:13px;font-weight:500;cursor:pointer;position:relative}
#pt .pt-chip::before{content:"";position:absolute;left:12px;top:50%;width:8px;height:8px;margin-top:-4px;border-radius:50%;background:var(--pos)}
#pt .pt-chip.pt-off::before{background:var(--subtle)}
#pt .pt-chip:hover,#pt .pt-iconbtn:hover,#pt .pt-mapbtn:hover{background:var(--hover);color:var(--fg)}
#pt .pt-iconbtn{display:inline-grid;place-items:center;width:var(--h);height:var(--h);padding:0;border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);color:var(--muted);cursor:pointer}
#pt .pt-mapbtn{display:inline-flex;align-items:center;height:var(--h);padding:0 12px;border-radius:var(--r-ctl);border:1px solid var(--line);background:var(--raised);color:var(--muted);
  font-size:12px;font-weight:500;cursor:pointer;box-shadow:var(--sh);white-space:nowrap}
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
#pt .pt-danger:hover,#pt .pt-danger.pt-arm{color:var(--wrong)}
#pt :is(.pt-btn,.pt-seg button,.pt-chip,.pt-iconbtn,.pt-mapbtn,.pt-link,.pt-pill,.pt-pager button,.pt-pclose,.pt-drow,.pt-crow,th,summary,[role=tab]):focus-visible{outline:2px solid var(--p-lav);outline-offset:2px}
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
#pt #pt-time{padding:4px 0}#pt #pt-time>.pt-ch{padding:10px 20px 0;margin:0}
#pt .pt-timegrid{display:grid;grid-template-columns:repeat(5,1fr)}
#pt .pt-timegrid .pt-kpi{padding:14px 20px;border-top:0}
@container (max-width:700px){#pt .pt-timegrid{grid-template-columns:repeat(2,1fr)}#pt .pt-timegrid .pt-kpi:nth-child(n){border-left:0;border-top:1px solid var(--line)}#pt .pt-timegrid .pt-kpi:nth-child(even){border-left:1px solid var(--line)}#pt .pt-timegrid .pt-kpi:nth-child(-n+2){border-top:0}}
#pt .pt-timegrid .pt-kpi:not(:first-child){border-left:1px solid var(--line)}
#pt .pt-kpi .pt-meta{min-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#pt .pt-seg.pt-sm{height:30px;padding:2px}#pt .pt-seg.pt-sm button{height:24px;padding:0 10px;font-size:12px}

/* activity */
#pt .pt-calm{display:grid;grid-template-columns:repeat(53,1fr);gap:2px;font-size:11px;color:var(--subtle);height:16px}
#pt .pt-calm span{white-space:nowrap}
#pt .pt-cal{display:grid;grid-template-rows:repeat(7,auto);grid-auto-flow:column;grid-auto-columns:1fr;gap:2px}
#pt .pt-cal i{position:relative;display:block;aspect-ratio:1;border-radius:2px;background:var(--wash)}
#pt .pt-cal i.pt-ml::before,#pt .pt-cal i.pt-mt::after{content:'';position:absolute;background:var(--subtle);pointer-events:none}
#pt .pt-cal i.pt-ml::before{left:-1.5px;top:-1.5px;bottom:-1.5px;width:1px}
#pt .pt-cal i.pt-mt::after{top:-1.5px;left:-1.5px;right:-1.5px;height:1px}
#pt .pt-cal i[data-day]{cursor:pointer}#pt .pt-cal i[data-day]:hover{outline:1px solid var(--fg);outline-offset:1px}
#pt .pt-cal .pt-today{outline:1px solid var(--subtle);outline-offset:1px}
#pt .pt-cal i.pt-out{opacity:.3;filter:grayscale(1)}
#pt .pt-l1{background:rgb(126 166 255/.22)!important}#pt .pt-l2{background:rgb(126 166 255/.42)!important}#pt .pt-l3{background:rgb(126 166 255/.68)!important}
#pt .pt-l4{background:rgb(126 166 255)!important}
#pt #pt-cal-sum b{color:var(--fg);font-weight:600}

/* lists */
#pt .pt-drow,#pt .pt-crow{display:grid;align-items:center;gap:12px;padding:8px;margin:0 -8px;border-radius:var(--r-inner);border-top:1px solid var(--line)}
#pt .pt-drow:first-child,#pt .pt-crow:first-child{border-top-color:transparent}
#pt .pt-drow{grid-template-columns:minmax(0,1fr) 160px 150px 48px;gap:16px;height:var(--drow-h);cursor:pointer}
#pt :is(.pt-crow,tr)[data-country],#pt [data-key]{cursor:pointer}
#pt #pt-duels{display:flex;flex-direction:column;min-height:calc(var(--rows,0) * var(--drow-h))}
#pt #pt-duels>.pt-emptybox,#pt :is(#pt-best,#pt-worst)>.pt-emptybox{flex:1}
#pt :is(#pt-best,#pt-worst){display:flex;flex-direction:column;min-height:calc(5 * 50px)}#pt .pt-bw .pt-crow{height:50px}
#pt .pt-crow{grid-template-columns:16px 28px minmax(0,1fr) 72px 60px}
#pt .pt-crow.pt-rrow{grid-template-columns:28px minmax(0,1fr) auto 64px;height:50px}
#pt .pt-crow.pt-xrow{grid-template-columns:minmax(0,1fr) 96px 64px}
#pt .pt-gold{display:inline-flex;align-items:center;gap:4px;padding-left:6px;border-left:1px solid var(--line)}#pt .pt-gold .pt-star{width:13px;height:13px;margin:0}
#pt .pt-kbd{display:inline-block;min-width:18px;padding:0 5px;border-radius:4px;background:var(--wash-2);border:1px solid var(--line);font:500 11px/16px ui-monospace,monospace;color:var(--muted);text-align:center}
#pt .pt-clip{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pt .pt-cell .pt-clip{max-width:200px}
#pt #pt-cc td,#pt #pt-cc-head th,#pt .pt-ctable th,#pt .pt-ctable td{padding-left:6px;padding-right:6px}
#pt .pt-ctable .pt-cell{gap:8px}#pt .pt-ctable .pt-cell .pt-clip{max-width:120px}#pt .pt-ctable .pt-bar{width:32px;margin-right:6px}
#pt .pt-titled{flex-wrap:nowrap;gap:8px}
#pt .pt-overlay>span{padding:8px 14px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);box-shadow:var(--sh)}
#pt input[type=number]:disabled{opacity:.45}
#pt :is(.pt-drow,.pt-crow):hover,#pt :is(.pt-drow,.pt-crow).pt-lit{background:var(--wash)}
#pt :is(.pt-drow,.pt-crow).pt-on{background:var(--wash-2)}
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
#pt .pt-key{gap:6px}#pt .pt-ch .pt-key+.pt-pager{margin-left:16px}#pt .pt-key i{width:8px;height:8px;border-radius:2px}#pt .pt-key .pt-pin{border-radius:50%}
#pt .pt-flag{width:28px;height:20px;object-fit:contain;object-position:center;display:inline-block;flex:none}
#pt .pt-cell{display:flex;align-items:center;gap:10px}
#pt .pt-cell .pt-flag{width:22px;height:16px}

/* points lost */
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
#pt .pt-tablewrap{overflow-x:auto;overscroll-behavior-x:contain;margin:0 -8px}
#pt table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px}
#pt th{text-align:left;font-weight:500;color:var(--subtle);font-size:12px;padding:0 12px 10px;border-bottom:1px solid var(--line-strong);white-space:nowrap}
#pt th[data-s]{cursor:pointer;user-select:none}#pt th[data-s]:hover{color:var(--fg)}#pt th.pt-on{color:var(--p-lav)}
#pt th[data-s]::after{content:'';display:inline-block;width:11px;height:11px;margin-left:3px;vertical-align:-1px;background:currentColor;visibility:hidden;
  -webkit-mask:var(--sort-icon) center/contain no-repeat;mask:var(--sort-icon) center/contain no-repeat}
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
#pt .pt-detail{min-height:0;border-left:1px solid var(--line);overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;background:var(--surface)}
#pt .pt-dempty{display:none;height:100%;align-items:center;justify-content:center;padding:24px}
#pt .pt-hint{display:flex;flex-direction:column;gap:8px;max-width:260px;font-size:13px;color:var(--subtle)}
#pt .pt-hint b{font-size:14px;font-weight:600;color:var(--muted)}#pt .pt-hint p{line-height:1.5}
#pt .pt-dnote{padding:8px 12px;margin-bottom:8px;border-radius:var(--r-inner);background:var(--wash);color:var(--muted)}
#pt .pt-keys{display:grid;grid-template-columns:auto 1fr;align-items:center;gap:8px 12px;margin-top:8px;padding-top:16px;border-top:1px solid var(--line)}
#pt .pt-keys>span{display:flex;gap:4px}
#pt .pt-idle .pt-pinfo{display:none}
#pt .pt-idle .pt-dempty{display:flex}
#pt .pt-pinfo{position:relative;display:flex;flex-direction:column;gap:14px;padding:16px 18px}
#pt .pt-phead{display:flex;flex-direction:column;align-items:flex-start;gap:3px;min-width:0;padding-right:36px}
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
#pt .pt-pin{display:inline-block;width:9px;height:9px;border-radius:50%;flex:none;vertical-align:middle}
#pt :is(th,.pt-legend) .pt-pin{margin-right:6px}
#pt .pt-pin-me{background:var(--p-mint)}#pt .pt-pin-them{background:var(--p-pink)}#pt .pt-pin-loc{background:var(--fg);box-shadow:0 0 0 2px var(--accent)}
#pt .pt-legend .pt-meta{display:inline-flex;align-items:center}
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

/* responsive */
#pt .pt-whero{display:grid;grid-template-columns:repeat(4,1fr)}
#pt .pt-whero .pt-kpi:not(:first-child){border-left:1px solid var(--line)}
#pt .pt-whero .pt-lg,#pt .pt-timegrid .pt-lg{white-space:nowrap}
#pt .pt-wcar{display:flex;gap:16px;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none;padding:4px calc(50% - 150px);cursor:grab;user-select:none;-webkit-user-select:none;touch-action:pan-x pan-y}
#pt .pt-wcar.pt-drag{scroll-snap-type:none;cursor:grabbing}
#pt .pt-wcar::-webkit-scrollbar{display:none}
#pt .pt-wslide{flex:0 0 300px;margin:0;display:flex;flex-direction:column;gap:10px;scroll-snap-align:center;opacity:.5;transform:scale(.94);transition:opacity .2s,transform .2s}
#pt .pt-wslide.pt-on{opacity:1;transform:none}
#pt .pt-wslide figcaption{text-align:center;font-size:13px;font-weight:500;color:var(--muted)}
#pt .pt-wcanvas{display:block;width:300px;height:533px;pointer-events:none;border-radius:var(--r-in);background:var(--raised)}
#pt .pt-wctl{display:flex;flex-direction:column;align-items:center;gap:12px}
#pt .pt-wdots,#pt .pt-wpal{display:flex;gap:8px}
#pt .pt-wdots button{width:8px;height:8px;padding:0;border:0;border-radius:50%;background:var(--wash-2);cursor:pointer}
#pt .pt-wdots button.pt-on{background:var(--fg)}
#pt .pt-wpal button{width:22px;height:22px;padding:0;border-radius:50%;border:2px solid transparent;box-shadow:0 0 0 1px var(--line);cursor:pointer}
#pt .pt-wpal button.pt-on{border-color:var(--surface);box-shadow:0 0 0 2px var(--fg)}
#pt .pt-wbars{display:grid;grid-template-columns:repeat(12,1fr);gap:10px;padding-top:4px}
#pt .pt-wbar{display:flex;flex-direction:column;align-items:center;gap:8px;min-width:0}
#pt .pt-wbar .pt-meta{min-height:18px}
#pt .pt-wtrack{display:flex;align-items:flex-end;width:100%;height:140px;border-bottom:1px solid var(--line)}
#pt .pt-wtrack i{display:block;width:100%;border-radius:6px 6px 0 0;background:var(--p-mint)}
#pt .pt-wzero .pt-wtrack i{display:none}
#pt .pt-wcard{overflow:hidden}
#pt .pt-wgrid{display:grid;grid-template-columns:repeat(4,1fr);margin:0 -20px -20px;border-top:1px solid var(--line)}
#pt .pt-wgrid .pt-kpi{padding:18px 20px;min-height:104px}
#pt .pt-wgrid .pt-kpi:not(:nth-child(4n+1)){border-left:1px solid var(--line)}
#pt .pt-wgrid .pt-kpi:nth-child(n+5){border-top:1px solid var(--line)}
#pt .pt-wgrid .pt-lg{font-size:22px}
#pt .pt-wgrid .pt-row{gap:8px;flex-wrap:nowrap}
@container (max-width:560px){#pt .pt-whero{grid-template-columns:1fr 1fr}#pt .pt-whero .pt-kpi:nth-child(n){border-left:0}#pt .pt-wgrid{grid-template-columns:1fr 1fr}#pt .pt-wgrid .pt-kpi:nth-child(n){border-left:0;border-top:1px solid var(--line)}#pt .pt-wgrid .pt-kpi:nth-child(even){border-left:1px solid var(--line)}}
@container (max-width:560px){#pt .pt-kpis{grid-template-columns:1fr 1fr}#pt .pt-kpi:nth-child(n){border-left:0;border-top:1px solid var(--line)}#pt .pt-kpi:nth-child(even){border-left:1px solid var(--line)}#pt .pt-kpi:nth-child(-n+2){border-top:0}
  #pt .pt-bw{grid-template-columns:1fr;gap:16px}#pt .pt-set{flex-direction:column;align-items:flex-start;gap:10px}}
@container (max-width:640px){#pt .pt-ctable td,#pt .pt-ctable th{font-size:12px}#pt .pt-ctable .pt-bar{display:none}#pt .pt-ctable .pt-lost{width:24px;margin-right:4px}#pt .pt-ctable .pt-cell{gap:6px}#pt .pt-ctable .pt-cell .pt-flag{width:18px;height:13px}#pt .pt-ctable .pt-cell .pt-clip{max-width:76px}#pt #pt-cc td,#pt .pt-ctable th{padding-left:4px;padding-right:4px}}
@container (min-width:561px){#pt .pt-bw{grid-template-columns:1fr 1fr}}
@container (max-width:500px){#pt #pt-duels{--drow-h:72px}#pt .pt-drow{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"when change" "hp ratings";gap:4px 12px}
  #pt .pt-drow>.pt-cname{grid-area:when}#pt .pt-drow>b{grid-area:change}#pt .pt-drow>.pt-hp{grid-area:hp;height:24px}#pt .pt-drow>.pt-opp{grid-area:ratings}}
@container views (max-width:560px){#pt .pt-stat{display:none}}
@media (max-width:1240px){#pt .pt-mapcard{grid-template-columns:1fr;grid-template-rows:minmax(0,1fr) minmax(0,44%)}#pt .pt-detail{border-left:0;border-top:1px solid var(--line)}}
@media (max-width:960px){#pt .pt-body{grid-template-columns:1fr;grid-template-rows:minmax(260px,42%) minmax(0,1fr)}#pt .pt-mapcard{grid-row:1;grid-template-columns:minmax(0,1fr) 300px;grid-template-rows:none}
  #pt .pt-detail{border-top:0;border-left:1px solid var(--line)}}
@media (prefers-reduced-motion:reduce){#pt *{transition:none!important;animation:none!important}}
`;
