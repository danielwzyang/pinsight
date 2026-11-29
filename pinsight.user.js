// ==UserScript==
// @name         pinsight
// @namespace    pinsight
// @version      1.8.0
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
// @grant        GM_download
// @grant        GM_getResourceText
// @grant        GM_openInTab
// @grant        unsafeWindow
// @require      https://cdn.jsdelivr.net/npm/topojson-client@3/dist/topojson-client.min.js
// @resource     chartjs https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js
// @resource     maplibre https://cdn.jsdelivr.net/npm/maplibre-gl@5/dist/maplibre-gl.js
// @resource     maplibrecss https://cdn.jsdelivr.net/npm/maplibre-gl@5/dist/maplibre-gl.css
// @resource     borders https://cdn.jsdelivr.net/npm/world-atlas@2/countries-50m.json
// @resource     isocodes https://cdn.jsdelivr.net/npm/i18n-iso-countries@7/codes.json
// @connect      geoguessr.com
// @connect      supabase.co
// ==/UserScript==

// two halves:
// 1. the userscript (this scope): finds your duels, stores them in tampermonkey, syncs them, shows notices.
// 2. the dashboard app (dashboard_app, at the bottom): runs inside the page, where charts and the map need the real window.
//    it gets a copy of the data and talks back with window.postMessage.

// ---------- stored rows ----------
// three tables, each a list of plain arrays: compact in storage, and the format of backups and the cloud copy.
// storage keys: R = one row per round, E = one row per rating change, U = one row per duel.
// COLUMNS names every position, so code reads row[ROUND.score] instead of row[6].
const COLUMNS = {
  round: ['time', 'map', 'mode', 'kind', 'lat', 'lng', 'score', 'km', 'seconds', 'country', 'pano', 'heading', 'pitch', 'zoom', 'game_id', 'guess_lat', 'guess_lng', 'guess_country'],
  rating: ['time', 'mode', 'rating_before', 'rating_after', 'mode_rating_before', 'mode_rating_after', 'my_rating', 'their_rating', 'win', 'map', 'game_id'],
  duel: ['time', 'game_id', 'win', 'mode', 'map', 'start_hp', 'rounds', 'seconds', 'their_rating', 'their_country', 'my_rating'],
  duel_round: ['my_score', 'their_score', 'my_hp', 'their_hp', 'multiplier'], // duel.rounds holds one of these per round
};
const column_indexes = names => Object.fromEntries(names.map((name, i) => [name, i]));
const ROUND = column_indexes(COLUMNS.round), RATING = column_indexes(COLUMNS.rating), DUEL = column_indexes(COLUMNS.duel);
const TABLES = ['R', 'E', 'U'];
const GAME_ID_COLUMN = { R: ROUND.game_id, E: RATING.game_id, U: DUEL.game_id };
// object → row. trailing missing values are left off (a round's guess country is filled in later)
const to_row = (names, values) => {
  const row = names.map(name => values[name]);
  while (row.length && row.at(-1) === undefined) row.pop();
  return row;
};

// ---------- who's playing ----------
// the logged-in geoguessr account. everything stored is namespaced by its id, so a shared browser never mixes players
let account = GM_getValue('me', null); // { id, nick }
const get_saved = (name, fallback) => GM_getValue(`${account.id}:${name}`, fallback);
const set_saved = (name, value) => GM_setValue(`${account.id}:${name}`, value);
const delete_saved = name => GM_deleteValue(`${account.id}:${name}`);
const read_tables = () => ({ R: get_saved('R', []), E: get_saved('E', []), U: get_saved('U', []) });

// on_done gets '' when it worked, or a message saying what went wrong (not signed in, geoguessr down, no connection)
function load_account(on_done) {
  const done = problem => on_done?.(problem);
  GM_xmlhttpRequest({ url: 'https://www.geoguessr.com/api/v3/profiles', timeout: 15000,
    onload: response => {
      if (response.status === 401 || response.status === 403) return done('sign in to geoguessr first.');
      if (response.status >= 300) return done(`couldn't load your geoguessr account: geoguessr answered ${response.status}. try again in a minute.`);
      try {
        const user = JSON.parse(response.responseText).user;
        if (user?.id) { account = { id: user.id, nick: user.nick }; GM_setValue('me', account); return done(''); }
      } catch {}
      done('sign in to geoguessr first.');
    },
    onerror: () => done("couldn't reach geoguessr to load your account. check your connection and try again."),
    ontimeout: () => done('geoguessr took too long to load your account. try again in a minute.') });
}

// ---------- reading a duel ----------
const duel_api_url = id => `https://game-server.geoguessr.com/api/duels/${id}`;
const unix_seconds = iso_time => Date.parse(iso_time.slice(0, 19) + 'Z') / 1e3;
const movement_mode = movement => !movement.forbidMoving ? 'moving' : movement.forbidRotating ? 'nmpz' : 'nm';
const round_5 = x => Math.round(x * 1e5) / 1e5;
const decode_pano_id = id => /^([0-9a-f]{2})+$/i.test(id) ? id.match(/../g).map(hex => String.fromCharCode(parseInt(hex, 16))).join('') : id;
const RANKED_MODES = { StandardDuels: 'moving', NoMoveDuels: 'nm', NmpzDuels: 'nmpz' };

// a duel from the api → its rows ({ id, R, E, U }), or null when it isn't yours or isn't a ranked solo duel
// (team, unranked, private and classic games are ignored). E is empty while geoguessr hasn't written the rating change yet.
function parse_duel(duel) {
  if (duel.status !== 'Finished' || !duel.options?.isRated || duel.options.isTeamDuels || duel.teams?.length !== 2 || duel.teams.some(team => team.players?.length !== 1)) return null;
  const my_team = duel.teams.find(team => team.players.some(player => player.playerId === account.id));
  if (!my_team) return null; // someone else's replay
  const their_team = duel.teams.find(team => team !== my_team), me = my_team.players[0], them = their_team.players[0];
  const options = duel.options, map = options.map.name;
  const mode = RANKED_MODES[options.competitiveGameMode] || movement_mode(duel.movementOptions || options.movementOptions || {}); // the ranked mode is the real answer
  const rounds = me.guesses.map(guess => {
    const round = duel.rounds.find(r => r.roundNumber === guess.roundNumber), pano = round.panorama, guessed_at = unix_seconds(guess.created);
    return to_row(COLUMNS.round, { time: guessed_at, map, mode, kind: 'duel', lat: round_5(pano.lat), lng: round_5(pano.lng), score: guess.score,
      km: Math.round(guess.distance / 1e3), seconds: guessed_at - unix_seconds(round.startTime), // includes the ~4 s countdown: fine for trends
      country: pano.countryCode, pano: decode_pano_id(pano.panoId), heading: pano.heading, pitch: pano.pitch, zoom: pano.zoom,
      game_id: duel.gameId, guess_lat: round_5(guess.lat), guess_lng: round_5(guess.lng) });
  });
  const start = unix_seconds(duel.rounds[0].startTime), won = +(duel.result?.winningTeamId === my_team.id);
  const last_end = duel.rounds.map(round => round.endTime && unix_seconds(round.endTime)).filter(Boolean).at(-1);
  // the rating change. bronze and silver have no rating (geoguessr ranks those divisions by weekly points), so a ranked
  // duel there has rankedSystemProgress with null ratings: saved anyway, with the ratings left empty. right after a duel
  // the ratings can also still be null because geoguessr hasn't written them yet, so a duel only counts as unrated once
  // it ended 3+ minutes ago; until then E stays empty and it's checked again later
  const ranked = (me.progressChange || {}).rankedSystemProgress;
  const unrated = ranked && ranked.ratingAfter == null && ranked.ratingBefore == null && Date.now() / 1e3 - (last_end || start) > 180;
  const ratings = ranked && (ranked.ratingAfter != null || unrated) ? [to_row(COLUMNS.rating, { time: start, mode: RANKED_MODES[ranked.gameMode] || mode,
    rating_before: ranked.ratingBefore ?? null, rating_after: ranked.ratingAfter ?? null,
    mode_rating_before: ranked.gameModeRatingBefore ?? null, mode_rating_after: ranked.gameModeRatingAfter ?? null,
    my_rating: me.rating ?? null, their_rating: them.rating ?? null, win: won, map, game_id: duel.gameId })] : [];
  const results = team => team.roundResults || [], theirs = results(their_team);
  const duels = [to_row(COLUMNS.duel, { time: start, game_id: duel.gameId, win: won, mode, map, start_hp: options.initialHealth || 6000,
    rounds: results(my_team).map((mine, i) => to_row(COLUMNS.duel_round, { my_score: mine.score, their_score: theirs[i]?.score ?? 0,
      my_hp: mine.healthAfter, their_hp: theirs[i]?.healthAfter ?? 0, multiplier: mine.multiplier ?? 1 })),
    seconds: last_end ? last_end - start : null, their_rating: them.rating ?? null,
    their_country: (them.countryCode || '').toLowerCase() || null, my_rating: me.rating ?? null })];
  return { id: duel.gameId, R: rounds, E: ratings, U: duels };
}

// ---------- the country you guessed ----------
// country outlines from the bundled 1:50m borders, built on first need.
// null when the resources are missing (another userscript manager): rounds then just don't get a guess country.
let country_shapes;
function get_country_shapes() {
  if (country_shapes !== undefined) return country_shapes;
  try {
    const topology = JSON.parse(GM_getResourceText('borders')), iso_codes = JSON.parse(GM_getResourceText('isocodes'));
    const alpha2 = Object.fromEntries(iso_codes.map(code => [code[2], code[0].toLowerCase()])); // numeric id → 'fr'
    country_shapes = topojson.feature(topology, topology.objects.countries).features.filter(feature => alpha2[feature.id] && feature.geometry).map(feature => {
      const polygons = feature.geometry.type === 'Polygon' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
      let west = 180, south = 90, east = -180, north = -90;
      for (const polygon of polygons) for (const [lng, lat] of polygon[0]) {
        west = Math.min(west, lng); south = Math.min(south, lat); east = Math.max(east, lng); north = Math.max(north, lat);
      }
      return { code: alpha2[feature.id], polygons, bounds: [west, south, east, north] };
    });
  } catch { country_shapes = null; }
  return country_shapes;
}
const in_ring = (lng, lat, ring) => { // ray casting
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
function country_at(lng, lat) {
  for (const { code, polygons, bounds: [west, south, east, north] } of get_country_shapes() || []) {
    if (lng < west || lng > east || lat < south || lat > north) continue;
    for (const [outline, ...holes] of polygons) if (in_ring(lng, lat, outline) && !holes.some(hole => in_ring(lng, lat, hole))) return code;
  }
  return ''; // sea, or a place too small for the 1:50m map
}
function tag_guess_countries(rounds) { // fills in each round's guess country where it's missing; returns how many changed
  if (!get_country_shapes()) return 0;
  let changed = 0;
  for (const round of rounds) if (round[ROUND.guess_country] === undefined && round[ROUND.guess_lat] != null) {
    round[ROUND.guess_country] = country_at(round[ROUND.guess_lng], round[ROUND.guess_lat]);
    changed++;
  }
  return changed;
}

// ---------- saving ----------
const is_number = x => typeof x === 'number' && isFinite(x);
const IS_VALID_ROW = { // shape checks for rows from outside (a restore file, the cloud)
  R: row => Array.isArray(row) && row.length >= 15 && is_number(row[ROUND.time]) && is_number(row[ROUND.lat]) && is_number(row[ROUND.lng]) && is_number(row[ROUND.score]) && typeof row[ROUND.game_id] === 'string',
  E: row => Array.isArray(row) && row.length >= 11 && is_number(row[RATING.time]) && typeof row[RATING.game_id] === 'string'
    && ((is_number(row[RATING.rating_before]) && is_number(row[RATING.rating_after])) || (row[RATING.rating_before] == null && row[RATING.rating_after] == null)), // null: no rating (bronze / silver)
  U: row => Array.isArray(row) && row.length >= 7 && is_number(row[DUEL.time]) && typeof row[DUEL.game_id] === 'string' && Array.isArray(row[DUEL.rounds]),
};
// merges { R, E, U } into storage, by game id and per table (a restore can carry rows another table is missing).
// returns how many new games it added.
function save_rows(incoming) {
  let new_games = 0;
  for (const table of TABLES) {
    const saved = get_saved(table, []), game_id = row => row[GAME_ID_COLUMN[table]], known = new Set(saved.map(game_id));
    const added = (Array.isArray(incoming[table]) ? incoming[table] : []).filter(row => IS_VALID_ROW[table](row) && !known.has(game_id(row)));
    if (table === 'R') { tag_guess_countries(added); new_games = new Set(added.map(game_id)).size; }
    if (added.length) set_saved(table, saved.concat(added));
  }
  return new_games;
}

// every 20 new games, overwrite Downloads/pinsight/pinsight-autobackup.json
function auto_backup(new_games) {
  const since_backup = get_saved('sincebk', 0) + new_games;
  if (since_backup < 20) return set_saved('sincebk', since_backup);
  const url = URL.createObjectURL(new Blob([JSON.stringify(read_tables())], { type: 'application/json' }));
  GM_download({ url, name: 'pinsight/pinsight-autobackup.json', conflictAction: 'overwrite',
    onload: () => { URL.revokeObjectURL(url); set_saved('sincebk', 0); },
    onerror: () => { URL.revokeObjectURL(url); set_saved('sincebk', since_backup); toast("auto-backup failed. check tampermonkey's download settings."); } });
}

// ---------- cloud sync (optional) ----------
// the supabase project's url + publishable key. the publishable key is public by design;
// row-level security makes every account see only its own games.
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
const get_session = () => GM_getValue('sb', null);
const save_session = auth => GM_setValue('sb', { access: auth.access_token, refresh: auth.refresh_token,
  exp: Date.now() / 1e3 + (auth.expires_in || 3600) - 60, uid: auth.user.id, email: auth.user.email });
async function fresh_session() { // refreshes the token when it's about to expire
  const session = get_session();
  if (!session || Date.now() / 1e3 < session.exp) return session;
  try { save_session(await supabase('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: session.refresh })); return get_session(); }
  catch (error) { if (error.status === 400 || error.status === 401) GM_setValue('sb', null); throw error; }
}
async function sign_in(email, password, create_account) { // returns a message for the user, or ''
  if (create_account) {
    const auth = await supabase('POST', '/auth/v1/signup', { email, password });
    if (!auth?.access_token) return 'check your email to confirm the account, then sign in.';
    save_session(auth);
  } else save_session(await supabase('POST', '/auth/v1/token?grant_type=password', { email, password }));
  // first sync on this device: upload everything stored here, download everything from the cloud
  set_saved('outbox', [...new Set(get_saved('R', []).map(row => row[ROUND.game_id]))]);
  set_saved('cursor', null);
  await sync();
  return '';
}
const queue_upload = game_id => { const outbox = get_saved('outbox', []); if (!outbox.includes(game_id)) set_saved('outbox', [...outbox, game_id]); };
let sync_running = null; // the sync in progress: callers share it instead of starting another
function sync() {
  if (!account || !get_session()) return Promise.resolve();
  return sync_running ||= (async () => {
    const session = await fresh_session();
    if (!session) return;
    // push: one cloud row per game, upserted, so a retry never duplicates
    let outbox = get_saved('outbox', []);
    if (outbox.length) {
      const rows_by_game = {};
      for (const table of TABLES) {
        const by_game = rows_by_game[table] = {};
        for (const row of get_saved(table, [])) (by_game[row[GAME_ID_COLUMN[table]]] ??= []).push(row);
      }
      for (; outbox.length; outbox = outbox.slice(200)) {
        const games = outbox.slice(0, 200).map(id => ({ owner: session.uid, id, player: account.id,
          data: { R: rows_by_game.R[id] || [], E: rows_by_game.E[id] || [], U: rows_by_game.U[id] || [] } }));
        await supabase('POST', '/rest/v1/games?on_conflict=owner,id', games, session.access, 'resolution=merge-duplicates,return=minimal');
        set_saved('outbox', outbox.slice(200)); // keep progress if a later batch fails
      }
    }
    // pull: everything newer than the last row we saw. (created_at, id) is the cursor, so rows from the same instant aren't skipped
    for (;;) {
      const cursor = get_saved('cursor', null), q = encodeURIComponent;
      const after = cursor ? `&or=(created_at.gt.${q(cursor[0])},and(created_at.eq.${q(cursor[0])},id.gt.${q(cursor[1])}))` : '';
      const page = await supabase('GET', `/rest/v1/games?select=id,data,created_at&player=eq.${q(account.id)}${after}&order=created_at.asc,id.asc&limit=500`, null, session.access);
      const rows = { R: [], E: [], U: [] }; // one storage write per page, not per game
      for (const game of page) for (const table of TABLES) if (Array.isArray(game.data?.[table])) rows[table].push(...game.data[table]);
      save_rows(rows);
      if (page.length) set_saved('cursor', [page.at(-1).created_at, page.at(-1).id]);
      if (page.length < 500) break;
    }
    set_saved('synced', Date.now());
  })().catch(error => { set_saved('syncerr', error.message); throw error; }).finally(() => { sync_running = null; });
}
let sync_timer;
const sync_soon = (delay_ms = 2000) => { clearTimeout(sync_timer); sync_timer = setTimeout(() => sync().catch(() => {}), delay_ms); };
async function delete_cloud_games() {
  const session = await fresh_session();
  if (session) await supabase('DELETE', `/rest/v1/games?player=eq.${encodeURIComponent(account.id)}`, null, session.access);
  set_saved('cursor', null);
}

// ---------- requests to geoguessr ----------
// at most one per second (their terms forbid scripts making multiple requests per second).
// a 429 waits (retry-after, else 2/4/8/16/32 s) and tries again.
let next_request_at = 0, request_queue = Promise.resolve(); // each request starts ≥ 1 s after the previous one actually started
const wait_turn = () => request_queue = request_queue
  .then(() => new Promise(resolve => setTimeout(resolve, Math.max(0, next_request_at - Date.now()))))
  .then(() => { next_request_at = Date.now() + 1000; });
async function geoguessr_get(url, tries = 0) {
  await wait_turn();
  return new Promise((resolve, reject) => GM_xmlhttpRequest({ url,
    onload: response => {
      if (response.status === 429 && tries < 5) {
        const wait_seconds = +(/retry-after:\s*(\d+)/i.exec(response.responseHeaders || '') || [])[1] || 2 ** (tries + 1);
        next_request_at = Math.max(next_request_at, Date.now() + wait_seconds * 1e3);
        return resolve(geoguessr_get(url, tries + 1));
      }
      if (response.status >= 300) return reject(new Error(response.status === 429 ? 'geoguessr is rate-limiting. try again in a few minutes.' : `geoguessr answered ${response.status}`));
      try { resolve(JSON.parse(response.responseText)); } catch (error) { reject(error); }
    },
    onerror: () => reject(new Error("couldn't reach geoguessr.")),
    timeout: 30000, ontimeout: () => reject(new Error('geoguessr took too long to answer.')) }));
}

// ---------- importing from the activity feed ----------
// the feed (what your profile's activities page shows) lists your recent duel ids; parse_duel keeps the ranked solo ones
function collect_duel_ids(entry, ids) {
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
let importing = false;
// walks the feed newest → oldest until it has max_duels ranked duels or reaches `days` back.
// quick: a catch-up after missed duels (played on another device, or while pinsight was off): it stops at the first
// feed page with nothing new instead of walking back the whole range. only_ids: skip the feed, fetch just these duels.
// duels that fail to load (geoguessr errors, times out, or sends something unreadable) are kept in 'broken' for a retry.
// resolves to { added, failed }: new duels, and how many failed in this run.
async function import_recent(max_duels = Infinity, on_progress = () => {}, quick = false, days = 90, only_ids = null) {
  if (importing || !account) return null;
  importing = true;
  try {
    const cutoff = Date.now() - days * 864e5; // the feed only goes back a year anyway
    const logged = new Set(get_saved('E', []).map(row => row[RATING.game_id])), checked = get_saved('done', {}), seen = new Set();
    // duels saved without their rating change (fetched before geoguessr had written it): fetch those again
    const missing_rating = new Set(get_saved('U', []).map(row => row[DUEL.game_id]).filter(id => !logged.has(id)));
    const broken = new Set(get_saved('broken', []));
    let found = 0, checked_count = 0, added = 0, failed = 0, past_cutoff = false, page_token = '';
    on_progress(0, max_duels);
    const fetch_duels = async ids => {
      const rows = { R: [], E: [], U: [] }, finished = [];
      let next = 0;
      const worker = async () => { // geoguessr_get paces every request to ≤ 1 per second
        while (next < ids.length && found < max_duels) {
          const id = ids[next++];
          try {
            const duel = await geoguessr_get(duel_api_url(id));
            broken.delete(id);
            if (duel.status !== 'Finished') continue;
            if (duel.rounds?.[0] && unix_seconds(duel.rounds[0].startTime) * 1e3 < cutoff && !missing_rating.has(id)) { past_cutoff = true; continue; }
            const game = parse_duel(duel);
            if (game && !game.E.length) continue; // ranked but its progress isn't written yet: leave it for next time
            finished.push(id);
            if (game) { for (const table of TABLES) rows[table].push(...game[table]); found++; on_progress(Math.min(found, max_duels), max_duels); }
          } catch { broken.add(id); failed++; } // one broken duel shouldn't stop the rest
          finally { on_progress(Math.min(found, max_duels), max_duels, undefined, ++checked_count); }
        }
      };
      await Promise.all([worker(), worker()]);
      added += save_rows(rows); // one write per batch, so a closed tab keeps what's done
      set_saved('broken', [...broken]);
      const done = get_saved('done', {});
      for (const id of finished) done[id] = checked[id] = 1;
      set_saved('done', done);
      if (get_session()) new Set(rows.R.map(row => row[ROUND.game_id])).forEach(queue_upload);
    };
    if (only_ids) await fetch_duels(only_ids.filter(id => !logged.has(id)));
    for (let page = 0; !only_ids && page < (quick ? 10 : 1000) && !past_cutoff && found < max_duels; page++) {
      const feed = await geoguessr_get(`https://www.geoguessr.com/api/v4/feed/private${page_token ? `?paginationToken=${encodeURIComponent(page_token)}` : ''}`);
      const ids = new Set();
      for (const entry of feed.entries || []) {
        if (Date.parse(entry.time || '') < cutoff) { past_cutoff = true; break; } // the feed is newest first
        collect_duel_ids(entry, ids);
      }
      const to_fetch = [];
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (logged.has(id)) found++; // already logged: counts, no refetch
        else if (!checked[id] || missing_rating.has(id)) to_fetch.push(id); // checked and not half-saved = not a ranked duel: skip
      }
      await fetch_duels(to_fetch);
      on_progress(Math.min(found, max_duels), max_duels, page + 1);
      if (quick && ids.size && !to_fetch.length) break; // caught up
      // end of the feed: no next page, an empty page, or the same page again (geoguessr does that instead of stopping)
      if (!feed.entries?.length || !feed.paginationToken || feed.paginationToken === page_token) break;
      page_token = feed.paginationToken;
    }
    if (!only_ids) await fetch_duels([...missing_rating].filter(id => !seen.has(id))); // half-saved duels older than the feed reaches
    if (!quick && !only_ids) set_saved('imported500', Date.now());
    if (added && get_session()) sync_soon(0);
    return { added, failed };
  } finally { importing = false; }
}
// first run: imports the last 100 ranked duels. after that: at most once an hour, silently; says something only when it found duels
async function catch_up() {
  if (importing || !account || !logging_on() || in_game()) return;
  if (!get_saved('imported500', 0)) return run_import(null, 90, 100);
  if (!get_saved('E', []).length || Date.now() - get_saved('caught', 0) < 3600e3) return;
  set_saved('caught', Date.now());
  const added = (await import_recent(500, () => {}, true).catch(() => null))?.added;
  if (added) { toast(`logged ${added} duel${added > 1 ? 's' : ''} pinsight had missed`); dashboard_stale = true; refresh_dashboard(); }
}
let import_progress = null; // { found, max, page, checked } while an import runs
function show_import_progress() { // one notice that updates in place
  if (!import_progress) return hide_note('imp');
  const { found, max, page, checked } = import_progress;
  const percent = !max ? 0 : max === Infinity ? Math.min(95, Math.round(100 * found / (found + 200))) : Math.round(100 * found / max); // 'everything' has no known end
  const text = !max ? 'finding your duels…' : max === Infinity ? `${found} found` : `${found} of up to ${max}`;
  show_note('importing ranked duels', text + (page ? ` · activity page ${page}` : '') + (checked ? ` · ${checked.toLocaleString()} duels checked` : ''), { id: 'imp', ms: 0, bar: percent });
}
const set_import_buttons_disabled = disabled => {
  document.querySelectorAll('#pt-import,#pt-importall,#pt-retrybroken').forEach(button => (button.disabled = disabled));
  if (!disabled) render_broken_row();
};
// the options row for duels that failed to load
function render_broken_row() {
  const note = document.getElementById('pt-broken-note'), button = document.getElementById('pt-retrybroken');
  if (!note) return;
  const n = get_saved('broken', []).length;
  note.textContent = n ? `${n} duel${n > 1 ? 's' : ''} failed to load in earlier imports (geoguessr errored or took too long). retry fetches just those.`
    : 'none: every duel pinsight tried to import loaded fine.';
  button.disabled = !n || importing;
}
// the top-bar button: the last 3 months. options: the last year (as far back as the feed goes), or just the duels that
// failed to load before (only_ids). first run: the last 100.
function run_import(button, days = 90, max_duels = Infinity, only_ids = null) {
  if (importing) return;
  const label = button?.textContent;
  set_import_buttons_disabled(true);
  import_progress = { found: 0, max: 0 }; show_import_progress();
  const on_progress = (found, max, page, checked) => {
    import_progress = { found, max, page: page ?? import_progress?.page, checked: checked ?? import_progress?.checked };
    show_import_progress();
    if (button) button.textContent = `importing ${found}…`;
  };
  import_recent(max_duels, on_progress, false, days, only_ids)
    .then(result => {
      if (result) {
        const { added, failed } = result, duels = n => `${n} ranked duel${n > 1 ? 's' : ''}`;
        const summary = only_ids ? (added ? `imported ${duels(added)}` : 'nothing new imported') : added ? `imported ${duels(added)}` : `no new ranked duels in the last ${days > 90 ? 'year' : '3 months'}`;
        toast(summary + (failed ? ` · ${failed} ${only_ids ? 'still ' : ''}couldn't be read${only_ids ? '' : ': retry them in options'}` : ''));
      }
      dashboard_stale = true; refresh_dashboard();
    }, error => toast(`import stopped: ${error.message}`))
    .finally(() => {
      import_progress = null; show_import_progress();
      set_import_buttons_disabled(false);
      if (button?.isConnected) button.textContent = label;
    });
}

// ---------- logging duels as you play ----------
const logging_on = () => GM_getValue('on', true);
const colorblind = () => GM_getValue('cb', false);

// duels seen on this page and not checked yet. 'done' = checked (saved, or not a ranked solo duel); 'pend' = seen, waiting to finish
function pending_duel_ids() {
  const pending = get_saved('pend', {}), checked = get_saved('done', {});
  const remember = id => checked[id] || pending[id] || (pending[id] = Date.now());
  const duel_page = location.pathname.match(/^\/duels\/([\w-]+)/); // team duels live under /team-duels/
  if (duel_page) remember(duel_page[1]);
  for (const entry of unsafeWindow.performance.getEntriesByType('resource')) { // duel pages also fetch the duel by id
    const match = entry.name.match(/\/api\/duels\/([\w-]+)/);
    if (match) remember(match[1]);
  }
  unsafeWindow.performance.clearResourceTimings(); // the buffer caps at 250 entries in long sessions
  for (const [id, first_seen] of Object.entries(pending)) if (Date.now() - (first_seen[1] ?? first_seen) > 6 * 3600e3) delete pending[id]; // abandoned ([1]: older format)
  set_saved('pend', pending);
  return Object.keys(pending);
}
function mark_checked(id) {
  const checked = get_saved('done', {}), pending = get_saved('pend', {});
  checked[id] = 1; delete pending[id];
  set_saved('done', checked); set_saved('pend', pending);
}
const in_flight = new Set(); // quick url changes must not fetch (and announce) the same duel twice
function check_pending_duels() {
  if (!logging_on()) return;
  if (!account) return load_account(() => account && check_pending_duels());
  for (const id of pending_duel_ids()) {
    if (in_flight.has(id)) continue;
    in_flight.add(id);
    geoguessr_get(duel_api_url(id)).then(duel => {
      if (duel.status !== 'Finished') return; // still in progress
      const game = parse_duel(duel);
      if (game && !game.E.length) return; // progress not written yet: picked up again on the next page change
      mark_checked(id);
      const added = game && save_rows(game);
      if (!added) return; // not ranked solo, or another tab got it first
      auto_backup(added);
      if (get_session()) { queue_upload(game.id); sync_soon(); }
      show_duel_result(game);
    }).catch(() => {}).finally(() => in_flight.delete(id));
  }
}

// after a duel: the result, and how it moved this mode's numbers (rating, avg score vs your last 20, last-20 win rate)
function show_duel_result(game) {
  const rating = game.E[0], mode = rating[RATING.mode];
  const [before, after] = rating[RATING.mode_rating_after] != null
    ? [rating[RATING.mode_rating_before], rating[RATING.mode_rating_after]] : [rating[RATING.rating_before], rating[RATING.rating_after]];
  const change = after != null && before != null ? after - before : null; // null: no rating in this division
  const history = get_saved('E', []).filter(row => row[RATING.mode] === mode).sort((a, b) => a[RATING.time] - b[RATING.time]);
  const index = history.findIndex(row => row[RATING.game_id] === game.id);
  const previous = index < 0 ? [] : history.slice(Math.max(0, index - 20), index), latest = index < 0 ? [] : history.slice(Math.max(0, index - 19), index + 1);
  const win_rate = rows => Math.round(100 * rows.filter(row => row[RATING.win]).length / rows.length) + '%';
  const mean = values => values.reduce((sum, x) => sum + x, 0) / values.length;
  const previous_ids = new Set(previous.map(row => row[RATING.game_id]));
  const usual = get_saved('R', []).filter(row => previous_ids.has(row[ROUND.game_id])).map(row => row[ROUND.score]);
  const avg_score = mean(game.R.map(row => row[ROUND.score])), vs_usual = Math.round(avg_score - mean(usual));
  const signed = x => (x > 0 ? '+' : x < 0 ? '−' : '±') + Math.abs(x).toLocaleString();
  const tone = x => x > 0 ? 'pos' : x < 0 ? 'neg' : '';
  const won = rating[RATING.win];
  show_note(`<span><span class="${won ? 'pos' : 'neg'}">${won ? 'win' : 'loss'}</span> · ${escape_html(mode)}</span><span class="tab">${change == null ? 'no rating' : `<span class="${tone(change)}">${signed(change)}</span> → ${after.toLocaleString()}`}</span>`,
    [game.R.length && `avg ${Math.round(avg_score).toLocaleString()}${usual.length ? ` <span class="${tone(vs_usual)}">${signed(vs_usual)}</span> vs your last ${previous.length}` : ''}`,
     previous.length >= 5 && `last-${latest.length} win rate ${win_rate(previous)} → ${win_rate(latest)}`].filter(Boolean).join(' · '), { ms: 9000 });
}

// ---------- notices ----------
// one stack in the bottom-left corner, clear of geoguessr's top bar and of pinsight's own,
// styled like the dashboard. pointer-events:none, so a notice never takes a click from the game.
const NOTE_CSS = `#pt-notes{all:initial;position:fixed;left:16px;bottom:16px;z-index:2147483647;display:flex;flex-direction:column;gap:8px;
  pointer-events:none;font:400 13px/1.45 "Geist Variable",system-ui,sans-serif;color:#f4f4f6;-webkit-font-smoothing:antialiased}
#pt-notes .n{width:320px;padding:12px 14px;border-radius:12px;background:#141418;border:1px solid rgb(255 255 255/.09);box-shadow:0 8px 24px -12px rgb(0 0 0/.6)}
#pt-notes .h{display:flex;justify-content:space-between;gap:12px;font-weight:500}
#pt-notes .m{margin-top:2px;font-size:12px;color:#8e909a}
#pt-notes .t{margin-top:10px;height:2px;border-radius:1px;background:rgb(255 255 255/.1);overflow:hidden}#pt-notes .t i{display:block;height:100%;background:#c4b2ff}
#pt-notes .pos{color:#97e3c2}#pt-notes .neg{color:#f7a8c4}#pt-notes.cb .pos{color:#6cb6ff}#pt-notes.cb .neg{color:#ffa35c}#pt-notes .tab{font-variant-numeric:tabular-nums}`;
function show_note(head, meta = '', options = {}) { // head and meta are html: escape anything that isn't ours
  let stack = document.getElementById('pt-notes');
  if (!stack) {
    document.documentElement.append(Object.assign(document.createElement('style'), { id: 'pt-notes-css', textContent: NOTE_CSS }));
    document.documentElement.append(stack = Object.assign(document.createElement('div'), { id: 'pt-notes' }));
  }
  stack.classList.toggle('cb', colorblind());
  let card = options.id && stack.querySelector(`[data-id="${options.id}"]`);
  if (!card) { card = document.createElement('div'); card.className = 'n'; if (options.id) card.dataset.id = options.id; stack.append(card); }
  card.innerHTML = `<div class="h">${head}</div>${meta ? `<div class="m">${meta}</div>` : ''}${options.bar != null ? `<div class="t"><i style="width:${options.bar}%"></i></div>` : ''}`;
  clearTimeout(card.dataset.t);
  if (options.ms !== 0) card.dataset.t = setTimeout(() => card.remove(), options.ms || 4000); // ms: 0 = stays until hidden
}
const hide_note = id => document.querySelector(`#pt-notes [data-id="${id}"]`)?.remove();
const toast = text => show_note(escape_html(text));

// ---------- the dashboard's lifecycle ----------
// built once, then only shown and hidden, so reopening is instant. it's rebuilt only when the data changed,
// and that rebuild happens in the background while it's hidden, so the next open is instant too.
const dashboard = () => document.getElementById('pt');
const dashboard_open = () => !!dashboard() && !dashboard().classList.contains('pt-away');
let dashboard_stale = true; // stored data changed since the dashboard was built
function destroy_dashboard() { // tells the page-side app to free its charts and park the map, then drops the dom
  dashboard()?.dispatchEvent(new CustomEvent('pt-close'));
  dashboard()?.remove();
}
function close_dashboard() { // also folds the sync panel, which drops the sign-in form (see render_sync_panel)
  const popup = document.getElementById('pt-syncpop');
  if (popup && !popup.hidden) { popup.hidden = true; render_sync_panel(); }
  dashboard()?.classList.add('pt-away');
}
function open_dashboard() {
  if (!account) return load_account(problem => account ? open_dashboard() : toast(problem || 'sign in to geoguessr first.'));
  if (dashboard_stale || !dashboard()) build_dashboard();
  dashboard().classList.remove('pt-away');
  render_sync_panel();
  if (get_session()) sync().catch(() => {}).finally(render_sync_panel);
}
const refresh_dashboard = () => dashboard_open() ? open_dashboard() : prebuild_dashboard();
function build_dashboard(hidden = false) {
  destroy_dashboard();
  dashboard_stale = false;
  const root = document.createElement('div');
  root.id = 'pt';
  root.className = (hidden ? 'pt-away pt-loading' : 'pt-loading') + (colorblind() ? ' pt-cb' : '');
  const data = { ...read_tables(), bookmarks: get_saved('marks', []), hotkey: hotkey(), logging_on: logging_on(), colorblind: colorblind(), nick: account.nick };
  root.innerHTML = `<style>${CSS}</style>${HTML}
    <script type="application/json" id="pt-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
  document.body.append(root);
  requestAnimationFrame(() => setTimeout(() => { if (root.isConnected) start_dashboard_app(root); })); // paint the loading state before the heavy part
  for (const [id, days] of [['pt-import', 90], ['pt-importall', 365]]) {
    const button = document.getElementById(id);
    button.onclick = () => run_import(button, days);
    button.disabled = importing;
  }
  const retry = document.getElementById('pt-retrybroken');
  retry.onclick = () => run_import(retry, 36500, Infinity, get_saved('broken', [])); // any age: they were in range when they failed
  render_broken_row();
  render_sync_panel();
}
function start_dashboard_app(root) {
  // chart.js + maplibre go into the page once, straight from tampermonkey's cache (the app falls back to the cdn)
  for (const [id, tag, resource] of [['pt-lib-chart', 'script', 'chartjs'], ['pt-lib-map', 'script', 'maplibre'], ['pt-lib-mapcss', 'style', 'maplibrecss']]) {
    if (document.getElementById(id)) continue;
    const text = (() => { try { return GM_getResourceText(resource); } catch { return null; } })();
    if (text) document.head.append(Object.assign(document.createElement(tag), { id, textContent: text }));
  }
  const script = document.createElement('script'); // page context: maps and charts need the real window
  script.textContent = `try { (${dashboard_app})(${JSON.stringify(COLUMNS)}, ${show_load_error}); } catch (error) { (${show_load_error})(error); }`;
  root.append(script);
}
// the dashboard broke while loading: say so (and that the data is safe) instead of spinning forever.
// runs in the page, like the dashboard app
function show_load_error(error) {
  console.error('pinsight:', error);
  const root = document.getElementById('pt'), loader = root?.querySelector('.pt-loader');
  if (!loader) return;
  root.classList.add('pt-loading', 'pt-failed');
  loader.replaceChildren(Object.assign(document.createElement('div'), { textContent: "pinsight couldn't load your duels." }),
    Object.assign(document.createElement('small'), { textContent: `${error?.message || error}. your saved duels are untouched: reload the page to try again, and if it keeps happening, send this message to wenzhong on discord.` }));
}
// build ahead of time when the browser is idle, but never during a game (geoguessr needs the cpu there)
const in_game = () => /^\/(duels|team-duels|game|challenge|battle-royale|live-challenge|bullseye|party|competitive)/.test(location.pathname);
function prebuild_dashboard() {
  if (!account || (dashboard() && !dashboard_stale) || dashboard_open() || in_game()) return;
  (window.requestIdleCallback || setTimeout)(() => { if (!dashboard_open() && !in_game() && (dashboard_stale || !dashboard())) build_dashboard(true); }, { timeout: 4000 });
}

// ---------- sync panel ----------
// the sync panel and header chip are drawn from here (the userscript side), so passwords and tokens never pass through the page
const time_ago = t => {
  const minutes = Math.round((Date.now() - t) / 6e4);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
};
const escape_html = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function render_sync_panel(message = '') {
  const box = document.getElementById('pt-sync'), chip = document.getElementById('pt-syncchip');
  if (!box) return;
  const session = get_session(), last_sync = get_saved('synced', 0), waiting = get_saved('outbox', []).length, error = get_saved('syncerr', '');
  if (chip) {
    chip.textContent = !session ? 'sign in to sync' : sync_running ? 'syncing…' : waiting ? `${waiting} to upload` : last_sync ? `synced ${time_ago(last_sync)}` : 'not synced yet';
    chip.classList.toggle('pt-off', !session);
    chip.title = session ? `signed in as ${session.email}` : 'your duels are only in this browser. sign in to keep a copy in the cloud.';
    // the panel opens right under the chip; a click outside or esc closes it
    const popup = document.getElementById('pt-syncpop');
    const set_open = open => { popup.hidden = !open; chip.setAttribute('aria-expanded', open); if (!get_session()) render_sync_panel(); if (open) popup.querySelector('input,button')?.focus(); };
    chip.onclick = () => set_open(popup.hidden);
    if (!popup.dataset.wired) {
      popup.dataset.wired = 1;
      document.getElementById('pt').addEventListener('click', event => { if (!popup.hidden && !event.target.closest('.pt-syncwrap')) set_open(false); });
      popup.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); set_open(false); chip.focus(); } });
    }
  }
  if (!session) {
    // the email/password form only exists while the panel is open: a hidden one makes password managers (bitwarden) act up on every page
    if (document.getElementById('pt-syncpop')?.hidden) return box.replaceChildren();
    box.innerHTML = `<p class="pt-muted">pinsight keeps everything in this browser. make a free account to sync your games across devices and keep a copy in the cloud.</p>
      <form class="pt-form" id="pt-auth">
        <input class="pt-input" type="email" name="email" placeholder="email" autocomplete="email" required>
        <input class="pt-input" type="password" name="password" placeholder="password (8+ characters)" autocomplete="new-password" minlength="8" required>
        <div class="pt-row"><button class="pt-btn pt-sm" type="button" data-create>create account</button><button class="pt-btn pt-sm pt-sec" type="submit">sign in</button></div>
      </form><p class="pt-note" id="pt-syncmsg">${escape_html(message)}</p>`;
    const form = box.querySelector('#pt-auth');
    const submit = async create_account => {
      if (!form.reportValidity()) return;
      form.querySelectorAll('button').forEach(button => (button.disabled = true));
      box.querySelector('#pt-syncmsg').textContent = create_account ? 'creating your account…' : 'signing in…';
      try { render_sync_panel(await sign_in(form.email.value.trim(), form.password.value, create_account)); }
      catch (error) { render_sync_panel(error.message); }
    };
    form.onsubmit = event => { event.preventDefault(); submit(false); };
    form.querySelector('[data-create]').onclick = () => submit(true);
    return;
  }
  const status = message || (sync_running ? 'syncing…' : waiting ? `${waiting} game${waiting > 1 ? 's' : ''} waiting to upload` : last_sync ? `last synced ${time_ago(last_sync)}` : error);
  box.innerHTML = `<p class="pt-muted">signed in as <b>${escape_html(session.email)}</b>. new games upload as you play; other devices pick them up when they open pinsight.</p>
    <p class="pt-note ${error && !last_sync ? 'pt-neg' : ''}" id="pt-syncmsg">${escape_html(status)}</p>
    <div class="pt-row pt-foot2"><button class="pt-link pt-danger" type="button" data-wipe>delete my cloud data</button>
      <div class="pt-row"><button class="pt-btn pt-sm pt-sec" type="button" data-out>sign out</button><button class="pt-btn pt-sm" type="button" data-now>sync now</button></div></div>`;
  box.querySelector('[data-now]').onclick = () => {
    const to_upload = get_saved('outbox', []).length, had = get_saved('E', []).length;
    set_saved('cursor', null); // start from the first cloud row, so anything missing here comes back
    render_sync_panel('syncing…');
    sync().then(() => {
      const downloaded = get_saved('E', []).length - had, duels = n => `${n} duel${n === 1 ? '' : 's'}`;
      if (downloaded) { dashboard_stale = true; open_dashboard(); }
      render_sync_panel(!to_upload && !downloaded ? 'up to date: nothing waiting to upload, nothing in the cloud missing here.' : `synced: uploaded ${duels(to_upload)}, downloaded ${duels(downloaded)}.`);
    }, error => render_sync_panel(error.message));
  };
  box.querySelector('[data-out]').onclick = () => { GM_setValue('sb', null); render_sync_panel('signed out. your games are still in this browser.'); };
  box.querySelector('[data-wipe]').onclick = async () => {
    if (!confirm('delete every game pinsight has uploaded for this geoguessr account? games in this browser stay.')) return;
    try { await delete_cloud_games(); render_sync_panel('cloud copy deleted. games in this browser are untouched.'); } catch (error) { render_sync_panel(error.message); }
  };
}

// ---------- messages from the dashboard app ----------
window.addEventListener('message', event => {
  if (event.origin !== location.origin || !event.data?.pt) return;
  const message = JSON.parse(JSON.stringify(event.data)); // unwraps firefox's xray wrapper before storing
  switch (message.pt) {
    case 'toggle_logging': GM_setValue('on', !logging_on()); break;
    case 'colorblind': GM_setValue('cb', !!message.on); break;
    case 'close': close_dashboard(); break;
    case 'hotkey': if (typeof message.key === 'string' && message.key.length === 1) GM_setValue('hotkey', message.key); break;
    case 'restore': {
      const game_ids = [...new Set((Array.isArray(message.R) ? message.R : []).map(row => row?.[ROUND.game_id]).filter(id => typeof id === 'string'))];
      save_rows(message);
      if (Array.isArray(message.bookmarks)) set_saved('marks', [...new Set([...get_saved('marks', []), ...message.bookmarks.filter(key => typeof key === 'string')])]);
      if (get_session()) { game_ids.forEach(queue_upload); sync_soon(0); }
      dashboard_stale = true; open_dashboard();
      break;
    }
    case 'backed_up': set_saved('sincebk', 0); break;
    case 'bookmark': { // bookmarked rounds live only in this browser (and in downloads), not in the cloud copy
      const marks = new Set(get_saved('marks', []));
      if (typeof message.key === 'string') message.on ? marks.add(message.key) : marks.delete(message.key);
      set_saved('marks', [...marks]);
      break;
    }
    case 'retry_skipped': set_saved('done', {}); toast('skipped duels forgotten. run an import to recheck them.'); break;
    case 'delete_local':
      // the sync cursor stays, so the cloud copy isn't pulled straight back ('lastbk' is from older versions)
      for (const name of ['R', 'E', 'U', 'done', 'pend', 'outbox', 'syncerr', 'lastbk', 'sincebk', 'tagged', 'marks', 'broken']) delete_saved(name);
      set_saved('imported500', Date.now()); // don't refill it straight away; import is a button away
      dashboard_stale = true; open_dashboard(); toast('pinsight data in this browser deleted.');
      break;
  }
});

// ---------- startup ----------
const toggle_dashboard = () => dashboard_open() ? close_dashboard() : open_dashboard();
const hotkey = () => GM_getValue('hotkey', '`');
GM_registerMenuCommand('open / close pinsight', toggle_dashboard);
// opens the address the script was installed from (greasy fork's update link when it came from there), which brings up
// tampermonkey's update screen. without one, a greasy fork search for pinsight
GM_registerMenuCommand('update pinsight', () => {
  const script = typeof GM_info === 'object' ? GM_info.script : {};
  GM_openInTab(script.downloadURL || script.updateURL || 'https://greasyfork.org/en/scripts?q=pinsight', { active: true });
});
// only the hotkey itself is touched; every other key goes to the game
addEventListener('keydown', event => {
  if (event.key !== hotkey() || event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.target.closest?.('input,textarea,select') || event.target.isContentEditable) return;
  event.preventDefault(); toggle_dashboard();
});
// an open dashboard refreshes itself when a game is saved (in this tab or another)
let refresh_timer; // one save writes several keys: refresh once
const watch_saved_tables = () => {
  for (const table of TABLES) GM_addValueChangeListener(`${account.id}:${table}`, () => {
    dashboard_stale = true;
    if (importing) return; // the import refreshes once at the end
    clearTimeout(refresh_timer); refresh_timer = setTimeout(refresh_dashboard, 300);
  });
};
// refresh who's logged in once per page load (accounts can switch); start watching once we know
load_account(problem => {
  // signed out of geoguessr: nothing to log, nothing to say. anything else (geoguessr down, no connection): say so,
  // since duels played on this page won't be logged
  if (!account) return problem && !problem.startsWith('sign in') && toast(`duels on this page won't be logged: ${problem}`);
  watch_saved_tables();
  prebuild_dashboard();
  if (Date.now() - get_saved('synced', 0) > 600e3) sync_soon(3000);
  catch_up(); // first run: imports the last 100
  // rounds saved before guess countries were stored get them once, in the background
  if (!get_saved('tagged', 0)) setTimeout(() => {
    const rounds = get_saved('R', []);
    if (tag_guess_countries(rounds)) set_saved('R', rounds);
    if (country_shapes) set_saved('tagged', 1);
  }, 4000);
});
// geoguessr is a single-page app: watch the url for page changes
let last_href = '';
setInterval(() => {
  if (location.href === last_href) return;
  last_href = location.href;
  check_pending_duels(); prebuild_dashboard(); catch_up();
}, 1000);

// ---------- the dashboard app (runs in the page) ----------
// gets the stored tables as json (#pt-data) and the column names. it never writes storage itself: everything that
// should stick is sent to the userscript with postMessage.
function dashboard_app(COLUMNS, show_load_error) {
  const data = JSON.parse(document.getElementById('pt-data').textContent);
  const root = document.getElementById('pt');
  const el = id => document.getElementById('pt-' + id);
  const send = message => window.postMessage(message, location.origin);

  // ---------- data: rows → objects, once ----------
  const to_object = (names, row) => { const object = {}; for (let i = 0; i < names.length; i++) object[names[i]] = row[i]; return object; };
  const all_ratings = data.E.map(row => to_object(COLUMNS.rating, row));
  const all_duels = data.U.map(row => { const duel = to_object(COLUMNS.duel, row); duel.rounds = duel.rounds.map(r => to_object(COLUMNS.duel_round, r)); return duel; });
  // ranked solo duels only (a ranked duel is one with a rating change): anything else stored by older versions never shows
  const ranked_ids = new Set(all_ratings.map(rating => rating.game_id));
  const rounds = data.R.map(row => to_object(COLUMNS.round, row)).filter(round => round.kind === 'duel' && ranked_ids.has(round.game_id));
  const logged_ids = new Set(rounds.map(round => round.game_id));
  const ratings = all_ratings.filter(rating => logged_ids.has(rating.game_id)), duels = all_duels.filter(duel => logged_ids.has(duel.game_id));
  { // the ranked mode (from the rating change) wins over the mode read from movement options, which older saves could get wrong
    const mode_of = Object.fromEntries(ratings.map(rating => [rating.game_id, rating.mode]));
    for (const round of rounds) round.mode = mode_of[round.game_id] || round.mode;
    for (const duel of duels) duel.mode = mode_of[duel.game_id] || duel.mode;
  }
  // guess country, tagged by the userscript when the round was saved: undefined = not tagged, null = sea, else 'fr' etc.
  for (const round of rounds) round.guess_country = round.guess_country === undefined ? undefined : round.guess_country || null;
  { // round.vs = your score minus your opponent's in that round. the duel row holds both; match your score in order,
    // since a round you didn't guess has no round row
    const results_of = Object.fromEntries(all_duels.map(duel => [duel.game_id, duel.rounds])), next_index = {};
    for (const round of rounds) {
      const results = results_of[round.game_id];
      if (!results) continue;
      let j = next_index[round.game_id] ?? 0;
      while (j < results.length && results[j].my_score !== round.score) j++;
      if (j < results.length) { round.vs = round.score - results[j].their_score; next_index[round.game_id] = j + 1; }
    }
  }
  const by_time = (a, b) => a.time - b.time;
  duels.sort(by_time); rounds.sort(by_time); ratings.sort(by_time);
  const rating_of = Object.fromEntries(ratings.map(rating => [rating.game_id, rating]));
  const duel_of = Object.fromEntries(duels.map(duel => [duel.game_id, duel]));
  const rounds_of = {}; for (const round of rounds) (rounds_of[round.game_id] ??= []).push(round); // in time order
  if (data.nick) el('nick').textContent = data.nick;

  // ---------- formatting ----------
  // formatters are built once: toLocaleString / toLocaleDateString build a new one per call, which is slow over thousands of rows
  const integer = new Intl.NumberFormat();
  const format_int = x => integer.format(Math.round(x));
  const mean = values => values.reduce((sum, x) => sum + x, 0) / (values.length || 1);
  const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[sorted.length >> 1] : 0; };
  const max_of = (values, start = -Infinity) => { let max = start; for (const x of values) max = Math.max(max, x); return max; }; // Math.max(...a) overflows the stack on big arrays
  // map names etc. come from geoguessr (and restore files): never put them in html unescaped
  const escape_html = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const is_country_code = code => typeof code === 'string' && /^[a-z]{2}$/i.test(code);
  const date_format = options => new Intl.DateTimeFormat(undefined, options).format, utc_format = options => date_format({ ...options, timeZone: 'UTC' });
  const SHORT_DATE = date_format({ month: 'short', day: 'numeric' }), WEEKDAY_DATE = utc_format({ weekday: 'short', month: 'short', day: 'numeric' }), MONTH = utc_format({ month: 'short' });
  const CLOCK = date_format({ hour: 'numeric', minute: '2-digit' });
  const short_date = seconds => SHORT_DATE(seconds * 1e3);
  const when = seconds => `${short_date(seconds)} · ${CLOCK(seconds * 1e3)}`; // how a duel or round is labelled everywhere
  const region_names = new Intl.DisplayNames(['en'], { type: 'region' }), country_names = {};
  const country_name = code => country_names[code] ??= (() => { try { return is_country_code(code) ? escape_html(region_names.of(code.toUpperCase())) : 'unknown'; } catch { return escape_html(code); } })();
  const count = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`; // '1 round', '1,204 rounds'

  // ---------- shared bits of markup, so every card says things the same way ----------
  const tone = d => d > 0 ? 'pt-pos' : d < 0 ? 'pt-neg' : 'pt-dim';
  const signed = d => d == null ? '–' : (d > 0 ? '+' : '') + d;
  const arrow = d => `<span class="${tone(d)}">${d >= 0 ? '▲' : '▼'} ${format_int(Math.abs(d))}</span>`;
  const empty_box = text => `<div class="pt-emptybox">${text}</div>`;
  const kpi = (label, value, sub = '') => `<div class="pt-kpi"><div class="pt-label">${label}</div><div class="pt-lg tabular">${value}</div><div class="pt-meta tabular">${sub}</div></div>`;
  const stat = (label, value, cls = '') => `<div><div class="pt-label">${label}</div><div class="pt-md tabular ${cls}">${value}</div></div>`;
  const flag = code => is_country_code(code) ? `<img class="pt-flag" src="https://flagcdn.com/w40/${code.toLowerCase()}.png" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : '<span class="pt-flag"></span>';
  const token = name => getComputedStyle(root).getPropertyValue('--' + name).trim(); // a css variable: colors follow the theme
  const ratings_vs = duel => {
    const rating = rating_of[duel.game_id], mine = duel.my_rating ?? rating?.rating_before, theirs = duel.their_rating ?? rating?.their_rating;
    return `${mine ? format_int(mine) : '–'}<span class="pt-dim">vs</span>${flag(duel.their_country)}${theirs ? format_int(theirs) : '–'}`;
  };
  const rating_change = rating => rating && rating.rating_after != null && rating.rating_before != null ? rating.rating_after - rating.rating_before : null; // null: unrated
  const loads = window.__pinsight_scripts ||= {};
  const load_script = src => loads[src] ||= new Promise((resolve, reject) => {
    const script = document.createElement('script'); script.src = src; script.onload = resolve;
    script.onerror = () => { delete loads[src]; script.remove(); reject(); }; // lets a later open retry
    document.head.append(script);
  });

  // ---------- state ----------
  const app_id = Math.random(); // tells this dashboard apart from a newer one sharing the map
  let closed = false, map_note = '', map, charts = {}, worst = [];
  let range_days = 30, sort_by = 'lost', sort_dir = 1, country_metric = 'hit', progress_view = 'rating', selected_game = '', selected_round = null;
  let duel_result = 'all', duel_opponent = 'any', practice_source = 'worst';
  const bookmarks = new Set(data.bookmarks || []), round_key = round => `${round.game_id}:${round.time}`;
  // always one mode (moving vs nm vs nmpz are too different to pool): your latest duel's; one you pick sticks (in this tab) until your next duel
  const MODES = ['moving', 'nm', 'nmpz'], latest_id = ratings.at(-1)?.game_id, chosen = window.__pinsight_mode;
  let mode = chosen && chosen.last === latest_id ? chosen.mode : ratings.at(-1)?.mode || 'moving';
  // what the filters at the top select; recomputed only when mode or range change
  let view = null;

  // ---------- charts ----------
  // a chart is only rebuilt when what it shows changed (its key), not for every redraw
  // x labels: about 6, evenly spaced, and never the same date twice (a busy day has many points under one date)
  const spaced_labels = (labels, max = 6) => {
    const shown = labels.map(() => ''), step = Math.max(1, Math.ceil(labels.length / max));
    for (let i = 0, last = -Infinity; i < labels.length; i++) {
      if (i - last >= step && (last < 0 || labels[i] !== labels[last])) { shown[i] = labels[i]; last = i; }
    }
    return shown;
  };
  const chart = (id, key, config) => {
    if (charts[id]?.key === key) return;
    const shown = spaced_labels(config.data.labels), x = config.options.scales.x;
    config.options.scales.x = { ...x, ticks: { ...x.ticks, autoSkip: false, maxRotation: 0, callback: (_, i) => shown[i] } };
    charts[id]?.destroy(); charts[id] = Object.assign(new Chart(el(id), config), { key });
  };
  const forget_charts = () => { for (const c of Object.values(charts)) c.key = null; }; // theme or fonts changed: redraw them all
  // a line never needs more points than the chart is wide
  const thin = (values, n = 300) => values.length <= n ? values : values.filter((_, i) => i % Math.ceil(values.length / n) === 0 || i === values.length - 1);
  const axes = (x, y, y_extra = {}) => {
    const title = text => ({ display: true, text, color: token('subtle'), font: { size: 11 } });
    return { x: { ...CHART_OPTIONS.scales.x, title: title(x) }, y: { ...CHART_OPTIONS.scales.y, ...y_extra, title: title(y) } };
  };
  const CHART_OPTIONS = { maintainAspectRatio: false, animation: false, layout: { padding: { left: 4, right: 4 } }, interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: { backgroundColor: '#1e1e24', borderColor: 'rgba(255,255,255,.16)', borderWidth: 1, padding: 10, cornerRadius: 8, boxPadding: 4, titleFont: { weight: 500 } } },
    scales: { x: { ticks: { maxTicksLimit: 6 }, grid: { display: false }, border: { display: false } },
      y: { grid: { display: false }, border: { display: false }, ticks: { maxTicksLimit: 4 } } } };
  const line = (label, values, color, fill) => ({ label, data: values, borderColor: color, backgroundColor: fill || color, fill: !!fill,
    pointRadius: 0, pointHoverRadius: 4, borderWidth: 2, tension: .35, spanGaps: true });
  const rolling_mean = (values, window_size) => { // O(n)
    let total = 0;
    return values.map((x, i) => (total += x - (i >= window_size ? values[i - window_size] : 0)) / Math.min(i + 1, window_size));
  };
  const close_app = () => {
    for (const c of Object.values(charts)) c.destroy(); // chart.js keeps resize observers alive otherwise
    charts = {};
    ['pts', 'lines', 'guesses', 'ring'].forEach(source => put(source, [])); // nothing left drawing while closed
    if (window.__pinsight_map?.app === app_id) window.__pinsight_map.pick = null;
    closed = true;
    document.removeEventListener('keydown', on_escape, true);
  };
  root.addEventListener('pt-close', close_app);

  // ---------- map ----------
  const collection = features => ({ type: 'FeatureCollection', features });
  const put = (source, features) => map?.getSource(source)?.setData(collection(features));
  const point = (lng_lat, properties = {}, id) => ({ type: 'Feature', id, properties, geometry: { type: 'Point', coordinates: lng_lat } });
  // lines take the short way round: a guess across the pacific shouldn't draw across the whole map
  const near = (lng, guess_lng) => guess_lng - lng > 180 ? guess_lng - 360 : lng - guess_lng > 180 ? guess_lng + 360 : guess_lng;
  const guess_point = round => [near(round.lng, round.guess_lng), round.guess_lat];
  const guess_line = (round, opacity, width) => ({ type: 'Feature', properties: { o: opacity, w: width }, geometry: { type: 'LineString', coordinates: [[round.lng, round.lat], guess_point(round)] } });
  // basemap: openfreemap vector tiles (free, no key), drawn with just what we need: land, water, borders, country names
  const map_style = () => ({ version: 8, glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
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
      { id: 'lines', type: 'line', source: 'lines', paint: { 'line-color': '#fff', 'line-opacity': ['get', 'o'], 'line-width': ['get', 'w'] } },
      { id: 'guesses', type: 'circle', source: 'guesses', paint: { 'circle-radius': ['get', 'r'], 'circle-color': '#fff',
        'circle-stroke-color': token('surface'), 'circle-stroke-width': 1.5 } },
      { id: 'ring', type: 'circle', source: 'ring', paint: { 'circle-radius': 6.5, 'circle-color': ['get', 'c'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } },
      { id: 'dots', type: 'circle', source: 'pts', paint: { 'circle-radius': ['case', ['boolean', ['feature-state', 'hover'], false], 5.5, 3.5],
        'circle-color': ['get', 'c'], 'circle-stroke-color': '#fff', 'circle-stroke-width': ['case', ['boolean', ['feature-state', 'hover'], false], 1.5, 0] } },
    ] });
  const fit = (lng_lats, max_zoom) => {
    if (!map || !lng_lats.length) return;
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    for (const [lng, lat] of lng_lats) { west = Math.min(west, lng); south = Math.min(south, lat); east = Math.max(east, lng); north = Math.max(north, lat); }
    map.fitBounds([[west, south], [east, north]], { padding: 60, maxZoom: max_zoom, duration: 500 });
  };
  // distance → color, along the bad → good ramp (pink, peach, yellow, mint). rebuilt when the theme changes
  let palette = {}, ramp = [];
  const read_palette = () => {
    palette = Object.fromEntries(['blue', 'lav', 'pink', 'peach', 'mint', 'yellow'].map(name => [name, token('p-' + name)]));
    ramp = [palette.pink, palette.peach, palette.yellow, palette.mint].map(hex => hex.match(/\w\w/g).map(x => parseInt(x, 16)));
  };
  // on a log scale of how far off you were: score falls exponentially with distance, so a linear score ramp spends most
  // of its colors on far misses. here every 10× in distance moves the color the same amount:
  // ≤ 50 km mint, ~180 km yellow, ~700 km peach, ≥ 2,500 km pink
  const NEAR_KM = 50, FAR_KM = 2500, color_cache = new Map();
  const ramp_at = goodness => { // 0 = bad (pink) … 1 = good (mint), as [r, g, b]
    const t = Math.min(1, Math.max(0, goodness)) * 3, i = Math.min(2, t | 0), f = t - i;
    return ramp[i].map((c, j) => Math.round(c + (ramp[i + 1][j] - c) * f));
  };
  const round_color = round => ramp_at(Math.log(FAR_KM / Math.max(round.km, 1)) / Math.log(FAR_KM / NEAR_KM));
  const round_rgb = round => { let rgb = color_cache.get(round.km); if (!rgb) color_cache.set(round.km, rgb = `rgb(${round_color(round)})`); return rgb; };
  let map_rounds = [], map_points = []; // what the map shows now (point i = map_rounds[i])

  // ---------- rendering ----------
  // render_all: after a filter or theme change. every other control re-renders only the cards it affects.
  function render_all() {
    if (!window.Chart || closed) return;
    read_palette(); color_cache.clear();
    const since = range_days ? Date.now() / 1e3 - range_days * 86400 : 0;
    const in_view = row => row.time >= since && row.mode === mode;
    view = { since, rounds: rounds.filter(in_view), ratings: ratings.filter(in_view), duels: duels.filter(in_view) };
    view.scores = view.rounds.map(round => round.score);
    view.countries = country_stats(view.rounds);
    view.key = since + '|' + mode;
    if (!map_note) el('stat').textContent = `${count(new Set(view.rounds.map(round => round.game_id)).size, 'duel')} · ${count(view.rounds.length, 'round')}`;
    render_rating_card();
    render_kpis();
    render_activity();
    render_map();
    render_best_worst();
    render_country_table();
    render_progress();
    render_practice();
    render_duel_list();
    root.classList.remove('pt-loading');
  }

  // overview: the selected mode's own rating, plus every mode's current rating
  const rating_after = rating => rating.mode_rating_after ?? rating.rating_after, rating_before = rating => rating.mode_rating_before ?? rating.rating_before;
  const has_rating = rating => rating_after(rating) != null && rating_before(rating) != null; // bronze / silver duels have none
  const current_mode_ratings = {}; // each mode's latest rating, whatever the filters
  for (const rating of ratings) if (rating.mode_rating_after != null) current_mode_ratings[rating.mode] = rating.mode_rating_after;
  function render_rating_card() {
    const shown = view.ratings.filter(has_rating), last = shown.at(-1), last_change = last ? rating_after(last) - rating_before(last) : 0;
    el('elo-title').textContent = `${mode} rating`;
    el('elo-now').textContent = last ? format_int(rating_after(last)) : '–';
    el('elo-d').innerHTML = last ? `${arrow(last_change)} last duel`
      : view.ratings.length ? 'no rating yet: geoguessr shows one from gold division up' : `no ranked ${mode} duels${range_days ? ' in this range' : ' yet'}`;
    const midnight = new Date(Date.now()).setHours(0, 0, 0, 0) / 1e3, today = ratings.filter(rating => rating.mode === mode && rating.time >= midnight);
    const rated_today = today.filter(has_rating), won_today = today.filter(rating => rating.win).length;
    const today_change = rated_today.length ? rating_after(rated_today.at(-1)) - rating_before(rated_today[0]) : null;
    el('elo-today').innerHTML = today.length
      ? `today <b>${count(today.length, 'duel')}</b> · ${won_today}–${today.length - won_today}${today_change == null ? '' : ` · <span class="${tone(today_change)}">${signed(today_change)}</span>`}`
      : 'no duels today';
    el('elo-modes').innerHTML = MODES.map((m, i) =>
      `<button class="pt-pill${mode === m ? ' pt-on' : ''}" data-pickmode="${m}" style="--k:${[palette.peach, palette.mint, palette.pink][i]}" title="show ${m}"><span>${m}</span><b class="tabular">${current_mode_ratings[m] != null ? format_int(current_mode_ratings[m]) : '–'}</b></button>`).join('');
    const this_week = shown.filter(rating => rating.time > Date.now() / 1e3 - 7 * 86400);
    const week_change = this_week.length ? rating_after(last) - rating_before(this_week[0]) : 0;
    el('elo-foot').innerHTML = stat('peak', shown.length ? format_int(max_of(shown.map(rating_after))) : '–') +
      stat('last 7 days', this_week.length ? signed(week_change) : '–', this_week.length ? tone(week_change) : '') +
      stat('overall rating', (last => last ? format_int(last.rating_after) : '–')(ratings.findLast(rating => rating.rating_after != null))); // across modes, as geoguessr shows it
  }

  // overview: the numbers
  function render_kpis() {
    const { rounds: shown, scores, duels: shown_duels } = view, average = mean(scores);
    const percent = (n, of) => of ? Math.round(100 * n / of) + '%' : '–';
    const wins = shown_duels.filter(duel => duel.win).length, duel_rounds = shown_duels.flatMap(duel => duel.rounds);
    const tagged = shown.filter(round => round.guess_country != null && round.country), recent_change = mean(scores.slice(-50)) - average;
    el('stats').innerHTML = [
      kpi('win rate', percent(wins, shown_duels.length), shown_duels.length ? `${wins}–${shown_duels.length - wins}` : ''),
      kpi('avg score', shown.length ? format_int(average) : '–', scores.length > 75 ? `${arrow(recent_change)} last 50` : ''),
      kpi('rounds won', percent(duel_rounds.filter(r => r.my_score > r.their_score).length, duel_rounds.length), duel_rounds.length ? `of ${duel_rounds.length.toLocaleString()}` : ''),
      kpi('4,500+', percent(scores.filter(x => x >= 4500).length, shown.length), (perfect => perfect ? count(perfect, 'perfect 5k') : '')(shown.filter(round => round.km < 1).length)),
      kpi('vs opponent', duel_rounds.length ? signed(Math.round(mean(duel_rounds.map(r => r.my_score - r.their_score)))) : '–', duel_rounds.length ? 'avg points per round' : ''),
      kpi('right country', percent(tagged.filter(round => round.guess_country === round.country).length, tagged.length), ''),
    ].join('');
  }

  // activity: streak + the last 26 weeks, in utc days like geoguessr's own streak. every mode and every date counts,
  // so it doesn't depend on the filters: it's only redrawn when the day changes
  const scores_by_day = {};
  for (const round of rounds) (scores_by_day[Math.floor(round.time / 86400)] ??= []).push(round.score);
  const days_played = Object.keys(scores_by_day).map(Number).sort((a, b) => a - b);
  let activity_day = null;
  function render_activity() {
    const today = Math.floor(Date.now() / 864e5);
    if (today === activity_day) return;
    activity_day = today;
    const start = today - 7 * 25 - new Date(today * 864e5).getUTCDay(); // a sunday, 26 columns back
    const counts = days_played.filter(day => day >= start).map(day => scores_by_day[day].length).sort((a, b) => a - b);
    const quantile = f => counts[Math.floor(f * (counts.length - 1))] || 1;
    const level = n => !n ? 0 : n <= quantile(.25) ? 1 : n <= quantile(.5) ? 2 : n <= quantile(.75) ? 3 : 4;
    let cells = '', months = '', last_month = -1, last_label = -9;
    for (let day = start; day <= today; day++) {
      const scores = scores_by_day[day] || [], date = new Date(day * 864e5), column = (day - start) / 7 | 0;
      cells += `<i class="pt-l${level(scores.length)}${day === today ? ' pt-today' : ''}" title="${WEEKDAY_DATE(date)} · ${scores.length ? `${count(scores.length, 'round')} · avg ${format_int(mean(scores))}` : 'no games'}"></i>`;
      if (date.getUTCDay() === 0 && date.getUTCMonth() !== last_month) {
        if (column - last_label >= 3) months += `<span style="grid-column:${column + 1}">${MONTH(date).toLowerCase()}</span>`, last_label = column;
        last_month = date.getUTCMonth();
      }
    }
    // streaks over every day ever played; today doesn't break it until it's over
    let run = 0, best = 0;
    days_played.forEach((day, i) => { run = i && day === days_played[i - 1] + 1 ? run + 1 : 1; best = Math.max(best, run); });
    const current = days_played.length && days_played.at(-1) >= today - 1 ? run : 0;
    el('cal').innerHTML = cells;
    el('cal-m').innerHTML = months;
    el('streak').textContent = current;
    el('cal-sum').innerHTML = days_played.length ? `best <b>${best}</b> · <b>${days_played.filter(day => day >= today - 364).length}</b> days played this year` : 'play a ranked duel to start a streak.';
  }

  // map: every round as a dot colored by how far off you were (a focused duel only changes the map, not the stats)
  function render_map() {
    map_rounds = selected_game ? rounds_of[selected_game] || [] : view.rounds;
    el('map-empty').hidden = !!map_rounds.length;
    map_points = map_rounds.map((round, i) => point([round.lng, round.lat], { c: round_rgb(round) }, i));
    put('pts', map_points); // the map can arrive after the charts; the sources simply fill in once it's there
    draw_selection();
    render_game_chip();
  }
  function render_game_chip() {
    el('gchip').hidden = !selected_game;
    if (selected_game) el('gchip').innerHTML = `${(duel => duel ? when(duel.time) : 'duel')(duel_of[selected_game])}<span aria-hidden="true">✕</span>`;
  }

  // countries: one pass over the rounds per country
  function country_stats(shown) {
    const by_country = {};
    for (const round of shown) (by_country[round.country || ''] ??= []).push(round);
    return Object.entries(by_country).map(([code, list]) => {
      let score_sum = 0, good = 0, lost = 0, lost_wrong = 0, lost_right = 0, tagged = 0, right = 0, rounds_won = 0;
      const right_km = [], vs = [];
      for (const round of list) {
        const round_lost = 5000 - round.score;
        score_sum += round.score; lost += round_lost;
        if (round.score >= 4500) good++;
        // points lost, split by whether your guess landed in the country (untagged rounds count only in the total)
        if (round.guess_country !== undefined && round.guess_country !== code) lost_wrong += round_lost;
        if (round.guess_country === code) { lost_right += round_lost; if (round.guess_country != null) right_km.push(round.km); }
        if (round.guess_country != null) { tagged++; if (round.guess_country === code) right++; }
        if (round.vs != null) { vs.push(round.vs); if (round.vs > 0) rounds_won++; } // won = outscored your opponent (a tie isn't a win)
      }
      return { code, n: list.length, avg: score_sum / list.length, good: good / list.length, lost, lost_wrong, lost_right,
        hit: tagged ? right / tagged : null,
        region: right_km.length >= 3 ? median(right_km) : null, // region guessing: median km off in the rounds you got the country right
        vs: vs.length ? mean(vs) : null, round_win: vs.length ? rounds_won / vs.length : null };
    });
  }
  // best/worst by one plain stat at a time, picked with the switch; a country needs a few rounds to be ranked
  const METRICS = {
    hit: { get: x => x.hit, format: v => Math.round(100 * v) + '%', bar: v => v, higher_is_better: true, sub: 'how often your guess lands in the country' },
    region: { get: x => x.region, format: v => format_int(v) + ' km', bar: (v, max) => 1 - v / (max * 1.1), higher_is_better: false, sub: 'median km off, in rounds you got the country right' },
    s: { get: x => x.avg, format: format_int, bar: v => v / 5000, higher_is_better: true, sub: 'avg score per round' },
    good: { get: x => x.good, format: v => Math.round(100 * v) + '%', bar: v => v, higher_is_better: true, sub: 'share of rounds scoring 4,500+' },
    won: { get: x => x.round_win, format: v => Math.round(100 * v) + '%', bar: v => v, higher_is_better: true, sub: 'share of rounds where you outscored your opponent' },
    vs: { get: x => x.vs, format: v => signed(Math.round(v)), bar: v => (v + 2000) / 4000, higher_is_better: true, sub: 'avg points you gain or lose vs your opponent per round (the damage you deal)' },
  };
  function render_best_worst() {
    const metric = METRICS[country_metric], countries = view.countries;
    // a country needs enough rounds to be ranked: at least 5, more as your history grows (√rounds / 2: 9 at 350 rounds, 20 at 1,600)
    const min_rounds = Math.min(max_of(countries.map(x => x.n), 1), Math.max(5, Math.round(Math.sqrt(view.rounds.length) / 2)));
    const ranked = countries.filter(x => x.n >= min_rounds && x.code && metric.get(x) != null)
      .sort((a, b) => (metric.higher_is_better ? 1 : -1) * (metric.get(b) - metric.get(a)) || b.n - a.n);
    const max = max_of(ranked.map(metric.get), 1);
    // each bar is colored by its own value on the bad → good ramp (linear, like the bar's length), not by which list it's in
    const row = (x, i, fill = metric.bar(metric.get(x), max), color = `rgb(${ramp_at(fill)})`) => `<div class="pt-crow"><span class="pt-rank">${i + 1}</span>${flag(x.code)}
      <span class="pt-cname">${country_name(x.code)}<small>${count(x.n, 'round')}</small></span>
      <span class="pt-meter"><span style="width:${100 * Math.min(1, fill)}%;background:${color}"></span></span><b class="tabular">${metric.format(metric.get(x))}</b></div>`;
    const best_count = Math.min(5, Math.ceil(ranked.length / 2)); // split so a country never shows up in both lists
    const none = empty_box(view.rounds.length ? 'a country shows up here after a few rounds in it.' : 'no rounds in these filters.');
    el('best').innerHTML = ranked.slice(0, best_count).map((x, i) => row(x, i)).join('') || none;
    el('worst').innerHTML = ranked.slice(best_count).reverse().slice(0, 5).map((x, i) => row(x, i)).join('') || none;
    el('minn').textContent = `${metric.sub} · min ${count(min_rounds, 'round')}`;
  }

  // the "every country" table: sortable, paged
  let table_rows = [], table_page = 0, duel_rows = [], duel_page = 0, max_lost = 1;
  const TABLE_PAGE_SIZE = 10, DUEL_PAGE_SIZE = 6;
  const SORT_KEYS = { name: x => country_name(x.code), n: x => -x.n, s: x => -x.avg, good: x => -x.good, hit: x => -(x.hit ?? -1), region: x => x.region ?? 1e9, lost: x => -x.lost, won: x => -(x.round_win ?? -1) };
  function render_country_table() {
    const key = SORT_KEYS[sort_by];
    table_rows = view.countries.slice().sort((a, b) => { const p = key(a), q = key(b); return sort_dir * (typeof p === 'string' ? p.localeCompare(q) : p - q); });
    max_lost = max_of(table_rows.map(x => x.lost), 1); // the longest bar
    render_table_page();
    root.querySelectorAll('th[data-s]').forEach(th => { th.classList.toggle('pt-on', th.dataset.s === sort_by); th.classList.toggle('pt-asc', th.dataset.s === sort_by && sort_dir < 0); });
  }
  // pages: a fixed number of rows (padded), so the cards keep their height while you flip through
  function pager(id, count, per_page, page, go_to) {
    const pages = Math.max(1, Math.ceil(count / per_page)), box = el(id);
    box.hidden = pages < 2;
    page = Math.min(page, pages - 1); // filters can shrink the list under you
    box.innerHTML = `<button data-p="-1" aria-label="previous page"${page ? '' : ' disabled'}>‹</button><span class="pt-meta tabular">${page + 1} / ${pages}</span>` +
      `<button data-p="1" aria-label="next page"${page < pages - 1 ? '' : ' disabled'}>›</button>`;
    box.onclick = event => { const button = event.target.closest('[data-p]'); if (button && !button.disabled) go_to(page + +button.dataset.p); };
    return page;
  }
  function render_table_page() {
    table_page = pager('cc-pages', table_rows.length, TABLE_PAGE_SIZE, table_page, page => { table_page = page; render_table_page(); });
    const page_rows = table_rows.slice(table_page * TABLE_PAGE_SIZE, (table_page + 1) * TABLE_PAGE_SIZE);
    el('cc').innerHTML = page_rows.map(x => `<tr><td><span class="pt-cell">${flag(x.code)}${country_name(x.code)}</span></td><td class="pt-num">${x.n}</td><td class="pt-losttd" title="wrong country ${format_int(x.lost_wrong)} · wrong region ${format_int(x.lost_right)}"><span class="pt-lost"><span class="pt-split" style="width:${100 * x.lost / max_lost}%">${x.lost_wrong ? `<span class="pt-sw-wrong" style="flex:${x.lost_wrong}"></span>` : ''}${x.lost_right ? `<span class="pt-sw-right" style="flex:${x.lost_right}"></span>` : ''}</span></span><span class="pt-w tabular">${format_int(x.lost)}</span></td>
      <td class="pt-num"><span class="pt-bar" style="--v:${x.avg / 50}%"></span><span class="pt-w">${format_int(x.avg)}</span></td><td class="pt-num">${Math.round(100 * x.good)}%</td>
      <td class="pt-num">${x.round_win == null ? '<span class="pt-dim">–</span>' : Math.round(100 * x.round_win) + '%'}</td>
      <td class="pt-num">${x.hit == null ? '–' : Math.round(100 * x.hit) + '%'}</td><td class="pt-num">${x.region == null ? '<span class="pt-dim">–</span>' : format_int(x.region) + ' km'}</td></tr>`).join('') +
      (table_rows.length ? '' : '<tr class="pt-emptyrow"><td colspan="8">no rounds in these filters.</td></tr>') +
      (table_rows.length > TABLE_PAGE_SIZE ? '<tr class="pt-pad"><td colspan="8">&nbsp;</td></tr>'.repeat(TABLE_PAGE_SIZE - page_rows.length) : '');
  }

  // progress: one chart, rating or score
  function render_progress() {
    const { since, rounds: shown_rounds, scores } = view, shown = view.ratings.filter(has_rating); // rating lines: rated duels only
    const all_modes = ratings.filter(rating => rating.time >= since && rating.rating_after != null && rating.rating_before != null); // overall rating: every mode
    const empty = progress_view === 'overall' ? all_modes.length < 2 : progress_view === 'score' ? shown_rounds.length < 2
      : progress_view === 'winrate' ? view.ratings.length < 2 : shown.length < 2;
    el('prog-empty').hidden = !empty; el('prog').style.visibility = empty ? 'hidden' : '';
    const key = view.key + '|' + progress_view;
    if (progress_view === 'winrate') { // rolling win rate over your last 20 duels in this mode
      const window_size = 20, points = thin(view.ratings.map((rating, i) => ({ rating, i })), 400); // every duel, rated or not
      const rates = rolling_mean(view.ratings.map(rating => rating.win ? 100 : 0), window_size);
      const tooltip = { ...CHART_OPTIONS.plugins.tooltip, callbacks: { label: item => ` ${Math.round(item.parsed.y)}% of the last ${Math.min(points[item.dataIndex].i + 1, window_size)} duels` } };
      chart('prog', key, { type: 'line', options: { ...CHART_OPTIONS, plugins: { ...CHART_OPTIONS.plugins, tooltip },
        scales: axes('duels, oldest → newest', `win rate, last ${window_size} duels`, { min: 0, max: 100, ticks: { ...CHART_OPTIONS.scales.y.ticks, callback: v => v + '%' } }) },
        data: { labels: points.map(p => short_date(p.rating.time)), datasets: [line('win rate', points.map(p => rates[p.i]), palette.mint, palette.mint + '1c')] } });
    } else if (progress_view !== 'score') {
      // one evenly spaced point per logged duel (its rating after). every duel also stores the rating before it: when that
      // doesn't match the previous logged duel's "after", the rating moved in between (decay, a new season or rating reset,
      // or a duel pinsight didn't log),
      // so the step into that duel is drawn dotted. the difference is never counted as a duel's result
      const overall = progress_view === 'overall', source = overall ? all_modes : shown;
      const after = overall ? rating => rating.rating_after : rating_after, before = overall ? rating => rating.rating_before : rating_before;
      const points = thin(source.map((rating, i) => ({ rating, y: after(rating), gap: i ? before(rating) - after(source[i - 1]) : 0 })), 400);
      const color = overall ? palette.lav : { moving: palette.peach, nm: palette.mint, nmpz: palette.pink }[mode];
      const tooltip = { ...CHART_OPTIONS.plugins.tooltip, filter: item => item.datasetIndex === 1, // the fill layer has no tooltip
        callbacks: { footer: ([item]) => { const p = item && points[item.dataIndex]; return p?.gap ? `${signed(p.gap)} between the previous logged duel and this one\n(decay, a new season, or a duel pinsight didn't log)` : ''; } } };
      const values = points.map(p => p.y), label = overall ? 'overall rating' : `${mode} rating`;
      chart('prog', key, { type: 'line', options: { ...CHART_OPTIONS, plugins: { ...CHART_OPTIONS.plugins, tooltip }, scales: axes('duels, oldest → newest', 'rating') },
        data: { labels: points.map(p => short_date(p.rating.time)),
          // a dashed segment splits chart.js's fill into strips, so the fill is its own borderless layer under the line
          datasets: [{ ...line(label, values, 'transparent', color + '1c'), borderWidth: 0, pointHoverRadius: 0 },
            { ...line(label, values, color), segment: { borderDash: s => points[s.p1DataIndex]?.gap ? [3, 4] : undefined } }] } });
    } else {
      const window_size = Math.min(50, Math.max(5, shown_rounds.length >> 2));
      chart('prog', key, { type: 'line', options: { ...CHART_OPTIONS, scales: axes('rounds, oldest → newest', `avg score (last ${window_size} rounds)`, { min: 0, max: 5000 }) },
        data: { labels: thin(shown_rounds).map(round => short_date(round.time)), datasets: [line(`avg score · rolling ${window_size} rounds`, thin(rolling_mean(scores, window_size)), palette.blue, palette.blue + '22')] } });
    }
  }

  // practice map, with the filters at the top (so one mode per map): your n worst rounds, or every round you bookmarked
  function render_practice() {
    const bookmarked = practice_source === 'bookmarked';
    const pool = bookmarked ? view.rounds.filter(round => bookmarks.has(round_key(round))) : view.rounds;
    if (!bookmarked && pool.length && +el('n').value > pool.length) el('n').value = pool.length; // never "50 of 27"
    worst = bookmarked ? pool : pool.slice().sort((a, b) => a.score - b.score).slice(0, +el('n').value || 0);
    el('n').closest('.pt-field').hidden = bookmarked;
    el('n-max').textContent = pool.length.toLocaleString();
    el('export').disabled = !worst.length;
    el('practice-note').textContent = bookmarked
      ? (pool.length ? `${count(pool.length, 'bookmarked round')} in ${mode}, as a map file for the geoguessr map maker.` : `no bookmarked ${mode} rounds yet. click a dot on the map, then ☆ bookmark.`)
      : `your worst ${mode} rounds as a map file for the geoguessr map maker.`;
  }

  // duel history: hp by round. every duel fills the full width, one equal step per round (the duration is in the text);
  // hp drops where each round ends, and a faint tick marks every round boundary
  const opponent_gap = duel => { // their rating minus yours, when both are known
    const rating = rating_of[duel.game_id], mine = duel.my_rating ?? rating?.rating_before, theirs = duel.their_rating ?? rating?.their_rating;
    return mine != null && theirs != null ? theirs - mine : null;
  };
  const DUEL_FILTERS = {
    all: () => true, win: duel => duel.win, loss: duel => !duel.win,
    any: () => true, higher: duel => opponent_gap(duel) > 0, lower: duel => opponent_gap(duel) < 0,
  };
  function render_duel_list() {
    duel_rows = view.duels.filter(duel => DUEL_FILTERS[duel_result](duel) && DUEL_FILTERS[duel_opponent](duel)).reverse();
    render_duel_page();
  }
  function render_duel_page() {
    duel_page = pager('duel-pages', duel_rows.length, DUEL_PAGE_SIZE, duel_page, page => { duel_page = page; render_duel_page(); });
    const page_rows = duel_rows.slice(duel_page * DUEL_PAGE_SIZE, (duel_page + 1) * DUEL_PAGE_SIZE);
    const length = duel => duel.seconds ?? (list => list.length ? max_of(list.map(round => round.time)) - duel.time : null)(rounds_of[duel.game_id] || []); // older duels: estimated from your last guess
    const WIDTH = 160, y = (duel, hp) => (30 - Math.max(0, hp) / duel.start_hp * 28).toFixed(1);
    const hp_line = (duel, side, xs) => duel.rounds.reduce((points, r, i) => points + ` ${xs[i]},${y(duel, i ? duel.rounds[i - 1][side] : duel.start_hp)} ${xs[i]},${y(duel, r[side])}`, `0,${y(duel, duel.start_hp)}`);
    el('duels').innerHTML = page_rows.map(duel => {
      const change = rating_change(rating_of[duel.game_id]), seconds = length(duel);
      const xs = duel.rounds.map((_, i) => ((i + 1) / duel.rounds.length * WIDTH).toFixed(1));
      return `<div class="pt-drow${selected_game === duel.game_id ? ' pt-on' : ''}" data-game="${escape_html(duel.game_id)}" title="show this duel on the map">
        <span class="pt-cname" title="${escape_html(duel.map)}">${when(duel.time)}<small>${count(duel.rounds.length, 'round')}${seconds ? ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : ''}</small></span>
        <svg viewBox="0 0 160 32" class="pt-hp" aria-hidden="true">${xs.slice(0, -1).map(x => `<line x1="${x}" y1="0" x2="${x}" y2="31" class="pt-hptick"/>`).join('')}
          <line x1="0" y1="30.5" x2="${xs.at(-1)}" y2="30.5" class="pt-hp0"/><polyline points="${hp_line(duel, 'their_hp', xs)}" stroke="${palette.pink}"/><polyline points="${hp_line(duel, 'my_hp', xs)}" stroke="${palette.mint}"/></svg>
        <span class="pt-opp">${ratings_vs(duel)}</span>
        <b class="tabular ${tone(change)}">${signed(change)}</b></div>`;
    }).join('') + (duel_rows.length > DUEL_PAGE_SIZE ? '<div class="pt-drow pt-pad"></div>'.repeat(DUEL_PAGE_SIZE - page_rows.length) : '') ||
      empty_box(view.duels.length ? 'no duels match these filters.' : 'play a ranked duel and it shows up here.');
  }

  // ---------- selection: a round (click a dot) or a whole duel (click a duel) ----------
  const panel = (title, sub, stats, link) => {
    el('detail').classList.remove('pt-idle');
    el('pinfo').innerHTML = `<div class="pt-pmain"><div class="pt-ptitle">${title}</div>${sub}</div><div class="pt-pstats">${stats.join('')}</div>
      ${link}<button class="pt-pclose" data-unpick aria-label="close" title="close (esc)">✕</button>`;
  };
  const bookmark_button = round => bookmarks.has(round_key(round))
    ? '<button class="pt-btn pt-sm pt-sec pt-marked" type="button" data-bookmark title="remove from your bookmarked rounds">★ bookmarked</button>'
    : '<button class="pt-btn pt-sm pt-sec" type="button" data-bookmark title="save this round for a practice map">☆ bookmark</button>';
  function toggle_bookmark(round) {
    const key = round_key(round), on = !bookmarks.has(key);
    on ? bookmarks.add(key) : bookmarks.delete(key);
    send({ pt: 'bookmark', key, on });
    el('pinfo').querySelector('[data-bookmark]').outerHTML = bookmark_button(round);
    render_practice();
  }
  function show_round(round) {
    selected_round = round;
    const missed = round.guess_country && round.guess_country !== round.country;
    const street_view = `https://www.google.com/maps/@?api=1&map_action=pano&pano=${encodeURIComponent(round.pano || '')}&viewpoint=${round.lat},${round.lng}&heading=${round.heading || 0}`;
    panel(`${flag(round.country)}<span>${country_name(round.country)}</span>`,
      `${round.guess_country ? `<div class="pt-pguess ${missed ? 'pt-miss' : 'pt-hit'}">${missed ? `${flag(round.guess_country)}you guessed ${country_name(round.guess_country)}` : 'right country'}</div>` : ''}
       <span class="pt-label">${when(round.time)} · ${escape_html(round.mode)}</span>`,
      [stat('score', `<i class="pt-sw" style="background:${round_rgb(round)}"></i>${format_int(round.score)}`), stat('off by', `${format_int(round.km)} km`), stat('time', `${round.seconds}s`)],
      `<div class="pt-row pt-pactions">${bookmark_button(round)}<a class="pt-btn pt-sm" target="_blank" rel="noopener" href="${street_view}">open in google maps ↗</a></div>`);
    draw_selection();
  }
  function show_game() {
    const duel = duel_of[selected_game], change = rating_change(rating_of[selected_game]);
    if (!duel) return;
    panel(`<span>${when(duel.time)}</span>`, `<span class="pt-label">${escape_html(duel.mode)} · ${count(duel.rounds.length, 'round')} · click a dot for that round</span>`,
      [stat('avg score', format_int(mean((rounds_of[selected_game] || []).map(round => round.score)))), stat('you vs them', ratings_vs(duel), 'pt-opp'), stat('rating', signed(change), tone(change))],
      `<a class="pt-btn pt-sm" target="_blank" rel="noopener" href="https://www.geoguessr.com/duels/${encodeURIComponent(duel.game_id)}/summary">duel summary ↗</a>`);
  }
  const render_game_selection = () => { render_map(); render_duel_page(); };
  function select_game(id) { // the same duel again: back to all rounds
    selected_game = selected_game === id ? '' : id; selected_round = null;
    render_game_selection();
    if (!selected_game) return deselect();
    show_game();
    root.querySelector('.pt-mapcard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    fit((rounds_of[selected_game] || []).flatMap(round => round.guess_lat != null ? [[round.lng, round.lat], [round.guess_lng, round.guess_lat]] : [[round.lng, round.lat]]), 5);
  }
  // the selected round: its dot drawn bigger with a white edge, plus a small white dot for the guess and the line
  // (drawn under the dots, so every other dot stays clickable). a selected duel shows every round's guess
  function draw_selection() {
    const round = selected_round, game_rounds = selected_game ? (rounds_of[selected_game] || []).filter(r => r.guess_lat != null) : [];
    const lone = round && round.guess_lat != null && !game_rounds.includes(round) ? [round] : [];
    put('ring', round ? [point([round.lng, round.lat], { c: round_rgb(round) })] : []);
    put('lines', [...game_rounds.map(r => guess_line(r, r === round ? .85 : .45, r === round ? 2 : 1.25)), ...lone.map(r => guess_line(r, .85, 2))]);
    put('guesses', [...game_rounds.map(r => point(guess_point(r), { r: r === round ? 4 : 3 })), ...lone.map(r => point(guess_point(r), { r: 4 }))]);
  }
  function deselect() { // one step back: round in a duel → the duel → nothing
    if (selected_round && selected_game) { selected_round = null; draw_selection(); return show_game(); }
    el('detail').classList.add('pt-idle');
    if (selected_game) { selected_game = ''; selected_round = null; return render_game_selection(); }
    selected_round = null;
    draw_selection();
  }
  el('pinfo').addEventListener('click', event => {
    if (event.target.closest('[data-unpick]')) deselect();
    if (event.target.closest('[data-bookmark]') && selected_round) toggle_bookmark(selected_round);
  });
  const on_escape = event => {
    if (event.key !== 'Escape' || root.classList.contains('pt-away') || el('detail').classList.contains('pt-idle') || event.target.closest?.('input,textarea')) return;
    event.preventDefault(); event.stopPropagation();
    deselect();
  };
  document.addEventListener('keydown', on_escape, true);

  // ---------- controls ----------
  const filter_bar = root.querySelector('.pt-filterbar');
  root.querySelector('.pt-scroller').addEventListener('scroll', event => filter_bar.classList.toggle('pt-stuck', event.target.scrollTop > filter_bar.offsetTop - 1), { passive: true });
  const show_logging = () => {
    el('log').textContent = data.logging_on ? 'auto import on' : 'auto import off';
    el('log').title = data.logging_on ? 'ranked duels are saved as you play, and missed ones are picked up from your activity feed. click to pause' : 'click to turn auto import back on';
    el('log').classList.toggle('pt-off', !data.logging_on);
  };
  show_logging();
  el('close').onclick = () => send({ pt: 'close' });
  el('log').onclick = () => { send({ pt: 'toggle_logging' }); data.logging_on = !data.logging_on; show_logging(); };
  // a segmented control: one button per value, the picked one highlighted
  const segmented = (attribute, on_pick) => root.querySelectorAll(`[${attribute}]`).forEach(button => button.onclick = () => {
    root.querySelectorAll(`[${attribute}]`).forEach(other => other.classList.toggle('pt-on', other === button));
    on_pick(button.getAttribute(attribute));
  });
  segmented('data-mode', value => { mode = value; window.__pinsight_mode = { mode: value, last: latest_id }; render_all(); });
  root.querySelector(`[data-mode="${mode}"]`).classList.add('pt-on');
  segmented('data-range', value => { range_days = +value; render_all(); });
  segmented('data-prog', value => { progress_view = value; render_progress(); });
  segmented('data-dres', value => { duel_result = value; duel_page = 0; render_duel_list(); });
  segmented('data-dopp', value => { duel_opponent = value; duel_page = 0; render_duel_list(); });
  segmented('data-practice', value => { practice_source = value; render_practice(); });
  segmented('data-ccm', value => { country_metric = value; render_best_worst(); });
  root.querySelector(`[data-cb="${data.colorblind ? 1 : 0}"]`).classList.add('pt-on');
  segmented('data-cb', value => { root.classList.toggle('pt-cb', value === '1'); send({ pt: 'colorblind', on: value === '1' }); forget_charts(); render_all(); });
  el('elo-modes').onclick = event => { const pill = event.target.closest('[data-pickmode]'); if (pill) root.querySelector(`[data-mode="${pill.dataset.pickmode}"]`).click(); };
  // the chart's info button: a <details>, closed again by any click outside it
  root.addEventListener('click', event => root.querySelectorAll('details.pt-info[open]').forEach(details => details.contains(event.target) || details.removeAttribute('open')));
  el('gchip').onclick = () => select_game(selected_game);
  el('duels').addEventListener('click', event => { const row = event.target.closest('[data-game]'); if (row) select_game(row.dataset.game); });
  root.querySelectorAll('th[data-s]').forEach(th => th.onclick = () => { // click again to flip
    sort_dir = sort_by === th.dataset.s ? -sort_dir : 1; sort_by = th.dataset.s; table_page = 0;
    render_country_table();
  });
  el('n').onchange = render_practice;

  el('export').onclick = () => download(`pinsight-${mode}-${practice_source}-${worst.length}.json`, { name: `${data.nick || 'pinsight'} · ${practice_source === 'bookmarked' ? 'bookmarked' : 'worst'} · ${mode}`,
    customCoordinates: worst.map(round => ({ lat: round.lat, lng: round.lng, heading: round.heading, pitch: round.pitch, zoom: round.zoom, panoId: round.pano })) });
  el('backup').onclick = () => { download(`pinsight-${new Date().toISOString().slice(0, 10)}.json`, { R: data.R, E: data.E, U: data.U, bookmarks: [...bookmarks] }); send({ pt: 'backed_up' }); };
  el('backup').disabled = !rounds.length;
  // shortcut: click, then press the key you want (esc cancels)
  const show_hotkey = () => { el('hotkey').textContent = data.hotkey; el('close').title = `close (${data.hotkey})`; };
  show_hotkey();
  el('hotkey').onclick = () => {
    el('hotkey').textContent = 'press a key…';
    addEventListener('keydown', function capture_key(event) {
      removeEventListener('keydown', capture_key, true);
      if (closed || root.classList.contains('pt-away')) return; // closed before a key came: that key belongs to the page
      event.preventDefault(); event.stopPropagation();
      if (event.key !== 'Escape' && event.key.length === 1) { data.hotkey = event.key; send({ pt: 'hotkey', key: event.key }); }
      show_hotkey();
    }, true);
  };
  const confirm_first = (button, question, action) => button.onclick = () => { // first click arms, a second within 4 s confirms
    if (!button.classList.contains('pt-arm')) {
      const label = button.textContent;
      button.classList.add('pt-arm'); button.textContent = question;
      return setTimeout(() => { if (button.isConnected) { button.classList.remove('pt-arm'); button.textContent = label; } }, 4000);
    }
    action();
  };
  confirm_first(el('wipe'), 'click to confirm', () => send({ pt: 'delete_local' }));
  el('wipe').disabled = !data.R.length && !data.E.length;
  el('forget').onclick = () => { send({ pt: 'retry_skipped' }); el('forget').textContent = 'done'; el('forget').disabled = true; };
  el('restore').onchange = async event => {
    const file = event.target.files[0];
    if (!file) return;
    try { const backup = JSON.parse(await file.text()); send({ pt: 'restore', R: backup.R, E: backup.E, U: backup.U, bookmarks: backup.bookmarks }); }
    catch { el('stat').textContent = "couldn't read that file. pick a pinsight backup."; }
  };
  el('stored').textContent = `${count(duels.length, 'ranked duel')} · ${rounds.length.toLocaleString()} rounds saved in this browser`;
  function download(name, object) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(object)], { type: 'application/json' }));
    link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1e4);
  }

  // ---------- loading libraries ----------
  // everything loads in parallel; charts draw as soon as chart.js is in, the map joins when maplibre is in.
  // chart.js + maplibre normally arrive pre-injected from tampermonkey's cache; the cdn is only a fallback
  if (!document.getElementById('pt-font')) {
    const font = document.createElement('link'); font.id = 'pt-font'; font.rel = 'stylesheet';
    font.href = 'https://cdn.jsdelivr.net/npm/@fontsource-variable/geist@5/index.css'; document.head.append(font);
  }
  const CDN = 'https://cdn.jsdelivr.net/npm/';
  const chart_js = window.Chart ? Promise.resolve() : load_script(CDN + 'chart.js@4/dist/chart.umd.min.js');
  if (!document.getElementById('pt-mapcss') && !document.getElementById('pt-lib-mapcss')) {
    const css = document.createElement('link'); css.id = 'pt-mapcss'; css.rel = 'stylesheet';
    css.href = CDN + 'maplibre-gl@5/dist/maplibre-gl.css'; document.head.append(css);
  }
  const maplibre_js = window.maplibregl ? Promise.resolve() : load_script(CDN + 'maplibre-gl@5/dist/maplibre-gl.js');
  const apply_theme = () => {
    Chart.defaults.color = token('muted');
    Chart.defaults.borderColor = 'transparent';
    Chart.defaults.font.family = '"Geist Variable", system-ui';
    forget_charts();
    render_all();
  };
  chart_js.then(() => {
    apply_theme();
    // charts measure text when drawn; redraw once geist arrives so labels use it and don't clip
    const font = '500 12px "Geist Variable"';
    if (!document.fonts.check(font)) document.fonts.load(font).then(apply_theme).catch(() => {});
  }, () => { root.classList.remove('pt-loading'); el('stat').textContent = "couldn't load charts. you're offline or a script was blocked."; })
    .catch(show_load_error); // anything that breaks while drawing the first time
  maplibre_js.then(async () => {
    if (closed) return; // a newer dashboard owns the shared map now
    // one map + one webgl context per tab: reopening moves the same map node in instead of building a new one
    if (!window.__pinsight_map) {
      const container = document.createElement('div'); container.style.cssText = 'position:absolute;inset:0';
      el('gmap').append(container); // attached first so the map can measure itself
      const new_map = new maplibregl.Map({ container, style: map_style(), center: [10, 20], zoom: 1.2, minZoom: .5,
        dragRotate: false, pitchWithRotate: false, attributionControl: { compact: true } });
      new_map.touchZoomRotate.disableRotation();
      const shared = window.__pinsight_map = { container, map: new_map, pick: null, hover: null };
      // events are registered once and call whichever dashboard is open now
      const set_hover = (id, on) => new_map.setFeatureState({ source: 'pts', id }, { hover: on });
      new_map.on('click', 'dots', event => shared.pick?.(event.features[0].id));
      new_map.on('mousemove', 'dots', event => {
        const id = event.features[0].id;
        if (shared.hover !== id) { if (shared.hover != null) set_hover(shared.hover, false); set_hover(id, true); shared.hover = id; }
        new_map.getCanvas().style.cursor = 'pointer';
      });
      new_map.on('mouseleave', 'dots', () => { if (shared.hover != null) set_hover(shared.hover, false); shared.hover = null; new_map.getCanvas().style.cursor = ''; });
    } else { el('gmap').append(window.__pinsight_map.container); window.__pinsight_map.map.resize(); }
    map = window.__pinsight_map.map;
    window.__pinsight_map.app = app_id;
    window.__pinsight_map.pick = i => map_rounds[i] && (map_rounds[i] === selected_round ? deselect() : show_round(map_rounds[i])); // the same dot again: deselect
    // sources exist once the style is parsed (the basemap tiles can still be loading, or offline)
    await new Promise(resolve => { const wait = () => map.getSource('pts') ? resolve() : setTimeout(wait, 30); wait(); });
    if (!closed) { put('pts', map_points); draw_selection(); } // whatever render_all already worked out
  }, () => {
    map_note = "couldn't load the map. you're offline or a script was blocked.";
    el('stat').textContent = map_note;
    el('gmap').innerHTML = `<div class="pt-empty"><div class="pt-lg">map's off</div><p class="pt-muted">${map_note}</p></div>`;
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
      <button class="pt-btn" type="button" id="pt-import" title="ranked duels from the last 3 months that aren't saved yet">import duels</button>
      <button class="pt-iconbtn" id="pt-close" aria-label="close" title="close (\`)">✕</button>
    </div>
  </header>

  <div class="pt-filterbar">
    <div class="pt-filters pt-row">
      <div class="pt-seg"><button data-mode="moving">moving</button><button data-mode="nm">nm</button><button data-mode="nmpz">nmpz</button></div>
      <button class="pt-chip pt-ccchip" id="pt-gchip" hidden title="clear duel"></button>
    </div>
    <div class="pt-row">
      <span class="pt-meta tabular" id="pt-stat">loading…</span>
      <div class="pt-seg"><button data-range="7">7d</button><button data-range="30" class="pt-on">30d</button><button data-range="90">90d</button><button data-range="0">all</button></div>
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
    <div class="pt-ov2">
      <article class="pt-card">
        <header class="pt-ch"><h3>progress</h3><div class="pt-row"><details class="pt-info"><summary aria-label="about this chart" title="about this chart">i</summary><div class="pt-tip">
            <p>one point per logged duel: your rating after it. points are evenly spaced, not by date.</p>
            <p><b>dotted</b>: the step into a duel whose starting rating doesn't match where the previous logged duel ended. the difference happened in between: decay, a new season or a rating reset by geoguessr, or a duel pinsight didn't log. it's never counted as a duel's result.</p></div></details>
          <div class="pt-seg pt-sm"><button data-prog="rating" class="pt-on">mode rating</button><button data-prog="overall">overall rating</button><button data-prog="score">avg score</button><button data-prog="winrate">win rate</button></div></div></header>
        <div class="pt-chart"><canvas id="pt-prog"></canvas><p class="pt-overlay" id="pt-prog-empty" hidden>no ranked duels in these filters.</p></div>
      </article>
      <article class="pt-card">
        <header class="pt-ch"><h3>activity</h3><span class="pt-meta" title="every mode counts. days start at 00:00 utc, like geoguessr's streak">all modes · utc days</span></header>
        <div class="pt-row pt-base"><div class="pt-xl tabular" id="pt-streak">0</div><div class="pt-muted">day streak</div></div>
        <div><div class="pt-calm" id="pt-cal-m"></div><div class="pt-cal" id="pt-cal"></div></div>
        <p class="pt-muted tabular" id="pt-cal-sum"></p>
      </article>
    </div>
  </section>

  <section class="pt-section"><h2>duels</h2>
    <article class="pt-card">
      <header class="pt-ch"><h3>duel history</h3>
        <div class="pt-row"><div class="pt-seg pt-sm"><button data-dres="all" class="pt-on">all</button><button data-dres="win">wins</button><button data-dres="loss">losses</button></div>
        <div class="pt-seg pt-sm"><button data-dopp="any" class="pt-on">any opponent</button><button data-dopp="higher" title="opponents rated above you">higher rated</button><button data-dopp="lower" title="opponents rated below you">lower rated</button></div>
        <div class="pt-row pt-key"><i style="background:var(--p-mint)"></i><span class="pt-meta">you</span><i style="background:var(--p-pink)"></i><span class="pt-meta">them</span></div>
        <div class="pt-pager" id="pt-duel-pages" hidden></div></div></header>
      <div id="pt-duels"></div>
    </article>
  </section>

  <section class="pt-section"><h2>map</h2>
    <article class="pt-card pt-mapcard">
      <div id="pt-mapbox">
        <div id="pt-gmap"><p class="pt-maploading pt-meta">loading map…</p></div>
        <p class="pt-overlay pt-mapnote" id="pt-map-empty" hidden>no rounds in these filters.</p>
        <div class="pt-float pt-tl pt-row">
          <div class="pt-legend" title="how far off your guess was, on a log scale"><span class="pt-meta">2,500+ km</span><span class="pt-ramp"></span><span class="pt-meta">50 km</span></div>
        </div>
      </div>
      <div class="pt-detail pt-idle" id="pt-detail">
        <div class="pt-pinfo" id="pt-pinfo"></div>
        <p class="pt-dempty">click any dot to see that round and where you guessed.</p>
      </div>
    </article>
  </section>

  <section class="pt-section"><h2>countries</h2>
    <article class="pt-card">
      <header class="pt-ch"><h3>best and worst countries by</h3><div class="pt-seg pt-sm"><button data-ccm="hit" class="pt-on">right country</button><button data-ccm="region">region</button><button data-ccm="s">avg score</button><button data-ccm="good">4,500+</button><button data-ccm="won">rounds won</button><button data-ccm="vs">vs opponent</button></div>
</header>
      <p class="pt-meta" id="pt-minn"></p>
      <div class="pt-bw"><div><div class="pt-label pt-bwh">best</div><div id="pt-best"></div></div><div><div class="pt-label pt-bwh">worst</div><div id="pt-worst"></div></div></div>
    </article>
    <div class="pt-grid">
      <article class="pt-card pt-wide">
        <header class="pt-ch"><h3>every country</h3><div class="pt-row"><span class="pt-row pt-key"><i class="pt-sw-wrong"></i><span class="pt-meta">wrong country</span><i class="pt-sw-right"></i><span class="pt-meta">wrong region</span></span><div class="pt-pager" id="pt-cc-pages" hidden></div></div></header>
        <div class="pt-tablewrap"><table><thead><tr><th data-s="name">country</th><th data-s="n" class="pt-num">rounds</th><th data-s="lost" class="pt-lostth" title="5,000 minus your score, summed over every round in the country. wrong country: rounds where your guess was outside it. wrong region: you had the country but guessed far off.">points lost</th><th data-s="s" class="pt-num">avg</th><th data-s="good" class="pt-num">4,500+</th><th data-s="won" class="pt-num" title="share of rounds where you outscored your opponent">rounds won</th><th data-s="hit" class="pt-num">right country</th><th data-s="region" class="pt-num" title="median km off, in rounds you got the country right">region miss</th></tr></thead><tbody id="pt-cc"></tbody></table></div>
      </article>
    </div>
  </section>

  <section class="pt-section"><h2>options</h2>
    <div class="pt-grid pt-optgrid">
      <div class="pt-optcol">
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>your data</h3></header>
          <div class="pt-set"><div><h3 id="pt-stored"></h3><p class="pt-note">download everything as a file.</p></div>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-backup">download</button></div>
          <div class="pt-set"><div><h3>load a file</h3><p class="pt-note">adds the duels from a pinsight download. nothing already saved is overwritten.</p></div>
            <label class="pt-btn pt-sm pt-sec">load file<input type="file" id="pt-restore" accept=".json" hidden></label></div>
          <div class="pt-set"><div><h3>delete data in this browser</h3><p class="pt-note">removes every duel saved here. your cloud copy isn't touched: sync now brings it back.</p></div>
            <button class="pt-btn pt-sm pt-danger-btn" type="button" id="pt-wipe">delete</button></div>
        </article>
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>practice</h3><div class="pt-seg pt-sm"><button data-practice="worst" class="pt-on">worst rounds</button><button data-practice="bookmarked">bookmarked</button></div></header>
          <div class="pt-set"><div><h3>practice map</h3><p class="pt-note" id="pt-practice-note"></p></div>
            <div class="pt-row"><label class="pt-field"><input id="pt-n" type="number" value="50" min="1"><span class="pt-meta">of <span id="pt-n-max"></span></span></label>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-export">export</button></div></div>
        </article>
      </div>
      <div class="pt-optcol">
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>import</h3></header>
          <div class="pt-set"><div><h3>import the last year</h3><p class="pt-note">import duels (top right) takes the last 3 months. this goes back a year, as far as geoguessr's activity feed reaches. duels you already have are skipped.</p></div>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-importall">import year</button></div>
          <div class="pt-set"><div><h3>duels that couldn't be read</h3><p class="pt-note" id="pt-broken-note"></p></div>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-retrybroken">retry</button></div>
          <div class="pt-set"><div><h3>recheck skipped duels</h3><p class="pt-note">forgets which duels pinsight checked and skipped (unranked, team, not finished loading), so the next import looks at them again.</p></div>
            <button class="pt-btn pt-sm pt-sec" type="button" id="pt-forget">recheck</button></div>
        </article>
        <article class="pt-card pt-settings"><header class="pt-ch pt-sh"><h3>preferences</h3></header>
          <div class="pt-set"><div><h3>keyboard shortcut</h3><p class="pt-note">opens and closes pinsight on geoguessr. click, then press the key you want.</p></div>
            <button class="pt-btn pt-sm pt-sec pt-key" type="button" id="pt-hotkey">\`</button></div>
          <div class="pt-set"><div><h3>colors</h3><p class="pt-note">colorblind uses blue and orange instead of green and pink for good / bad, wins / losses and the map.</p></div>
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
  --p-blue:#9db4ff;--p-lav:#c4b2ff;--p-pink:#f7a8c4;--p-peach:#ffc49e;--p-mint:#97e3c2;--p-yellow:#f3dc8a;--miss-country:#f2a66a;
  --accent:#c4b2ff;--accent-hover:#d4c6ff;--accent-fg:#16122a;--pos:#97e3c2;--wrong:#f7a8c4;
  --r-card:12px;--r-inner:8px;--r-ctl:8px;--r-in:6px;--h:36px;--sh:0 1px 2px rgb(0 0 0/.25),0 8px 24px -12px rgb(0 0 0/.6);
  background:var(--bg);backdrop-filter:blur(14px) saturate(140%);color:var(--fg);font:400 14px/1.5 "Geist Variable",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
#pt *{box-sizing:border-box}
#pt :is(button,input,select,textarea){font-family:inherit;line-height:normal}
#pt [hidden]{display:none!important}
#pt.pt-cb{--p-mint:#6cb6ff;--p-pink:#ffa35c;--pos:#6cb6ff;--wrong:#ffa35c;--miss-country:#c4b2ff} /* colorblind: blue/orange instead of mint/pink */
#pt.pt-away{visibility:hidden;pointer-events:none;backdrop-filter:none}
#pt.pt-away *{visibility:hidden!important} /* maplibre's attribution sets visibility:visible, which beats an inherited hidden */
#pt .pt-loader{display:none;position:absolute;z-index:30;top:50%;left:50%;transform:translate(-50%,-50%);align-items:center;gap:10px;height:var(--h);padding:0 16px;
  border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);box-shadow:var(--sh);font-size:13px;font-weight:500;color:var(--muted)}
#pt.pt-loading .pt-loader{display:flex}
#pt.pt-failed .pt-loader{flex-direction:column;align-items:flex-start;gap:4px;height:auto;max-width:440px;padding:14px 16px;color:var(--fg)}
#pt.pt-failed .pt-loader small{font-size:12px;font-weight:400;color:var(--subtle)}
#pt.pt-loading .pt-section{opacity:.35;pointer-events:none}
#pt .pt-spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--wash-2);border-top-color:var(--p-lav);animation:pt-spin .8s linear infinite}
@keyframes pt-spin{to{transform:rotate(360deg)}}
#pt .pt-maploading{position:absolute;inset:0;display:grid;place-items:center}
#pt h2,#pt h3,#pt p{margin:0}

/* layout */
#pt .pt-scroller{position:absolute;inset:0;overflow:auto} /* scroll here: the blur makes #pt the box fixed children sit in. no mask on this: a full-screen mask is a huge offscreen layer in firefox */
#pt .pt-wrap{max-width:1200px;margin:0 auto;padding:24px 24px 64px;display:flex;flex-direction:column;gap:32px}
#pt .pt-section{display:flex;flex-direction:column;gap:12px}
#pt .pt-section>h2{font-size:12px;font-weight:600;letter-spacing:.06em;color:var(--subtle);padding-left:4px}
#pt .pt-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
#pt .pt-wide{grid-column:1/-1}
#pt .pt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
#pt .pt-base{align-items:baseline;gap:12px}
#pt .pt-foot2{justify-content:space-between;margin-top:auto}
#pt .pt-field{display:flex;align-items:center;gap:8px}

/* header + filter bar */
#pt .pt-top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px 16px;margin-bottom:-16px;position:relative;z-index:25}
#pt .pt-syncwrap{position:relative}
#pt .pt-pop{position:absolute;top:calc(100% + 8px);right:0;width:min(340px,calc(100vw - 32px));display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:var(--r-card);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh)}
#pt .pt-brand{display:flex;align-items:baseline;gap:8px;font-size:20px;font-weight:600;letter-spacing:-.03em}
#pt .pt-slash{color:var(--subtle);font-weight:400}
#pt #pt-nick{color:var(--muted);font-weight:500}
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
#pt .pt-btn.pt-key{font-family:ui-monospace,monospace;min-width:64px}
#pt .pt-ch .pt-pager{height:30px}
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
#pt .pt-set .pt-btn{flex:none;min-width:88px;height:30px;padding:0 12px;font-size:12px;border-radius:var(--r-in)}
#pt .pt-set input[type=number]{height:30px;width:64px;border-radius:var(--r-in)}
#pt .pt-btn.pt-danger-btn{background:transparent;color:var(--wrong);border:1px solid color-mix(in srgb,var(--wrong) 35%,transparent)}
#pt .pt-btn.pt-danger-btn:hover,#pt .pt-btn.pt-danger-btn.pt-arm{background:var(--wrong);color:#141418}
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
#pt .pt-seg{display:flex;align-items:center;max-width:100%;overflow-x:auto;scrollbar-width:none;height:var(--h);padding:3px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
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
#pt :is(.pt-btn,.pt-seg button,.pt-chip,.pt-iconbtn,.pt-link,th):focus-visible{outline:2px solid var(--p-lav);outline-offset:2px}

/* overview */
#pt .pt-modes{display:flex;gap:4px}
#pt .pt-pill{display:flex;gap:5px;align-items:center;height:24px;padding:0 7px;border-radius:var(--r-in);background:var(--raised);border:1px solid var(--line);font-size:12px;color:var(--subtle)}
#pt .pt-pill::before{content:"";width:6px;height:6px;border-radius:2px;background:var(--k)}
#pt .pt-pill b{color:var(--fg);font-weight:600}
#pt button.pt-pill{font-family:inherit;cursor:pointer}#pt button.pt-pill:hover{background:var(--hover)}
#pt .pt-pill.pt-on{border-color:var(--k);color:var(--fg)}
#pt .pt-ov{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.7fr);gap:12px}
#pt .pt-ov2{display:grid;grid-template-columns:minmax(0,1.7fr) minmax(0,1fr);gap:12px}
#pt .pt-duo{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:auto;padding-top:14px;border-top:1px solid var(--line)}
#pt .pt-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:0;padding:4px 0}
#pt .pt-kpi{display:flex;flex-direction:column;gap:2px;min-width:0;padding:14px 20px}
#pt .pt-kpi:nth-child(3n+2),#pt .pt-kpi:nth-child(3n){border-left:1px solid var(--line)}
#pt .pt-kpi:nth-child(n+4){border-top:1px solid var(--line)}
#pt .pt-kpi .pt-meta{min-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#pt .pt-seg.pt-sm{height:30px;padding:2px}#pt .pt-seg.pt-sm button{height:24px;padding:0 10px;font-size:12px}

/* activity */
#pt .pt-calm{display:grid;grid-template-columns:repeat(26,1fr);gap:3px;font-size:11px;color:var(--subtle);height:16px}
#pt .pt-calm span{white-space:nowrap}
#pt .pt-calm,#pt .pt-cal{max-width:440px}
#pt .pt-cal{display:grid;grid-template-rows:repeat(7,auto);grid-auto-flow:column;grid-auto-columns:1fr;gap:3px}
#pt .pt-cal i{display:block;aspect-ratio:1;border-radius:3px;background:var(--wash)}
#pt .pt-cal i:hover{outline:1px solid var(--fg);outline-offset:1px}
#pt .pt-cal .pt-today{outline:1px solid var(--subtle);outline-offset:1px}
#pt .pt-l1{background:color-mix(in srgb,var(--p-lav) 22%,transparent)!important}#pt .pt-l2{background:color-mix(in srgb,var(--p-lav) 44%,transparent)!important}#pt .pt-l3{background:color-mix(in srgb,var(--p-lav) 69%,transparent)!important}#pt .pt-l4{background:var(--p-lav)!important}
#pt #pt-cal-sum b{color:var(--fg);font-weight:600}

/* lists: duels + countries share one row rhythm */
#pt .pt-drow,#pt .pt-crow{display:grid;align-items:center;gap:12px;padding:8px;margin:0 -8px;border-radius:var(--r-inner);border-top:1px solid var(--line)}
#pt .pt-drow:first-child,#pt .pt-crow:first-child{border-top-color:transparent}
#pt .pt-drow{grid-template-columns:minmax(0,1fr) 160px 132px 48px;gap:24px;height:56px;cursor:pointer}
#pt .pt-crow{grid-template-columns:16px 28px minmax(0,1fr) 96px 72px}
#pt .pt-drow:hover,#pt .pt-drow.pt-on,#pt .pt-crow:hover{background:var(--wash)}
#pt .pt-drow b,#pt .pt-crow b{text-align:right;font-weight:600;font-size:14px;white-space:nowrap}
#pt .pt-cname{display:flex;flex-direction:column;font-size:14px;font-weight:500;line-height:1.25;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pt .pt-cname small{font-size:12px;font-weight:400;color:var(--subtle)}
#pt .pt-drow .pt-cname small{overflow:hidden;text-overflow:ellipsis}
#pt .pt-pad{pointer-events:none}#pt .pt-pad td{border-top-color:transparent}#pt div.pt-pad{border-top-color:transparent}
#pt .pt-pager{display:flex;align-items:center;gap:2px;height:28px;padding:0 2px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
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
#pt .pt-key{gap:6px}#pt .pt-ch .pt-key+.pt-pager{margin-left:16px} /* room between a legend and the page arrows (none when there's one page) */#pt .pt-key i{width:8px;height:8px;border-radius:3px}
#pt .pt-flag{width:28px;height:20px;object-fit:contain;object-position:center;display:inline-block;flex:none} /* contain: nepal etc. keep their shape */
#pt .pt-cell{display:flex;align-items:center;gap:10px}
#pt .pt-cell .pt-flag{width:22px;height:16px}

/* points lost: wrong country in soft orange, wrong region in yellow; they differ in lightness too, not just hue. orange is its own token, not the pink that means "bad" */
#pt .pt-split{display:inline-flex;gap:2px;height:8px;vertical-align:middle}#pt .pt-split span{border-radius:2px;min-width:2px}
#pt .pt-sw-wrong{background:var(--miss-country)}#pt .pt-sw-right{background:var(--p-yellow)}
#pt .pt-losttd{width:1%;padding-left:24px!important;padding-right:24px!important}#pt .pt-lostth{padding-left:24px!important}
#pt .pt-lost{display:inline-flex;width:160px;height:8px;margin-right:12px;border-radius:2px;background:var(--wash);vertical-align:middle}
#pt .pt-losttd .pt-w{min-width:64px;text-align:right}
#pt .pt-key i.pt-sw-wrong,#pt .pt-key i.pt-sw-right{width:8px;height:8px;border-radius:2px}
#pt .pt-info{position:relative}
#pt .pt-info summary{list-style:none;display:grid;place-items:center;width:18px;height:18px;border-radius:50%;background:var(--subtle);color:var(--surface);font:700 12px/1 system-ui,sans-serif;cursor:pointer;user-select:none}
#pt .pt-info summary::-webkit-details-marker{display:none}#pt .pt-info summary:hover,#pt .pt-info[open] summary{background:var(--fg)}
#pt .pt-tip{position:absolute;right:0;top:calc(100% + 8px);z-index:5;width:320px;display:flex;flex-direction:column;gap:8px;padding:14px 16px;border-radius:var(--r-card);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh);font-size:12px;color:var(--muted);line-height:1.5}#pt .pt-tip b{color:var(--fg);font-weight:600}

/* table */
#pt .pt-tablewrap{overflow-x:auto;margin:0 -8px} /* bleeds 8px so cell text lines up with the card and hovered rows have room */
#pt table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px}
#pt th{text-align:left;font-weight:500;color:var(--subtle);font-size:12px;padding:0 12px 10px;border-bottom:1px solid var(--line-strong);cursor:pointer;user-select:none;white-space:nowrap}
#pt th:hover{color:var(--fg)}
#pt th.pt-on{color:var(--p-lav)}
#pt th::after{content:'↓';margin-left:4px;visibility:hidden} /* space is always reserved: sorting never shifts columns */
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
#pt .pt-mapcard{padding:0;gap:0;overflow:hidden;background:var(--map-water);scroll-margin-top:72px} /* clears the sticky filter bar */
#pt #pt-mapbox{position:relative}
#pt #pt-gmap{position:relative;height:clamp(380px,56vh,640px);background:var(--map-water)}
#pt .maplibregl-ctrl-attrib{background:rgb(20 20 24/.75)!important;color:var(--subtle);font-size:10px}
#pt .maplibregl-ctrl-attrib a{color:var(--subtle)}
#pt .maplibregl-ctrl-attrib-button{filter:invert(1);opacity:.6}
#pt .pt-empty{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;text-align:center;padding:24px}
#pt .pt-float{position:absolute;z-index:2}
#pt .pt-tl{top:12px;left:12px}
#pt .pt-legend{box-shadow:var(--sh);display:flex;align-items:center;gap:8px;height:var(--h);padding:0 14px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-ramp{position:relative;width:112px;height:6px;border-radius:3px;background:linear-gradient(90deg,var(--p-pink),var(--p-peach),var(--p-yellow),var(--p-mint))}
#pt .pt-detail{border-top:1px solid var(--line);background:var(--surface)}
#pt .pt-dempty{display:none;padding:20px 24px;font-size:13px;color:var(--subtle);text-align:center}
#pt .pt-idle .pt-pinfo{display:none}
#pt .pt-idle .pt-dempty{display:block}
#pt .pt-pinfo{position:relative;display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr) auto;align-items:center;gap:24px;padding:18px 60px 18px 20px}
#pt .pt-pinfo>.pt-btn,#pt .pt-pactions{align-self:center}#pt .pt-pactions{flex-wrap:nowrap}
#pt .pt-btn.pt-marked{color:var(--p-yellow)}
#pt .pt-todayline{margin-top:-6px}#pt .pt-todayline b{color:var(--muted);font-weight:500}
#pt .pt-pmain{display:flex;flex-direction:column;gap:6px;min-width:0}
#pt .pt-ptitle{display:flex;align-items:center;gap:10px;font-size:18px;font-weight:600;letter-spacing:-.02em}
#pt .pt-pstats{display:grid;grid-template-columns:1.2fr 1.3fr .8fr;gap:16px;padding:0 24px;border-left:1px solid var(--line);border-right:1px solid var(--line)}
#pt .pt-pstats .pt-md{display:flex;align-items:center;gap:8px}
#pt .pt-pstats .pt-opp{display:flex;justify-content:flex-start}
#pt .pt-sw{width:10px;height:10px;border-radius:50%;flex:none}
#pt .pt-pguess{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:500}
#pt .pt-pguess .pt-flag{width:22px;height:16px}
#pt .pt-miss{color:var(--wrong)}#pt .pt-hit{color:var(--pos)}
#pt .pt-pclose{position:absolute;top:50%;right:16px;width:30px;height:30px;margin-top:-15px;border:0;border-radius:var(--r-in);background:transparent;color:var(--subtle);font-size:12px;cursor:pointer}
#pt .pt-pclose:hover{background:var(--wash);color:var(--fg)}

/* data */
#pt .pt-syncbox{display:flex;flex-direction:column;gap:12px;flex:1}
#pt .pt-form{display:flex;flex-direction:column;gap:8px}

@media (max-width:1000px){#pt .pt-ov{grid-template-columns:1fr}}
@media (max-width:920px){#pt .pt-ov2{grid-template-columns:1fr}#pt .pt-pinfo{grid-template-columns:1fr}#pt .pt-pstats{border:0;padding:0}}
@media (max-width:760px){#pt .pt-grid,#pt .pt-ov2,#pt .pt-bw{grid-template-columns:1fr}#pt .pt-set{flex-direction:column;align-items:flex-start;gap:10px}
  #pt .pt-kpi:nth-child(n){border-left:0;border-top:1px solid var(--line)}#pt .pt-kpi:nth-child(even){border-left:1px solid var(--line)}#pt .pt-kpi:nth-child(-n+2){border-top:0}
  #pt .pt-kpis{grid-template-columns:1fr 1fr}
  #pt .pt-wrap{padding:16px 12px 48px;gap:24px}#pt .pt-card:not(.pt-kpis,.pt-mapcard,.pt-settings){padding:16px}#pt .pt-settings{padding:4px 16px}
  #pt .pt-brand{padding-right:48px}#pt #pt-close{position:absolute;top:0;right:0} /* close stays on the brand line */
  /* a duel row becomes two lines: when + rating change, then hp + ratings */
  #pt .pt-drow{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"when change" "hp ratings";height:auto;min-height:84px;gap:6px 12px}
  #pt .pt-drow>.pt-cname{grid-area:when}#pt .pt-drow>b{grid-area:change}#pt .pt-drow>.pt-hp{grid-area:hp;width:100%;max-width:200px}#pt .pt-drow>.pt-opp{grid-area:ratings}
  #pt .pt-bw{gap:16px}}
@media (prefers-reduced-motion:reduce){#pt *{transition:none!important;animation:none!important}}
`;
