// ==UserScript==
// @name         pinsight
// @namespace    pinsight
// @version      1.32.1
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
// @grant        unsafeWindow
// @require      https://cdn.jsdelivr.net/npm/topojson-client@3/dist/topojson-client.min.js
// @resource     chartjs https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js
// @resource     maplibre https://cdn.jsdelivr.net/npm/maplibre-gl@5/dist/maplibre-gl.js
// @resource     maplibrecss https://cdn.jsdelivr.net/npm/maplibre-gl@5/dist/maplibre-gl.css
// @resource     borders https://cdn.jsdelivr.net/npm/world-atlas@2/countries-50m.json
// @resource     isocodes https://cdn.jsdelivr.net/npm/i18n-iso-countries@7/codes.json
// @connect      geoguessr.com
// @connect      supabase.co
// @downloadURL https://update.greasyfork.org/scripts/607985/pinsight.user.js
// @updateURL https://update.greasyfork.org/scripts/607985/pinsight.meta.js
// ==/UserScript==

// ---------- who's playing ----------
// the logged-in geoguessr account; every stored table is namespaced by it, so shared browsers don't mix players
let ME = GM_getValue('me', null); // { id, nick }
const S = k => `${ME.id}:${k}`;
function whoami(cb) {
  GM_xmlhttpRequest({ url: 'https://www.geoguessr.com/api/v3/profiles',
    onload: r => {
      try {
        const u = JSON.parse(r.responseText).user;
        if (u?.id) { ME = { id: u.id, nick: u.nick }; GM_setValue('me', ME); }
      } catch {}
      cb?.();
    }, onerror: () => cb?.() });
}
const spot = r => `${r[4].toFixed(3)},${r[5].toFixed(3)}`; // a location, to ~100 m: repeats land on the same coordinates
const duelUrl = id => `https://game-server.geoguessr.com/api/duels/${id}`;

// ---------- parsing ----------
// R row: [t, map, mode, kind, lat, lng, score, km, secs, cc, pano, heading, pitch, zoom, gid, guessLat, guessLng, guessCountry]
// E row: [t, mode, ratingBefore, ratingAfter, modeBefore, modeAfter, myRating, oppRating, win, map, gid]
// U row (duel rounds): [t, gid, win, mode, map, startHp, [[myScore, oppScore, myHpAfter, oppHpAfter, multiplier], ...], secs, oppRating, oppCC, myRating]
const ts = s => Date.parse(s.slice(0, 19) + 'Z') / 1e3;
const mode = o => !o.forbidMoving ? 'moving' : o.forbidRotating ? 'nmpz' : 'nm';
const r5 = x => Math.round(x * 1e5) / 1e5;
const pano = p => /^([0-9a-f]{2})+$/i.test(p) ? p.match(/../g).map(h => String.fromCharCode(parseInt(h, 16))).join('') : p;
const RANKED = { StandardDuels: 'moving', NoMoveDuels: 'nm', NmpzDuels: 'nmpz' };

function parse(j) {
  // ranked solo duels only: one player per side, rated (team, unranked, private and classic games are ignored)
  if (j.status !== 'Finished' || !j.options?.isRated || j.options.isTeamDuels || j.teams?.length !== 2 || j.teams.some(t => t.players?.length !== 1)) return null;
  const mine = j.teams.find(t => t.players.some(p => p.playerId === ME.id));
  if (!mine) return null; // someone else's replay
  const o = j.options, m = RANKED[o.competitiveGameMode] || mode(j.movementOptions || o.movementOptions || {}); // the ranked mode is the real answer
  const name = o.map.name;
  const me = mine.players.find(p => p.playerId === ME.id);
  const R = me.guesses.map(x => {
    const r = j.rounds.find(r => r.roundNumber === x.roundNumber), p = r.panorama;
    // shortcut: secs includes the ~4 s round countdown; fine for trends
    return [ts(x.created), name, m, 'duel', r5(p.lat), r5(p.lng), x.score, Math.round(x.distance / 1e3),
      ts(x.created) - ts(r.startTime), p.countryCode, pano(p.panoId), p.heading, p.pitch, p.zoom, j.gameId, r5(x.lat), r5(x.lng)];
  });
  const pc = me.progressChange || {}, rk = pc.rankedSystemProgress;
  const E = [];
  const opp = j.teams.find(t => t !== mine), them = opp.players[0], rr = t => t.roundResults || [];
  if (rk && rk.ratingAfter != null)
    E.push([ts(j.rounds[0].startTime), RANKED[rk.gameMode] || m, rk.ratingBefore, rk.ratingAfter,
      rk.gameModeRatingBefore, rk.gameModeRatingAfter, me.rating, them.rating ?? null,
      +(j.result?.winningTeamId === mine.id), name, j.gameId]);
  const U = [[ts(j.rounds[0].startTime), j.gameId, +(j.result?.winningTeamId === mine.id), m, name, o.initialHealth || 6000,
    rr(mine).map((x, i) => [x.score, rr(opp)[i]?.score ?? 0, x.healthAfter, rr(opp)[i]?.healthAfter ?? 0, x.multiplier ?? 1]),
    (lastEnd => lastEnd ? lastEnd - ts(j.rounds[0].startTime) : null)(j.rounds.map(r => r.endTime && ts(r.endTime)).filter(Boolean).at(-1)),
    them.rating ?? null, (them.countryCode || '').toLowerCase() || null, me.rating ?? null]];
  return { id: j.gameId, R, E, U };
}

let GEO; // country polygons from the bundled 1:50m borders, built on first need
function geoIndex() {
  if (GEO !== undefined) return GEO;
  try {
    const topo = JSON.parse(GM_getResourceText('borders')), codes = JSON.parse(GM_getResourceText('isocodes'));
    const num = Object.fromEntries(codes.map(c => [c[2], c[0].toLowerCase()]));
    GEO = topojson.feature(topo, topo.objects.countries).features.filter(f => num[f.id] && f.geometry).map(f => {
      const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
      let x0 = 180, y0 = 90, x1 = -180, y1 = -90;
      for (const p of polys) for (const [x, y] of p[0]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      return { cc: num[f.id], polys, bb: [x0, y0, x1, y1] };
    });
  } catch { GEO = null; } // resources missing (another userscript manager): rounds just don't get a guess country
  return GEO;
}
const inRing = (x, y, ring) => {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
};
function countryAt(x, y) {
  for (const f of geoIndex() || []) if (x >= f.bb[0] && x <= f.bb[2] && y >= f.bb[1] && y <= f.bb[3])
    for (const p of f.polys) if (inRing(x, y, p[0]) && !p.slice(1).some(h => inRing(x, y, h))) return f.cc;
  return ''; // sea, or a place too small for the 1:50m map
}
function tagCountries(rows) { // fills R[17] where it's missing; returns how many rows changed
  if (!geoIndex()) return 0;
  let n = 0;
  for (const r of rows) if (r[17] === undefined && r[15] != null) { r[17] = countryAt(r[16], r[15]); n++; }
  return n;
}

const GID = { R: r => r[14], E: e => e[10], U: u => u[1] };
const num = x => typeof x === 'number' && isFinite(x);
const VALID = { // shape checks for rows coming from a restore file
  R: r => Array.isArray(r) && r.length >= 15 && num(r[0]) && num(r[4]) && num(r[5]) && num(r[6]) && typeof r[14] === 'string',
  E: e => Array.isArray(e) && e.length >= 11 && num(e[0]) && num(e[2]) && num(e[3]) && typeof e[10] === 'string',
  U: u => Array.isArray(u) && u.length >= 7 && num(u[0]) && typeof u[1] === 'string' && Array.isArray(u[6]),
};
function store(g) { // merge by game id, per table (a restore can carry rows another table is missing)
  let added = 0;
  for (const k of ['R', 'E', 'U']) {
    const old = GM_getValue(S(k), []), have = new Set(old.map(GID[k])), add = (Array.isArray(g[k]) ? g[k] : []).filter(x => VALID[k](x) && !have.has(GID[k](x)));
    if (k === 'R') tagCountries(add);
    if (add.length) GM_setValue(S(k), old.concat(add));
    if (k === 'R') added = new Set(add.map(GID.R)).size;
  }
  return added; // new games
}

// auto-backup: every 20 new games, overwrite Downloads/pinsight/pinsight-autobackup.json
function autoBackup(n) {
  const since = GM_getValue(S('sincebk'), 0) + n;
  if (since < 20) return GM_setValue(S('sincebk'), since);
  const data = JSON.stringify({ R: GM_getValue(S('R'), []), E: GM_getValue(S('E'), []), U: GM_getValue(S('U'), []) });
  const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  GM_download({ url, name: 'pinsight/pinsight-autobackup.json', conflictAction: 'overwrite',
    onload: () => { URL.revokeObjectURL(url); GM_setValue(S('sincebk'), 0); GM_setValue(S('lastbk'), Date.now()); },
    onerror: () => { URL.revokeObjectURL(url); GM_setValue(S('sincebk'), since); toast("auto-backup failed. check tampermonkey's download settings."); } });
}

// ---------- cloud sync (optional) ----------
// the supabase project's url + publishable key. the publishable key is public by design;
// row-level security (see SETUP.md) makes every account see only its own games.
const SUPABASE_URL = 'https://kjngjwlofptfhitlnmlk.supabase.co';
const SUPABASE_KEY = 'sb_publishable_VwstwmvqeXc0ZeTCH-8_6g__dWwF4YD';

function sb(method, path, body, token, prefer) {
  return new Promise((ok, no) => GM_xmlhttpRequest({
    method, url: SUPABASE_URL + path, data: body ? JSON.stringify(body) : undefined,
    // publishable keys aren't jwts: they only go in apikey; Authorization carries the signed-in user's token or nothing
    headers: { apikey: SUPABASE_KEY, ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    onload: r => {
      let j = null;
      try { j = r.responseText ? JSON.parse(r.responseText) : null; } catch {}
      if (r.status < 300) return ok(j);
      no(Object.assign(new Error((j?.msg || j?.message || j?.error_description || `sync error ${r.status}`).toLowerCase()), { status: r.status }));
    },
    onerror: () => no(new Error("couldn't reach the sync server.")),
  }));
}
// the session lives in tampermonkey storage (never in the page)
const session = () => GM_getValue('sb', null);
const keepSession = j => GM_setValue('sb', { access: j.access_token, refresh: j.refresh_token,
  exp: Date.now() / 1e3 + (j.expires_in || 3600) - 60, uid: j.user.id, email: j.user.email });
async function auth() {
  const s = session();
  if (!s || Date.now() / 1e3 < s.exp) return s;
  try { keepSession(await sb('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: s.refresh })); return session(); }
  catch (e) { if (e.status === 400 || e.status === 401) GM_setValue('sb', null); throw e; }
}
async function signIn(email, password, create) {
  if (create) {
    const j = await sb('POST', '/auth/v1/signup', { email, password });
    if (!j?.access_token) return 'check your email to confirm the account, then sign in.';
    keepSession(j);
  } else keepSession(await sb('POST', '/auth/v1/token?grant_type=password', { email, password }));
  // first sync on this device: upload everything stored here, download everything from the cloud
  GM_setValue(S('outbox'), [...new Set(GM_getValue(S('R'), []).map(r => r[14]))]);
  GM_setValue(S('cursor'), null);
  await sync();
  return '';
}
const queue = id => { const o = GM_getValue(S('outbox'), []); if (!o.includes(id)) GM_setValue(S('outbox'), [...o, id]); };
let syncing = null;
function sync() {
  if (!ME || !session()) return Promise.resolve();
  return syncing ||= (async () => {
    const s = await auth();
    if (!s) return;
    // push: one row per game, upserted, so a retry never duplicates
    const by = k => GM_getValue(S(k), []).reduce((m, x) => ((m[GID[k](x)] ??= []).push(x), m), {});
    const t = { R: by('R'), E: by('E'), U: by('U') };
    for (let out = GM_getValue(S('outbox'), []); out.length; out = out.slice(200)) {
      const rows = out.slice(0, 200).map(id => ({ owner: s.uid, id, player: ME.id, data: { R: t.R[id] || [], E: t.E[id] || [], U: t.U[id] || [] } }));
      await sb('POST', '/rest/v1/games?on_conflict=owner,id', rows, s.access, 'resolution=merge-duplicates,return=minimal');
      GM_setValue(S('outbox'), out.slice(200)); // keep progress if a later batch fails
    }
    // pull: everything newer than the last row we saw; (created_at, id) is the cursor so same-instant rows aren't skipped
    for (;;) {
      const c = GM_getValue(S('cursor'), null), q = encodeURIComponent;
      const after = c ? `&or=(created_at.gt.${q(c[0])},and(created_at.eq.${q(c[0])},id.gt.${q(c[1])}))` : '';
      const page = await sb('GET', `/rest/v1/games?select=id,data,created_at&player=eq.${q(ME.id)}${after}&order=created_at.asc,id.asc&limit=500`, null, s.access);
      for (const g of page) store(g.data || {});
      if (page.length) GM_setValue(S('cursor'), [page.at(-1).created_at, page.at(-1).id]);
      if (page.length < 500) break;
    }
    GM_setValue(S('synced'), Date.now());
  })().catch(e => { GM_setValue(S('syncerr'), e.message); throw e; }).finally(() => { syncing = null; });
}
let soon;
const syncSoon = (ms = 2000) => { clearTimeout(soon); soon = setTimeout(() => sync().catch(() => {}), ms); };
async function wipeCloud() {
  const s = await auth();
  if (s) await sb('DELETE', `/rest/v1/games?player=eq.${encodeURIComponent(ME.id)}`, null, s.access);
  GM_setValue(S('cursor'), null);
}

// ---------- import recent games ----------
// the activity feed (what your profile's activities page shows) lists your recent duel ids (parse keeps the ranked solo ones)
function gmGet(url) {
  return new Promise((ok, no) => GM_xmlhttpRequest({ url,
    onload: r => { if (r.status >= 300) return no(new Error(`geoguessr answered ${r.status}`)); try { ok(JSON.parse(r.responseText)); } catch (e) { no(e); } },
    onerror: () => no(new Error("couldn't reach geoguessr.")) }));
}
function feedIds(entry, out) {
  let p;
  try { p = typeof entry.payload === 'string' ? JSON.parse(entry.payload) : entry.payload; } catch { return; }
  const walk = x => { // payloads are an object or a list of { type, payload }, nested once
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) return x.forEach(walk);
    if (typeof x.gameId === 'string' && /duel/i.test(x.gameMode || '') && !/team/i.test(x.gameMode)) out.add(x.gameId);
    walk(x.payload);
  };
  walk(p);
}
let importing = false;
// walks the feed newest → oldest until it has `max` ranked duels or reaches a year back; unranked ones are skipped
// quick: a catch-up after missed duels (played on another device, or while pinsight was off). it stops at the first
// feed page with nothing new, instead of walking back a whole year.
async function importRecent(max = 500, step = () => {}, quick = false, all = false) {
  if (importing || !ME) return null;
  importing = true;
  try {
    const cutoff = all ? 0 : Date.now() - 365 * 864e5;
    if (all) max = Infinity;
    const have = new Set(GM_getValue(S('E'), []).map(e => e[10])), done = GM_getValue(S('done'), {}), seen = new Set();
    // duels saved without their rating change (fetched before geoguessr had written it): fetch those again
    const half = new Set(GM_getValue(S('U'), []).map(u => u[1]).filter(id => !have.has(id)));
    let found = 0, added = 0, old = false, token = '';
    step(0, max);
    const fetchAll = async todo => {
      const got = { R: [], E: [], U: [] }, finished = [];
      let i = 0;
      const worker = async () => { // 4 at a time: quick, still gentle on geoguessr
        while (i < todo.length && found < max) {
          const id = todo[i++];
          try {
            const j = await gmGet(duelUrl(id));
            if (j.status !== 'Finished') continue;
            if (j.rounds?.[0] && ts(j.rounds[0].startTime) * 1e3 < cutoff && !half.has(id)) { old = true; continue; }
            const g = parse(j);
            if (g && !g.E.length) continue; // ranked but no rating change yet: leave it for next time
            finished.push(id);
            if (g) { for (const k in got) got[k].push(...g[k]); found++; step(Math.min(found, max), max); }
          } catch {} // one broken duel shouldn't stop the rest
        }
      };
      await Promise.all([1, 2, 3, 4].map(worker));
      added += store(got); // one write per batch, so a closed tab keeps what's done
      const d = GM_getValue(S('done'), {}); for (const id of finished) d[id] = done[id] = 1; GM_setValue(S('done'), d);
      if (session()) new Set(got.R.map(r => r[14])).forEach(queue);
    };
    for (let page = 0; page < (quick ? 10 : all ? 5000 : 300) && !old && found < max; page++) {
      const f = await gmGet(`https://www.geoguessr.com/api/v4/feed/private${token ? `?paginationToken=${encodeURIComponent(token)}` : ''}`);
      const ids = new Set();
      for (const e of f.entries || []) {
        if (Date.parse(e.time || '') < cutoff) { old = true; break; } // feed is newest first
        feedIds(e, ids);
      }
      const todo = [];
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (have.has(id)) found++; // already logged: counts, no refetch
        else if (!done[id] || half.has(id)) todo.push(id); // done and not half-saved = not a ranked duel, skip
      }
      await fetchAll(todo);
      step(Math.min(found, max), max);
      if (quick && ids.size && !todo.length) break; // caught up
      if (!(token = f.paginationToken)) break;
    }
    await fetchAll([...half].filter(id => !seen.has(id))); // half-saved duels older than the feed reaches
    if (!quick) GM_setValue(S('imported500'), Date.now());
    if (added && session()) syncSoon(0);
    return added;
  } finally { importing = false; }
}
// runs at most once an hour, silently; says something only when it found duels
async function catchUp() {
  if (importing || !ME || !on() || !GM_getValue(S('E'), []).length || Date.now() - GM_getValue(S('caught'), 0) < 3600e3) return;
  GM_setValue(S('caught'), Date.now());
  const n = await importRecent(500, () => {}, true).catch(() => null);
  if (n) { toast(`logged ${n} duel${n > 1 ? 's' : ''} pinsight had missed`); stale = true; shown() ? open() : prewarm(); }
}
let progress = null; // { i, n } while an import runs
function showProgress() {
  const text = !progress ? '' : progress.n === Infinity ? `importing ranked duels · ${progress.i} found` : progress.n ? `importing ranked duels · ${progress.i} of up to ${progress.n}` : 'finding your ranked duels…';
  const inDash = shown();
  const pct = !progress?.n ? 0 : progress.n === Infinity ? Math.min(95, Math.round(100 * progress.i / (progress.i + 200))) : Math.round(100 * progress.i / progress.n); // 'everything' has no known end
  // on the page: one pill that updates in place
  let pill = document.getElementById('pt-progress');
  if (pill && inDash) { pill.remove(); pill = null; }
  if (progress && !pill && !inDash && document.body) {
    pill = document.createElement('div'); pill.id = 'pt-progress';
    pill.style.cssText = `${PILL};bottom:16px;width:300px`;
    pill.innerHTML = '<div data-t></div><div style="margin-top:8px;height:4px;border-radius:2px;background:rgb(255 255 255/.1);overflow:hidden"><div data-b style="height:100%;width:0;background:#c4b2ff;transition:width .3s"></div></div>';
    document.body.append(pill);
  }
  if (pill) {
    if (!progress) return pill.remove();
    pill.querySelector('[data-t]').textContent = `pinsight · ${text}`;
    pill.querySelector('[data-b]').style.width = pct + '%';
  }
  // in the dashboard: a bar under the header
  const bar = document.getElementById('pt-importbar');
  if (bar) {
    bar.hidden = !progress;
    if (progress) { bar.querySelector('[data-t]').textContent = text; bar.querySelector('[data-b]').style.width = pct + '%'; }
  }
}
function runImport(btn) {
  if (importing) return;
  const label = btn?.textContent;
  if (btn) btn.disabled = true;
  progress = { i: 0, n: 0 }; showProgress();
  const all = document.querySelector('#pt [data-imp].pt-on')?.dataset.imp === 'all';
  importRecent(500, (i, n) => { progress = { i, n }; showProgress(); if (btn) btn.textContent = `importing ${i}…`; }, false, all)
    .then(n => { if (n != null) toast(n ? `imported ${n} ranked duel${n > 1 ? 's' : ''}` : `no new ranked duels ${all ? 'in your activity feed' : 'in the last 12 months'}`); stale = true; shown() ? open() : prewarm(); },
          e => toast(`import stopped: ${e.message}`))
    .finally(() => { progress = null; showProgress(); if (btn?.isConnected) { btn.disabled = false; btn.textContent = label; } });
}

// ---------- logger ----------
const on = () => GM_getValue('on', true);

function scan() {
  const pend = GM_getValue(S('pend'), {}), done = GM_getValue(S('done'), {});
  const add = id => done[id] || pend[id] || (pend[id] = Date.now());
  const p = location.pathname.match(/^\/duels\/([\w-]+)/); // team duels live under /team-duels/
  if (p) add(p[1]);
  for (const e of unsafeWindow.performance.getEntriesByType('resource')) { // duel pages also fetch the duel by id
    const m = e.name.match(/\/api\/duels\/([\w-]+)/);
    if (m) add(m[1]);
  }
  unsafeWindow.performance.clearResourceTimings(); // buffer caps at 250 entries in long sessions
  for (const [id, t] of Object.entries(pend)) if (Date.now() - (t[1] ?? t) > 6 * 3600e3) delete pend[id]; // abandoned (t[1]: older format)
  GM_setValue(S('pend'), pend);
  return Object.keys(pend);
}

function finish(id) {
  const d = GM_getValue(S('done'), {}), p = GM_getValue(S('pend'), {});
  d[id] = 1; delete p[id];
  GM_setValue(S('done'), d); GM_setValue(S('pend'), p);
}

const inflight = new Set(); // quick url changes must not fetch (and toast) the same duel twice
function check() {
  if (!on()) return;
  if (!ME) return whoami(() => ME && check());
  for (const id of scan()) {
    if (inflight.has(id)) continue;
    inflight.add(id);
    gmGet(duelUrl(id)).then(j => {
      if (j.status !== 'Finished') return; // still in progress
      const g = parse(j);
      if (g && !g.E.length) return; // rating change not written yet: picked up again on the next page change
      finish(id);
      const seen = new Set(GM_getValue(S('R'), []).filter(r => r[14] !== g?.id).map(spot)); // before this duel is stored
      const added = g && store(g);
      if (!added) return; // not ranked solo, or another tab got it first
      autoBackup(added);
      if (session()) { queue(g.id); syncSoon(); }
      const e = g.E[0], d = e[3] - e[2];
      const rep = g.R.filter(r => seen.has(spot(r))).length;
      toast(`saved · ${e[1]} ${d >= 0 ? '+' : ''}${d} → ${e[3]}${rep ? ` · ${rep} repeat location${rep > 1 ? 's' : ''}` : ''}`);
    }).catch(() => {}).finally(() => inflight.delete(id));
  }
}

// one look for everything pinsight puts on the geoguessr page (import progress + toasts)
const PILL = 'position:fixed;left:16px;z-index:2147483647;padding:10px 16px;border-radius:10px;background:#1e1e24;color:#f4f4f6;' +
  'font:500 13px system-ui;border:1px solid rgb(255 255 255/.08);box-shadow:0 12px 32px -12px rgb(0 0 0/.7)';
function toast(msg) {
  const p = document.getElementById('pt-progress'), t = document.createElement('div');
  t.textContent = msg;
  t.style.cssText = `${PILL};bottom:${p ? p.offsetHeight + 24 : 16}px;transition:opacity .25s`; // stacks above the progress pill
  (document.body || document.documentElement).append(t);
  setTimeout(() => (t.style.opacity = 0), 3000);
  setTimeout(() => t.remove(), 3300);
}

// ---------- dashboard ----------
// the dashboard is built once and then only shown/hidden: reopening is instant. it's rebuilt only when the data
// changed, and that rebuild happens in the background while it's hidden, so the next open is instant too.
const dash = () => document.getElementById('pt');
const shown = () => !!dash() && !dash().classList.contains('pt-away');
let stale = true; // stored data changed since the dashboard was built
function destroy() { // tell the page-side app to free charts + park the map, then drop the dom
  dash()?.dispatchEvent(new CustomEvent('pt-close'));
  dash()?.remove();
}
const close = () => dash()?.classList.add('pt-away');
function open() {
  if (!ME) return whoami(() => ME ? open() : toast('sign in to geoguessr first.'));
  if (stale || !dash()) build();
  dash().classList.remove('pt-away');
  syncUI();
  if (session()) sync().catch(() => {}).finally(syncUI);
  showProgress();
}
function build(away = false) {
  destroy();
  stale = false;
  const root = document.createElement('div');
  root.id = 'pt';
  root.className = away ? 'pt-away pt-loading' : 'pt-loading';
  root.innerHTML = `<style>${CSS}</style>${HTML}
    <script type="application/json" id="pt-data">${JSON.stringify({ R: GM_getValue(S('R'), []), E: GM_getValue(S('E'), []), U: GM_getValue(S('U'), []), hotkey: hotkey(), on: on(), lastbk: GM_getValue(S('lastbk'), 0), nick: ME.nick }).replace(/</g, '\\u003c')}</script>`;
  document.body.append(root);
  requestAnimationFrame(() => setTimeout(() => { if (root.isConnected) boot(root); })); // paint the loading state before the heavy part
  const imp = document.getElementById('pt-import');
  imp.onclick = () => runImport(imp);
  if (importing) { imp.disabled = true; imp.textContent = 'importing…'; }
  syncUI();
}
function boot(root) {
  // chart.js + maplibre go into the page once, straight from tampermonkey's cache (the app falls back to the cdn)
  for (const [id, tag, res] of [['pt-lib-chart', 'script', 'chartjs'], ['pt-lib-map', 'script', 'maplibre'], ['pt-lib-mapcss', 'style', 'maplibrecss']]) {
    if (document.getElementById(id)) continue;
    const text = (() => { try { return GM_getResourceText(res); } catch { return null; } })();
    if (text) document.head.append(Object.assign(document.createElement(tag), { id, textContent: text }));
  }
  const s = document.createElement('script'); // page context: maps/charts need the real window
  s.textContent = `(${app})()`;
  root.append(s);
}
// build ahead of time when the browser is idle, but never during a game (geoguessr needs the cpu there)
const playing = () => /^\/(duels|team-duels|game|challenge|battle-royale|live-challenge|bullseye|party|competitive)/.test(location.pathname);
function prewarm() {
  if (!ME || (dash() && !stale) || shown() || playing()) return;
  (window.requestIdleCallback || setTimeout)(() => { if (!shown() && !playing() && (stale || !dash())) build(true); }, { timeout: 4000 });
}

// sync card + header chip are drawn from here (the userscript side), so passwords and tokens never pass through the page
const ago = t => { const m = Math.round((Date.now() - t) / 6e4); return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
const escH = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function syncUI(msg = '') {
  const box = document.getElementById('pt-sync'), chip = document.getElementById('pt-syncchip');
  if (!box) return;
  const s = session(), last = GM_getValue(S('synced'), 0), waiting = GM_getValue(S('outbox'), []).length, err = GM_getValue(S('syncerr'), '');
  if (chip) {
    chip.textContent = !s ? 'sign in to sync' : syncing ? 'syncing…' : waiting ? `${waiting} to upload` : last ? `synced ${ago(last)}` : 'not synced yet';
    chip.classList.toggle('pt-off', !s);
    chip.title = s ? `signed in as ${s.email}` : 'your duels are only in this browser. sign in to keep a copy in the cloud.';
    // the sync panel opens right under the chip; click outside or press esc to close
    const pop = document.getElementById('pt-syncpop'), show = v => { pop.hidden = !v; chip.setAttribute('aria-expanded', v); if (v) pop.querySelector('input,button')?.focus(); };
    chip.onclick = () => show(pop.hidden);
    if (!pop.dataset.wired) {
      pop.dataset.wired = 1;
      document.getElementById('pt').addEventListener('click', e => { if (!pop.hidden && !e.target.closest('.pt-syncwrap')) show(false); });
      pop.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); show(false); chip.focus(); } });
    }
  }
  if (!s) {
    box.innerHTML = `<p class="pt-muted">pinsight keeps everything in this browser. make a free account to sync your games across devices and keep a copy in the cloud.</p>
      <form class="pt-form" id="pt-auth">
        <input class="pt-input" type="email" name="email" placeholder="email" autocomplete="email" required>
        <input class="pt-input" type="password" name="password" placeholder="password (8+ characters)" autocomplete="new-password" minlength="8" required>
        <div class="pt-row"><button class="pt-btn pt-sm" type="button" data-create>create account</button><button class="pt-btn pt-sm pt-sec" type="submit">sign in</button></div>
      </form><p class="pt-note" id="pt-syncmsg">${escH(msg)}</p>`;
    const f = box.querySelector('#pt-auth');
    const go = async create => {
      if (!f.reportValidity()) return;
      const btns = f.querySelectorAll('button');
      btns.forEach(b => (b.disabled = true));
      box.querySelector('#pt-syncmsg').textContent = create ? 'creating your account…' : 'signing in…';
      try { syncUI(await signIn(f.email.value.trim(), f.password.value, create)); }
      catch (e) { syncUI(e.message); }
    };
    f.onsubmit = e => { e.preventDefault(); go(false); };
    f.querySelector('[data-create]').onclick = () => go(true);
    return;
  }
  box.innerHTML = `<p class="pt-muted">signed in as <b>${escH(s.email)}</b>. new games upload as you play; other devices pick them up when they open pinsight.</p>
    <p class="pt-note ${err && !last ? 'pt-neg' : ''}" id="pt-syncmsg">${escH(msg || (syncing ? 'syncing…' : waiting ? `${waiting} game${waiting > 1 ? 's' : ''} waiting to upload` : last ? `last synced ${ago(last)}` : err))}</p>
    <div class="pt-row pt-foot2"><button class="pt-link pt-danger" type="button" data-wipe>delete my cloud data</button>
      <div class="pt-row"><button class="pt-btn pt-sm pt-sec" type="button" data-out>sign out</button><button class="pt-btn pt-sm" type="button" data-now>sync now</button></div></div>`;
  box.querySelector('[data-now]').onclick = () => {
    const up = GM_getValue(S('outbox'), []).length, had = GM_getValue(S('E'), []).length;
    GM_setValue(S('cursor'), null); // start from the first cloud row, so anything missing here comes back
    syncUI('syncing…');
    sync().then(() => {
      const down = GM_getValue(S('E'), []).length - had, pl = n => `${n} duel${n === 1 ? '' : 's'}`;
      if (down) { stale = true; open(); }
      syncUI(!up && !down ? 'up to date: nothing waiting to upload, nothing in the cloud missing here.' : `synced: uploaded ${pl(up)}, downloaded ${pl(down)}.`);
    }, e => syncUI(e.message));
  };
  box.querySelector('[data-out]').onclick = () => { GM_setValue('sb', null); syncUI('signed out. your games are still in this browser.'); };
  box.querySelector('[data-wipe]').onclick = async () => {
    if (!confirm('delete every game pinsight has uploaded for this geoguessr account? games in this browser stay.')) return;
    try { await wipeCloud(); syncUI('cloud copy deleted. games in this browser are untouched.'); } catch (e) { syncUI(e.message); }
  };
}

window.addEventListener('message', e => {
  if (e.origin !== location.origin || !e.data?.pt) return;
  const m = JSON.parse(JSON.stringify(e.data)); // unwrap firefox xray before storing
  if (m.pt === 'toggle') GM_setValue('on', !on());
  if (m.pt === 'close') close();
  if (m.pt === 'hotkey' && typeof m.key === 'string' && m.key.length === 1) GM_setValue('hotkey', m.key);
  if (m.pt === 'restore') {
    const ids = [...new Set((Array.isArray(m.R) ? m.R : []).map(r => r?.[14]).filter(x => typeof x === 'string'))];
    store(m); if (session()) { ids.forEach(queue); syncSoon(0); }
    stale = true; open();
  }
  if (m.pt === 'backedup') { GM_setValue(S('lastbk'), Date.now()); GM_setValue(S('sincebk'), 0); }
  if (m.pt === 'forget') { GM_setValue(S('done'), {}); toast('skipped duels forgotten. run an import to recheck them.'); }
  if (m.pt === 'wipe') {
    for (const k of ['R', 'E', 'U', 'done', 'pend', 'outbox', 'syncerr', 'lastbk', 'sincebk', 'tagged']) GM_deleteValue(S(k)); // the sync cursor stays, so the cloud copy isn't pulled straight back
    GM_setValue(S('imported500'), Date.now()); // don't refill it straight away; import is a button away
    stale = true; open(); toast('pinsight data in this browser deleted.');
  }
});

const toggle = () => shown() ? close() : open();
const hotkey = () => GM_getValue('hotkey', '`');
GM_registerMenuCommand('open / close pinsight', toggle);
addEventListener('keydown', e => {
  if (e.key !== hotkey() || e.ctrlKey || e.altKey || e.metaKey || e.target.closest?.('input,textarea,[contenteditable]')) return;
  e.preventDefault(); toggle();
});
// an open dashboard refreshes itself when a game is saved (in this tab or another)
let reopen; // one save writes several keys; refresh once
const watch = () => { for (const k of ['R', 'E', 'U']) GM_addValueChangeListener(S(k), () => {
  stale = true;
  if (importing) return; // the import refreshes once at the end
  clearTimeout(reopen); reopen = setTimeout(() => shown() ? open() : prewarm(), 300);
}); };
// refresh who's logged in once per page load (accounts can switch); start watching once we know
whoami(() => {
  if (!ME) return;
  watch();
  prewarm();
  if (Date.now() - GM_getValue(S('synced'), 0) > 600e3) syncSoon(3000);
  if (!GM_getValue(S('imported500'), 0) && on()) runImport(); else catchUp();
  // rounds saved before guess countries were stored get them once, in the background
  if (!GM_getValue(S('tagged'), 0)) setTimeout(() => { const R = GM_getValue(S('R'), []); if (tagCountries(R)) GM_setValue(S('R'), R); if (GEO) GM_setValue(S('tagged'), 1); }, 4000);
});


let href = '';
setInterval(() => { if (location.href !== href) { href = location.href; check(); prewarm(); if (!playing()) catchUp(); } }, 1000);

// ---------- page-context app ----------
function app() {
  const D = JSON.parse(document.getElementById('pt-data').textContent);
  // ranked solo duels only (a ranked duel is one with a rating change): anything else stored by older versions never shows
  const ranked = new Set(D.E.map(e => e[10])), R = D.R.filter(r => r[3] === 'duel' && ranked.has(r[14])), solo = new Set(R.map(r => r[14]));
  const E = D.E.filter(e => solo.has(e[10])), U = (D.U || []).filter(u => solo.has(u[1]));
  // the ranked mode (from the rating change) wins over the mode read from movement options, which older saves could get wrong
  { const md = Object.fromEntries(E.map(e => [e[10], e[1]])); for (const r of R) r[2] = md[r[14]] || r[2]; for (const u of U) u[3] = md[u[1]] || u[3]; }
  for (const r of R) r.gc = r[17] === undefined ? undefined : r[17] || null; // guess country, tagged by the userscript when the round was saved
  { // r.vs = your score minus your opponent's in that round (U holds both; match your score in order, since a round you didn't guess has no R row)
    const per = Object.fromEntries((D.U || []).map(u => [u[1], u[6]])), at = {};
    for (const r of R) {
      const rr = per[r[14]]; if (!rr) continue;
      let j = at[r[14]] ?? 0;
      while (j < rr.length && rr[j][0] !== r[6]) j++;
      if (j < rr.length) { r.vs = r[6] - rr[j][1]; at[r[14]] = j + 1; }
    }
  }

  if (D.nick) document.getElementById('pt-nick').textContent = D.nick;
  U.sort((a, b) => a[0] - b[0]);
  R.sort((a, b) => a[0] - b[0]); E.sort((a, b) => a[0] - b[0]);
  const [T, MAP, MODE, , LAT, LNG, SC, KM, SEC, CC, PANO, HD, PT, ZM, GID, GLAT, GLNG] = [...Array(17).keys()];
  const $ = id => document.getElementById('pt-' + id);
  const root = document.getElementById('pt');
  const post = m => window.postMessage(m, location.origin);
  const avg = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const med = a => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
  const n0 = x => Math.round(x).toLocaleString();
  // map names etc. come from geoguessr (and restore files): never put them in html unescaped
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const isCC = c => typeof c === 'string' && /^[a-z]{2}$/i.test(c);
  // reused formatters: toLocaleDateString builds a new one per call, which is slow over thousands of rounds
  const fmt = o => new Intl.DateTimeFormat(undefined, o).format, UTC = o => fmt({ ...o, timeZone: 'UTC' }), DAY = fmt({ month: 'short', day: 'numeric' }), WDAY = UTC({ weekday: 'short', month: 'short', day: 'numeric' }), MON = UTC({ month: 'short' });
  const day = t => DAY(t * 1e3);
  const regions = new Intl.DisplayNames(['en'], { type: 'region' });
  const cname = c => { try { return isCC(c) ? esc(regions.of(c.toUpperCase())) : 'unknown'; } catch { return esc(c); } };
  // shared bits of markup, so every card says things the same way
  const byGid = Object.fromEntries(E.map(e => [e[10], e]));
  const roundsOf = {}; for (const r of R) (roundsOf[r[14]] ??= []).push(r); // already in time order
  { const last = {}; for (const r of R) { const k = `${r[4].toFixed(3)},${r[5].toFixed(3)}`; if (last[k] && last[k][14] !== r[14]) r.prev = last[k]; last[k] = r; } } // r.prev: same spot, earlier duel

  const tone = d => d > 0 ? 'pt-pos' : d < 0 ? 'pt-neg' : 'pt-dim';
  const signed = d => d == null ? '–' : (d > 0 ? '+' : '') + d;
  const arrow = d => `<span class="${tone(d)}">${d >= 0 ? '▲' : '▼'} ${n0(Math.abs(d))}</span>`;
  const stat = (label, value, cls = '') => `<div><div class="pt-label">${label}</div><div class="pt-md tabular ${cls}">${value}</div></div>`;
  const flag = c => isCC(c) ? `<img class="pt-flag" src="https://flagcdn.com/w40/${c.toLowerCase()}.png" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : '<span class="pt-flag"></span>';
  const tok = n => getComputedStyle(root).getPropertyValue('--' + n).trim();
  const vs = u => { const e = byGid[u[1]], you = u[10] ?? e?.[2], them = u[8] ?? e?.[7];
    return `${you ? n0(you) : '–'}<span class="pt-dim">vs</span>${u[9] ? flag(u[9]) : ''}${them ? n0(them) : '–'}`; };
  const loads = window.__ptLoads ||= {};
  const load = src => loads[src] ||= new Promise((ok, no) => {
    const s = document.createElement('script'); s.src = src; s.onload = ok;
    s.onerror = () => { delete loads[src]; s.remove(); no(); }; // let a later open retry
    document.head.append(s);
  });

  const appId = Math.random(); // tells this dashboard apart from a newer one sharing the map
  let closed = false, mapNote = '', gmap, charts = {}, worst = [], rel = false, range = 0, band = 'all', lastShown = [], lastPts = [], lastCol = () => [255, 255, 255], sortBy = 'n', sortDir = 1, ccMetric = 'hit', prog = 'rating', modeSel = '', ccSel = '', gameSel = '';
  // charts only rebuild when the data filters change (not for map-only switches like bad/meh/good)
  let fkey = '';
  const chart = (id, cfg) => {
    if (charts[id]?.fkey === fkey) return;
    charts[id]?.destroy(); charts[id] = Object.assign(new Chart($(id), cfg), { fkey });
  };
  // a line never needs more points than the chart is wide
  const thin = (a, n = 300) => a.length <= n ? a : a.filter((_, i) => i % Math.ceil(a.length / n) === 0 || i === a.length - 1);
  root.addEventListener('pt-close', () => {
    for (const c of Object.values(charts)) c.destroy(); // chart.js keeps resize observers alive otherwise
    charts = {};
    ['pts', 'lines', 'guesses', 'ring'].forEach(k => put(k, [])); // nothing left drawing while closed
    if (window.__ptMap?.app === appId) window.__ptMap.pick = null;
    closed = true;
  });

  const FC = features => ({ type: 'FeatureCollection', features });
  const put = (id, features) => gmap?.getSource(id)?.setData(FC(features));
  const pt = (xy, props = {}, id) => ({ type: 'Feature', id, properties: props, geometry: { type: 'Point', coordinates: xy } });
  // lines take the short way round: a guess across the pacific shouldn't draw across the whole map
  const near = (lng, g) => g - lng > 180 ? g - 360 : lng - g > 180 ? g + 360 : g;
  const gline = (r, o, w) => ({ type: 'Feature', properties: { o, w }, geometry: { type: 'LineString', coordinates: [[r[LNG], r[LAT]], [near(r[LNG], r[GLNG]), r[GLAT]]] } });
  // basemap: openfreemap vector tiles (free, no key), drawn with just what we need: land, water, borders, country names
  const STYLE = () => ({ version: 8, glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: { omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
      ...Object.fromEntries(['pts', 'lines', 'guesses', 'ring'].map(k => [k, { type: 'geojson', data: FC([]) }])) },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': tok('map-land') } },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': tok('map-water') } },
      { id: 'borders', type: 'line', source: 'omt', 'source-layer': 'boundary',
        filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]],
        paint: { 'line-color': '#3a3a41', 'line-width': ['interpolate', ['linear'], ['zoom'], 1, .5, 6, 1.2] } },
      { id: 'countries', type: 'symbol', source: 'omt', 'source-layer': 'place', filter: ['==', ['get', 'class'], 'country'],
        layout: { 'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']], 'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 1, 10, 5, 13], 'text-max-width': 8 },
        paint: { 'text-color': tok('subtle'), 'text-halo-color': tok('map-land'), 'text-halo-width': 1 } },
      // our data, bottom to top: glow, lines to guesses, guess pins, the selected ring, then the dots (on top, so all stay clickable)
      { id: 'glow', type: 'circle', source: 'pts', paint: { 'circle-radius': 6, 'circle-color': ['get', 'c'], 'circle-opacity': .16 } },
      { id: 'lines', type: 'line', source: 'lines', paint: { 'line-color': '#fff', 'line-opacity': ['get', 'o'], 'line-width': ['get', 'w'] } },
      { id: 'guesses', type: 'circle', source: 'guesses', paint: { 'circle-radius': ['get', 'r'], 'circle-color': '#141418',
        'circle-stroke-color': '#fff', 'circle-stroke-width': ['get', 'w'] } },
      { id: 'ring', type: 'circle', source: 'ring', paint: { 'circle-radius': 8, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } },
      { id: 'dots', type: 'circle', source: 'pts', paint: { 'circle-radius': ['case', ['boolean', ['feature-state', 'hover'], false], 5.5, 3.5],
        'circle-color': ['get', 'c'], 'circle-stroke-color': '#fff', 'circle-stroke-width': ['case', ['boolean', ['feature-state', 'hover'], false], 1.5, 0] } },
    ] });
  const fit = (pts, maxZoom) => {
    if (!gmap || !pts.length) return;
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    gmap.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 60, maxZoom, duration: 500 });
  };

  const OPTS = { maintainAspectRatio: false, animation: false, layout: { padding: { left: 4, right: 4 } }, interaction: { mode: 'index', intersect: false },
    plugins: { legend: { align: 'end', labels: { boxWidth: 8, boxHeight: 8, useBorderRadius: true, borderRadius: 4, padding: 14 } },
      tooltip: { backgroundColor: '#26262b', borderColor: '#3a3a40', borderWidth: 1, padding: 10, cornerRadius: 10, boxPadding: 4 } },
    scales: { x: { ticks: { maxTicksLimit: 6 }, grid: { display: false }, border: { display: false } },
      y: { grid: { display: false }, border: { display: false }, ticks: { maxTicksLimit: 4 } } } };
  const line = (label, data, color, fill) => ({ label, data, borderColor: color, backgroundColor: fill || color, fill: !!fill,
    pointRadius: 0, pointHoverRadius: 4, borderWidth: 2, tension: .35, spanGaps: true });
  const roll = (a, W) => { let t = 0; return a.map((x, i) => (t += x - (i >= W ? a[i - W] : 0)) / Math.min(i + 1, W)); }; // running mean, O(n)

  function applyTheme() {
    Chart.defaults.color = tok('muted');
    Chart.defaults.borderColor = 'transparent';
    Chart.defaults.font.family = '"Geist Variable", system-ui';
    for (const c of Object.values(charts)) c.fkey = null; // fonts/theme changed: redraw them all
    draw();
  }

  function draw() {
    if (!window.Chart || closed) return;
    const t0 = range ? Date.now() / 1e3 - range * 86400 : 0;
    const inF = (t, md) => t >= t0 && (!modeSel || md === modeSel);
    const rs0 = R.filter(r => inF(r[T], r[MODE])), es = E.filter(e => inF(e[0], e[1])), ud = U.filter(u => inF(u[0], u[3]));
    const rs = ccSel ? rs0.filter(r => r[CC] === ccSel) : rs0;
    fkey = [t0, modeSel, ccSel, prog].join('|');
    const mapRows = gameSel ? R.filter(r => r[GID] === gameSel) : rs; // a focused duel only changes the map, not the stats
    $('ccchip').hidden = !ccSel;
    $('gchip').hidden = !gameSel;
    if (gameSel) $('gchip').innerHTML = `${(u => u ? `${day(u[0])} · ${esc(u[3])}` : 'duel')(U.find(u => u[1] === gameSel))}<span aria-hidden="true">✕</span>`;
    if (ccSel) $('ccchip').innerHTML = `${flag(ccSel)}${cname(ccSel)}<span aria-hidden="true">✕</span>`;
    const sc = rs.map(r => r[SC]), mean = avg(sc);
    const mapAvg = {};
    for (const r of rs0) (mapAvg[r[MAP]] ??= []).push(r[SC]);
    for (const k in mapAvg) mapAvg[k] = avg(mapAvg[k]);
    const loss = r => rel ? mapAvg[r[MAP]] - r[SC] : 5000 - r[SC];
    worst = [...rs].sort((a, b) => loss(b) - loss(a)).slice(0, +$('n').value || 0);
    $('export').disabled = !worst.length;
    const P = ['p-blue', 'p-lav', 'p-pink', 'p-peach', 'p-mint', 'p-yellow'].reduce((o, k) => (o[k.slice(2)] = tok(k), o), {});
    if (!mapNote) $('stat').textContent = (n => `${n.toLocaleString()} duel${n === 1 ? '' : 's'} · ${rs.length.toLocaleString()} round${rs.length === 1 ? '' : 's'}`)(new Set(rs.map(r => r[GID])).size);

    // ---------- overview: rating (overall, or the selected mode's own rating) ----------
    const after = e => modeSel ? e[5] ?? e[3] : e[3], before = e => modeSel ? e[4] ?? e[2] : e[2];
    const last = es.at(-1), dl = last ? after(last) - before(last) : 0;
    $('elo-title').textContent = modeSel ? `${modeSel} rating` : 'ranked rating';
    $('elo-now').textContent = last ? after(last) : '–';
    $('elo-d').innerHTML = last ? `${arrow(dl)} last duel` : modeSel ? `no ranked ${modeSel} duels yet` : 'no ranked duels yet';
    const modeNow = {}; // each mode's latest rating, whatever the filters
    for (const e of E) if (e[5] != null) modeNow[e[1]] = e[5];
    $('elo-modes').innerHTML = ['moving', 'nm', 'nmpz'].map((m, i) =>
      `<button class="pt-pill${modeSel === m ? ' pt-on' : ''}" data-pickmode="${m}" style="--k:${[P.peach, P.mint, P.pink][i]}" title="${modeSel === m ? 'show all modes' : `show only ${m}`}"><span>${m}</span><b class="tabular">${modeNow[m] ?? '–'}</b></button>`).join('');
    const wk = es.filter(e => e[0] > Date.now() / 1e3 - 7 * 86400);
    $('elo-foot').innerHTML = stat('peak', es.length ? Math.max(...es.map(after)) : '–') +
      stat('last 7 days', wk.length ? signed(after(last) - before(wk[0])) : '–', wk.length ? tone(after(last) - before(wk[0])) : '');

    // ---------- overview: the numbers ----------
    const uw = ud.filter(u => u[2]).length, ur = ud.flatMap(u => u[6]); // ur: per-round [mine, theirs, ...]
    const pct = (n, of) => of ? Math.round(100 * n / of) + '%' : '–';
    const named = rs.filter(r => r.gc != null && r[CC]), dAvg = avg(sc.slice(-50)) - mean;
    // which country do you put your guess in when it's really another one? only counts once it happens more than once
    const topMix = rows => { const n = {}; let best = null;
      for (const r of rows) if (r.gc && r[CC] && r.gc !== r[CC]) { const k = r[CC] + r.gc; n[k] = (n[k] || 0) + 1; if (n[k] >= 2 && (!best || n[k] > best[2])) best = [r[CC], r.gc, n[k]]; }
      return best; };
    // the pair of countries you confuse most, counting both directions (canada↔us = canada guessed as us + us guessed as canada)
    const topPair = rows => { const n = {}; let best = null;
      for (const r of rows) if (r.gc && r[CC] && r.gc !== r[CC]) { const k = [r[CC], r.gc].sort().join('|'); (n[k] ??= {})[r[CC]] = (n[k][r[CC]] || 0) + 1; }
      for (const [k, v] of Object.entries(n)) { const [x, y] = k.split('|'), t = (v[x] || 0) + (v[y] || 0);
        if (t >= 2 && (!best || t > best.ab + best.ba)) best = (v[x] || 0) >= (v[y] || 0) ? { a: x, b: y, ab: v[x] || 0, ba: v[y] || 0 } : { a: y, b: x, ab: v[y] || 0, ba: v[x] || 0 }; }
      return best; };
    const kpi = (label, value, sub = '') => `<div class="pt-kpi"><div class="pt-label">${label}</div><div class="pt-lg tabular">${value}</div><div class="pt-meta tabular">${sub}</div></div>`;
    $('stats').innerHTML = [
      kpi('win rate', pct(uw, ud.length), ud.length ? `${uw}–${ud.length - uw}` : ''),
      kpi('avg score', rs.length ? n0(mean) : '–', sc.length > 75 ? `${arrow(dAvg)} last 50` : ''),
      kpi('rounds won', pct(ur.filter(x => x[0] > x[1]).length, ur.length), ur.length ? `of ${ur.length.toLocaleString()}` : ''),
      kpi('4,500+', pct(sc.filter(x => x >= 4500).length, rs.length), rs.length ? `${rs.filter(r => r[KM] < 1).length} perfect 5ks` : ''),
      (m => kpi('top mix-up', m ? `<span class="pt-mix" title="${m.ab}× it was ${cname(m.a)} and you guessed ${cname(m.b)}, ${m.ba}× it was ${cname(m.b)} and you guessed ${cname(m.a)}">${flag(m.a)}<span class="pt-dim">↔</span>${flag(m.b)}</span>` : '–',
        m ? `${cname(m.a)} ↔ ${cname(m.b)} · ${m.ab + m.ba}×` : 'no repeat mix-ups yet'))(topPair(rs)),
      kpi('right country', pct(named.filter(r => r.gc === r[CC]).length, named.length), ''),
    ].join('');

    // ---------- activity: streak + the last 26 weeks, in utc days like geoguessr's own streak ----------
    const perDay = {};
    for (const r of R.filter(r => !modeSel || r[MODE] === modeSel)) (perDay[Math.floor(r[T] / 86400)] ??= []).push(r[SC]); // the calendar ignores the date range
    const today = Math.floor(Date.now() / 864e5), start = today - 7 * 25 - new Date(today * 864e5).getUTCDay(); // a sunday, 26 columns
    const counts = Object.entries(perDay).filter(([n]) => n >= start).map(([, a]) => a.length).sort((a, b) => a - b);
    const q = f => counts[Math.floor(f * (counts.length - 1))] || 1;
    const level = n => !n ? 0 : n <= q(.25) ? 1 : n <= q(.5) ? 2 : n <= q(.75) ? 3 : 4;
    let cells = '', months = '', lastM = -1, lastLabel = -9;
    for (let n = start; n <= today; n++) {
      const a = perDay[n] || [], d = new Date(n * 864e5), i = n - start;
      cells += `<i class="pt-l${level(a.length)}${n === today ? ' pt-today' : ''}" title="${WDAY(d)} · ${a.length ? `${a.length} rounds · avg ${n0(avg(a))}` : 'no games'}"></i>`;
      if (d.getUTCDay() === 0 && d.getUTCMonth() !== lastM) {
        const col = i / 7 | 0;
        if (col - lastLabel >= 3) months += `<span style="grid-column:${col + 1}">${MON(d).toLowerCase()}</span>`, lastLabel = col;
        lastM = d.getUTCMonth();
      }
    }
    // streaks over every day ever played; today doesn't break it until it's over
    const days = Object.keys(perDay).map(Number).sort((a, b) => a - b);
    let run = 0, best = 0;
    days.forEach((n, i) => { run = i && n === days[i - 1] + 1 ? run + 1 : 1; best = Math.max(best, run); });
    const cur = days.length && days.at(-1) >= today - 1 ? run : 0;
    $('cal').innerHTML = cells;
    $('cal-m').innerHTML = months;
    $('streak').textContent = cur;
    $('cal-sum').innerHTML = days.length ? `best <b>${best}</b> · <b>${days.filter(n => n >= today - 364).length}</b> days played this year` : 'play a ranked duel to start a streak.';

    // ---------- map: every round as a dot colored by score ----------
    const hex = h => h.match(/\w\w/g).map(x => parseInt(x, 16));
    const RAMP = [P.pink, P.peach, P.yellow, P.mint].map(hex);
    const col = r => { // 0 = bad, 1 = good; "vs map avg" centres the ramp on your average for that map (±1,500)
      const t = Math.min(1, Math.max(0, rel ? (r[SC] - mapAvg[r[MAP]]) / 3000 + .5 : r[SC] / 5000)) * 3, i = Math.min(2, t | 0), f = t - i;
      return RAMP[i].map((c, j) => Math.round(c + (RAMP[i + 1][j] - c) * f));
    };
    $('leg-lo').textContent = rel ? '−1,500' : '0';
    $('leg-hi').textContent = rel ? '+1,500 vs your avg' : '5,000';
    $('leg-mid').hidden = !rel;
    const pos = r => [r[LNG], r[LAT]];
    // band filter: bad / meh / good, by raw score or by distance from your map average
    const d = r => rel ? r[SC] - mapAvg[r[MAP]] : r[SC];
    const [lo, hi] = rel ? [-750, 750] : [2000, 4000];
    const shown = band === 'all' ? mapRows : mapRows.filter(r => band === 'bad' ? d(r) < lo : band === 'good' ? d(r) >= hi : d(r) >= lo && d(r) < hi);
    $('shown').textContent = `${shown.length.toLocaleString()} shown`;
    $('map-empty').hidden = !!shown.length;
    $('map-empty').textContent = mapRows.length ? `no ${band} rounds here.` : 'no rounds in these filters.';
    lastShown = shown; lastCol = col;
    root.querySelector('[data-band="bad"]').title = rel ? '750+ below your map avg' : 'under 2,000';
    root.querySelector('[data-band="meh"]').title = rel ? 'within 750 of your map avg' : '2,000 – 3,999';
    root.querySelector('[data-band="good"]').title = rel ? '750+ above your map avg' : '4,000+';
    // the map can arrive after the charts; the sources simply fill in once it's there
    put('pts', lastPts = shown.map((r, i) => pt([r[LNG], r[LAT]], { c: `rgb(${col(r)})` }, i)));
    drawSel();

    // ---------- countries ----------
    const C = {};
    for (const r of rs) (C[r[CC] || ''] ??= []).push(r);
    const cs = Object.entries(C).map(([c, a]) => {
      const s = a.map(r => r[SC]);
      return { c, n: a.length, s: avg(s), good: s.filter(x => x >= 4500).length / a.length,
        // same rule as the top mix-up card: the wrong country you guessed most, once it's happened twice
        mix: topMix(a),
        hit: (g => g.length ? g.filter(r => r.gc === c).length / g.length : null)(a.filter(r => r.gc != null)),
        // region guessing: how far off you were in the rounds you got the country right (median, km)
        region: (g => g.length >= 3 ? med(g.map(r => r[KM])) : null)(a.filter(r => r.gc != null && r.gc === c)),
        vs: (v => v.length ? avg(v) : null)(a.filter(r => r.vs != null).map(r => r.vs)) };
    });
    // best/worst by one plain stat at a time, picked with the switch; a country needs a few rounds to be ranked
    const M = {
      hit: { get: x => x.hit, fmt: v => Math.round(100 * v) + '%', bar: v => v, up: true, sub: 'how often your guess lands in the country' },
      region: { get: x => x.region, fmt: v => n0(v) + ' km', bar: (v, mx) => 1 - v / (mx * 1.1), up: false, sub: 'median km off, in rounds you got the country right' },
      s: { get: x => x.s, fmt: n0, bar: v => v / 5000, up: true, sub: 'avg score per round' },
      good: { get: x => x.good, fmt: v => Math.round(100 * v) + '%', bar: v => v, up: true, sub: 'share of rounds scoring 4,500+' },
      vs: { get: x => x.vs, fmt: v => signed(Math.round(v)), bar: v => (v + 2000) / 4000, up: true, sub: 'avg points you gain or lose vs your opponent per round (the damage you deal)' },
    }[ccMetric];
    const minN = Math.min(5, Math.max(1, ...cs.map(x => x.n)));
    const ranked = cs.filter(x => x.n >= minN && x.c && M.get(x) != null).sort((a, b) => (M.up ? 1 : -1) * (M.get(b) - M.get(a)) || b.n - a.n);
    const mx = Math.max(...ranked.map(M.get), 1);
    const row = (x, i, color) => `<div class="pt-crow" data-cc="${esc(x.c)}"><span class="pt-rank">${i + 1}</span>${flag(x.c)}
      <span class="pt-cname">${cname(x.c)}<small>${x.n} round${x.n > 1 ? 's' : ''}</small></span>
      <span class="pt-meter"><span style="width:${100 * Math.min(1, M.bar(M.get(x), mx))}%;background:${color}"></span></span><b class="tabular">${M.fmt(M.get(x))}</b></div>`;
    const nb = Math.min(5, Math.ceil(ranked.length / 2)); // split so a country never shows up in both lists
    const none = `<p class="pt-muted">${rs.length ? 'a country shows up here after a few rounds in it.' : 'no rounds in these filters.'}</p>`;
    $('best').innerHTML = ranked.slice(0, nb).map((x, i) => row(x, i, P.mint)).join('') || none;
    $('worst').innerHTML = ranked.slice(nb).reverse().slice(0, 5).map((x, i) => row(x, i, P.pink)).join('') || none;
    $('minn').textContent = `${M.sub} · min ${minN} round${minN > 1 ? 's' : ''}`;
    const key = { name: x => cname(x.c), n: x => -x.n, s: x => -x.s, good: x => -x.good, hit: x => -(x.hit ?? -1), region: x => x.region ?? 1e9, mix: x => -(x.mix?.[2] ?? 0) }[sortBy];
    cs.sort((a, b) => { const p = key(a), q = key(b); return sortDir * (typeof p === 'string' ? p.localeCompare(q) : p - q); });
    allCC = cs; renderCC();
    root.querySelectorAll('th[data-s]').forEach(th => { th.classList.toggle('pt-on', th.dataset.s === sortBy); th.classList.toggle('pt-asc', th.dataset.s === sortBy && sortDir < 0); });

    // ---------- progress: one chart, rating or score ----------
    const progEmpty = prog === 'rating' ? es.length < 2 : rs.length < 2;
    $('prog-empty').hidden = !progEmpty; $('prog').style.visibility = progEmpty ? 'hidden' : '';
    if (prog === 'rating') {
      const palette = { moving: P.peach, nm: P.mint, nmpz: P.pink }, et = thin(es, 400); // same games on every line so they stay aligned
      // a gap between one duel's rating after and the next one's before is decay (or duels not logged): it's shown on the
      // line, but never counted as a duel's result, and the tooltip says so
      const gap = new Map(es.map((e, i) => [e, i && es[i - 1][3] !== e[2] ? e[2] - es[i - 1][3] : 0]));
      const tip = { ...OPTS.plugins.tooltip, callbacks: { footer: ([c]) => { const g = gap.get(et[c.dataIndex]); return g ? `${signed(g)} between duels (decay or unlogged duels)` : ''; } } };
      chart('prog', { type: 'line', options: { ...OPTS, plugins: { ...OPTS.plugins, tooltip: tip } }, data: { labels: et.map(e => day(e[0])), datasets: [
        ...(modeSel ? [line(`${modeSel} rating`, et.map(e => e[5] ?? e[3]), palette[modeSel], palette[modeSel] + '1c')] // one mode: just its own rating
          : [line('overall', et.map(e => e[3]), P.lav, P.lav + '1c'), ...[...new Set(et.map(e => e[1]))].map(m => line(m, et.map(e => e[1] === m ? e[5] : null), palette[m] || P.yellow))]),
      ] } });
    } else {
      const W = Math.min(50, Math.max(5, rs.length >> 2));
      chart('prog', { type: 'line', options: { ...OPTS, scales: { ...OPTS.scales, y: { ...OPTS.scales.y, min: 0, max: 5000 } } },
        data: { labels: thin(rs).map(r => day(r[T])), datasets: [line(`avg score · rolling ${W} rounds`, thin(roll(sc, W)), P.blue, P.blue + '22')] } });
    }
    $('n-max').textContent = rs.length.toLocaleString();

    allDuels = ud.slice().reverse(); renderDuels();
    root.classList.remove('pt-loading');
  }

  // pages: a fixed number of rows (padded), so the cards keep their height while you flip through
  let allCC = [], allDuels = [], ccPage = 0, duelPage = 0;
  const CC_N = 10, DUEL_N = 6;
  function pager(id, n, per, page, go) {
    const pages = Math.max(1, Math.ceil(n / per)), el = $(id);
    el.hidden = pages < 2;
    page = Math.min(page, pages - 1); // filters can shrink the list under you
    el.innerHTML = `<button data-p="-1" aria-label="previous page"${page ? '' : ' disabled'}>‹</button><span class="pt-meta tabular">${page + 1} / ${pages}</span>` +
      `<button data-p="1" aria-label="next page"${page < pages - 1 ? '' : ' disabled'}>›</button>`;
    el.onclick = e => { const b = e.target.closest('[data-p]'); if (b && !b.disabled) go(page + +b.dataset.p); };
    return page;
  }
  function renderCC() {
    ccPage = pager('cc-pages', allCC.length, CC_N, ccPage, p => { ccPage = p; renderCC(); });
    const rows = allCC.slice(ccPage * CC_N, ccPage * CC_N + CC_N);
    $('cc').innerHTML = rows.map(x => `<tr data-cc="${esc(x.c)}"><td><span class="pt-cell">${flag(x.c)}${cname(x.c)}</span></td><td class="pt-num">${x.n}</td>
      <td class="pt-num"><span class="pt-bar" style="--v:${x.s / 50}%"></span><span class="pt-w">${n0(x.s)}</span></td><td class="pt-num">${Math.round(100 * x.good)}%</td>
      <td class="pt-num">${x.hit == null ? '–' : Math.round(100 * x.hit) + '%'}</td><td class="pt-num">${x.region == null ? '<span class="pt-dim">–</span>' : n0(x.region) + ' km'}</td><td>${x.mix ? `<span class="pt-cell">${flag(x.mix[1])}${cname(x.mix[1])}<span class="pt-dim">${x.mix[2]}×</span></span>` : '<span class="pt-dim">–</span>'}</td></tr>`).join('') +
      (allCC.length ? '' : '<tr class="pt-emptyrow"><td colspan="7">no rounds in these filters.</td></tr>') +
      (allCC.length > CC_N ? '<tr class="pt-pad"><td colspan="7">&nbsp;</td></tr>'.repeat(CC_N - rows.length) : '');
  }
  function renderDuels() {
    duelPage = pager('duel-pages', allDuels.length, DUEL_N, duelPage, p => { duelPage = p; renderDuels(); });
    const P = { pink: tok('p-pink'), mint: tok('p-mint') }, rows = allDuels.slice(duelPage * DUEL_N, duelPage * DUEL_N + DUEL_N);
    // hp over real time: x is seconds into the duel (same scale for every row on the page, so a long duel is long),
    // hp drops where each round ends, and a faint tick marks every round boundary
    const len = u => u[7] ?? (g => g.length ? Math.max(...g.map(r => r[T])) - u[0] : null)(roundsOf[u[1]] || []); // older duels: estimate from your last guess
    const ends = u => { // seconds at which each round ended (= the next one started)
      const n = u[6].length, L = len(u) || n * 60, g = roundsOf[u[1]] || [];
      if (g.length === n) return [...g.slice(1).map(r => r[T] - r[SEC] - u[0]), L];
      return Array.from({ length: n }, (_, i) => (i + 1) * L / n); // a round without your guess: spread evenly
    };
    const W = 160, Lmax = Math.max(...rows.map(u => len(u) || u[6].length * 60), 1);
    const X = t => (Math.max(0, t) / Lmax * W).toFixed(1), Y = (u, h) => (30 - Math.max(0, h) / u[5] * 28).toFixed(1);
    const hp = (u, k, xs) => u[6].reduce((p, x, i) => p + ` ${xs[i]},${Y(u, i ? u[6][i - 1][k] : u[5])} ${xs[i]},${Y(u, x[k])}`, `0,${Y(u, u[5])}`);
    $('duels').innerHTML = rows.map(u => {
      const e = byGid[u[1]], d = e && e[3] - e[2];
      const secs = len(u), xs = ends(u).map(X);
      return `<div class="pt-drow${gameSel === u[1] ? ' pt-on' : ''}" data-game="${esc(u[1])}" title="show this duel on the map">
        <span class="pt-cname" title="${esc(u[4])}">${day(u[0])} · ${esc(u[3])}<small>${u[6].length} rounds${secs ? ` · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : ''}${(n => n ? ` · <span class="pt-repeat">↻ ${n} repeat${n > 1 ? 's' : ''}</span>` : '')((roundsOf[u[1]] || []).filter(r => r.prev).length)}</small></span>
        <svg viewBox="0 0 160 32" class="pt-hp" aria-hidden="true">${xs.slice(0, -1).map(x => `<line x1="${x}" y1="0" x2="${x}" y2="31" class="pt-hptick"/>`).join('')}
          <line x1="0" y1="30.5" x2="${xs.at(-1)}" y2="30.5" class="pt-hp0"/><polyline points="${hp(u, 3, xs)}" stroke="${P.pink}"/><polyline points="${hp(u, 2, xs)}" stroke="${P.mint}"/></svg>
        <span class="pt-opp">${vs(u)}</span>
        <b class="tabular ${tone(d)}">${signed(d)}</b></div>`;
    }).join('') + (allDuels.length > DUEL_N ? '<div class="pt-drow pt-pad"></div>'.repeat(DUEL_N - rows.length) : '') ||
      '<p class="pt-muted">play a ranked duel and it shows up here.</p>';
  }

  // the panel under the map: a round (click a dot) or a whole duel (click a duel)
  const panel = (title, sub, stats, link) => {
    $('detail').classList.remove('pt-idle');
    $('pinfo').innerHTML = `<div class="pt-pmain"><div class="pt-ptitle">${title}</div>${sub}</div><div class="pt-pstats">${stats.join('')}</div>
      ${link}<button class="pt-pclose" data-unpick aria-label="close" title="close (esc)">✕</button>`;
  };
  let psel = null;
  function pick(r) {
    psel = r;
    const miss = r.gc && r.gc !== r[CC];
    const gm = `https://www.google.com/maps/@?api=1&map_action=pano&pano=${encodeURIComponent(r[PANO] || '')}&viewpoint=${r[LAT]},${r[LNG]}&heading=${r[HD] || 0}`;
    panel(`${flag(r[CC])}<span>${cname(r[CC])}</span>`,
      `${r.gc ? `<div class="pt-pguess ${miss ? 'pt-miss' : 'pt-hit'}">${miss ? `${flag(r.gc)}you guessed ${cname(r.gc)}` : 'right country'}</div>` : ''}
       <span class="pt-label">${day(r[T])} · ${esc(r[MODE])}</span>
       ${r.prev ? `<button class="pt-link pt-repeat" data-compare>↻ repeat: you had this spot on ${day(r.prev[T])} and scored ${n0(r.prev[SC])} · compare</button>` : ''}`,
      [stat('score', `<i class="pt-sw" style="background:rgb(${lastCol(r)})"></i>${n0(r[SC])}`), stat('off by', `${n0(r[KM])} km`), stat('time', `${r[SEC]}s`)],
      `<a class="pt-btn pt-sm" target="_blank" rel="noopener" href="${gm}">open in google maps ↗</a>`);
    drawSel();
  }
  function gameInfo() {
    const u = U.find(u => u[1] === gameSel), e = byGid[gameSel];
    if (!u) return;
    panel(`<span>${day(u[0])} · ${esc(u[3])}</span>`, `<span class="pt-label">${u[6].length} rounds · click a dot for that round</span>`,
      [stat('avg score', n0(avg(R.filter(r => r[GID] === gameSel).map(r => r[SC])))), stat('you vs them', vs(u), 'pt-opp'), stat('rating', signed(e && e[3] - e[2]), tone(e && e[3] - e[2]))],
      `<a class="pt-btn pt-sm" target="_blank" rel="noopener" href="https://www.geoguessr.com/duels/${encodeURIComponent(u[1])}/summary">duel summary ↗</a>`);
  }
  const selectGame = id => {
    gameSel = gameSel === id ? '' : id; psel = null;
    draw();
    if (!gameSel) return unpick();
    gameInfo();
    root.querySelector('.pt-mapcard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    fit(R.filter(r => r[GID] === gameSel).flatMap(r => r[GLAT] != null ? [[r[LNG], r[LAT]], [r[GLNG], r[GLAT]]] : [[r[LNG], r[LAT]]]), 5);
  };

  // the selected round: white ring on the spot, plus its guess and line (drawn under the dots, so every other dot stays clickable)
  function drawSel() {
    const r = psel, g = gameSel ? R.filter(x => x[GID] === gameSel && x[GLAT] != null) : [];
    const sel = r && r[GLAT] != null && !g.includes(r) ? [r] : [];
    put('ring', r ? [pt([r[LNG], r[LAT]])] : []);
    put('lines', [...g.map(x => gline(x, x === r ? .85 : .45, x === r ? 2 : 1.25)), ...sel.map(x => gline(x, .85, 2))]);
    put('guesses', [...g.map(x => pt([near(x[LNG], x[GLNG]), x[GLAT]], { r: x === r ? 5 : 4, w: x === r ? 2 : 1.5 })),
      ...sel.map(x => pt([near(x[LNG], x[GLNG]), x[GLAT]], { r: 5, w: 2 }))]);
  }
  function unpick() {
    if (psel && gameSel) { psel = null; drawSel(); return gameInfo(); }
    if (gameSel) { gameSel = ''; psel = null; $('detail').classList.add('pt-idle'); return draw(); }
    $('detail').classList.add('pt-idle'); psel = null;
    drawSel();
  }

  // ---------- "you've been here" compare popup ----------
  let cmp = null;
  function closeCmp() { if (!cmp) return; cmp.map.remove(); cmp.el.remove(); cmp = null; }
  root.addEventListener('pt-close', closeCmp);
  function compare(r) {
    const p = r.prev;
    if (!p || !window.maplibregl) return;
    closeCmp();
    const mint = tok('p-mint'), grey = tok('subtle');
    const ago = Math.max(0, Math.round((Date.now() / 1e3 - p[T]) / 86400));
    const dk = p[KM] - r[KM];
    const spot = [r[LNG], r[LAT]];
    const g = x => x[GLAT] != null ? [near(spot[0], x[GLNG]), x[GLAT]] : null;
    const gp = g(p), gn = g(r);
    const ln = (to, c, dash) => ({ type: 'Feature', properties: { c, dash }, geometry: { type: 'LineString', coordinates: [spot, to] } });
    const dot = (xy, c, rad) => ({ type: 'Feature', properties: { c, r: rad }, geometry: { type: 'Point', coordinates: xy } });
    const feats = [gp && ln(gp, grey, 1), gn && ln(gn, mint, 0), gp && dot(gp, grey, 6), gn && dot(gn, mint, 6), dot(spot, '#fff', 7)].filter(Boolean);
    const el = document.createElement('div');
    el.className = 'pt-cmp';
    el.innerHTML = `<div class="pt-cmpbox" role="dialog" aria-label="repeat location">
      <button class="pt-pclose" data-x aria-label="close" title="close (esc)">✕</button>
      <div class="pt-label"><b style="color:var(--fg)">you've been here</b> · ${cname(r[CC])}</div>
      <div class="pt-lg ${tone(dk)}">${n0(Math.abs(dk))} km ${dk >= 0 ? 'closer' : 'farther'} <span class="pt-muted">than last time</span></div>
      <div class="pt-cmpmap"></div>
      <div class="pt-row pt-meta"><span class="pt-cmpk" style="background:#fff"></span>the spot<span class="pt-cmpk" style="background:${grey}"></span>last time<span class="pt-cmpk" style="background:${mint}"></span>now</div>
      <table class="pt-cmpt"><thead><tr><th></th><th>last time</th><th>now</th></tr></thead><tbody>
        <tr><td>distance</td><td>${n0(p[KM])} km</td><td class="${tone(dk)}">${n0(r[KM])} km</td></tr>
        <tr><td>score</td><td>${n0(p[SC])}</td><td class="${tone(r[SC] - p[SC])}">${n0(r[SC])}</td></tr>
        <tr><td>country</td><td>${p.gc ? cname(p.gc) : '–'}</td><td>${r.gc ? cname(r.gc) : '–'}</td></tr>
        <tr><td>took</td><td>${p[SEC]}s</td><td>${r[SEC]}s</td></tr>
      </tbody></table>
      <div class="pt-meta">${esc(p[MODE])} · ${ago}d ago</div></div>`;
    root.append(el);
    const st = STYLE();
    st.sources.cmp = { type: 'geojson', data: FC(feats) };
    st.layers.push(
      { id: 'cl1', type: 'line', source: 'cmp', filter: ['==', ['get', 'dash'], 1], paint: { 'line-color': ['get', 'c'], 'line-width': 2, 'line-dasharray': [2, 2] } },
      { id: 'cl0', type: 'line', source: 'cmp', filter: ['==', ['get', 'dash'], 0], paint: { 'line-color': ['get', 'c'], 'line-width': 2 } },
      { id: 'cp', type: 'circle', source: 'cmp', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': ['get', 'r'], 'circle-color': ['get', 'c'], 'circle-stroke-color': '#141418', 'circle-stroke-width': 2 } });
    const xs = feats.flatMap(f => f.geometry.type === 'Point' ? [f.geometry.coordinates[0]] : f.geometry.coordinates.map(c => c[0]));
    const ys = feats.flatMap(f => f.geometry.type === 'Point' ? [f.geometry.coordinates[1]] : f.geometry.coordinates.map(c => c[1]));
    const map = new maplibregl.Map({ container: el.querySelector('.pt-cmpmap'), style: st,
      bounds: [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], fitBoundsOptions: { padding: 60, maxZoom: 8 },
      dragRotate: false, pitchWithRotate: false, attributionControl: { compact: true } });
    map.touchZoomRotate.disableRotation();
    el.onclick = e => { if (e.target === el || e.target.closest('[data-x]')) closeCmp(); };
    cmp = { el, map };
  }

  $('pinfo').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if ('unpick' in b.dataset) unpick();
    if ('compare' in b.dataset && psel) compare(psel);
  });
  const pickKeys = e => {
    if (cmp && e.key === 'Escape') { closeCmp(); e.preventDefault(); e.stopPropagation(); return; }
    if (root.classList.contains('pt-away') || $('detail').classList.contains('pt-idle') || e.target.closest?.('input,textarea')) return;
    if (e.key === 'Escape') unpick(); else return;
    e.preventDefault(); e.stopPropagation();
  };
  document.addEventListener('keydown', pickKeys, true);
  root.addEventListener('pt-close', () => document.removeEventListener('keydown', pickKeys, true));

  // ---------- controls ----------
  const bar = root.querySelector('.pt-filterbar');
  root.querySelector('.pt-scroller').addEventListener('scroll', e => bar.classList.toggle('pt-stuck', e.target.scrollTop > bar.offsetTop - 1), { passive: true });
  const setLog = () => { $('log').textContent = D.on ? 'logging on' : 'logging paused'; $('log').title = D.on ? 'new duels are saved as you play. click to pause' : 'click to start saving duels again'; $('log').classList.toggle('pt-off', !D.on); };
  setLog();
  $('close').onclick = () => post({ pt: 'close' });
  $('log').onclick = () => { post({ pt: 'toggle' }); D.on = !D.on; setLog(); };
  const seg = (attr, fn) => root.querySelectorAll(`[${attr}]`).forEach(b => b.onclick = () => {
    fn(b.getAttribute(attr));
    root.querySelectorAll(`[${attr}]`).forEach(x => x.classList.toggle('pt-on', x === b));
    draw();
  });
  seg('data-rel', v => (rel = v === '1'));
  seg('data-band', v => (band = v));
  seg('data-prog', v => (prog = v));
  seg('data-ccm', v => (ccMetric = v));
  root.querySelectorAll('[data-imp]').forEach(b => b.onclick = () => root.querySelectorAll('[data-imp]').forEach(x => x.classList.toggle('pt-on', x === b)));
  seg('data-mode', v => (modeSel = v));
  $('elo-modes').onclick = e => { const b = e.target.closest('[data-pickmode]'); if (b) root.querySelector(`[data-mode="${modeSel === b.dataset.pickmode ? '' : b.dataset.pickmode}"]`).click(); };
  const selectCountry = c => {
    ccSel = ccSel === c ? '' : c;
    draw();
    root.querySelector('.pt-mapcard').scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (ccSel) fit(R.filter(r => r[CC] === ccSel).map(r => [r[LNG], r[LAT]]), 6); // zoom to that country's rounds
    else gmap?.easeTo({ center: [10, 20], zoom: 1.2, duration: 500 });
  };
  root.addEventListener('click', e => { const c = e.target.closest('[data-cc]'); if (c && c.dataset.cc) selectCountry(c.dataset.cc); });
  $('ccchip').onclick = () => selectCountry(ccSel);
  $('gchip').onclick = () => selectGame(gameSel);
  $('duels').addEventListener('click', e => { const g = e.target.closest('[data-game]'); if (g) selectGame(g.dataset.game); });

  seg('data-range', v => (range = +v));
  root.querySelectorAll('th[data-s]').forEach(th => th.onclick = () => { sortDir = sortBy === th.dataset.s ? -sortDir : 1; sortBy = th.dataset.s; ccPage = 0; draw(); }); // click again to flip
  $('n').onchange = draw;

  $('export').onclick = () => save(`pinsight-worst-${worst.length}.json`, { name: `${D.nick || 'pinsight'} · worst locations`,
    customCoordinates: worst.map(r => ({ lat: r[LAT], lng: r[LNG], heading: r[HD], pitch: r[PT], zoom: r[ZM], panoId: r[PANO] })) });
  // data only lives in tampermonkey storage, so nag (quietly) when the last backup is old
  const backedUp = () => {
    const t = D.lastbk || 0, days = Math.floor((Date.now() - t) / 864e5);
    $('lastbk').textContent = !R.length ? 'nothing to back up yet.' : !t ? 'not backed up yet. download a copy now and then.' : days < 1 ? 'backed up today.' : `last backed up ${days} day${days > 1 ? 's' : ''} ago.`;
    $('lastbk').className = 'pt-note' + (R.length && (!t || days >= 7) ? ' pt-neg' : '');
  };
  $('backup').onclick = () => { save(`pinsight-${new Date().toISOString().slice(0, 10)}.json`, { R: D.R, E: D.E, U: D.U }); post({ pt: 'backedup' }); D.lastbk = Date.now(); backedUp(); };
  backedUp();
  $('backup').disabled = !R.length;
  // shortcut: click, then press the key you want (esc cancels)
  const showKey = () => { $('hotkey').textContent = D.hotkey || '`'; $('close').title = `close (${D.hotkey || '`'})`; };
  showKey();
  $('hotkey').onclick = () => {
    $('hotkey').textContent = 'press a key…';
    addEventListener('keydown', function grab(e) {
      e.preventDefault(); e.stopPropagation(); removeEventListener('keydown', grab, true);
      if (e.key !== 'Escape' && e.key.length === 1) { D.hotkey = e.key; post({ pt: 'hotkey', key: e.key }); }
      showKey();
    }, true);
  };
  const twoStep = (btn, ask, go) => btn.onclick = () => {
    if (!btn.classList.contains('pt-arm')) { const t = btn.textContent; btn.classList.add('pt-arm'); btn.textContent = ask;
      return setTimeout(() => { if (btn.isConnected) { btn.classList.remove('pt-arm'); btn.textContent = t; } }, 4000); }
    go();
  };
  twoStep($('wipe'), 'click to confirm', () => post({ pt: 'wipe' }));
  $('wipe').disabled = !D.R.length && !D.E.length;
  $('forget').onclick = () => { post({ pt: 'forget' }); $('forget').textContent = 'done'; $('forget').disabled = true; };
  $('restore').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try { const j = JSON.parse(await f.text()); post({ pt: 'restore', R: j.R, E: j.E, U: j.U }); }
    catch { $('stat').textContent = "couldn't read that file. pick a pinsight backup."; }
  };
  $('stored').textContent = `${U.length.toLocaleString()} ranked duel${U.length === 1 ? '' : 's'} · ${R.length.toLocaleString()} rounds saved in this browser`;
  function save(name, obj) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(obj)], { type: 'application/json' }));
    a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1e4);
  }

  // everything loads in parallel; charts draw as soon as chart.js is in, the map joins when maplibre is in
  if (!document.getElementById('pt-font')) {
    const l = document.createElement('link'); l.id = 'pt-font'; l.rel = 'stylesheet';
    l.href = 'https://cdn.jsdelivr.net/npm/@fontsource-variable/geist@5/index.css'; document.head.append(l);
  }
  // chart.js + maplibre normally arrive pre-injected from tampermonkey's cache; the cdn is only a fallback
  const CDN = 'https://cdn.jsdelivr.net/npm/';
  const chartJs = window.Chart ? Promise.resolve() : load(CDN + 'chart.js@4/dist/chart.umd.min.js');
  if (!document.getElementById('pt-mapcss') && !document.getElementById('pt-lib-mapcss')) {
    const l = document.createElement('link'); l.id = 'pt-mapcss'; l.rel = 'stylesheet';
    l.href = CDN + 'maplibre-gl@5/dist/maplibre-gl.css'; document.head.append(l);
  }
  const mapJs = window.maplibregl ? Promise.resolve() : load(CDN + 'maplibre-gl@5/dist/maplibre-gl.js');
  chartJs.then(() => {
    applyTheme();
    // charts measure text when drawn; redraw once geist arrives so labels use it and don't clip
    const F = '500 12px "Geist Variable"';
    if (!document.fonts.check(F)) document.fonts.load(F).then(() => applyTheme()).catch(() => {});
  }, () => { root.classList.remove('pt-loading'); $('stat').textContent = "couldn't load charts. you're offline or a script was blocked."; });
  mapJs.then(async () => {
    if (closed) return; // a newer dashboard owns the shared map now
    // one map + one webgl context per tab: re-opening moves the same map node in instead of building a new one
    if (!window.__ptMap) {
      const el = document.createElement('div'); el.style.cssText = 'position:absolute;inset:0';
      $('gmap').append(el); // attached first so the map can measure itself
      const m = new maplibregl.Map({ container: el, style: STYLE(), center: [10, 20], zoom: 1.2, minZoom: .5,
        dragRotate: false, pitchWithRotate: false, attributionControl: { compact: true } });
      m.touchZoomRotate.disableRotation();
      const M = window.__ptMap = { el, m, pick: null, hover: null };
      // events are registered once and call whichever dashboard is open now
      m.on('click', 'dots', e => M.pick?.(e.features[0].id));
      m.on('mousemove', 'dots', e => {
        const id = e.features[0].id;
        if (M.hover !== id) { if (M.hover != null) m.setFeatureState({ source: 'pts', id: M.hover }, { hover: false }); m.setFeatureState({ source: 'pts', id }, { hover: true }); M.hover = id; }
        m.getCanvas().style.cursor = 'pointer';
      });
      m.on('mouseleave', 'dots', () => { if (M.hover != null) m.setFeatureState({ source: 'pts', id: M.hover }, { hover: false }); M.hover = null; m.getCanvas().style.cursor = ''; });
    } else { $('gmap').append(window.__ptMap.el); window.__ptMap.m.resize(); }
    gmap = window.__ptMap.m;
    window.__ptMap.app = appId;
    window.__ptMap.pick = i => lastShown[i] && pick(lastShown[i]);
    // sources exist once the style is parsed (the basemap tiles can still be loading, or offline)
    await new Promise(ok => { const t = () => gmap.getSource('pts') ? ok() : setTimeout(t, 30); t(); });
    if (!closed) { put('pts', lastPts); drawSel(); } // whatever draw() already worked out
  }, () => {
    mapNote = "couldn't load the map. you're offline or a script was blocked.";
    $('stat').textContent = mapNote;
    $('gmap').innerHTML = `<div class="pt-empty"><div class="pt-lg">map's off</div><p class="pt-muted">${mapNote}</p></div>`;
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
      <button class="pt-iconbtn" id="pt-close" aria-label="close" title="close (\`)">✕</button>
    </div>
  </header>

  <div class="pt-importbar" id="pt-importbar" hidden><span data-t></span><div class="pt-track"><div data-b></div></div></div>

  <div class="pt-filterbar">
    <div class="pt-filters pt-row">
      <div class="pt-seg"><button data-mode="" class="pt-on">all modes</button><button data-mode="moving">moving</button><button data-mode="nm">nm</button><button data-mode="nmpz">nmpz</button></div>
      <button class="pt-chip pt-ccchip" id="pt-ccchip" hidden title="clear country"></button>
      <button class="pt-chip pt-ccchip" id="pt-gchip" hidden title="clear duel"></button>
    </div>
    <div class="pt-row">
      <span class="pt-meta tabular" id="pt-stat">loading…</span>
      <div class="pt-seg"><button data-range="7">7d</button><button data-range="30">30d</button><button data-range="90">90d</button><button data-range="0" class="pt-on">all</button></div>
    </div>
  </div>

  <section class="pt-section"><h2>overview</h2>
    <div class="pt-ov">
      <article class="pt-card">
        <header class="pt-ch"><h3 id="pt-elo-title">ranked rating</h3><div class="pt-modes" id="pt-elo-modes"></div></header>
        <div class="pt-row pt-base"><div class="pt-xl tabular" id="pt-elo-now">–</div><div class="pt-muted tabular" id="pt-elo-d"></div></div>
        <div class="pt-duo" id="pt-elo-foot"></div>
      </article>
      <article class="pt-card pt-kpis" id="pt-stats"></article>
    </div>
    <div class="pt-ov2">
      <article class="pt-card">
        <header class="pt-ch"><h3>progress</h3><div class="pt-seg pt-sm"><button data-prog="rating" class="pt-on">rating</button><button data-prog="score">avg score</button></div></header>
        <div class="pt-chart"><canvas id="pt-prog"></canvas><p class="pt-overlay" id="pt-prog-empty" hidden>no ranked duels in these filters.</p></div>
      </article>
      <article class="pt-card">
        <header class="pt-ch"><h3>activity</h3><span class="pt-meta" title="days start at 00:00 utc, like geoguessr's streak">utc days</span></header>
        <div class="pt-row pt-base"><div class="pt-xl tabular" id="pt-streak">0</div><div class="pt-muted">day streak</div></div>
        <div><div class="pt-calm" id="pt-cal-m"></div><div class="pt-cal" id="pt-cal"></div></div>
        <p class="pt-muted tabular" id="pt-cal-sum"></p>
      </article>
    </div>
  </section>

  <section class="pt-section"><h2>duels</h2>
    <article class="pt-card">
      <header class="pt-ch"><h3>duel history</h3>
        <div class="pt-row"><div class="pt-row pt-key"><i style="background:var(--p-mint)"></i><span class="pt-meta">you</span><i style="background:var(--p-pink)"></i><span class="pt-meta">them</span></div>
        <div class="pt-pager" id="pt-duel-pages" hidden></div></div></header>
      <div id="pt-duels"></div>
    </article>
  </section>

  <section class="pt-section"><h2>map</h2>
    <article class="pt-card pt-mapcard">
      <div id="pt-mapbox">
        <div id="pt-gmap"><p class="pt-maploading pt-meta">loading map…</p></div>
        <p class="pt-overlay pt-mapnote" id="pt-map-empty" hidden></p>
        <div class="pt-float pt-tl pt-row">
          <div class="pt-legend"><span class="pt-meta" id="pt-leg-lo"></span><span class="pt-ramp"><i id="pt-leg-mid"></i></span><span class="pt-meta" id="pt-leg-hi"></span></div>
          <div class="pt-seg"><button data-band="all" class="pt-on">all</button><button data-band="bad">bad</button><button data-band="meh">meh</button><button data-band="good">good</button><span class="pt-meta pt-shown" id="pt-shown"></span></div>
        </div>
        <div class="pt-float pt-tr"><div class="pt-seg"><button data-rel="0" class="pt-on">score</button><button data-rel="1">vs your avg</button></div></div>
      </div>
      <div class="pt-detail pt-idle" id="pt-detail">
        <div class="pt-pinfo" id="pt-pinfo"></div>
        <p class="pt-dempty">click any dot to see that round and where you guessed.</p>
      </div>
    </article>
  </section>

  <section class="pt-section"><h2>countries</h2>
    <article class="pt-card">
      <header class="pt-ch"><h3>best and worst countries by</h3><div class="pt-seg pt-sm"><button data-ccm="hit" class="pt-on">right country</button><button data-ccm="region">region</button><button data-ccm="s">avg score</button><button data-ccm="good">4,500+</button><button data-ccm="vs">vs opponent</button></div>
</header>
      <p class="pt-meta" id="pt-minn"></p>
      <div class="pt-bw"><div><div class="pt-label pt-bwh">best</div><div id="pt-best"></div></div><div><div class="pt-label pt-bwh">worst</div><div id="pt-worst"></div></div></div>
    </article>
    <div class="pt-grid">
      <article class="pt-card pt-wide">
        <header class="pt-ch"><h3>every country</h3><div class="pt-row"><span class="pt-meta">click a header to sort · a row to focus it</span><div class="pt-pager" id="pt-cc-pages" hidden></div></div></header>
        <div class="pt-tablewrap"><table><thead><tr><th data-s="name">country</th><th data-s="n" class="pt-num">rounds</th><th data-s="s" class="pt-num">avg</th><th data-s="good" class="pt-num">4,500+</th><th data-s="hit" class="pt-num">right country</th><th data-s="region" class="pt-num" title="median km off, in rounds you got the country right">region miss</th>
          <th data-s="mix" title="when it was this country, the wrong country you guessed most often">guessed instead</th></tr></thead><tbody id="pt-cc"></tbody></table></div>
      </article>
    </div>
  </section>

  <section class="pt-section"><h2>options</h2>
    <article class="pt-card pt-settings">
      <div class="pt-set"><div><h3 id="pt-stored"></h3><p class="pt-note" id="pt-lastbk"></p></div>
        <button class="pt-btn pt-sm pt-sec" type="button" id="pt-backup">download</button></div>
      <div class="pt-set"><div><h3>import from your activity feed</h3><p class="pt-note">reads the activities page on your profile. geoguessr doesn't say how long it keeps that, so very old duels may be out of reach. duels you already have are skipped.</p></div>
        <div class="pt-row"><div class="pt-seg pt-sm"><button data-imp="year" class="pt-on" title="up to 500 ranked duels">last 12 months</button><button data-imp="all">everything</button></div>
        <button class="pt-btn pt-sm pt-sec" type="button" id="pt-import">import</button></div></div>
      <div class="pt-set"><div><h3>practice map</h3><p class="pt-note">your worst rounds (with the filters at the top) as a map file for the geoguessr map maker.</p></div>
        <div class="pt-row"><label class="pt-field"><input id="pt-n" type="number" value="50" min="1"><span class="pt-meta">of <span id="pt-n-max"></span></span></label>
        <button class="pt-btn pt-sm pt-sec" type="button" id="pt-export">export</button></div></div>
      <div class="pt-set"><div><h3>keyboard shortcut</h3><p class="pt-note">opens and closes pinsight on geoguessr. click, then press the key you want.</p></div>
        <button class="pt-btn pt-sm pt-sec pt-key" type="button" id="pt-hotkey">\`</button></div>
      <div class="pt-set"><div><h3>load a file</h3><p class="pt-note">adds the duels from a pinsight download. nothing already saved is overwritten.</p></div>
        <label class="pt-btn pt-sm pt-sec">load file<input type="file" id="pt-restore" accept=".json" hidden></label></div>
      <div class="pt-set"><div><h3>retry skipped duels</h3><p class="pt-note">forgets which duels pinsight checked and skipped (unranked, team, not finished loading), so the next import looks at them again.</p></div>
        <button class="pt-btn pt-sm pt-sec" type="button" id="pt-forget">retry</button></div>
      <div class="pt-set"><div><h3>delete data in this browser</h3><p class="pt-note">removes every duel saved here. your cloud copy isn't touched: sync now brings it back.</p></div>
        <button class="pt-btn pt-sm pt-danger-btn" type="button" id="pt-wipe">delete</button></div>
    </article>
  </section>
  <footer class="pt-foot">
    <p>made by <a href="https://www.geoguessr.com/user/62d815a0ed3393823c148f6b" target="_blank" rel="noopener">wz</a> with <a href="https://claude.ai" target="_blank" rel="noopener">claude</a> · <a href="https://github.com/danielwzyang/pinsight" target="_blank" rel="noopener">github</a> · questions or issues: discord <b>wenzhong</b></p>
    <p>not affiliated with geoguessr.</p>
  </footer>
</div></div>`;

const CSS = `
/* tokens */
#pt{position:fixed;inset:0;z-index:2147483000;overflow:hidden;color-scheme:dark;
  --bg:rgb(8 8 12/.62);--surface:#141418;--raised:#1e1e24;--hover:#26262d;--wash:rgb(255 255 255/.06);--wash-2:rgb(255 255 255/.1);
  --line:rgb(255 255 255/.09);--line-strong:rgb(255 255 255/.16);--map-land:#232329;--map-water:#141418;
  --fg:#f4f4f6;--muted:#c2c3ca;--subtle:#8e909a;
  --p-blue:#9db4ff;--p-lav:#c4b2ff;--p-pink:#f7a8c4;--p-peach:#ffc49e;--p-mint:#97e3c2;--p-yellow:#f3dc8a;
  --accent:#c4b2ff;--accent-hover:#d4c6ff;--accent-fg:#16122a;--pos:#97e3c2;--wrong:#f7a8c4;
  --r-card:12px;--r-inner:8px;--r-ctl:8px;--r-in:6px;--h:36px;--sh:0 1px 2px rgb(0 0 0/.25),0 8px 24px -12px rgb(0 0 0/.6);
  background:var(--bg);backdrop-filter:blur(14px) saturate(140%);color:var(--fg);font:400 14px/1.5 "Geist Variable",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
#pt *{box-sizing:border-box}
#pt :is(button,input,select,textarea){font-family:inherit;line-height:normal}
#pt [hidden]{display:none!important}
#pt.pt-away{visibility:hidden;pointer-events:none;backdrop-filter:none}
#pt .pt-loader{display:none;position:absolute;z-index:30;top:50%;left:50%;transform:translate(-50%,-50%);align-items:center;gap:10px;height:var(--h);padding:0 16px;
  border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line);box-shadow:var(--sh);font-size:13px;font-weight:500;color:var(--muted)}
#pt.pt-loading .pt-loader{display:flex}
#pt.pt-loading .pt-section{opacity:.35;pointer-events:none}
#pt .pt-spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--wash-2);border-top-color:var(--p-lav);animation:pt-spin .8s linear infinite}
@keyframes pt-spin{to{transform:rotate(360deg)}}
#pt .pt-maploading{position:absolute;inset:0;display:grid;place-items:center}
#pt h1,#pt h2,#pt h3,#pt p{margin:0}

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
#pt .pt-top{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:-16px;position:relative;z-index:25}
#pt .pt-syncwrap{position:relative}
#pt .pt-pop{position:absolute;top:calc(100% + 8px);right:0;width:340px;display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:var(--r-card);
  background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh)}
#pt .pt-brand{display:flex;align-items:baseline;gap:8px;font-size:20px;font-weight:600;letter-spacing:-.03em}
#pt .pt-slash{color:var(--subtle);font-weight:400}
#pt #pt-nick{color:var(--muted);font-weight:500}
#pt .pt-filterbar{position:sticky;top:0;z-index:20;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;
  padding:6px;border-radius:var(--r-card);background:var(--surface);border:1px solid var(--line);box-shadow:var(--sh)}
#pt .pt-filterbar .pt-meta{padding:0 4px}
/* once it sticks, the bar turns into a solid full-width strip instead of a card floating over the cards below */
#pt .pt-filterbar.pt-stuck{border-radius:0;border-color:transparent;box-shadow:0 0 0 100vmax var(--surface),0 1px 0 100vmax var(--line);clip-path:inset(0 -100vmax -1px)}

#pt .pt-importbar{display:flex;align-items:center;gap:16px;margin-bottom:-16px;padding:12px 16px;border-radius:var(--r-card);background:var(--raised);border:1px solid var(--line);font-size:13px;color:var(--muted)}
#pt .pt-track{flex:1;height:4px;border-radius:2px;background:var(--wash-2);overflow:hidden}
#pt .pt-track [data-b]{height:100%;width:0;background:var(--p-lav);transition:width .3s}

/* card */
#pt .pt-card{position:relative;display:flex;flex-direction:column;gap:14px;min-width:0;padding:20px;border-radius:var(--r-card);background:var(--surface);border:1px solid var(--line)}
#pt .pt-ch{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:24px}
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
#pt .pt-repeat{color:var(--p-yellow)}
#pt .pt-key{font-family:ui-monospace,monospace;min-width:64px}
#pt .pt-ch input[type=number]{height:30px;width:60px;border-radius:var(--r-in)}
#pt .pt-ch .pt-btn{height:30px;padding:0 12px;font-size:12px;border-radius:var(--r-in)}
#pt .pt-ch .pt-pager{height:30px}
#pt .pt-foot{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--subtle);text-align:center}#pt .pt-foot a{color:var(--muted)}#pt .pt-foot b{color:var(--muted);font-weight:500}
#pt .pt-settings{gap:0;padding:4px 20px}
#pt .pt-set{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-top:1px solid var(--line)}
#pt .pt-set:first-child{border-top:0}
#pt .pt-set h3{font-size:14px;font-weight:500;color:var(--fg);margin-bottom:2px}
#pt .pt-set>div:first-child{flex:1;min-width:0}#pt .pt-set>.pt-row{flex:none;flex-wrap:nowrap}
#pt .pt-set .pt-btn{flex:none;min-width:88px;height:30px;padding:0 12px;font-size:12px;border-radius:var(--r-in)}
#pt .pt-set input[type=number]{height:30px;width:64px;border-radius:var(--r-in)}
#pt .pt-btn.pt-danger-btn{background:transparent;color:var(--wrong);border:1px solid rgb(247 168 196/.35)}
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
#pt .pt-seg{display:flex;align-items:center;height:var(--h);padding:3px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-seg button{height:28px;padding:0 12px;border:0;border-radius:var(--r-in);background:transparent;color:var(--muted);font-size:13px;font-weight:500;cursor:pointer}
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
#pt .pt-modes{display:flex;gap:6px}
#pt .pt-pill{display:flex;gap:6px;align-items:center;height:24px;padding:0 8px;border-radius:var(--r-in);background:var(--raised);border:1px solid var(--line);font-size:12px;color:var(--subtle)}
#pt .pt-pill::before{content:"";width:6px;height:6px;border-radius:2px;background:var(--k)}
#pt .pt-pill b{color:var(--fg);font-weight:600}
#pt button.pt-pill{font-family:inherit;cursor:pointer}#pt button.pt-pill:hover{background:var(--hover)}
#pt .pt-pill.pt-on{border-color:var(--k);color:var(--fg)}
#pt .pt-ov{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.7fr);gap:12px}
#pt .pt-ov2{display:grid;grid-template-columns:minmax(0,1.7fr) minmax(0,1fr);gap:12px}
#pt .pt-duo{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:auto;padding-top:14px;border-top:1px solid var(--line)}
#pt .pt-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:0;padding:4px 0}
#pt .pt-kpi{display:flex;flex-direction:column;gap:2px;padding:14px 20px}
#pt .pt-kpi:nth-child(3n+2),#pt .pt-kpi:nth-child(3n){border-left:1px solid var(--line)}
#pt .pt-kpi:nth-child(n+4){border-top:1px solid var(--line)}
#pt .pt-kpi .pt-meta{min-height:18px}
#pt .pt-seg.pt-sm{height:30px;padding:2px}#pt .pt-seg.pt-sm button{height:24px;padding:0 10px;font-size:12px}

/* activity */
#pt .pt-calm{display:grid;grid-template-columns:repeat(26,1fr);gap:3px;font-size:11px;color:var(--subtle);height:16px}
#pt .pt-calm span{white-space:nowrap}
#pt .pt-calm,#pt .pt-cal{max-width:440px}
#pt .pt-cal{display:grid;grid-template-rows:repeat(7,auto);grid-auto-flow:column;grid-auto-columns:1fr;gap:3px}
#pt .pt-cal i{display:block;aspect-ratio:1;border-radius:3px;background:var(--wash)}
#pt .pt-cal i:hover{outline:1px solid var(--fg);outline-offset:1px}
#pt .pt-cal .pt-today{outline:1px solid var(--subtle);outline-offset:1px}
#pt .pt-l1{background:#c4b2ff38!important}#pt .pt-l2{background:#c4b2ff70!important}#pt .pt-l3{background:#c4b2ffb0!important}#pt .pt-l4{background:var(--p-lav)!important}
#pt #pt-cal-sum b{color:var(--fg);font-weight:600}

/* lists: duels + countries share one row rhythm */
#pt .pt-drow,#pt .pt-crow{display:grid;align-items:center;gap:12px;padding:8px;margin:0 -8px;border-radius:var(--r-inner);border-top:1px solid var(--line)}
#pt .pt-drow:first-child,#pt .pt-crow:first-child{border-top-color:transparent}
#pt .pt-drow{grid-template-columns:minmax(0,1fr) 160px 132px 48px;gap:24px;cursor:pointer}
#pt .pt-crow{grid-template-columns:16px 28px minmax(0,1fr) 96px 72px}
#pt .pt-drow:hover,#pt .pt-drow.pt-on,#pt .pt-crow:hover{background:var(--wash)}
#pt .pt-drow b,#pt .pt-crow b{text-align:right;font-weight:600;font-size:14px;white-space:nowrap}
#pt .pt-cname{display:flex;flex-direction:column;font-size:14px;font-weight:500;line-height:1.25;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pt .pt-cname small{font-size:12px;font-weight:400;color:var(--subtle)}
#pt .pt-drow{height:56px}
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
#pt .pt-key{gap:6px}#pt .pt-key i{width:8px;height:8px;border-radius:3px}
#pt [data-cc]{cursor:pointer}
#pt .pt-flag{width:28px;height:20px;object-fit:contain;object-position:center;display:inline-block;flex:none} /* contain: nepal etc. keep their shape */
#pt .pt-cell{display:flex;align-items:center;gap:10px}
#pt .pt-cell .pt-flag{width:22px;height:16px}
#pt .pt-mix{display:flex;align-items:center;gap:6px;font-size:17px;letter-spacing:-.01em;line-height:30px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#pt .pt-mix .pt-flag{width:36px;height:26px}#pt .pt-mix .pt-dim{font-weight:400;margin:0 2px}
#pt .pt-kpi{min-width:0}#pt .pt-kpi .pt-meta{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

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
#pt .pt-mapcard{padding:0;gap:0;overflow:hidden;background:var(--map-water)}
#pt #pt-mapbox{position:relative}
#pt #pt-gmap{position:relative;height:clamp(380px,56vh,640px);background:var(--map-water)}
#pt .maplibregl-ctrl-attrib{background:rgb(20 20 24/.75)!important;color:var(--subtle);font-size:10px}
#pt .maplibregl-ctrl-attrib a{color:var(--subtle)}
#pt .maplibregl-ctrl-attrib-button{filter:invert(1);opacity:.6}
#pt .pt-empty{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;text-align:center;padding:24px}
#pt .pt-float{position:absolute;z-index:2}
#pt .pt-tl{top:12px;left:12px}
#pt .pt-tr{top:12px;right:12px}
#pt .pt-float .pt-seg,#pt .pt-legend{box-shadow:var(--sh)}
#pt .pt-legend{display:flex;align-items:center;gap:8px;height:var(--h);padding:0 14px;border-radius:var(--r-ctl);background:var(--raised);border:1px solid var(--line)}
#pt .pt-ramp{position:relative;width:112px;height:6px;border-radius:3px;background:linear-gradient(90deg,var(--p-pink),var(--p-peach),var(--p-yellow),var(--p-mint))}
#pt .pt-ramp i{position:absolute;left:50%;top:-3px;width:2px;height:12px;margin-left:-1px;border-radius:1px;background:var(--fg)}
#pt .pt-shown{padding:0 10px 0 6px}
#pt .pt-detail{border-top:1px solid var(--line);background:var(--surface)}
#pt .pt-dempty{display:none;padding:20px 24px;font-size:13px;color:var(--subtle);text-align:center}
#pt .pt-idle .pt-pinfo{display:none}
#pt .pt-idle .pt-dempty{display:block}
#pt .pt-pinfo{position:relative;display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr) auto;align-items:center;gap:24px;padding:18px 60px 18px 20px}
#pt .pt-pinfo>.pt-btn{align-self:center}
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
@media (max-width:920px){#pt .pt-ov2{grid-template-columns:1fr}#pt .pt-pinfo{grid-template-columns:1fr}#pt .pt-pstats{border:0;padding:0}
  }
@media (max-width:760px){#pt .pt-grid,#pt .pt-ov2,#pt .pt-bw#pt .pt-set{flex-direction:column;align-items:flex-start;gap:10px}
  #pt .pt-kpi:nth-child(n){border-left:0;border-top:1px solid var(--line)}#pt .pt-kpi:nth-child(even){border-left:1px solid var(--line)}#pt .pt-kpi:nth-child(-n+2){border-top:0}
  #pt .pt-tr{top:60px}
  #pt .pt-drow{grid-template-columns:minmax(0,1fr) 96px auto 40px;gap:12px}#pt .pt-hp{width:96px}#pt .pt-kpis{grid-template-columns:1fr 1fr}}
@media (prefers-reduced-motion:reduce){#pt *{transition:none!important;animation:none!important}}

/* repeat compare popup */
#pt .pt-cmp{position:absolute;inset:0;z-index:40;display:grid;place-items:center;padding:24px;background:rgb(8 8 12/.6);backdrop-filter:blur(4px)}
#pt .pt-cmpbox{position:relative;width:min(960px,100%);max-height:100%;overflow:auto;display:flex;flex-direction:column;gap:12px;padding:20px;border-radius:var(--r-card);background:var(--surface);border:1px solid var(--line-strong);box-shadow:var(--sh)}
#pt .pt-cmpbox .pt-pclose{top:16px;right:16px;margin:0}
#pt .pt-cmpmap{position:relative;height:clamp(320px,52vh,560px);border-radius:var(--r-inner);overflow:hidden;background:var(--map-water)}
#pt .pt-cmpk{width:8px;height:8px;border-radius:50%;margin-left:8px}
#pt .pt-cmpt{width:100%;max-width:520px}
#pt .pt-cmpt th{cursor:default;padding:0 12px 8px 0}
#pt .pt-cmpt td{padding:8px 12px 8px 0}
#pt .pt-cmpt td:first-child{color:var(--subtle)}
#pt .pt-link.pt-repeat{color:var(--p-yellow);text-align:left}
`;
