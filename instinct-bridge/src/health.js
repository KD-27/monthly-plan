/* ============================================================
   HEALTH — sleep and daily numbers from a Fitbit, through the Google Health API

   Fitbit → the Google Health app on the phone → Google → this Worker → the log.

   Connecting (once): Claude's connect_health tool hands out a Google consent link that
   carries a signed, one-hour state. Google sends the browser back to /health/callback,
   which only shows a button; the button's POST swaps the code for a refresh token. The
   token is kept encrypted at users/{uid}/meta/health-auth, never in the log itself.

   Syncing (cron, every 5 minutes): _health = { connected, since, synced, error?, days:{
     'YYYY-MM-DD': { asleep, bed, from, to, deep, light, rem, awake   (minutes; from/to HH:MM)
                     rhr, hrv, hrvd, nrem, spo2, breath, steps, auto } } }   (hrvd: HRV in deep sleep; nrem: heart rate outside REM)
   health-detail.js adds the numbers worked out from the raw streams, and the curves in _healthraw.
   A night belongs to the day it ends on. Today's sleep_hours is filled in from it, unless a
   number was typed by hand; `auto` is the number this sync last put there. Only today is
   ever filled — a locked day is never touched. The other numbers are only for looking at.

   Secrets: HEALTH_CLIENT_ID, HEALTH_CLIENT_SECRET (the OAuth client in Google Cloud).
   ============================================================ */
export const HEALTH_KEY = '_health';
const API = 'https://health.googleapis.com/v4/users/me';
const SCOPE = 'https://www.googleapis.com/auth/googlehealth.';
const SCOPES = ['sleep.readonly', 'activity_and_fitness.readonly', 'health_metrics_and_measurements.readonly'].map(s => SCOPE + s);
const KEEP_DAYS = 120, FIRST_LOOK = 14;

export const pad = n => String(n).padStart(2, '0');
export const num = v => (v === null || v === undefined || v === '' || !isFinite(Number(v))) ? undefined : Number(v);
export const shift = (k, n) => new Date(Date.parse(k + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
export const ymd = d => d && d.year ? `${d.year}-${pad(d.month)}-${pad(d.day)}` : null;
export const civil = k => { const [year, month, day] = k.split('-').map(Number); return { date: { year, month, day } }; };
const enc = new TextEncoder();
const b64 = u => btoa(String.fromCharCode(...new Uint8Array(u)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/* ---- the signed state, and the token's encryption: both keyed from the client secret ---- */
const keyBytes = (env, use) => crypto.subtle.digest('SHA-256', enc.encode(`${use}|${env.HEALTH_CLIENT_SECRET}`));
async function sign(env, text){
  const key = await crypto.subtle.importKey('raw', await keyBytes(env, 'health-state'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(await crypto.subtle.sign('HMAC', key, enc.encode(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function stateOk(env, state, sameText){
  const [exp, mac] = String(state || '').split('.');
  return !!(mac && Number(exp) > Date.now() && await sameText(mac, await sign(env, exp)));
}
const aes = async (env, use) => crypto.subtle.importKey('raw', await keyBytes(env, 'health-token'), 'AES-GCM', false, [use]);
async function seal(env, text){
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv: b64(iv), data: b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(env, 'encrypt'), enc.encode(text))) };
}
const unseal = async (env, x) => new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(x.iv) }, await aes(env, 'decrypt'), unb64(x.data)));

/* ---- connecting ---- */
export const healthReady = env => !!(env.HEALTH_CLIENT_ID && env.HEALTH_CLIENT_SECRET);
export async function connectLink(env){
  const exp = String(Date.now() + 3600e3);
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({ client_id: env.HEALTH_CLIENT_ID, redirect_uri: env.HEALTH_REDIRECT, response_type: 'code',
    access_type: 'offline', prompt: 'consent', scope: SCOPES.join(' '), state: `${exp}.${await sign(env, exp)}` });
  return u.href;
}
async function tokenCall(env, params){
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.HEALTH_CLIENT_ID, client_secret: env.HEALTH_CLIENT_SECRET, ...params }) });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (title, text, form = '', status = 200) => new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui;background:#F6F1E8;color:#3A332B;display:grid;place-items:center;min-height:90vh;margin:0;padding:20px}main{max-width:420px}h1{font-size:22px}button{font:600 16px system-ui;padding:11px 20px;border:0;border-radius:12px;background:#3A332B;color:#fff;cursor:pointer}</style>
<main><h1>${esc(title)}</h1><p>${esc(text)}</p>${form}</main></html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });

/** /health/callback — where Google sends the browser back. The GET changes nothing; its button POSTs. */
export async function healthCallback(request, env, url, makeContext, change, sameText, onConnected){
  // the homepage and privacy policy Google asks for on the consent screen
  if (request.method === 'GET' && url.pathname === '/health/about') return page('kERNAL', 'A private daily tracker with one user: its owner. It reads the owner’s own sleep, steps and heart numbers from Google Health and shows them beside the rest of the day.',
    '<p><a href="/health/privacy">Privacy policy</a></p>');
  if (request.method === 'GET' && url.pathname === '/health/privacy') return page('kERNAL privacy policy', 'kERNAL is a personal app used only by its owner. With the owner’s permission it reads sleep, steps, heart rate, blood oxygen and breathing from Google Health. It only reads; it never changes anything there.',
    `<p>The numbers are kept in the owner’s private database (Google Firestore), which only the owner’s account and this service can open. The owner can also read them through an AI assistant (Claude) they connected themselves. They are not sold, used for advertising, or shared with anyone else.</p>
<p>Access can be ended at any time at <a href="https://myaccount.google.com/connections">myaccount.google.com/connections</a>. The stored numbers stay until the owner deletes them.</p>
<p>kERNAL’s use of information received from Google APIs follows the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>`);
  if (url.pathname !== '/health/callback') return null;
  if (!healthReady(env)) return new Response('Not found', { status: 404 });
  const again = 'Ask Claude to connect Google Health again for a new link.';
  if (request.method === 'GET'){
    const q = k => url.searchParams.get(k) || '';
    if (!(await stateOk(env, q('state'), sameText))) return page('This link has expired', again, '', 400);
    if (!q('code')) return page('Not connected', `Google said: ${q('error') || 'no code was sent'}. ${again}`, '', 400);
    return page('Connect Google Health to kERNAL', 'kERNAL will read your sleep, steps and heart numbers. It can’t change anything in Google Health.',
      `<form method="post" action="/health/callback"><input type="hidden" name="code" value="${esc(q('code'))}"><input type="hidden" name="state" value="${esc(q('state'))}"><button>Connect</button></form>`);
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const f = new URLSearchParams(await request.text());
  if (!(await stateOk(env, f.get('state'), sameText))) return page('This link has expired', again, '', 400);
  const t = await tokenCall(env, { grant_type: 'authorization_code', code: f.get('code') || '', redirect_uri: env.HEALTH_REDIRECT });
  if (!t.access_token || !t.refresh_token) return page('Not connected', `Google didn’t accept it (${t.error || t.status}). ${again}`, '', 400);
  if (!String(t.scope || '').split(' ').includes(SCOPES[0])) return page('Sleep wasn’t ticked', `Google’s page has a tick box for sleep data, and it was left off. ${again}`, '', 400);
  const id = await fetch(`${API}/identity`, { headers: { Authorization: `Bearer ${t.access_token}`, Accept: 'application/json' } });
  if (!id.ok){
    const why = await id.text();
    return page('Not connected', /ACCOUNT_NOT_LINKED/.test(why) ? 'This Google account has no Google Health profile. Use the account the Google Health app on your phone is signed in to.' : `Google Health answered ${id.status}. ${again}`, '', 400);
  }
  const ctx = await makeContext(new Request('https://health.internal/'), env, new URL('https://health.internal/'));
  await ctx.fs.setMeta('health-auth', await seal(env, t.refresh_token));
  cached = null;
  await change(ctx, HEALTH_KEY, 'health connected', cur => { const h = { days: {}, ...(cur || {}), connected: true, since: (cur && cur.since) || ctx.today }; delete h.error; return h; }, { silent: true });
  onConnected();
  return page('Connected', 'Google Health is connected. Your sleep shows up in kERNAL within a minute or so. You can close this page.');
}

/* ---- reading Google Health ---- */
let cached = null;
export async function accessToken(ctx){
  if (cached && cached.until > Date.now()) return cached.token;
  const box = await ctx.fs.getMeta('health-auth');
  if (!box) return null;
  const t = await tokenCall(ctx.env, { grant_type: 'refresh_token', refresh_token: await unseal(ctx.env, box) });
  if (t.error === 'invalid_grant'){ await ctx.fs.setMeta('health-auth', null); return null; }     // revoked or expired: needs a new link
  if (!t.access_token) throw new Error(`Google refused the health token (${t.error || t.status}).`);
  cached = { token: t.access_token, until: Date.now() + ((t.expires_in || 3600) - 300) * 1000 };
  return cached.token;
}
export async function ask(token, path, { filter, body, size } = {}){
  const out = []; let pageToken = '';
  for (let i = 0; i < 6; i++){
    const u = new URL(`${API}/dataTypes/${path}`);
    if (filter) u.searchParams.set('filter', filter);
    if (size) u.searchParams.set('pageSize', size);
    if (pageToken && !body) u.searchParams.set('pageToken', pageToken);
    const res = await fetch(u, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify({ ...body, ...(pageToken ? { pageToken } : {}) }) } : {}) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${path}: ${res.status} ${d.error && d.error.message || ''}`.slice(0, 200));
    out.push(...(d.dataPoints || d.rollupDataPoints || []));
    if (!(pageToken = d.nextPageToken)) return out;
  }
  throw new Error(`${path}: more pages than expected, so left out rather than cut short`);
}

/** One sleep session in the clock it was slept in. */
export function readSleep(p, offsetMin){
  const s = p.sleep, i = s && s.interval;
  if (!i || !i.startTime || !i.endTime) return null;
  const at = (t, off) => new Date(Date.parse(t) + (off != null ? parseFloat(off) * 1000 : offsetMin * 60000));
  const a = at(i.startTime, i.startUtcOffset), b = at(i.endTime, i.endUtcOffset);
  const clock = d => `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  const sum = s.summary || {}, stage = {};
  for (const x of sum.stagesSummary || []) stage[String(x.type).toLowerCase()] = num(x.minutes);
  const bed = Math.round((Date.parse(i.endTime) - Date.parse(i.startTime)) / 60000);
  const asleep = num(sum.minutesAsleep) ?? (num(sum.minutesAwake) !== undefined ? bed - num(sum.minutesAwake) : undefined);
  if (!(asleep > 0)) return null;
  const m = s.metadata || {};
  return { p, day: b.toISOString().slice(0, 10), utcDay: new Date(i.endTime).toISOString().slice(0, 10), main: !!(m.mainSleep || m.main), startHour: a.getUTCHours(),
    v: { asleep, bed, from: clock(a), to: clock(b), deep: stage.deep, light: stage.light, rem: stage.rem, awake: stage.awake ?? num(sum.minutesAwake) } };
}
/** The night that ended on each day: Google's main sleep, or the longest one. A short daytime nap is not a night. */
export function nights(points, offsetMin){
  const best = {};
  for (const p of points){
    const x = readSleep(p, offsetMin);
    if (!x || (x.v.asleep < 180 && (!x.main || (x.startHour >= 10 && x.startHour < 20)))) continue;
    const y = best[x.day];
    if (!y || (x.main && !y.main) || (x.main === y.main && x.v.asleep > y.v.asleep)) best[x.day] = x;
  }
  return best;
}
const hoursOf = min => Math.round(min / 6) / 10;                          // 407 min → 6.8 h

export async function syncHealth(ctx, change, blankDay, stamp){
  if (!healthReady(ctx.env)) return { skipped: 'no HEALTH_CLIENT_ID / HEALTH_CLIENT_SECRET set' };
  const now = (await ctx.fs.get(HEALTH_KEY)).value;
  if (!now || !now.connected) return { skipped: 'Google Health is not connected yet' };
  const token = await accessToken(ctx);
  if (!token){
    await change(ctx, HEALTH_KEY, 'health', cur => ({ ...cur, connected: false, error: 'Google Health was disconnected. Ask Claude to connect it again.' }), { silent: true });
    return { error: 'disconnected' };
  }
  // the last two days, or further back when the phone hadn't synced for a while
  const oldest = shift(ctx.today, -(FIRST_LOOK - 1)), since = now.synced ? shift(now.synced.slice(0, 10), -2) : oldest;
  const today = ctx.today, from = since > oldest ? since : oldest, to = shift(today, 1);
  const range = (name, a = from, b = to) => `${name} >= "${a}" AND ${name} < "${b}"`;
  const daily = (type, field) => ask(token, `${type}/dataPoints`, { filter: range(`${type.replace(/-/g, '_')}.date`, shift(from, -1), to) })
    .then(ps => Object.fromEntries(ps.map(p => p[field]).filter(x => x && ymd(x.date)).map(x => [ymd(x.date), x])));
  const jobs = {
    sleep: ask(token, 'sleep/dataPoints:reconcile', { filter: range('sleep.interval.civil_end_time') }).then(ps => nights(ps, ctx.offset)),
    steps: ask(token, 'steps/dataPoints:dailyRollUp', { body: { range: { start: civil(from), end: civil(to) }, windowSizeDays: 1 } })
      .then(ps => Object.fromEntries(ps.filter(p => p.steps && p.civilStartTime).map(p => [ymd(p.civilStartTime.date), num(p.steps.countSum)]))),
    rhr: daily('daily-resting-heart-rate', 'dailyRestingHeartRate'), hrv: daily('daily-heart-rate-variability', 'dailyHeartRateVariability'),
    spo2: daily('daily-oxygen-saturation', 'dailyOxygenSaturation'), breath: daily('daily-respiratory-rate', 'dailyRespiratoryRate'),
  };
  // one number failing (a tick box left off, a hiccup) doesn't lose the others
  const names = Object.keys(jobs), got = {}, failed = [];
  (await Promise.allSettled(Object.values(jobs))).forEach((r, i) => { if (r.status === 'fulfilled') got[names[i]] = r.value; else { got[names[i]] = {}; failed.push(String(r.reason && r.reason.message || r.reason)); } });
  if (failed.length === names.length) throw new Error('Google Health: ' + failed[0]);

  const round1 = v => v === undefined ? undefined : Math.round(v * 10) / 10;
  let h, fill = null, was;
  await change(ctx, HEALTH_KEY, 'health', cur => {
    if (!cur) return cur;
    h = cur; h.days = h.days || {}; const before = JSON.stringify(cur);
    for (let k = from; k <= today; k = shift(k, 1)){
      const s = got.sleep[k], pick = (o, f) => num(o && o[f]);
      const found = { ...(s ? s.v : {}), steps: num(got.steps[k]), rhr: pick(got.rhr[k], 'beatsPerMinute'),
        hrv: round1(pick(got.hrv[k], 'averageHeartRateVariabilityMilliseconds')), hrvd: round1(pick(got.hrv[k], 'deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds')),
        nrem: pick(got.hrv[k], 'nonRemHeartRateBeatsPerMinute'), breath: round1(pick(got.breath[k], 'breathsPerMinute')),
        spo2: round1(pick(s && got.spo2[s.utcDay], 'averagePercentage')) };              // blood oxygen is dated by the UTC day the sleep ended
      for (const f in found) if (found[f] === undefined) delete found[f];
      if (Object.keys(found).length) h.days[k] = { ...(h.days[k] || {}), ...found };
    }
    const d = h.days[today]; fill = null;
    if (d && d.asleep){ was = d.auto; fill = hoursOf(d.asleep); }
    for (const k of Object.keys(h.days).sort().slice(0, -KEEP_DAYS)) delete h.days[k];
    // write only when something moved, so the log isn't rewritten every five minutes
    if (h.synced && JSON.stringify(h) === before) return cur;
    h.synced = stamp(ctx);
    return h;
  }, { silent: true });

  let filled = false, mine = false;
  if (fill != null) await change(ctx, today, 'sleep from Google Health', cur => {
    const e = Object.assign(blankDay(), cur || {});
    // empty and never filled, or still the number we put there: ours to set. Anything else was typed by hand (or cleared) — it stays.
    mine = was === undefined ? (e.sleep == null || e.sleep === fill) : e.sleep === was;
    filled = mine && e.sleep !== fill;
    if (!filled) return cur;
    e.sleep = fill;
    return e;
  }, { silent: true });
  // noted only once the day is saved, so a failed save is tried again rather than taken for a cleared one
  if (mine && was !== fill) await change(ctx, HEALTH_KEY, 'health', cur => { if (cur && cur.days && cur.days[today]) cur.days[today].auto = fill; return cur; }, { silent: true });
  return { synced: h && h.synced, sleep_filled: filled, ...(failed.length ? { failed } : {}) };
}

/** The numbers as Claude reads them. */
export const healthView = (h, today) => !h ? null : ({
  connected: !!h.connected, ...(h.error ? { error: h.error } : {}), synced: h.synced || null,
  today: (h.days || {})[today] || null,
  last_14_days: Object.keys(h.days || {}).sort().slice(-14).map(k => {
    const d = h.days[k];
    return { date: k, sleep_hours: d.asleep ? hoursOf(d.asleep) : null, asleep_min: d.asleep ?? null, from: d.from ?? null, to: d.to ?? null, deep_min: d.deep ?? null, light_min: d.light ?? null, rem_min: d.rem ?? null,
      awake_min: d.awake ?? null, resting_hr: d.rhr ?? null, hrv_ms: d.hrv ?? null, blood_oxygen: d.spo2 ?? d.ox ?? null, breaths_per_min: d.breath ?? null, steps: d.steps ?? null,
      restless_moments: d.rests ?? null, restless_min: d.rest ?? null, awakenings_over_5_min: d.wakes ?? null, min_to_first_deep: d.deepat ?? null, nap_min: d.nap ?? null, ...(d.naps ? { naps: d.naps } : {}), hr_asleep: d.hrs ?? null, hr_asleep_lowest: d.hrlo ?? null, hr_awake: d.hra ?? null, skin_temp_vs_baseline_c: d.tskin ?? null,
      active_zone_min: d.azm ?? null, brisk_min: d.brisk ?? null, sitting_min: d.sed ?? null, longest_still_min: d.still ?? null, vo2_max_estimate: d.vo2 ?? null,
      workouts: (d.ex || []).map(e => `${e.n}, ${e.min} min`) };
  }),
});

/** One night in full, with the evening before it and the day after: no break at midnight. Times are clock times. */
export function nightView(h, raw, day){
  const d = ((h || {}).days || {})[day], days = (raw || {}).days || {}, back = shift(day, -1), n = (days[day] || {}).night;
  const clock = m => { const t = ((Math.round(m) % 1440) + 1440) % 1440; return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`; };
  const mean = a => { const v = a.filter(x => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
  if (!d && !days[day]) return { date: day, note: 'Nothing from the Fitbit for this day.' };
  // your own normal: the nights before this one, 28 at most
  const past = Object.keys(h.days).sort().filter(k => k < day && k >= shift(day, -28)).map(k => h.days[k]).filter(x => x.asleep), usual = {};
  const NAMES = { asleep_min: 'asleep', hr_asleep: 'hrs', hr_asleep_lowest: 'hrlo', hrv_ms: 'hrv', breaths_per_min: 'breath', awake_min: 'awake', restless_moments: 'rests', restless_min: 'rest', min_to_first_deep: 'deepat', skin_temp_vs_baseline_c: 'tskin' };
  const night = {}; for (const [name, f] of Object.entries(NAMES)){
    if (d && d[f] !== undefined) night[name] = d[f];
    const v = past.map(x => x[f]).filter(x => x !== undefined);
    if (v.length) usual[name] = { average: Math.round(mean(v) * 100) / 100, lowest: Math.min(...v), highest: Math.max(...v), nights: v.length };
  }
  const out = { date: day, about: `The night that ended on ${day}.`, ...(d && d.asleep ? { from: d.from, to: d.to, deep_min: d.deep, light_min: d.light, rem_min: d.rem, nap_min: d.nap, out_of_bed_min: d.oob, lowest_hr_at: d.hrloAt, ...night } : { note: 'No sleep recorded for this night yet.' }), usual_before_this_night: usual };
  const first = n => n.at + (n.lead || 0);
  const stagesOf = n => { let at = first(n); return [...String(n.stages || '').matchAll(/([ALDR])(\d+)/g)].map(m => { const s = `${clock(at)} ${{ A: 'awake', L: 'light', D: 'deep', R: 'REM' }[m[1]]} ${m[2]} min`; at += Number(m[2]); return s; }); };
  const restlessOf = n => (n.short || []).map(([m, s]) => `${clock(first(n) + m)} ${s < 90 ? `${s} s` : `${Math.round(s / 60)} min`}`);
  if (n){
    const every = (list, step) => list ? Array.from({ length: Math.ceil(list.length / step) }, (_, i) => { const v = mean(list.slice(i * step, i * step + step)); return v === null ? null : `${clock(n.at + i * step * 5)} ${Math.round(v)}`; }).filter(Boolean) : undefined;
    out.stages = stagesOf(n); if (n.short) out.restless_at = restlessOf(n);
    out.heart_asleep = every(n.hr, 3); out.hrv_asleep = every(n.hrv, 3); out.oxygen_asleep = every(n.ox, 6);
  } else if (d && d.asleep) out.curves = 'The minute-by-minute curves are kept for 14 days, and come in a few minutes after the sleep.';
  // naps of this day, each with its own stages and restless moments
  const rawNaps = (days[day] || {}).naps || [];
  if (d && d.naps) out.naps_this_day = d.naps.map((p, i) => { const { asleep, deep, light, rem, awake, rests, rest, from, to } = p, r = rawNaps[i];
    return { from, to, asleep_min: asleep, deep_min: deep, light_min: light, rem_min: rem, awake_min: awake, restless_moments: rests, restless_min: rest, ...(r ? { stages: stagesOf(r), restless_at: restlessOf(r) } : {}) }; });
  // awake, in half hours: from 17:00 the evening before until this day's end, leaving out the night itself
  const line = (k, fromMin) => { const r = days[k] || {}, o = []; const shiftBy = k === day ? 0 : -1440;
    for (let m = fromMin; m < 1440; m += 30){
      const t = m + shiftBy; if (n && t + 30 > n.at && t < n.at + n.len) continue;
      const bpm = mean((r.hr || []).slice(m / 5, m / 5 + 6)), st = (r.st || []).slice(m / 15, m / 15 + 2).reduce((s, x) => s + x, 0);
      if (bpm !== null) o.push(`${clock(m)} ${Math.round(bpm)}${st ? ` · ${st} steps` : ''}`);
    }
    return o; };
  out.heart_evening_before = line(back, 1020); out.heart_this_day = line(day, 0);
  out.units = 'heart: beats a minute, averages from each time shown; HRV: ms; oxygen: %. Restless moments are Google\'s short awakenings: stirring that is not counted as awake.';
  return JSON.parse(JSON.stringify(out));
}
