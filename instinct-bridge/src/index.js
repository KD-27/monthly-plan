/* ============================================================
   Monthly Plan — the bridge (a Cloudflare Worker)

   Claude reaches the log through this Worker as an MCP connector (mcp.js, at
   /mcp/<MCP_SECRET>); the same actions are also a REST API (plain HTTPS + JSON,
   with a secret bearer token) — the phone's bank texts come in that way. The
   Worker holds a Google service-account key (as encrypted Worker secrets),
   signs its own short-lived access token with Web Crypto, and reads and writes
   the log through the Firestore REST API — the same documents the app syncs,
   so whatever it changes shows up live on the phone and the laptop.

   The log's shape is the app's: users/{uid}/db/{key}, one document per key
   (a day 'YYYY-MM-DD', or _notes, _deadlines, _mindmaps, …), the value kept
   as JSON text in the field `j`. Every write is conditional on the document's
   last update time, so it can never overwrite a change the app made a moment
   earlier — it re-reads and tries again. Every change is also written to
   users/{uid}/instinct as a log entry holding the value before it, which is
   what /api/undo puts back.

   Secrets (wrangler secret put …): API_SECRET_KEY, FIREBASE_CLIENT_EMAIL,
   FIREBASE_PRIVATE_KEY. Plain vars (wrangler.toml): FIREBASE_PROJECT_ID,
   USER_UID, COLLECTION ('db' for the real log, 'demo' for the demo's),
   TZ_OFFSET_MINUTES (330 = Sri Lanka), READ_ONLY ('1' = only GET is answered).
   SMS_KEY (secret) is the phone's own key for POST /api/sms — bank texts from the
   SMS Forwarder app; it opens that one address and nothing else (money-texts.js).
   ============================================================ */
import { handleMcp } from './mcp.js';
import { HEALTH_KEY, healthReady, connectLink, healthCallback, syncHealth, healthView, nightView } from './health.js';
import { RAW_KEY, syncDetail, detailDay } from './health-detail.js';
import { SMS_KEY, readText, readForwarded, maskNumbers, effects, trimList, keepDropped, creditBuy, textView, reversedBy, otherHalf, ANSWERS,
         SPEND_CATS, CAT_LABEL, readCat, catOf, catView, spends, isCash, cashLeft, needsTag, splitAdd } from './money-texts.js';

/* ---- the app's fixed rules (index.html → CONFIG / SCORING) ---- */
const WATER_TARGET_ML = 3000;
const SLEEP_LO = 6, SLEEP_HI = 8, SLEEP_FALLOFF = 1.5;
const ZONE_GOOD = 60, ZONE_MID = 20;
const JOURNAL_MAX_CHARS = 700;                              // one notepad page (index.html JR_MAX_CHARS)
const NOTE_COLORS = ['sand', 'butter', 'sage', 'rose', 'mist'];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};
const json = (body, status = 200) => new Response(JSON.stringify(body, null, 1),
  { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });

/** An error Claude should read out to the user — said plainly, with what to do instead. */
class Bad extends Error {
  constructor(message, status = 400, extra){ super(message); this.status = status; this.extra = extra; }
}
class Conflict extends Error {}

export default {
  async fetch(request, env, exec){
    // Claude's connector: /mcp/<MCP_SECRET> (mcp.js) — every other path is the REST API
    const url = new URL(request.url);
    const mcp = await handleMcp(request, env, url, handle, sameText);
    if (mcp) return mcp;
    // the way back from Google's consent page (health.js)
    try {
      const page = await healthCallback(request, env, url, makeContext, change, sameText,
        () => exec.waitUntil(handle(new Request('https://cron.internal/api/google-health/sync', { method: 'POST' }), env, { internal: true })));
      if (page) return page;
    } catch (err){ console.error(err); return new Response('The bridge hit a problem connecting Google Health. Ask Claude for a new link.', { status: 500 }); }
    return handle(request, env);
  },
  /* every minute (wrangler.toml [triggers]) */
  async scheduled(event, env, ctx){
    // German on Duolingo: every 5 minutes, and every minute in the last half hour before the day locks
    const local = new Date(event.scheduledTime + Number(env.TZ_OFFSET_MINUTES ?? 330) * 60000);
    const m = local.getUTCHours() * 60 + local.getUTCMinutes();
    if (m % 5 === 0 || m >= 23 * 60 + 30)
      ctx.waitUntil(handle(new Request('https://cron.internal/api/duolingo/sync', { method: 'POST' }), env, { internal: true })
        .then(r => r.text()).then(t => console.log('duolingo sync', t.replace(/\s+/g, ' ').slice(0, 400))));
    // a foreign payment whose rate couldn't be fetched when it came in: try again, every 5 minutes (it reads the whole list of texts)
    if (m % 5 === 1)
      ctx.waitUntil(handle(new Request('https://cron.internal/api/money-texts/convert', { method: 'POST' }), env, { internal: true }));
    // sleep and the day's numbers from Google Health: every 5 minutes, and at 23:58 before the day locks
    if (m % 5 === 2 || m === 23 * 60 + 58)
      ctx.waitUntil(handle(new Request('https://cron.internal/api/google-health/sync', { method: 'POST' }), env, { internal: true })
        .then(r => r.json()).then(d => { if (!d.ok || d.failed) console.log('health sync:', d.error || d.failed.join(' · ')); }));
    // and the raw streams behind the Health page, one day at a time, in a minute of their own
    if (m % 5 === 4)
      ctx.waitUntil(handle(new Request('https://cron.internal/api/google-health/detail', { method: 'POST' }), env, { internal: true })
        .then(r => r.json()).then(d => console.log('health detail', JSON.stringify(d).slice(0, 900))));
  },
};

/** One request. `internal` is the MCP connector (or the cron) calling an action: no key, and
    the read-only switch doesn't apply (it only guards the REST door). */
async function handle(request, env, { internal = false } = {}){
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  try {
    if (path === '' || path === '/api') return json({ ok: true, app: 'Monthly Plan bridge', start: 'GET /api/help' });
    const phone = path === '/api/sms';                  // the phone's bank texts: its own key, open while read-only
    if (phone && internal) throw new Bad('Bank texts come from the phone only.', 403);
    const desk = path === '/api/desk';                  // the card on the laptop's desktop: its own key too, for today's questions only
    if (desk && internal) throw new Bad('Only the desktop card uses this.', 404);
    if (phone) await authorize(request, env, 'SMS_KEY');
    else if (desk) await authorize(request, env, 'DESK_KEY');
    else if (!internal){
      await authorize(request, env);
      if (env.READ_ONLY === '1' && request.method !== 'GET' && path !== '/api/write-test')
        throw new Bad('This bridge is read-only for now — nothing was changed. Log it in the app.', 403);
    }
    if (['/api/duolingo/sync', '/api/google-health/sync', '/api/google-health/detail', '/api/google-health/connect'].includes(path) && !internal) throw new Bad('Only the bridge itself runs this.', 404);
    const handler = ROUTES[`${request.method} ${path}`];
    if (!handler) throw new Bad(`No such endpoint: ${request.method} ${url.pathname}. GET /api/help lists them.`, 404);
    const ctx = await makeContext(request, env, url);
    ctx.internal = internal;
    // say on every answer which log this is, so nothing stale in the chat can say otherwise
    const source = ctx.fs.place.docs === 'demo' ? 'demo sample data (for testing)' : 'real log, live';
    return json({ ok: true, source, ...(env.READ_ONLY === '1' && !internal ? { access: 'read-only' } : {}), ...(await handler(ctx)) });
  } catch (err){
    if (err instanceof Bad) return json({ ok: false, error: err.message, ...(err.extra || {}) }, err.status);
    console.error(err);
    return json({ ok: false, error: 'The bridge hit a problem: ' + (err && err.message || err) }, 500);
  }
}

/* ============================================================
   AUTH — the bearer token, compared in constant time
   ============================================================ */
async function authorize(request, env, name = 'API_SECRET_KEY'){
  const given = (request.headers.get('Authorization') || request.headers.get('X-Api-Key') || '').replace(/^Bearer\s+/i, '').trim();
  if (!env[name]) throw new Bad(`The bridge has no ${name} set.`, 500);
  if (!given || !(await sameText(given, env[name]))) throw new Bad('Unauthorized', 401);
}
async function sameText(a, b){
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
}

/* ============================================================
   GOOGLE ACCESS TOKEN — an RS256 JWT signed with Web Crypto
   ============================================================ */
let cachedToken = null;
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlText = s => b64url(new TextEncoder().encode(s));

async function accessToken(env){
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expiresAt > now + 300) return cachedToken.token;
  const pem = String(env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n')
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  if (!pem || !env.FIREBASE_CLIENT_EMAIL) throw new Bad('The bridge has no service-account key set.', 500);
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der.buffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const unsigned = b64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64urlText(JSON.stringify({
    iss: env.FIREBASE_CLIENT_EMAIL, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(sig)}` }),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.access_token) throw new Error('Google refused the service-account key: ' + (data.error_description || data.error || res.status));
  cachedToken = { token: data.access_token, expiresAt: now + (data.expires_in || 3600) };
  return cachedToken.token;
}

/* ============================================================
   FIRESTORE — the app's documents over REST
   ============================================================ */
function firestore(env){
  const demo = (env.COLLECTION || 'db') === 'demo';
  const place = { docs: demo ? 'demo' : 'db', config: demo ? 'demo-config' : 'config', log: demo ? 'demo-instinct' : 'instinct' };
  const root = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
  const user = `users/${env.USER_UID}`;
  async function call(method, path, body){
    const res = await fetch(`${root}/${path}`, {
      method, headers: { Authorization: 'Bearer ' + await accessToken(env), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 404) return null;
    if (res.status === 409 || res.status === 412 || (data.error && data.error.status === 'FAILED_PRECONDITION')) throw new Conflict();
    if (!res.ok) throw new Error(`Firestore ${method} ${res.status}: ${data.error && data.error.message || ''}`);
    return data;
  }
  const docPath = k => `${user}/${place.docs}/${encodeURIComponent(k)}`;
  const parse = d => (d && d.fields && d.fields.j) ? JSON.parse(d.fields.j.stringValue) : undefined;
  return {
    place,
    async get(k){ const d = await call('GET', docPath(k)); return { value: parse(d), updateTime: d ? d.updateTime : null }; },
    /** Write k, but only if nobody has changed it since `updateTime` (null = it must not exist yet). */
    async put(k, value, updateTime){
      const pre = updateTime ? `currentDocument.updateTime=${encodeURIComponent(updateTime)}` : 'currentDocument.exists=false';
      await call('PATCH', `${docPath(k)}?updateMask.fieldPaths=j&updateMask.fieldPaths=t&${pre}`,
        { fields: { j: { stringValue: JSON.stringify(value) }, t: { timestampValue: new Date().toISOString() } } });
    },
    async del(k, updateTime){ if (updateTime) await call('DELETE', `${docPath(k)}?currentDocument.updateTime=${encodeURIComponent(updateTime)}`); },
    async all(){
      const out = {}; let token = '';
      do {
        const d = await call('GET', `${user}/${place.docs}?pageSize=300${token ? '&pageToken=' + encodeURIComponent(token) : ''}`);
        (d && d.documents || []).forEach(doc => { out[decodeURIComponent(doc.name.split('/').pop())] = parse(doc); });
        token = d && d.nextPageToken;
      } while (token);
      return out;
    },
    async config(){ const d = await call('GET', `${user}/meta/${place.config}`); return d && d.fields && d.fields.j ? JSON.parse(d.fields.j.stringValue) : null; },
    /* small documents beside the config (the health token), outside the log the app syncs */
    async getMeta(name){ const d = await call('GET', `${user}/meta/${demo ? 'demo-' : ''}${name}`); return d && d.fields && d.fields.j ? JSON.parse(d.fields.j.stringValue) : null; },
    async setMeta(name, value){ await call('PATCH', `${user}/meta/${demo ? 'demo-' : ''}${name}?updateMask.fieldPaths=j`, { fields: { j: { stringValue: JSON.stringify(value) } } }); },
    async log(entry){
      await call('POST', `${user}/${place.log}`, { fields: {
        at: { timestampValue: new Date().toISOString() }, what: { stringValue: entry.what },
        key: { stringValue: entry.key }, before: { stringValue: JSON.stringify(entry.before === undefined ? null : entry.before) },
        after: { stringValue: JSON.stringify(entry.after === undefined ? null : entry.after) }, undone: { booleanValue: false },
      } });
    },
    async recent(n){
      const d = await call('GET', `${user}/${place.log}?orderBy=at%20desc&pageSize=${n}`);
      return (d && d.documents || []).map(doc => {
        const f = doc.fields || {};
        return { name: doc.name.split('/documents/')[1], updateTime: doc.updateTime, at: f.at && f.at.timestampValue, what: f.what && f.what.stringValue,
                 key: f.key && f.key.stringValue, before: f.before && JSON.parse(f.before.stringValue), after: f.after && JSON.parse(f.after.stringValue),
                 undone: !!(f.undone && f.undone.booleanValue) };
      });
    },
    async markUndone(entry){ await call('PATCH', `${entry.name}?updateMask.fieldPaths=undone`, { fields: { undone: { booleanValue: true } } }); },
  };
}

/** Read k, change it, write it back — again from the top if the app changed it in between.
    `fn` gets a copy of the current value (undefined if none) and returns the new one. */
async function change(ctx, k, what, fn, { silent = false } = {}){
  for (let attempt = 0; attempt < 4; attempt++){
    const cur = await ctx.fs.get(k);
    const next = fn(cur.value === undefined ? undefined : structuredClone(cur.value));
    if (JSON.stringify(next) === JSON.stringify(cur.value)) return next;           // nothing to save
    try {
      if (next === undefined) await ctx.fs.del(k, cur.updateTime);
      else await ctx.fs.put(k, next, cur.updateTime);
    } catch (err){ if (err instanceof Conflict) continue; throw err; }
    if (!silent) await ctx.fs.log({ what, key: k, before: cur.value, after: next });   // bank texts stay out of undo
    return next;
  }
  throw new Bad('The app was saving the same thing at that moment — please try again.', 409);
}

/* ============================================================
   CONTEXT — today, the task list, the request body
   ============================================================ */
async function makeContext(request, env, url){
  if (!env.FIREBASE_PROJECT_ID || !env.USER_UID) throw new Bad('The bridge is missing FIREBASE_PROJECT_ID or USER_UID.', 500);
  const fs = firestore(env);
  let body = {}, raw = '';
  if (request.method !== 'GET'){
    raw = await request.text();
    // the phone's texts may come as a form or unescaped JSON — money-texts.js reads those itself
    if (raw.trim() && url.pathname.replace(/\/+$/, '') !== '/api/sms'){ try { body = JSON.parse(raw); } catch { throw new Bad('The request body must be JSON.'); } }
  }
  const offset = Number(env.TZ_OFFSET_MINUTES ?? 330);
  const config = await fs.config() || {};
  for (const k of ['id', 'match']) if (body[k] == null && url.searchParams.get(k)) body[k] = url.searchParams.get(k);
  return { env, url, body, raw, contentType: request.headers.get('Content-Type') || '', fs, config, offset,
           today: dayKey(new Date(Date.now() + offset * 60000)), q: k => url.searchParams.get(k) };
}

const pad = n => String(n).padStart(2, '0');
/** A Date already shifted to local time → 'YYYY-MM-DD' (read in UTC so the shift isn't applied twice). */
const dayKey = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const addDaysKey = (k, n) => { const [y, m, d] = k.split('-').map(Number); return dayKey(new Date(Date.UTC(y, m - 1, d + n))); };
const weekday = k => { const [y, m, d] = k.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const stamp = ctx => { const d = new Date(Date.now() + ctx.offset * 60000); return `${dayKey(d)}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** 'today' | 'yesterday' | 'tomorrow' | a weekday | 'YYYY-MM-DD' | '20 Oct' → 'YYYY-MM-DD'. */
function parseDate(ctx, s, { future = false } = {}){
  if (s == null || s === '') return ctx.today;
  const t = String(s).trim().toLowerCase();
  let k = null;
  if (t === 'today') k = ctx.today;
  else if (t === 'yesterday') k = addDaysKey(ctx.today, -1);
  else if (t === 'tomorrow') k = addDaysKey(ctx.today, 1);
  else if (/^\d{4}-\d{2}-\d{2}$/.test(t)) k = t;
  else if (DAY_NAMES.some(d => t.replace(/^(next|this|last)\s+/, '') === d)){
    const want = DAY_NAMES.indexOf(t.replace(/^(next|this|last)\s+/, '')), now = weekday(ctx.today);
    const back = (now - want + 7) % 7, ahead = (want - now + 7) % 7 || 7;
    k = future || t.startsWith('next') ? addDaysKey(ctx.today, ahead) : addDaysKey(ctx.today, -back);
  } else {
    const m = t.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3})[a-z]*(?:\s+(\d{4}))?$/) || t.match(/^([a-z]{3})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/);
    if (m){
      const [day, mon] = /^\d/.test(m[1]) ? [Number(m[1]), m[2]] : [Number(m[2]), m[1]];
      const mi = MONTHS.indexOf(mon);
      if (mi >= 0){
        let y = m[3] ? Number(m[3]) : Number(ctx.today.slice(0, 4));
        k = `${y}-${pad(mi + 1)}-${pad(day)}`;
        if (!m[3] && future && k < ctx.today) k = `${y + 1}-${pad(mi + 1)}-${pad(day)}`;
      }
    }
  }
  if (!k || isNaN(Date.parse(k))) throw new Bad(`I couldn't read the date "${s}". Use YYYY-MM-DD, "today", "yesterday" or a weekday.`);
  return k;
}

/* ============================================================
   TASKS & SCORING — the same rules as index.html
   ============================================================ */
const tasksOf = ctx => Array.isArray(ctx.config.TASKS) ? ctx.config.TASKS : [];
const resolveTask = (t, gym) => { if (!('gym' in t)) return t; const v = gym ? t.gym : t.rest; return v ? { ...t, ...v } : null; };
const appliesOn = (t, k) => !t.since || k >= t.since;
const inferGym = (ctx, e) => (ctx.config.LEGACY_GYM_IDS || []).some(id => e && e.checks && e.checks[id]);
const isGymDay = (ctx, e) => (e && typeof e.gym === 'boolean') ? e.gym : inferGym(ctx, e);
const blankDay = () => ({ checks: {}, water: 0, sleep: null, money: 0, big: [], gym: false });
function waterScore(ml, pts){ const r = Math.min((ml || 0) / WATER_TARGET_ML, 1); return pts * (2 * r - 1); }
function sleepScore(h, pts){
  if (h === null || h === undefined || h === '') return -pts;
  h = Number(h); if (!isFinite(h)) return -pts;
  const dev = h < SLEEP_LO ? SLEEP_LO - h : (h > SLEEP_HI ? h - SLEEP_HI : 0);
  return pts * Math.max(-1, Math.min(1, 1 - dev / SLEEP_FALLOFF));
}
/** The day's score and its parts, exactly as the app's scoreDay() works it out. */
function scoreDay(ctx, k, e){
  e = e || blankDay();
  const gym = isGymDay(ctx, e);
  const parts = tasksOf(ctx).filter(t => !t.unscored).map(t => resolveTask(t, gym)).filter(Boolean).filter(t => appliesOn(t, k)).map(t => {
    let v;
    if (t.type === 'counter') v = waterScore(e.water, t.pts);
    else if (t.type === 'number') v = sleepScore(e.sleep, t.pts);
    else if (e.checks && e.checks[t.id]) v = t.pts;
    else v = t.bonus ? 0 : -t.pts;
    return { t, v };
  });
  const total = Math.round(parts.reduce((s, p) => s + p.v, 0) * 10) / 10;
  const max = parts.reduce((s, p) => s + p.t.pts, 0);
  return { total, max, gym, zone: total >= ZONE_GOOD ? 'Good' : total >= ZONE_MID ? 'Moderate' : 'Bad' };
}

/** The checkbox tasks that exist on day k (both gym and rest wording are accepted when matching). */
function checkTasks(ctx, k, gym){
  return tasksOf(ctx).filter(t => !t.type && appliesOn(t, k)).map(t => {
    const r = resolveTask(t, gym);
    const labels = [t.label, t.gym && t.gym.label, t.rest && t.rest.label].filter(Boolean);
    return r ? { id: t.id, label: r.label, pts: r.pts, group: t.group, bonus: !!t.bonus, labels } : null;
  }).filter(Boolean);
}
const words = s => String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w && !['the', 'a', 'an', 'my', 'i', 'did', 'done', 'had', 'have', 'to', 'in', 'of', 'for', 'and'].includes(w));
/** The task a phrase means, or a Bad listing what it could be. */
function matchTask(list, phrase){
  const p = String(phrase).toLowerCase().trim();
  const exact = list.find(t => t.id.toLowerCase() === p || t.labels.some(l => l.toLowerCase() === p));
  if (exact) return exact;
  const pw = words(p);
  const scored = list.map(t => {
    const best = Math.max(...t.labels.map(l => {
      const lw = words(l); if (!lw.length || !pw.length) return 0;
      const hit = pw.filter(w => lw.some(x => x === w || (w.length > 3 && x.startsWith(w)) || (x.length > 3 && w.startsWith(x)))).length;
      return hit / Math.max(pw.length, 1) * 0.6 + hit / lw.length * 0.4;
    }));
    return { t, s: best };
  }).sort((a, b) => b.s - a.s);
  if (scored[0] && scored[0].s >= 0.45 && (!scored[1] || scored[0].s - scored[1].s > 0.12)) return scored[0].t;
  const near = scored.filter(x => x.s > 0).slice(0, 4).map(x => x.t.label);
  throw new Bad(`I couldn't tell which task "${phrase}" is.`, 400, { did_you_mean: near.length ? near : list.map(t => t.label) });
}
/** Asked by the MCP connector (or the cron), not over REST. Set in handle(), never from the request. */
const internalOnly = ctx => ctx.internal === true;
const isGymPhrase = s => /^(went to (the )?gym|gym( day| session)?|workout|worked out|trained|training)$/i.test(String(s).trim());

/** A day, laid out for reading back. */
function dayView(ctx, k, e){
  const stored = !!e; e = e || blankDay();
  const gym = isGymDay(ctx, e), sc = scoreDay(ctx, k, e);
  const tasks = checkTasks(ctx, k, gym).map(t => ({ task: t.label, group: t.group, points: t.pts, done: !!(e.checks && e.checks[t.id]), ...(t.bonus ? { bonus: true } : {}) }));
  return {
    date: k, weekday: DAY_NAMES[weekday(k)], is_today: k === ctx.today, final: k < ctx.today, logged: stored,
    score: sc.total, max: sc.max, zone: k < ctx.today ? sc.zone : 'In progress',
    gym_day: gym,
    water_ml: e.water || 0, water_target_ml: WATER_TARGET_ML,
    sleep_hours: e.sleep ?? null,
    weight_kg: e.weight ?? null,
    spent: e.money || 0, daily_budget: ctx.config.MONEY_BUDGET || 1000,
    big_purchases: (e.big || []).map(b => ({ amount: b.amt, note: b.note || '' })),
    done: tasks.filter(t => t.done).map(t => t.task),
    not_done: tasks.filter(t => !t.done && !t.bonus).map(t => t.task),
    tasks, journal: e.note || '',
  };
}

/** Today for the desktop card: the tasks it can ask about (not the ones that tick themselves), water and the score. */
function deskView(ctx, e){
  const k = ctx.today, auto = new Set(tasksOf(ctx).filter(t => t.auto).map(t => t.id)); e = e || blankDay();
  const gym = isGymDay(ctx, e), sc = scoreDay(ctx, k, e);
  return { date: k, score: sc.total, max: sc.max, gym, water_ml: e.water || 0, water_target_ml: WATER_TARGET_ML,
    tasks: checkTasks(ctx, k, gym).filter(t => !auto.has(t.id)).map(t => ({ id: t.id, label: t.label, group: t.group, points: t.pts, done: !!(e.checks && e.checks[t.id]), ...(t.bonus ? { bonus: true } : {}) })) };
}

/* ============================================================
   ROUTES
   ============================================================ */
const ROUTES = {
  'GET /api/health': async ctx => ({ app: 'Monthly Plan', collection: ctx.fs.place.docs, today: ctx.today, tasks: tasksOf(ctx).length }),
  'GET /api/help': async () => ({ endpoints: HELP }),
  /* proves a POST gets through from the caller — answers even when read-only, and changes nothing */
  'POST /api/write-test': async ctx => ({ received: 'POST', body: ctx.body, changed: 'nothing — this address only confirms that a POST arrived' }),

  /* ---- reading ---- */
  'GET /api/summary': async ctx => {
    const all = await ctx.fs.all();
    const k = ctx.today;
    const week = [];
    for (let i = 1; i <= 7; i++){ const d = addDaysKey(k, -i); if (all[d]) week.push(scoreDay(ctx, d, all[d]).total); }
    const dl = (all._deadlines || []).filter(d => d.status === 'open').sort((a, b) => a.due.localeCompare(b.due));
    return {
      today: dayView(ctx, k, all[k]),
      last_7_days_average: week.length ? Math.round(week.reduce((s, v) => s + v, 0) / week.length * 10) / 10 : null,
      open_deadlines: dl.slice(0, 8).map(d => deadlineView(ctx, d)),
      notes: (all._notes || []).length, mind_maps: (all._mindmaps || []).map(m => m.root.text || '(untitled)'),
      money_texts_pending: (all[SMS_KEY] || []).filter(x => x.status === 'pending').map(textView),
      // Google Health never connected, or Google ended it: say so, with the link that fixes it (never through the REST door)
      ...(internalOnly(ctx) && healthReady(ctx.env) && !(all[HEALTH_KEY] && all[HEALTH_KEY].connected) ? { google_health: { connected: false, connect_link: await connectLink(ctx.env), note: 'Open the link within an hour to connect the Fitbit numbers.' } } : {}),
    };
  },
  'GET /api/day': async ctx => { const k = parseDate(ctx, ctx.q('date')); return { day: dayView(ctx, k, (await ctx.fs.get(k)).value) }; },
  'GET /api/days': async ctx => {
    const to = parseDate(ctx, ctx.q('to') || 'today'), from = parseDate(ctx, ctx.q('from') || addDaysKey(to, -6));
    if (from > to) throw new Bad('"from" is after "to".');
    const all = await ctx.fs.all(), out = [];
    for (let k = from; k <= to; k = addDaysKey(k, 1)){
      if (out.length > 62) throw new Bad('Ask for at most two months at a time.');
      const v = dayView(ctx, k, all[k]);
      out.push({ date: k, weekday: v.weekday, score: v.score, max: v.max, zone: v.zone, gym_day: v.gym_day, water_ml: v.water_ml, sleep_hours: v.sleep_hours, spent: v.spent, weight_kg: v.weight_kg, not_done: v.not_done });
    }
    const final = out.filter(d => d.date < ctx.today);
    return { days: out, average: final.length ? Math.round(final.reduce((s, d) => s + d.score, 0) / final.length * 10) / 10 : null };
  },
  'GET /api/tasks': async ctx => ({ tasks: checkTasks(ctx, ctx.today, false).map(t => ({ task: t.label, also_called: t.labels.filter(l => l !== t.label), group: t.group, points: t.pts })),
                                    also: ['gym (the "Went to gym" toggle)', 'water_ml', 'sleep_hours', 'weight_kg', 'spent', 'big purchases', 'journal'] }),

  /* ---- the day ---- */
  'POST /api/day': async ctx => {
    const b = ctx.body, k = parseDate(ctx, b.date);
    if (k > ctx.today) throw new Bad("That day hasn't happened yet — days can only be logged up to today.");
    const said = [];
    const after = await change(ctx, k, 'day ' + k, cur => {
      const e = Object.assign(blankDay(), cur || {}, {});
      e.checks = { ...(e.checks || {}) }; e.big = [...(e.big || [])];
      if (typeof (cur && cur.gym) !== 'boolean') e.gym = inferGym(ctx, e);
      said.length = 0;
      const doList = [].concat(b.done || []), undoList = [].concat(b.undone || []);
      for (const [list, val] of [[doList, true], [undoList, false]]){
        for (const phrase of list){
          if (isGymPhrase(phrase)){ e.gym = val; said.push(val ? 'gym ✓' : 'gym ✗'); continue; }
          const t = matchTask(checkTasks(ctx, k, e.gym), phrase);
          if (val) e.checks[t.id] = true; else delete e.checks[t.id];
          said.push(`${t.label} ${val ? '✓' : '✗'}`);
        }
      }
      if (typeof b.gym === 'boolean'){ e.gym = b.gym; said.push(b.gym ? 'gym ✓' : 'gym ✗'); }
      const num = (v, name, lo, hi) => { const n = Number(v); if (!isFinite(n) || n < lo || n > hi) throw new Bad(`${name} must be a number between ${lo} and ${hi}.`); return n; };
      if (b.water_add_ml != null){ e.water = Math.max(0, Math.round((e.water || 0) + num(b.water_add_ml, 'water_add_ml', -10000, 10000))); said.push(`water ${e.water} ml`); }
      if (b.water_ml != null){ e.water = Math.round(num(b.water_ml, 'water_ml', 0, 15000)); said.push(`water ${e.water} ml`); }
      if (b.sleep_hours != null){ e.sleep = Math.round(num(b.sleep_hours, 'sleep_hours', 0, 24) * 4) / 4; said.push(`sleep ${e.sleep} h`); }
      if (b.weight_kg != null){ e.weight = Math.round(num(b.weight_kg, 'weight_kg', 30, 250) * 10) / 10; said.push(`weight ${e.weight} kg`); }
      if (b.spent_add != null){ e.money = Math.round((e.money || 0) + num(b.spent_add, 'spent_add', -1e7, 1e7)); said.push(`spent ${e.money}`); }
      if (b.spent != null){ e.money = Math.round(num(b.spent, 'spent', 0, 1e7)); said.push(`spent ${e.money}`); }
      // a big purchase logged by mistake: by words from its note and/or its amount; two matches ask back
      for (const p of [].concat(b.remove_big_purchase || [])){
        const want = (p && typeof p === 'object') ? p : (isFinite(Number(p)) && String(p).trim() !== '' ? { amount: p } : { match: p });
        if (want.amount == null && !want.match) throw new Bad('Say which big purchase to remove — words from its note, or its amount.');
        const listed = () => e.big.map(x => ({ amount: x.amt, note: x.note || '' }));
        const hits = e.big.filter(x => (want.amount == null || Math.round(Number(want.amount)) === x.amt)
          && (!want.match || String(x.note || '').toLowerCase().includes(String(want.match).toLowerCase().trim())));
        if (!hits.length) throw new Bad(`No big purchase on ${k} matches that.`, 404, { big_purchases: listed() });
        if (hits.length > 1) throw new Bad('More than one big purchase matches — which one?', 409, { options: hits.map(x => ({ amount: x.amt, note: x.note || '' })) });
        e.big.splice(e.big.indexOf(hits[0]), 1);
        said.push(`removed big purchase ${hits[0].amt}${hits[0].note ? ' (' + hits[0].note + ')' : ''}`);
      }
      for (const p of [].concat(b.big_purchase || [])){
        const amt = Math.round(num(p.amount, 'big_purchase.amount', 1, 1e8));
        e.big.push({ amt, note: String(p.note || '').slice(0, 40) }); said.push(`big purchase ${amt}${p.note ? ' (' + p.note + ')' : ''}`);
      }
      if (b.journal != null || b.journal_append != null){
        const add = String(b.journal_append ?? '').trim();
        let text = b.journal != null ? String(b.journal).trim() : [e.note || '', add].filter(Boolean).join(e.note && !/\s$/.test(e.note) ? ' ' : '');
        if (text.length > JOURNAL_MAX_CHARS)
          throw new Bad(`That doesn't fit on the day's journal page (${JOURNAL_MAX_CHARS} characters). It has ${(e.note || '').length} already — keep it shorter.`);
        if (text) e.note = text; else delete e.note;
        said.push('journal saved');
      }
      if (!said.length) throw new Bad('Nothing to change — say what to log (done, undone, gym, water_add_ml, sleep_hours, weight_kg, spent_add, big_purchase, remove_big_purchase, journal_append).');
      return e;
    });
    return { changed: said, day: dayView(ctx, k, after) };
  },

  /* ---- the desktop card (desk/card.py): what today still needs, and one answer at a time. Nothing else, no other day ---- */
  'GET /api/desk': async ctx => ({ desk: deskView(ctx, (await ctx.fs.get(ctx.today)).value) }),
  'POST /api/desk': async ctx => {
    const b = ctx.body, ids = x => { if (x == null) return []; if (!Array.isArray(x)) throw new Bad('done and undone are lists of task ids.'); return x; };
    if (b.date !== ctx.today) throw new Bad('That day is over', 409);
    const water = b.water_add_ml;
    if (water != null && !(Number.isInteger(water) && Math.abs(water) <= 2000)) throw new Bad('water_add_ml must be a whole number up to 2000.');
    if (!ids(b.done).length && !ids(b.undone).length && typeof b.gym !== 'boolean' && !water) throw new Bad('Nothing to change.');
    const after = await change(ctx, ctx.today, 'day ' + ctx.today, cur => {
      const e = Object.assign(blankDay(), cur || {});
      e.checks = { ...(e.checks || {}) };
      if (typeof (cur && cur.gym) !== 'boolean') e.gym = inferGym(ctx, e);
      const mine = deskView(ctx, e).tasks.map(t => t.id);
      for (const id of [...ids(b.done), ...ids(b.undone)]) if (!mine.includes(id)) throw new Bad('No such task today', 404);
      for (const id of ids(b.done)) e.checks[id] = true;
      for (const id of ids(b.undone)) delete e.checks[id];
      if (typeof b.gym === 'boolean') e.gym = b.gym;
      if (water) e.water = Math.max(0, Math.round((e.water || 0) + water));
      return e;
    });
    return { desk: deskView(ctx, after) };
  },

  /* ---- notes ---- */
  'GET /api/notes': async ctx => ({ notes: ((await ctx.fs.get('_notes')).value || []).map(noteView) }),
  'POST /api/note': async ctx => {
    const text = String(ctx.body.text || '').trim();
    if (!text) throw new Bad('A note needs text.');
    const color = NOTE_COLORS.includes(ctx.body.color) ? ctx.body.color : 'sand';
    const n = { id: newId(), html: textToHtml(text), color, updated: stamp(ctx) };
    await change(ctx, '_notes', 'add note', cur => [n, ...(cur || [])]);
    return { note: noteView(n) };
  },
  'PATCH /api/note': async ctx => {
    let out;
    await change(ctx, '_notes', 'edit note', cur => {
      const list = cur || [], n = pick(list, ctx.body, noteView, 'note');
      if (ctx.body.text != null) n.html = textToHtml(String(ctx.body.text));
      if (ctx.body.append != null) n.html = (n.html ? n.html + '<br>' : '') + textToHtml(String(ctx.body.append));
      if (NOTE_COLORS.includes(ctx.body.color)) n.color = ctx.body.color;
      n.updated = stamp(ctx); out = noteView(n);
      return list;
    });
    return { note: out };
  },
  'DELETE /api/note': async ctx => {
    let gone;
    await change(ctx, '_notes', 'delete note', cur => { const list = cur || [], n = pick(list, ctx.body, noteView, 'note'); gone = noteView(n); return list.filter(x => x !== n); });
    return { deleted: gone };
  },

  /* ---- wish list: a numbered list, the place is the number (the app's tile under the target).
     The app only shows it; this is where it is kept ---- */
  'GET /api/wishes': async ctx => ({ wishes: ((await ctx.fs.get('_wishes')).value || []).map(wishView) }),
  'POST /api/wish': async ctx => {
    const b = ctx.body, name = clean(b.name).slice(0, 120); let out;
    if (!name) throw new Bad('A wish needs a name.');
    const w = { id: newId(), name, ...(b.price ? { price: wishPrice(b.price) } : {}), ...(b.link ? { link: webAddress(b.link, 'link') } : {}), ...(b.image ? { img: webAddress(b.image, 'image') } : {}), added: ctx.today };
    await change(ctx, '_wishes', 'add wish', cur => {
      const list = cur || [], same = list.find(x => x.name.toLowerCase() === name.toLowerCase());
      if (same) throw new Bad(`${same.name} is already on the wish list — change it instead.`, 409, { id: same.id });
      list.splice(wishPlace(b.number, list.length + 1), 0, w); out = list.map(wishView);
      return list;
    });
    return { added: out.find(x => x.id === w.id), wishes: out.length };
  },
  'PATCH /api/wish': async ctx => {
    const b = ctx.body; let out;
    await change(ctx, '_wishes', 'edit wish', cur => {
      const list = cur || [], w = pick(list, b, x => x.name, 'wish');
      if (b.name != null){ const n = clean(b.name).slice(0, 120); if (!n) throw new Bad('A name can’t be empty.'); w.name = n; }
      if (b.link != null){ if (clean(b.link)) w.link = webAddress(b.link, 'link'); else delete w.link; }
      if (b.price != null){ if (b.price) w.price = wishPrice(b.price); else delete w.price; }
      if (b.image != null){ if (clean(b.image)) w.img = webAddress(b.image, 'image'); else delete w.img; }
      if (b.number != null){ const at = wishPlace(b.number, list.length); list.splice(list.indexOf(w), 1); list.splice(at, 0, w); }
      out = wishView(w, list.indexOf(w));
      return list;
    });
    return { wish: out };
  },
  'DELETE /api/wish': async ctx => {
    let gone;
    await change(ctx, '_wishes', 'delete wish', cur => { const list = cur || [], w = pick(list, ctx.body, x => x.name, 'wish'); gone = w.name; return list.filter(x => x !== w); });
    return { deleted: gone };
  },

  /* ---- deadlines (done / cancelled keep them; DELETE removes one added by mistake, like the app's button) ---- */
  'GET /api/deadlines': async ctx => {
    const status = ctx.q('status') || 'open';
    const list = ((await ctx.fs.get('_deadlines')).value || []).filter(d => status === 'all' || d.status === status).sort((a, b) => a.due.localeCompare(b.due));
    return { deadlines: list.map(d => deadlineView(ctx, d)) };
  },
  'POST /api/deadline': async ctx => {
    const title = String(ctx.body.title || '').trim().slice(0, 120);
    if (!title) throw new Bad('A deadline needs a title.');
    const due = parseDate(ctx, ctx.body.due, { future: true });
    const d = { id: newId(), title, due, ...(ctx.body.note ? { note: String(ctx.body.note).slice(0, 200) } : {}), status: 'open', added: ctx.today };
    await change(ctx, '_deadlines', 'add deadline', cur => [...(cur || []), d]);
    return { deadline: deadlineView(ctx, d) };
  },
  'PATCH /api/deadline': async ctx => {
    let out; const b = ctx.body;
    await change(ctx, '_deadlines', 'edit deadline', cur => {
      const list = cur || [], d = pick(list, b, x => deadlineView(ctx, x), 'deadline');
      if (b.status){
        if (!['open', 'done', 'cancelled'].includes(b.status)) throw new Bad('status must be open, done or cancelled.');
        d.status = b.status; if (b.status === 'open') delete d.closed; else d.closed = ctx.today;
      }
      if (b.title) d.title = String(b.title).trim().slice(0, 120);
      if (b.due) d.due = parseDate(ctx, b.due, { future: true });
      if (b.note != null){ if (String(b.note).trim()) d.note = String(b.note).slice(0, 200); else delete d.note; }
      out = deadlineView(ctx, d);
      return list;
    });
    return { deadline: out };
  },

  /* Delete one added by mistake (done / cancelled keep it instead). A mind map linked to it keeps its
     boxes and loses the link — unlinked first, so the deletion is the last change and an undo brings
     the deadline back. */
  'DELETE /api/deadline': async ctx => {
    const target = pick((await ctx.fs.get('_deadlines')).value || [], ctx.body, x => deadlineView(ctx, x), 'deadline');
    const maps = (await ctx.fs.get('_mindmaps')).value || [];
    const linked = maps.some(m => m.deadline === target.id);
    if (linked) await change(ctx, '_mindmaps', 'unlink mind map from deleted deadline',
      cur => (cur || []).map(m => m.deadline === target.id ? (({ deadline, ...rest }) => rest)(m) : m));
    await change(ctx, '_deadlines', 'delete deadline', cur => (cur || []).filter(d => d.id !== target.id));
    return { deleted: target.title, ...(linked ? { mind_map_unlinked: true } : {}) };
  },

  /* ---- mind maps ---- */
  'GET /api/mindmaps': async ctx => ({ mind_maps: ((await ctx.fs.get('_mindmaps')).value || []).map(m => ({ id: m.id, title: m.root.text || '(untitled)', boxes: countBoxes(m.root) - 1 })) }),
  'GET /api/mindmap': async ctx => {
    const list = (await ctx.fs.get('_mindmaps')).value || [];
    const m = pick(list, ctx.body, x => x.root.text, 'mind map');
    return { mind_map: { id: m.id, title: m.root.text, outline: outline(m.root) } };
  },
  'POST /api/mindmap': async ctx => {
    const b = ctx.body, title = String(b.title || '').trim();
    if (!title) throw new Bad('A mind map needs a title.');
    const m = { id: newId(), root: { id: newId(), text: title.slice(0, 80), children: toNodes(b.branches || []) }, updated: stamp(ctx) };
    if (b.deadline){
      const dl = pick((await ctx.fs.get('_deadlines')).value || [], { match: b.deadline }, d => d.title, 'deadline');
      m.deadline = dl.id; m.root.text = dl.title;
    }
    await change(ctx, '_mindmaps', 'add mind map', cur => {
      const list = (cur || []).map(x => (m.deadline && x.deadline === m.deadline) ? (({ deadline, ...rest }) => rest)(x) : x);   // one map per deadline
      return [m, ...list];
    });
    return { mind_map: { id: m.id, title: m.root.text, outline: outline(m.root) } };
  },
  'PATCH /api/mindmap': async ctx => {
    const b = ctx.body; let out;
    await change(ctx, '_mindmaps', 'edit mind map', cur => {
      const list = cur || [], m = pick(list, b, x => x.root.text, 'mind map');
      if (b.add){
        const under = b.add.under ? findNode(m.root, b.add.under) : m.root;
        under.children = [...(under.children || []), ...toNodes(b.add.items || [])];
        delete under.collapsed; delete under.done;
      }
      for (const [name, val] of [['tick', true], ['untick', false]]){
        for (const t of [].concat(b[name] || [])){
          const n = findNode(m.root, t);
          if (n.children && n.children.length) throw new Bad(`"${n.text}" has boxes under it — tick those instead.`);
          if (val) n.done = true; else delete n.done;
        }
      }
      if (b.rename){ const n = b.rename.box ? findNode(m.root, b.rename.box) : m.root; n.text = String(b.rename.to || '').slice(0, 80); }
      if (b.remove){
        for (const t of [].concat(b.remove)){
          const n = findNode(m.root, t);
          if (n === m.root) throw new Bad('To remove a whole map use DELETE /api/mindmap.');
          const drop = p => { p.children = (p.children || []).filter(c => c !== n); p.children.forEach(drop); };
          drop(m.root);
        }
      }
      m.updated = stamp(ctx); out = { id: m.id, title: m.root.text, outline: outline(m.root) };
      return list;
    });
    return { mind_map: out };
  },
  'DELETE /api/mindmap': async ctx => {
    let gone;
    await change(ctx, '_mindmaps', 'delete mind map', cur => { const list = cur || [], m = pick(list, ctx.body, x => x.root.text, 'mind map'); gone = m.root.text; return list.filter(x => x !== m); });
    return { deleted: gone };
  },

  /* ---- bank texts (money-texts.js) ---- */
  /* from the phone's SMS Forwarder (SMS_KEY): read it, keep it, count it */
  'POST /api/sms': async ctx => {
    const fwd = readForwarded(ctx.raw, ctx.contentType), r = readText(fwd.text);
    if (r.kind === 'code') return { stored: false, why: 'a one-time code — never kept' };
    const flat = fwd.text.replace(/\s+/g, ' ').trim();
    const id = (await sha(`${fwd.from}|${flat}`)).slice(0, 16);
    let date = r.date && /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? r.date : fwd.at ? dayKey(new Date(fwd.at + ctx.offset * 60000)) : ctx.today;
    if (date > ctx.today || date < addDaysKey(ctx.today, -400)) date = ctx.today;
    const counts = r.kind === 'spend' || r.kind === 'atm';
    const settled = r.kind === 'cardpay' ? 'card' : r.kind === 'own' ? 'none' : null;   // known on arrival, no question
    const at = fwd.at > 1e12 ? (d => `${dayKey(d)}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`)(new Date(fwd.at + ctx.offset * 60000)) : stamp(ctx);
    const item = { id, at, from: fwd.from.slice(0, 30), kind: r.kind, date,
      ...(r.amount != null ? { amount: r.amount } : {}), ...(r.currency ? { currency: r.currency } : {}),
      ...(r.fee ? { fee: r.fee } : {}), ...(r.place ? { place: r.place } : {}),
      ...(r.how ? { how: r.how } : {}), ...(r.why ? { why: r.why } : {}),
      led: 1, status: counts || settled ? 'logged' : r.kind === 'skip' ? 'skipped' : 'pending', ...(counts ? { as: 'daily' } : {}),
      ...(settled ? { as: settled } : {}), ...(r.kind === 'own' ? { own: true } : {}),
      text: maskNumbers(fwd.text).slice(0, 400) };
    let dup = false, undone = null, dropped = [];
    await change(ctx, SMS_KEY, 'money text', cur => {
      let list = cur || [];
      dup = list.some(x => x.id === id); undone = null;
      if (dup) return list;
      if (r.kind === 'reversal'){
        // a refund: the payment it undoes stops counting; without one to match, it waits for an answer
        const hit = reversedBy(list, item);
        if (hit){
          undone = hit;
          list = list.map(x => x === hit ? { ...x, as: 'none', reversed: item.date, led: 1 } : x);
          Object.assign(item, { status: 'skipped', why: `refund of the ${hit.date} payment` });
        } else Object.assign(item, { status: 'pending' }), delete item.why;
      }
      // out and back in, same amount, within a day: my own money moving — neither half counts
      const pair = item.status === 'pending' ? otherHalf(list, item) : null;
      if (pair){
        const own = { status: 'logged', as: 'none', own: true };
        list = list.map(x => x === pair ? { ...x, ...own, led: 1 } : x);
        Object.assign(item, own);
      }
      list = [item, ...list];
      const kept = trimList(list), has = new Set(kept);
      dropped = list.filter(x => !has.has(x));
      return kept;
    }, { silent: true });
    if (dup) return { stored: false, why: 'already have this text' };
    if (undone) await applyAnswer(ctx, undone, undone.as, 'none');
    if (dropped.some(x => x.status === 'logged' && x.as !== 'none')){
      const lines = cardLinesAll((await ctx.fs.get('_finance')).value);
      for (const step of dropped.flatMap(x => keepDropped(x, k => k.slice(0, 7), lines))) await change(ctx, step.key, step.what, step.fn, { silent: true });
    }
    if (counts || settled === 'card'){
      try { await applyAnswer(ctx, item, null, counts ? 'daily' : 'card'); }
      catch (err){ await setText(ctx, id, x => ({ ...x, status: 'pending', as: undefined })); throw err; }
    }
    if (item.kind === 'foreign') return { stored: true, text: (await convertForeign(ctx, [item]))[0] || textView(item) };
    return { stored: true, text: textView(item) };
  },
  /* (internal, every 5 minutes) count waiting foreign payments at today's rate */
  'POST /api/money-texts/convert': async ctx => {
    const list = (await ctx.fs.get(SMS_KEY)).value || [];
    const waiting = list.filter(x => x.kind === 'foreign' && x.currency && x.status === 'pending');
    const bills = list.filter(x => x.status === 'skipped' && x.why === 'card bill payment' && /debited/i.test(x.text));
    for (const x of bills){
      const next = { ...x, kind: 'cardpay', status: 'logged', as: 'card', led: 1 }; delete next.why;
      let still = true;
      await setText(ctx, x.id, cur => { still = cur.status === 'skipped'; return still ? next : cur; });
      if (still) await applyAnswer(ctx, next, null, 'card');
    }
    // credit card purchases that came in before their texts could be read: named, and a waiting one is counted
    const credit = list.filter(x => x.kind === 'unknown' && creditBuy(x.text));
    for (const x of credit){
      const { date, ...r } = creditBuy(x.text), named = { ...x, ...r };
      if (x.status === 'pending' && r.kind === 'spend') Object.assign(named, { status: 'logged', as: 'daily', led: 1 });
      let still = true;
      await setText(ctx, x.id, cur => { still = cur.kind === 'unknown' && cur.status === x.status && cur.as === x.as; return still ? { ...cur, ...named, cat: cur.cat, note: cur.note } : cur; });
      if (still && named.status !== x.status) await applyAnswer(ctx, named, null, 'daily');
    }
    return { converted: waiting.length ? await convertForeign(ctx, waiting) : [], card_bills: bills.length, credit_card: credit.length };
  },
  'GET /api/money-texts': async ctx => {
    const list = (await ctx.fs.get(SMS_KEY)).value || [], want = ctx.q('status') || 'pending';
    const lines = cardLinesAll((await ctx.fs.get('_finance')).value);
    if (want === 'to_tag') return { categories: SPEND_CATS.map(c => c.label),
      money_texts: list.filter(x => needsTag(x, lines)).slice(0, 30).map(x => textView(x, lines)),
      card_lines: lines.filter(x => needsTag(x, lines)).sort((a, b) => a.date < b.date ? 1 : -1).slice(0, 30).map(x => cardLineView(x, lines)) };
    const shown = want === 'all' ? list.slice(0, 40) : list.filter(x => x.status === want);
    return { pending: list.filter(x => x.status === 'pending').length, money_texts: shown.map(x => textView(x, lines)) };
  },
  /* the category of an expense: a bank text counted as one, or a card statement line. ATM cash is split
     instead — tagging it puts all that's left under the one category (as tapping a category does in the app) */
  'POST /api/spending-tag': async ctx => {
    const b = ctx.body;
    let cat; try { cat = readCat(b.category ?? b.cat); } catch (e){ throw new Bad(e.message, 400, { categories: SPEND_CATS.map(c => c.label) }); }
    const texts = (await ctx.fs.get(SMS_KEY)).value || [], lines = cardLinesAll((await ctx.fs.get('_finance')).value);
    const x = pickSpend(texts.filter(spends), lines, b);
    const note = b.note == null ? undefined : String(b.note).trim().slice(0, 60);
    if (x.status && isCash(x)){
      if (!cat) throw new Bad('ATM cash is split, not tagged — to take a part off, use the cash split with "remove".');
      return cashSplit(ctx, x, [{ category: cat, note }], null);
    }
    const set = y => { y = { ...y }; if (cat) y.cat = cat; else delete y.cat; if (note !== undefined){ if (note) y.note = note; else delete y.note; } return y; };
    if (x.status){
      let now; await setText(ctx, x.id, cur => (now = set(cur)));
      return { changed: `${textView(x).what} · ${x.date}: ${cat ? CAT_LABEL[cat] : 'tag taken off'}`, text: textView(now, lines) };
    }
    let now;
    await change(ctx, '_finance', 'spending tag', f => {
      for (const m of Object.values(f || {})) if (m && Array.isArray(m.cardLines)) m.cardLines = m.cardLines.map(l => l.id === x.id ? (now = set(l)) : l);
      if (!now) throw new Bad('That card line was removed in the app a moment ago.', 409);
      return f;
    }, { silent: true });
    return { changed: `card line ${x.place} · ${x.date}: ${cat ? CAT_LABEL[cat] : 'tag taken off'}`, text: cardLineView(now, cardLinesAll((await ctx.fs.get('_finance')).value)) };
  },
  /* ATM cash, split as it gets spent: parts [{amount?, category, note?}] — a part with no amount takes all
     that's left. "remove": a part's number (1 = the first), words of its note/category, or "all". */
  'POST /api/cash-split': async ctx => {
    const b = ctx.body;
    const parts = b.parts != null ? [].concat(b.parts) : (b.category ?? b.cat) != null ? [{ amount: b.amount_spent ?? b.part_amount, category: b.category ?? b.cat, note: b.note }] : [];
    if (!parts.length && b.remove == null) throw new Bad('Say how it was spent — "parts": [{"amount": 1000, "category": "groceries", "note": "vegetables"}] — or what to "remove".');
    let cats; try { cats = parts.map(p => ({ ...p, category: readCat(p.category ?? p.cat) })); } catch (e){ throw new Bad(e.message, 400, { categories: SPEND_CATS.map(c => c.label) }); }
    if (cats.some(p => !p.category)) throw new Bad('Every part needs a category.', 400, { categories: SPEND_CATS.map(c => c.label) });
    const list = ((await ctx.fs.get(SMS_KEY)).value || []).filter(x => isCash(x) && spends(x));
    let x;
    if (b.id || b.match != null || b.amount != null) x = pickText(list, b);
    else {
      // no withdrawal named: the one with cash still to split, if there's only one
      const open = list.filter(y => cashLeft(y) > 0 && b.remove == null || b.remove != null && Array.isArray(y.split) && y.split.length);
      if (open.length !== 1) throw new Bad(open.length ? 'More than one ATM withdrawal has cash to split — which one?' : 'No ATM withdrawal has cash left to split.', open.length ? 409 : 404,
        { options: (open.length ? open : list).slice(0, 8).map(y => ({ id: y.id, text: `${y.date} ${textView(y).what} · ${textView(y).total} (${cashLeft(y)} left)` })) });
      x = open[0];
    }
    return cashSplit(ctx, x, cats, b.remove ?? null);
  },
  /* answer a pending text, or change what a logged one counted as: daily | big | income | none */
  'POST /api/money-text': async ctx => {
    const b = ctx.body, as = String(b.as || '').toLowerCase().trim();
    if (!ANSWERS.includes(as)) throw new Bad(`Say what it was: "as" is one of ${ANSWERS.join(', ')}.`);
    const list = (await ctx.fs.get(SMS_KEY)).value || [];
    const x = pickText(list, b);
    const was = x.status === 'logged' ? x.as : null;
    if (was === as) return { changed: 'nothing — it already counts that way', text: textView(x) };
    let next = { ...x, status: 'logged', as, led: 1 };
    if (x.currency && as !== 'none'){
      // paid in another currency: counting it needs what it cost in LKR
      const lkr = Number(String(b.lkr ?? '').replace(/,/g, ''));
      if (!isFinite(lkr) || lkr <= 0) throw new Bad(`That was ${x.amount} ${x.currency} — say what it cost in LKR: "lkr": 1234.`, 400, { text: textView(x) });
      next = { ...next, amount: Math.round(lkr * 100) / 100, paid: `${x.amount} ${x.currency}` };
      delete next.currency;
    }
    await setText(ctx, x.id, cur => {
      if (cur.status !== x.status || cur.as !== x.as) throw new Bad('That text was answered in the app a moment ago — look again.', 409);
      return next;
    });
    await applyAnswer(ctx, x, was, as, next);
    return { changed: `${textView(x).what}: ${({ none: 'not counted', daily: x.kind === 'reversal' ? 'taken off spending' : 'expense', card: 'credit-card payment', income: 'income' })[as]}`, text: textView(next) };
  },

  /* ---- safety: what changed, and taking it back ---- */
  /* ---- network: people, what they do, contacts and dated conversations (the app's 👥 window) ---- */
  'GET /api/people': async ctx => {
    let list = (await ctx.fs.get('_network')).value || [];
    const q = String(ctx.q('q') || '').toLowerCase().trim(), tag = String(ctx.q('tag') || '').toLowerCase().trim(), kind = String(ctx.q('kind') || '').toLowerCase().trim();
    if (kind) list = list.filter(p => (p.kind || 'friend') === kind);
    if (tag) list = list.filter(p => (p.tags || []).some(t => t.toLowerCase() === tag));
    if (q) list = list.filter(p => words(q).every(w => personText(p).includes(w)));
    return { people: list.map(personBrief).sort((a, b) => a.name.localeCompare(b.name)), tags: tagCounts((await ctx.fs.get('_network')).value || []) };
  },
  'GET /api/person': async ctx => ({ person: personView(pick((await ctx.fs.get('_network')).value || [], ctx.body, personName, 'person')) }),
  'POST /api/person': async ctx => {
    const b = ctx.body, name = clean(b.name);
    if (!name) throw new Bad('A person needs a name.');
    let made;
    await change(ctx, '_network', 'add person', cur => {
      const list = cur || [];
      const same = list.find(p => p.name.toLowerCase() === name.toLowerCase());
      if (same) throw new Bad(`${same.name} is already in the network — change them instead.`, 409, { id: same.id });
      const p = { id: newId(), name, kind: kindOf(b.kind, 'friend'), reach: lines(b.reach), talks: [], added: ctx.today, updated: stamp(ctx) };
      if (clean(b.role)) p.role = clean(b.role);
      if (String(b.about || '').trim()) p.about = String(b.about).trim();
      const tags = tagList(b.tags); if (tags.length) p.tags = tags;
      list.push(p); made = p;
      return list;
    });
    return { person: personView(made) };
  },
  'PATCH /api/person': async ctx => {
    const b = ctx.body; let out;
    await change(ctx, '_network', 'edit person', cur => {
      const list = cur || [], p = pick(list, b, personName, 'person');
      if (b.name != null){ const n = clean(b.name); if (!n) throw new Bad('A name can’t be empty.'); p.name = n; }
      if (b.role != null){ const r = clean(b.role); if (r) p.role = r; else delete p.role; }
      if (b.kind != null) p.kind = kindOf(b.kind);
      let tags = b.tags != null ? tagList(b.tags) : (p.tags || []);
      if (b.add_tags != null) tags = tagList([...tags, ...[].concat(b.add_tags)]);
      if (b.remove_tags != null){ const gone = [].concat(b.remove_tags).map(t => String(t).toLowerCase().trim()); tags = tags.filter(t => !gone.includes(t.toLowerCase())); }
      if (tags.length) p.tags = tags; else delete p.tags;
      if (b.about != null){ const a = String(b.about).trim(); if (a) p.about = a; else delete p.about; }
      if (b.about_append != null && String(b.about_append).trim()) p.about = (p.about ? p.about + '\n' : '') + String(b.about_append).trim();
      if (b.reach != null) p.reach = lines(b.reach);
      if (b.add_reach != null) p.reach = [...(p.reach || []), ...lines(b.add_reach).filter(l => !(p.reach || []).includes(l))];
      p.updated = stamp(ctx); out = personView(p);
      return list;
    });
    return { person: out };
  },
  'POST /api/person/talk': async ctx => {
    const b = ctx.body, text = String(b.text || '').trim();
    if (!text) throw new Bad('Say what you talked about.');
    const date = talkDate(ctx, b.date);
    let out;
    await change(ctx, '_network', 'add conversation', cur => {
      const list = cur || [], p = pick(list, b, personName, 'person');
      (p.talks = p.talks || []).push({ id: newId(), date, text });
      p.updated = stamp(ctx); out = { person: p.name, date, text };
      return list;
    });
    return { added: out };
  },
  'PATCH /api/person/talk': async ctx => {
    const b = ctx.body; let out;
    await change(ctx, '_network', 'edit conversation', cur => {
      const list = cur || [], p = pick(list, b, personName, 'person');
      const t = pick(p.talks || [], (p.talks || []).some(x => x.id === b.talk) ? { id: b.talk } : { match: b.talk }, x => x.date + ' ' + x.text, 'conversation');
      if (b.text != null && String(b.text).trim()) t.text = String(b.text).trim();
      if (b.append != null && String(b.append).trim()) t.text += '\n' + String(b.append).trim();
      if (b.date != null && b.date !== '') t.date = talkDate(ctx, b.date);
      p.updated = stamp(ctx); out = { person: p.name, id: t.id, date: t.date, text: t.text };
      return list;
    });
    return { conversation: out };
  },

  /* ---- German on Duolingo: read the public profile, keep a daily XP snapshot under _duolingo,
     and tick the day's German task (the one with auto:'duolingo') once today's XP goes up.
     Only today is ever ticked — a locked day is never touched. ---- */
  'GET /api/duolingo': async ctx => ({ german: duoView((await ctx.fs.get('_duolingo')).value, ctx.today) }),
  'POST /api/duolingo/sync': async ctx => {
    const user = ctx.config.DUOLINGO_USER;
    if (!user) return { skipped: 'no DUOLINGO_USER in the config' };
    const res = await fetch(`https://www.duolingo.com/2017-06-30/users?username=${encodeURIComponent(user)}`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (kERNAL bridge)', Accept: 'application/json' } });
    const u = res.ok ? ((await res.json().catch(() => ({}))).users || [])[0] : null;
    if (!u || typeof u.totalXp !== 'number') throw new Bad(`Duolingo didn't send the profile for ${user} (${res.status}).`, 502);
    const course = (u.courses || []).find(c => c.learningLanguage === 'de') || {};
    const end = u.streakData && u.streakData.currentStreak && u.streakData.currentStreak.endDate;
    let tick = false, d;
    await change(ctx, '_duolingo', 'duolingo', cur => {
      d = cur || { days: {} }; d.days = d.days || {};
      const prior = Object.keys(d.days).filter(k => k < ctx.today).sort().pop();
      const today = d.days[ctx.today] || {};
      const gained = prior ? Math.max(0, u.totalXp - d.days[prior].xp) : null;    // null: nothing to compare with yet
      const done = gained != null ? gained > 0 : end === ctx.today;
      d.days[ctx.today] = { ...today, xp: u.totalXp, ...(gained != null ? { gained } : {}), done: !!(done || today.done) };
      if (d.days[ctx.today].done && !today.ticked){ d.days[ctx.today].ticked = true; tick = true; }
      for (const k of Object.keys(d.days).sort().slice(0, -120)) delete d.days[k];
      Object.assign(d, { user, streak: u.streak || 0, streak_end: end || null, total_xp: u.totalXp, german_xp: course.xp ?? null });
      // write only when something moved, so the log isn't rewritten every five minutes
      if (cur && JSON.stringify({ ...cur, synced: 0 }) === JSON.stringify({ ...d, synced: 0 })) return cur;
      d.synced = stamp(ctx);
      return d;
    }, { silent: true });
    const task = tasksOf(ctx).find(t => t.auto === 'duolingo' && appliesOn(t, ctx.today));
    if (tick && task) await change(ctx, ctx.today, 'German from Duolingo', cur => {
      const e = Object.assign(blankDay(), cur || {});
      e.checks = { ...(e.checks || {}), [task.id]: true };
      return e;
    }, { silent: true });
    return { german: duoView(d, ctx.today), ticked: !!(tick && task) };
  },

  /* ---- Google Health (Fitbit): health.js ---- */
  'GET /api/google-health': async ctx => ({ health: healthView((await ctx.fs.get(HEALTH_KEY)).value, ctx.today) }),
  'GET /api/google-health/night': async ctx => { const k = parseDate(ctx, ctx.q('date')), [h, raw] = await Promise.all([ctx.fs.get(HEALTH_KEY), ctx.fs.get(RAW_KEY)]); return { night: nightView(h.value, raw.value, k) }; },
  'POST /api/google-health/sync': async ctx => syncHealth(ctx, change, blankDay, stamp),
  'POST /api/google-health/detail': async ctx => { const d = new Date(Date.now() + ctx.offset * 60000); return syncDetail(ctx, change, blankDay, stamp, detailDay(ctx.today, d.getUTCHours() * 60 + d.getUTCMinutes(), (await ctx.fs.get(HEALTH_KEY)).value)); },
  'POST /api/google-health/connect': async ctx => {
    if (!healthReady(ctx.env)) throw new Bad('The bridge has no HEALTH_CLIENT_ID and HEALTH_CLIENT_SECRET set.', 500);
    return { open: await connectLink(ctx.env), how: 'Open this link in a browser, choose the Google account the Google Health app uses, tick every box, then press Connect. It works for one hour.' };
  },

  /* money put into, or taken out of, a savings account with no maturity date (a money market account): its balance
     as grown to that day, plus or minus it, becomes the new balance from that day. A fixed deposit isn't changed here. */
  'POST /api/savings': async ctx => {
    const b = ctx.body, add = b.add == null ? null : Number(b.add), set = b.balance == null ? null : Number(b.balance);
    if ((add === null) === (set === null)) throw new Bad('Give "add" (LKR put in, or a minus for money taken out) or "balance" (what the bank shows now) — one of them.');
    if (add !== null ? !Number.isFinite(add) || !add : !Number.isFinite(set) || set < 0) throw new Bad('That isn\'t an amount.');
    const on = parseDate(ctx, b.date);
    if (on > ctx.today) throw new Bad("That day hasn't happened yet.");
    let out;
    await change(ctx, '_deposits', add !== null ? `savings ${add > 0 ? '+' : '−'}${Math.abs(add)}` : `savings balance ${set}`, cur => {
      const list = Array.isArray(cur) ? cur : [], open = list.filter(x => !x.matures), m = String(b.match ?? '').toLowerCase().trim();
      const hits = open.filter(x => !m || x.bank.toLowerCase().includes(m)), options = open.map(x => ({ bank: x.bank, balance: x.amt, as_of: x.asOf }));
      if (hits.length !== 1) throw new Bad(hits.length ? 'More than one savings account fits — which one? Give "match", words of its name.' : 'No savings account like that (fixed deposits are changed in the app).', hits.length ? 409 : 404, { options });
      const x = hits[0];
      if (x.asOf && on < x.asOf) throw new Bad(`Its balance is already from ${x.asOf}, which is later than that. Use a day from then on, or give the "balance" the bank shows.`);
      const grown = Math.round(savingsOn(x, on) * 100) / 100, amt = Math.round((set !== null ? set : grown + add) * 100) / 100;
      if (amt < 0) throw new Bad(`There is only about ${grown} in it.`);
      out = { bank: x.bank, was: x.amt, was_on: x.asOf || null, interest_since: Math.round((grown - x.amt) * 100) / 100, ...(add !== null ? { [add > 0 ? 'put_in' : 'taken_out']: Math.abs(add) } : {}), balance: amt, on,
              ...(x.rate ? { interest_a_day: Math.round((savingsOn({ ...x, amt, asOf: on }, addDaysKey(on, 1)) - amt) * 100) / 100 } : {}) };
      return list.map(y => y === x ? { ...y, amt, asOf: on } : y);
    });
    return { savings: out };
  },

  'GET /api/log': async ctx => ({ changes: (await ctx.fs.recent(Math.min(Number(ctx.q('limit')) || 10, 30))).map(e => ({ at: e.at, what: e.what, undone: e.undone })) }),
  'POST /api/undo': async ctx => {
    const last = (await ctx.fs.recent(30)).find(e => !e.undone && !/^undo/.test(e.what));
    if (!last) throw new Bad('There is nothing to undo.');
    await change(ctx, last.key, 'undo ' + last.what, cur => {
      if (JSON.stringify(cur ?? null) !== JSON.stringify(last.after)) throw new Bad(`"${last.what}" was changed again in the app since, so I won't undo it — change it back there.`, 409);
      return last.before ?? undefined;
    });
    await ctx.fs.markUndone(last);
    return { undid: last.what, at: last.at };
  },
};

/** A savings account's balance on day `k`: grown at its yearly rate, less tax, since the day of its balance.
    Same as fdNow() in index.html — change both together. */
const savingsOn = (x, k) => x.rate && !x.matures && x.asOf && k > x.asOf
  ? x.amt * (1 + x.rate / 100 * (1 - (x.tax || 0) / 100) * (Date.parse(k) - Date.parse(x.asOf)) / 864e5 / 365) : x.amt;

/* ---- bank texts: helpers ---- */
async function sha(s){ return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function setText(ctx, id, fn){
  await change(ctx, SMS_KEY, 'money text', cur => (cur || []).map(x => {
    if (x.id !== id) return x;
    const y = fn(x); Object.keys(y).forEach(k => y[k] === undefined && delete y[k]); return y;
  }), { silent: true });
}
/* A card payment in another currency counts as daily spending at today's rate — approximate for an
   older one, which is fine. Rates come from open.er-api.com (free, no key; only the currency code is
   sent) and are kept for the day. If none can be had, the text keeps waiting and the cron tries again. */
const rates = {};
async function lkrPer(ctx, cur){
  const k = `${cur}|${ctx.today}`;
  if (rates[k]) return rates[k];
  const res = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(cur)}`);
  const d = await res.json().catch(() => ({}));
  const r = d && d.rates && Number(d.rates.LKR);
  if (!(r > 0)) throw new Error(`no ${cur}→LKR rate`);
  return (rates[k] = r);
}
async function convertForeign(ctx, items){
  const done = [];
  for (const x of items){
    let rate;
    try { rate = await lkrPer(ctx, x.currency); } catch (err){ console.warn('rate', x.currency, err.message); continue; }
    const next = { ...x, status: 'logged', as: 'daily', led: 1, amount: Math.round(x.amount * rate * 100) / 100,
                   paid: `${x.amount} ${x.currency}`, rate: Math.round(rate * 100) / 100 };
    delete next.currency;
    let still = true;
    await setText(ctx, x.id, cur => { still = cur.status === 'pending' && !!cur.currency; return still ? next : cur; });
    if (!still) continue;                                           // answered meanwhile
    await applyAnswer(ctx, x, null, 'daily', next);
    done.push(textView(next));
  }
  return done;
}

/** Take back what `x` counted as before (was), then count it — as it is now, `y` — as `as`. */
async function applyAnswer(ctx, x, was, as, y = x){
  const monthOf = k => k.slice(0, 7);
  for (const step of [...(was ? effects(x, was, -1, monthOf) : []), ...effects(y, as, 1, monthOf)])
    await change(ctx, step.key, step.what, step.fn, { silent: true });
}
/* ---- spending categories: helpers ---- */
const cardLinesAll = f => Object.values(f || {}).flatMap(m => m && Array.isArray(m.cardLines) ? m.cardLines : []);
function cardLineView(x, lines){
  return { id: x.id, date: x.date, what: 'Card statement · ' + x.place, amount: x.amount, ...catView(x, lines) };
}
/** An expense to tag — a bank text counted as one, or a card line — by id, or words / its amount; untagged ones first. */
function pickSpend(texts, lines, by){
  const all = [...texts, ...lines];
  if (by.id){ const x = all.find(i => i.id === by.id); if (x) return x; throw new Bad(`No expense with id ${by.id}.`, 404); }
  const m = String(by.match ?? by.amount ?? '').toLowerCase().trim();
  if (!m) throw new Bad('Say which expense — give "id", or "match" (words from it, or its amount).');
  const n = Number(m.replace(/,/g, '')), day = /^\d{4}-\d{2}-\d{2}$/.test(String(by.date || '')) ? by.date : null;
  const words = x => (x.status ? `${textView(x).what} ${x.text}` : `${x.place} ${x.note || ''}`).toLowerCase();
  const fits = x => (!day || x.date === day) && ((isFinite(n) && n > 0 && (Math.round(Math.abs(x.amount || 0)) === Math.round(n) || Math.round((x.amount || 0) + (x.fee || 0)) === Math.round(n)))
    || words(x).includes(m));
  const hits = all.filter(fits), open = hits.filter(x => needsTag(x, lines));
  const pool = open.length ? open : hits;
  const say = x => ({ id: x.id, text: `${x.date} ${x.status ? textView(x).what : 'Card · ' + x.place} · ${x.status ? textView(x).total : x.amount}` });
  if (pool.length === 1) return pool[0];
  if (!pool.length) throw new Bad(`No expense matches "${m}".`, 404, { options: all.filter(x => needsTag(x, lines)).slice(0, 10).map(say) });
  throw new Bad(`More than one expense matches "${m}" — which one?`, 409, { options: pool.slice(0, 8).map(say) });
}
/** Add parts to an ATM withdrawal's split (or take some off), the same way the app does. */
async function cashSplit(ctx, x, parts, remove){
  let now, added = [], gone = [];
  await setText(ctx, x.id, cur => {
    let y = { ...cur }; added = []; gone = [];
    if (remove != null){
      const sp = Array.isArray(y.split) ? [...y.split] : [];
      const r = String(remove).toLowerCase().trim(), i = Number(r);
      const idx = r === 'all' ? sp.map((_, j) => j) : Number.isInteger(i) && i >= 1 && i <= sp.length ? [i - 1]
        : sp.map((q, j) => `${q.note || ''} ${CAT_LABEL[q.cat] || q.cat}`.toLowerCase().includes(r) ? j : -1).filter(j => j >= 0);
      if (idx.length !== 1 && r !== 'all') throw new Bad(idx.length ? `More than one part matches "${remove}" — give its number.` : `No part matches "${remove}".`, idx.length ? 409 : 404,
        { parts: sp.map((q, j) => `${j + 1}. ${CAT_LABEL[q.cat]}${q.note ? ' · ' + q.note : ''} · ${q.amt}`) });
      gone = idx.map(j => sp[j]);
      y.split = sp.filter((_, j) => !idx.includes(j));
      if (!y.split.length) delete y.split;
    }
    for (const p of parts){
      const amt = p.amount == null || p.amount === '' ? 0 : Number(String(p.amount).replace(/,/g, ''));
      if (!isFinite(amt) || amt < 0) throw new Bad(`"${p.amount}" isn't an amount.`);
      const r = splitAdd(y, amt, p.category, p.note);
      if (!r) throw new Bad(`All of the ${textView(x).total} is split already${added.length ? ' (after the parts before it)' : ''}.`, 409, { text: textView(y) });
      y = r.x; added.push(`${r.amt} ${CAT_LABEL[p.category]}${p.note ? ' (' + String(p.note).slice(0, 40) + ')' : ''}`);
    }
    return (now = y);
  });
  const left = cashLeft(now);
  const did = [...gone.map(q => `took off ${q.amt} ${CAT_LABEL[q.cat]}`), ...added];
  return { changed: `${textView(x).what} · ${x.date}: ${did.join(', ')} — ${left > 0 ? left + ' left to split' : 'all of it split'}${now.fee ? `, the ${now.fee} fee under Other` : ''}`, text: textView(now) };
}

/** A text by id, or by words / its amount — pending ones first; asks back when two fit. */
function pickText(list, by){
  if (by.id){ const x = list.find(i => i.id === by.id); if (x) return x; throw new Bad(`No bank text with id ${by.id}.`, 404); }
  const m = String(by.match ?? by.amount ?? '').toLowerCase().trim();
  if (!m) throw new Bad('Say which bank text — give "id", or "match" (words from it, or its amount).');
  const n = Number(m.replace(/,/g, ''));
  const fits = x => (isFinite(n) && n > 0 && (Math.round(x.amount) === Math.round(n) || Math.round((x.amount || 0) + (x.fee || 0)) === Math.round(n)))
    || `${textView(x).what} ${x.text}`.toLowerCase().includes(m);
  const hits = list.filter(fits), pending = hits.filter(x => x.status === 'pending');
  const pool = pending.length ? pending : hits;
  if (pool.length === 1) return pool[0];
  if (!pool.length) throw new Bad(`No bank text matches "${m}".`, 404, { options: list.filter(x => x.status === 'pending').map(x => ({ id: x.id, text: textView(x).what + ' · ' + textView(x).total })) });
  throw new Bad(`More than one bank text matches "${m}" — which one?`, 409, { options: pool.slice(0, 8).map(x => ({ id: x.id, text: `${x.date} ${textView(x).what} · ${textView(x).total}` })) });
}

/* ---- helpers for the lists ---- */
function noteView(n){ return { id: n.id, text: htmlToText(n.html), color: n.color, updated: n.updated }; }
function deadlineView(ctx, d){
  const days = Math.round((Date.parse(d.due) - Date.parse(ctx.today)) / 864e5);
  return { id: d.id, title: d.title, due: d.due, status: d.status, ...(d.note ? { note: d.note } : {}),
           when: d.status !== 'open' ? d.status : days < 0 ? `${-days} day${days === -1 ? '' : 's'} overdue` : days === 0 ? 'due today' : days === 1 ? 'tomorrow' : `in ${days} days` };
}
/* ---- network helpers (the app's nwTagList and the person form's rules) ---- */
const NW_KINDS = ['friend', 'family', 'work', 'academic', 'other'];
const clean = s => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const kindOf = (k, dflt) => { const v = String(k || '').toLowerCase().trim(); if (NW_KINDS.includes(v)) return v; if (dflt && !v) return dflt;
  throw new Bad(`Kind is one of ${NW_KINDS.join(', ')}.`); };
const tagList = t => (Array.isArray(t) ? t : String(t || '').split(',')).map(clean).filter(Boolean)
  .filter((x, i, a) => a.findIndex(y => y.toLowerCase() === x.toLowerCase()) === i).slice(0, 12);
const lines = r => (Array.isArray(r) ? r : String(r || '').split('\n')).map(l => String(l).trim()).filter(Boolean);
const personName = p => p.name;
/** A conversation already happened: today or before. */
const talkDate = (ctx, s) => { const k = parseDate(ctx, s); if (k > ctx.today) throw new Bad(`${k} hasn't come yet — a conversation is logged once it happened.`); return k; };
const personText = p => [p.name, p.role, p.about, p.kind, ...(p.tags || []), ...(p.reach || []), ...(p.talks || []).map(t => t.text)].join(' ').toLowerCase();
const lastTalk = p => (p.talks || []).reduce((m, t) => t.date > m ? t.date : m, '') || null;
const personBrief = p => ({ id: p.id, name: p.name, role: p.role || null, kind: p.kind || 'friend', tags: p.tags || [], last_talk: lastTalk(p), conversations: (p.talks || []).length });
const personView = p => ({ ...personBrief(p), about: p.about || '', reach: p.reach || [], added: p.added || null,
  talks: [...(p.talks || [])].sort((a, b) => b.date.localeCompare(a.date)).map(t => ({ id: t.id, date: t.date, text: t.text })) });
const tagCounts = list => { const m = {}; for (const p of list) for (const t of p.tags || []) m[t] = (m[t] || 0) + 1; return m; };

/** The Duolingo snapshot as Claude reads it. */
const duoView = (d, today) => !d ? null : ({
  user: d.user, streak: d.streak, practised_today: !!(d.days && d.days[today] && d.days[today].done),
  xp_today: d.days && d.days[today] ? (d.days[today].gained ?? null) : 0, total_xp: d.total_xp, german_course_xp: d.german_xp, synced: d.synced,
  last_14_days: Object.keys(d.days || {}).sort().slice(-14).map(k => ({ date: k, practised: !!d.days[k].done, xp: d.days[k].gained ?? null })),
});

/** One item from a list, by id or by a bit of its text; asks back when it's ambiguous. */
const wishView = (w, i) => ({ number: i + 1, id: w.id, name: w.name, price: w.price || null, link: w.link || null, image: w.img || null });
const wishPrice = v => { const n = Math.round(Number(v)); if (!(n > 0 && n < 1e9)) throw new Bad('price must be an amount in LKR.'); return n; };
const wishPlace = (n, max) => {
  if (n == null) return max - 1;
  if (!Number.isInteger(Number(n)) || Number(n) < 1) throw new Bad('number must be 1 or more.');
  return Math.min(Number(n), max) - 1;
};
/** A full web address, or an error. Only http(s): the app turns it into a link. */
function webAddress(s, what){
  s = clean(s);
  try { const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s); if (/^https?:$/.test(u.protocol) && u.hostname.includes('.') && u.href.length <= 2000) return u.href; } catch {}
  throw new Bad(`The ${what} must be a web address (https://…).`);
}
function pick(list, by, view, what){
  if (by.id){ const x = list.find(i => i.id === by.id); if (x) return x; throw new Bad(`No ${what} with id ${by.id}.`, 404); }
  const m = String(by.match || '').toLowerCase().trim();
  if (!m) throw new Bad(`Say which ${what} — give "id" or "match" (a few words of it).`);
  const text = i => String(typeof view(i) === 'string' ? view(i) : (view(i).title || view(i).text || '')).toLowerCase();
  const hits = list.filter(i => text(i).includes(m));
  const pool = hits.length ? hits : list.filter(i => words(m).every(w => text(i).includes(w)));
  if (pool.length === 1) return pool[0];
  const open = pool.filter(i => !i.status || i.status === 'open');
  if (open.length === 1) return open[0];
  if (!pool.length) throw new Bad(`No ${what} matches "${by.match}".`, 404, { options: list.slice(0, 12).map(i => text(i)) });
  throw new Bad(`More than one ${what} matches "${by.match}" — which one?`, 409, { options: pool.slice(0, 8).map(i => ({ id: i.id, text: text(i) })) });
}
const escHtml = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const textToHtml = t => {
  const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
  const bullets = lines.filter(l => /^[-*•]\s+/.test(l));
  if (lines.length > 1 && bullets.length === lines.length) return '<ul>' + lines.map(l => `<li>${escHtml(l.replace(/^[-*•]\s+/, ''))}</li>`).join('') + '</ul>';
  return lines.map(escHtml).join('<br>');
};
const htmlToText = h => String(h || '').replace(/<li>/gi, '\n• ').replace(/<br\s*\/?>|<\/(p|div)>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\n{2,}/g, '\n').trim();
/** Branches as ["text", {text, children:[…]}, …] or one indented outline string → map nodes. */
function toNodes(items){
  if (typeof items === 'string'){
    const root = { children: [] }, stack = [{ depth: -1, node: root }];
    for (const raw of items.split('\n')){
      if (!raw.trim()) continue;
      const depth = raw.match(/^\s*/)[0].replace(/\t/g, '  ').length;
      const node = { id: newId(), text: raw.trim().replace(/^[-*•]\s*/, '').slice(0, 80), children: [] };
      while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
      stack[stack.length - 1].node.children.push(node); stack.push({ depth, node });
    }
    return root.children;
  }
  return [].concat(items).map(i => typeof i === 'string' ? { id: newId(), text: i.slice(0, 80), children: [] }
    : { id: newId(), text: String(i.text || '').slice(0, 80), children: toNodes(i.children || []) }).filter(n => n.text);
}
function findNode(root, phrase){
  const p = String(phrase).toLowerCase().trim(), all = [];
  (function walk(n){ all.push(n); (n.children || []).forEach(walk); })(root);
  const hit = all.filter(n => n.text.toLowerCase() === p);
  const pool = hit.length ? hit : all.filter(n => n.text.toLowerCase().includes(p));
  if (pool.length === 1) return pool[0];
  if (!pool.length) throw new Bad(`No box called "${phrase}" in this map.`, 404, { boxes: all.map(n => n.text) });
  throw new Bad(`More than one box matches "${phrase}".`, 409, { options: pool.map(n => n.text) });
}
const countBoxes = n => 1 + (n.children || []).reduce((s, c) => s + countBoxes(c), 0);
const outline = (n, depth = 0) => (depth ? '  '.repeat(depth - 1) + '- ' + n.text + (n.done ? ' ✓' : '') + '\n' : '') + (n.children || []).map(c => outline(c, depth + 1)).join('');

const HELP = [
  'GET  /api/summary — today, last-7-day average, open deadlines, counts',
  'GET  /api/day?date=today|yesterday|YYYY-MM-DD — one day in full',
  'GET  /api/days?from=YYYY-MM-DD&to=YYYY-MM-DD — scores day by day (≤ 2 months)',
  'GET  /api/tasks — the task names to use',
  'POST /api/day {date?, done:[…], undone:[…], gym?, water_add_ml?, water_ml?, sleep_hours?, weight_kg?, spent_add?, spent?, big_purchase?:{amount, note}, remove_big_purchase?:{match?, amount?}, journal_append?, journal?}',
  'GET  /api/notes · POST /api/note {text, color?} · PATCH /api/note {id|match, text?|append?, color?} · DELETE /api/note {id|match}',
  'GET  /api/deadlines?status=open|done|cancelled|all · POST /api/deadline {title, due, note?} · PATCH /api/deadline {id|match, status?, title?, due?, note?} · DELETE /api/deadline {id|match}',
  'GET  /api/mindmaps · GET /api/mindmap?match=… · POST /api/mindmap {title, branches, deadline?} · PATCH /api/mindmap {id|match, add?:{under?, items}, tick?, untick?, rename?:{box?, to}, remove?} · DELETE /api/mindmap {id|match}',
  'GET  /api/money-texts?status=pending|logged|skipped|all — bank texts from the phone · POST /api/money-text {id|match, as: daily|income|card|none, lkr? (for a payment in another currency)} — say what one was (daily = an expense, card = a credit-card payment)',
  'GET  /api/money-texts?status=to_tag — expenses with no category yet (bank texts, ATM cash not split, card statement lines) · POST /api/spending-tag {id|match, date?, category, note?} — Food, Transport, Groceries, Bills & reloads, Subscriptions, Shopping, Gifts, Other ("none" takes it off)',
  'POST /api/cash-split {id|match?, parts:[{amount?, category, note?}], remove?: n|words|"all"} — ATM cash as it gets spent; a part with no amount takes all that is left; the ATM fee is Other by itself',
  'GET  /api/people?q=&tag=&kind= · GET /api/person?id|match · POST /api/person {name, role?, kind?, tags?, about?, reach?} · PATCH /api/person {id|match, name?, role?, kind?, tags?|add_tags?|remove_tags?, about?|about_append?, reach?|add_reach?} · POST /api/person/talk {id|match, date?, text} · PATCH /api/person/talk {id|match, talk, text?|append?, date?}',
  'GET  /api/duolingo — German on Duolingo: streak, XP today, the last 14 days (synced every 5 minutes; the German task ticks itself)',
  'GET  /api/google-health — sleep, resting heart rate, HRV, blood oxygen, breathing and steps from Google Health (synced every 5 minutes; sleep fills itself in)',
  'GET  /api/google-health/night?date=… — one night in full: stages, restless moments, heart rate, HRV and oxygen by the clock, with the evening before and your usual',
  'GET  /api/log — recent changes made through here · POST /api/undo — take the last one back (not bank texts: answer those again instead)',
];
