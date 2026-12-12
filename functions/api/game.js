// Snake Park stage-2 score path: the client no longer writes scores or play
// records directly. It sends the Pi accessToken here; this function verifies
// the token with Pi, stamps the game start itself, and at game over writes
// the play record's final score and the player's best — but only for a game
// this server started, only once, and only at a pace a real game can reach.
// Firestore writes use a service account (env FIREBASE_SERVICE_ACCOUNT, the
// JSON key set by the owner), which bypasses the client security rules.
//
// POST /api/game {action:'start', accessToken, country}
//   -> {playId}
// POST /api/game {action:'score', accessToken, playId, score}
//   -> {ok:true, held, rows}   (rows = updated top-50 board, when it changed)
// POST /api/game {action:'retry', accessToken, score, country}
//   -> re-submit a best whose game-over call failed earlier; accepted only
//      when a server-finalized play record with exactly this score exists
//      for this user within the last 7 days.

const PROJECT = 'moco-othello-6e5c4';
const DOCS = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents';
const boardIdFor = room => room === 'wrap' ? '_board_top50_wrap' : '_board_top50';
const keyFor = (username, room) => (room === 'wrap' ? 'piw:' : 'pi:') + username;
const BOARD_SIZE = 50;

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: cors() });
}
export async function onRequestPost({ request, env }) {
  try {
    if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: 'server key not configured' }, 500);
    const body = await request.json().catch(() => ({}));
    const { action, accessToken } = body || {};
    if (!accessToken) return json({ error: 'accessToken required' }, 400);
    const me = await verifyPiToken(accessToken);
    if (!me) return json({ error: 'pi token rejected' }, 401);
    const username = String(me.username).slice(0, 24);
    const room = body.room === 'wrap' ? 'wrap' : 'classic';
    if (action === 'start') return await startGame(request, env, keyFor(username, room), username, body, room);
    if (action === 'score') return await submitScore(env, username, body);
    if (action === 'retry') return await retryBest(env, keyFor(username, room), username, body, room);
    return json({ error: 'unknown action' }, 400);
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500);
  }
}

async function verifyPiToken(token) {
  for (const base of ['https://api.minepi.com', 'https://api.testnet.minepi.com']) {
    try {
      const res = await fetch(base + '/v2/me', { headers: { 'Authorization': 'Bearer ' + token } });
      if (res.ok) {
        const me = await res.json();
        const username = me && (me.username || (me.user && me.user.username));
        if (username) return { username };
      }
    } catch (e) { /* try the next host */ }
  }
  return null;
}

async function startGame(request, env, playerKey, username, body, room) {
  const tok = await googleToken(env);
  const now = Date.now();
  const d = new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10); // JST date
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const fields = {
    rm: sv(room), p: sv(playerKey), n: sv(username), d: sv(d), t: iv(now),
    c: sv(String(body.country || '').slice(0, 3)), ip: sv(ip), srv: iv(1)
  };
  if (body.x2 === true) fields.x2 = iv(1); // score-x2 game (paid 0.1 Pi or test): gains are doubled, so a fast pace is expected
  const doc = await fsFetch(tok, 'POST', '/snakePlays', fields);
  const playId = doc.name.split('/').pop();
  return json({ playId });
}

async function submitScore(env, username, body) {
  const score = Math.floor(Number(body.score));
  if (!body.playId || !(score >= 0)) return json({ error: 'playId and score required' }, 400);
  const tok = await googleToken(env);
  const play = await fsGet(tok, '/snakePlays/' + encodeURIComponent(body.playId));
  if (!play) return json({ error: 'play not found' }, 404);
  const pf = plainFields(play);
  const room = pf.rm === 'wrap' ? 'wrap' : 'classic';
  const playerKey = keyFor(username, room);
  if (pf.p !== playerKey) return json({ error: 'play belongs to another player' }, 403);
  if (typeof pf.s === 'number') return json({ error: 'play already finalized' }, 409);
  const elapsed = Date.now() - Number(pf.t || 0);
  if (elapsed < 3000) return json({ error: 'game too short' }, 422);
  if (elapsed > 12 * 3600 * 1000) return json({ error: 'game too old' }, 422);
  // Pace bound, deliberately generous (the biggest recorded real game is
  // ~189k points): a submission far beyond what the elapsed time allows is
  // refused, so a forged score still has to wait out a real-length game.
  if (score > 600 * (elapsed / 1000) + 2000) return json({ error: 'score too high for elapsed time' }, 422);
  // Store the elapsed seconds with the score, so a too-fast score stays
  // visible in the record itself for the daily pace check.
  await fsPatch(tok, '/snakePlays/' + encodeURIComponent(body.playId), { s: iv(score), e: iv(Math.floor(elapsed / 1000)) }, ['s', 'e']);
  const held = await writeBest(tok, playerKey, username, score, pf.c || String(body.country || ''), room);
  return json({ ok: true, held, rows: held.rows || undefined, best: held.best });
}

async function retryBest(env, playerKey, username, body, room) {
  const score = Math.floor(Number(body.score));
  if (!(score > 0)) return json({ error: 'score required' }, 400);
  const tok = await googleToken(env);
  const since = Date.now() - 7 * 24 * 3600 * 1000;
  const q = {
    structuredQuery: {
      from: [{ collectionId: 'snakePlays' }],
      where: { fieldFilter: { field: { fieldPath: 'p' }, op: 'EQUAL', value: { stringValue: playerKey } } },
      orderBy: [{ field: { fieldPath: 't' }, direction: 'DESCENDING' }],
      limit: 30
    }
  };
  const res = await fetch(DOCS + ':runQuery', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(q)
  });
  if (!res.ok) return json({ error: 'query failed', status: res.status }, 502);
  const rows = await res.json();
  const found = (rows || []).some(r => {
    if (!r.document) return false;
    const f = plainFields(r.document);
    return Number(f.t || 0) >= since && Number(f.s) === score;
  });
  if (!found) return json({ error: 'no matching finalized game' }, 422);
  const held = await writeBest(tok, playerKey, username, score, String(body.country || ''), room);
  return json({ ok: true, held: held.best, rows: held.rows || undefined, best: held.best });
}

// Writes the best score (never lowering it) and refreshes the shared board
// summary when the player's row changes it. Returns {best, rows?}.
async function writeBest(tok, playerKey, username, score, country, room) {
  const path = '/snakeScores/' + encodeURIComponent(playerKey);
  const cur = await fsGet(tok, path);
  const cf = cur ? plainFields(cur) : {};
  const curScore = typeof cf.score === 'number' ? cf.score : 0;
  const best = Math.max(curScore, score);
  const curCountry = String(cf.country || '');
  const nextCountry = country || curCountry;
  if (!cur || best !== curScore || nextCountry !== curCountry) {
    await fsPatch(tok, path, {
      name: sv(username), score: iv(best), country: sv(nextCountry), t: iv(Date.now()), sv: iv(1)
    }, ['name', 'score', 'country', 't', 'sv']);
  }
  let rows;
  if (best > 0) {
    const board = await fsGet(tok, '/snakeScores/' + boardIdFor(room));
    const bf = board ? plainFields(board) : {};
    const curRows = Array.isArray(bf.rows) ? bf.rows : [];
    const next = boardUpsert(curRows, { id: playerKey, name: username, score: best, country: nextCountry });
    if (!board || JSON.stringify(next) !== JSON.stringify(curRows)) {
      // A missing summary (the wrap room at first) is created here; the
      // rebuild job repairs any drift afterwards.
      await fsPatch(tok, '/snakeScores/' + boardIdFor(room), { rows: av(next.map(r => mv({ id: sv(r.id), name: sv(r.name), score: iv(r.score), country: sv(r.country) }))), updatedAt: iv(Date.now()) }, ['rows', 'updatedAt']);
      rows = next;
    }
  }
  return { best, rows };
}

function boardMerge(rows) {
  const byName = new Map();
  (rows || []).forEach(r => {
    if (!r || typeof r.score !== 'number') return;
    const row = { id: String(r.id || ''), name: String(r.name || '???'), score: r.score, country: String(r.country || '') };
    const e = byName.get(row.name);
    if (!e) { byName.set(row.name, row); return; }
    if (row.score > e.score) { row.country = row.country || e.country; byName.set(row.name, row); }
    else if (!e.country && row.country) e.country = row.country;
  });
  return [...byName.values()].sort((a, b) => b.score - a.score).slice(0, BOARD_SIZE);
}
function boardUpsert(rows, me) {
  const list = (rows || []).filter(r => r && typeof r.score === 'number').map(r => ({ id: String(r.id || ''), name: String(r.name || '???'), score: r.score, country: String(r.country || '') }));
  const ix = list.findIndex(r => r.id === me.id);
  if (ix >= 0) list[ix] = { id: me.id, name: me.name, score: Math.max(list[ix].score, me.score), country: me.country || list[ix].country || '' };
  else list.push({ id: me.id, name: me.name, score: me.score, country: me.country || '' });
  return boardMerge(list);
}

// ---- Firestore REST helpers (service account: bypasses security rules) ----
async function fsFetch(tok, method, path, fields) {
  const res = await fetch(DOCS + path, {
    method,
    headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: fields ? JSON.stringify({ fields }) : undefined
  });
  if (!res.ok) throw new Error('firestore ' + method + ' ' + path + ' ' + res.status + ' ' + (await res.text()).slice(0, 200));
  return res.json();
}
async function fsGet(tok, path) {
  const res = await fetch(DOCS + path, { headers: { 'Authorization': 'Bearer ' + tok } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('firestore GET ' + path + ' ' + res.status);
  return res.json();
}
async function fsPatch(tok, path, fields, mask) {
  const qs = mask.map(f => 'updateMask.fieldPaths=' + encodeURIComponent(f)).join('&');
  const res = await fetch(DOCS + path + '?' + qs, {
    method: 'PATCH',
    headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields })
  });
  if (!res.ok) throw new Error('firestore PATCH ' + path + ' ' + res.status + ' ' + (await res.text()).slice(0, 200));
  return res.json();
}
const sv = v => ({ stringValue: String(v) });
const iv = v => ({ integerValue: String(Math.floor(v)) });
const av = values => ({ arrayValue: { values } });
const mv = fields => ({ mapValue: { fields } });
function plainFields(doc) {
  const out = {};
  const f = (doc && doc.fields) || {};
  for (const k of Object.keys(f)) {
    const v = f[k];
    if ('stringValue' in v) out[k] = v.stringValue;
    else if ('integerValue' in v) out[k] = Number(v.integerValue);
    else if ('arrayValue' in v) out[k] = (v.arrayValue.values || []).map(x => x.mapValue ? plainFields({ fields: x.mapValue.fields }) : x);
    else out[k] = v;
  }
  return out;
}

// ---- Google service-account OAuth (JWT bearer, WebCrypto RS256) ----
let tokenCache = { tok: null, exp: 0 };
async function googleToken(env) {
  if (tokenCache.tok && Date.now() < tokenCache.exp - 60000) return tokenCache.tok;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600
  }));
  const key = await importKey(sa.private_key);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(header + '.' + claim));
  const jwt = header + '.' + claim + '.' + b64urlBytes(new Uint8Array(sig));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + jwt
  });
  if (!res.ok) throw new Error('google token ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const data = await res.json();
  tokenCache = { tok: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 };
  return tokenCache.tok;
}
async function importKey(pem) {
  const body = pem.replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(body), c => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}
function b64url(s) { return b64urlBytes(new TextEncoder().encode(s)); }
function b64urlBytes(bytes) {
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json', ...cors() } });
}
