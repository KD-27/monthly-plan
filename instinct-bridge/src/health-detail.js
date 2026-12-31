/* ============================================================
   HEALTH, IN DETAIL — the raw Fitbit data behind the Health page

   health.js brings in the day's plain numbers. This reads the raw streams of one day (heart
   rate all day, steps by the minute, every sleep stage, HRV and oxygen through the night),
   works out what the Fitbit app doesn't show, and keeps two things:

   1. more numbers in _health.days[day], beside health.js's own:
        wakes, waso     awakenings over 5 min, minutes awake in the middle of the night
        rests, rest     short awakenings (Google's "restlessness": moments of stirring laid over the stages, not counted
                        in awake or waso) and how many minutes they add up to
        oob             minutes out of bed during the night, when the band noticed any
        deepat          minutes from falling asleep to the first deep sleep
        nap             minutes asleep outside the night
        naps: [{ from, to, asleep, deep, light, rem, awake, rests, rest }]   each of them (no stages when Google gives none)
        hrs, hrlo, hrloAt   mean heart rate asleep, its lowest 5 minutes, and when (HH:MM)
        hra, hrah       mean heart rate awake, and the hours that rests on
        ox              mean of the night's oxygen samples (used when Google has no daily figure)
        tskin, tsd      skin temperature against Google's 30-day baseline (°C), and its usual spread
        br              breaths a minute in [deep, light, REM]
        azm, act, zt    active zone minutes; active minutes [light, moderate, vigorous]; minutes in heart zones [moderate, vigorous, peak]
        lim             where those zones start, bpm
        sed, still      minutes sitting (Google's), longest unbroken still stretch while awake and worn
        brisk, p30      minutes at 100+ steps, mean of the 30 busiest minutes
        dist, kcal, vo2, vo2est       metres, calories, fitness estimate
        ex: [{ n, type, at, min, hr, kcal, gym }]   workouts; gym: 1 for the kinds done in a gym
        gymauto: 1                    a gym workout ticked that day's "Went to gym" (once: unticking it by hand stays)
   2. _healthraw = { days:{ day:{ hr, st, night, naps } } } — the curves, for the last RAW_DAYS days only:
        hr     heart rate every 5 minutes from midnight (null = not worn)
        st     steps every 15 minutes from midnight
        night  { at: start in minutes from midnight (negative = the evening before), len,
                 stages: "L12D30R8A2…" (minutes), hr, hrv, ox: every 5 minutes from `at`,
                 lead: the first stage starts this many minutes after `at`,
                 short: [[minutes from the first stage, seconds], …] the short awakenings }
        naps   [{ at, len, lead, stages, short, hr }] the same for each nap

   One day per run, in turn, so a run stays small. Nothing here is scored.
   ============================================================ */
import { HEALTH_KEY, healthReady, accessToken, ask, nights, num, shift, ymd, civil, pad } from './health.js';
export const RAW_KEY = '_healthraw';
const RAW_DAYS = 14, STAGE = { AWAKE: 'A', LIGHT: 'L', DEEP: 'D', REM: 'R', ASLEEP: 'L', RESTLESS: 'A' };
/* Google names about 370 kinds. Only ones that all but need a gym tick "Went to gym": a wrong tick changes the
   day's tasks, a missed one costs a tap. A generic "Workout", a walk or a home routine never does. */
const GYM = new Set(('STRENGTH_TRAINING FUNCTIONAL_STRENGTH_TRAINING WEIGHTLIFTING OLYMPIC_WEIGHTLIFTING POWERLIFTING WEIGHTS FREE_WEIGHTS WEIGHT_MACHINES '
  + 'CIRCUIT_TRAINING CROSSFIT CROSS_TRAINING TREADMILL TREADMILL_WALK ELLIPTICAL STAIRCLIMBER STATIONARY_BIKE SPINNING ROWING_MACHINE ASSAULT_BIKE SKI_ERG SLED_PUSH').split(' '));
const GYM_MIN = 15;
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : undefined;
const r1 = v => v === undefined || !isFinite(v) ? undefined : Math.round(v * 10) / 10;
const r0 = v => v === undefined || !isFinite(v) ? undefined : Math.round(v);
const secs = s => num(String(s ?? '').replace(/s$/, ''));
const rfc = t => new Date(t).toISOString().replace('.000', '');

/** Which day a run looks at: today every other time, the three days before it in between (a phone that synced late).
    A kept night still without its restlessness, or a nap without its details (from before they were read), takes the
    2- and 3-days-ago turns first. */
export function detailDay(today, minute, h){
  const back = [0, 1, 0, 2, 0, 3][Math.floor(minute / 5) % 6];
  const old = back > 1 && h && h.days ? Object.keys(h.days).sort().find(k => k > shift(today, -RAW_DAYS) && k < today && ((h.days[k].asleep && h.days[k].rests === undefined) || (h.days[k].nap && !h.days[k].naps)) && k >= shift(h.since || k, -1)) : null;
  return old || shift(today, -back);
}

/** The night's segments as "L12D30…", with short gaps closed, and the wake-ups in the middle of it. */
export function readStages(s, from, to){
  const seg = (s.stages || []).map(x => ({ t: STAGE[x.type], a: Date.parse(x.startTime), b: Date.parse(x.endTime) }))
    .filter(x => x.t && x.b > x.a).sort((p, q) => p.a - q.a);
  if (!seg.length) return {};
  const code = []; let at = from;
  // minutes counted on the clock, so rounding never drifts
  for (const x of seg){ const end = Math.min(x.b, to), n = Math.round((end - from) / 6e4) - Math.round((at - from) / 6e4); if (n > 0) code.push([x.t, n]); at = Math.max(at, end); }
  const joined = code.reduce((o, [t, n]) => { const l = o[o.length - 1]; if (l && l[0] === t) l[1] += n; else o.push([t, n]); return o; }, []);
  const mid = joined.filter(([t], i) => t === 'A' && i > 0 && i < joined.length - 1);
  // when the first sleep came, and the first deep sleep after it
  let on = null, deep = null, m = 0; for (const [t, n] of joined){ if (t !== 'A' && on === null) on = m; if (t === 'D'){ deep = m; break; } m += n; }
  return { stages: joined.map(([t, n]) => t + n).join(''), wakes: mid.filter(([, n]) => n > 5).length, waso: mid.reduce((x, [, n]) => x + n, 0), deepat: deep === null ? undefined : deep - on };
}
/** Segments laid over the night (short awakenings, out of bed) as [[minutes from its start, seconds], …], overlaps joined. */
export function readShort(list, from, to){
  const out = [];
  for (const [a, b] of (list || []).map(x => [Math.max(from, Date.parse(x.startTime)), Math.min(to, Date.parse(x.endTime))]).filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0])){
    const l = out[out.length - 1];
    if (l && a <= l[1]) l[1] = Math.max(l[1], b); else out.push([a, b]);
  }
  return out.map(([a, b]) => [Math.round((a - from) / 6e4), Math.round((b - a) / 1000)]);
}
const minutesOf = short => Math.round(short.reduce((s, [, n]) => s + n, 0) / 60);

/** Everything worked out from one day's raw points. `t0` is local midnight, `end` is now or the next midnight. */
export function digest({ t0, end, night, naps, hr, steps, hrv, ox }){
  const x = {}, raw = {};
  const slots = (from, to) => new Array(Math.max(0, Math.ceil((to - from) / 3e5))).fill(null);
  // heart rate, 5-minute means: t → bpm
  const beat = new Map(); for (const p of hr) if (p.heartRate && num(p.heartRate.beatsPerMinuteAvg)) beat.set(Math.floor(Date.parse(p.startTime) / 3e5) * 3e5, num(p.heartRate.beatsPerMinuteAvg));
  if (beat.size){ raw.hr = slots(t0, end).map((_, i) => r0(beat.get(t0 + i * 3e5)) ?? null); if (!raw.hr.some(v => v !== null)) delete raw.hr; }
  const asleepAt = t => (night && t >= night.a && t < night.b) || naps.some(n => t >= n.a && t < n.b);
  if (night){
    const from = Math.floor(night.a / 3e5) * 3e5, put = (list, get) => {                 // samples → 5-minute means along the night
      const box = slots(from, night.b).map(() => []);
      for (const p of list){ const [t, v] = get(p), i = Math.floor((t - from) / 3e5); if (v !== undefined && box[i]) box[i].push(v); }
      return box.map(b => b.length ? Math.round(mean(b) * 10) / 10 : null);
    };
    const line = slots(from, night.b).map((_, i) => beat.get(from + i * 3e5) ?? null), have = line.filter(v => v !== null);
    const { stages, wakes, waso, deepat } = readStages(night.s, night.a, night.b);
    const short = readShort(night.s.shortAwakenings, night.a, night.b), out = readShort(night.s.outOfBedSegments, night.a, night.b);
    const hv = put(hrv, p => [Date.parse(p.heartRateVariability?.sampleTime?.physicalTime), num(p.heartRateVariability?.rootMeanSquareOfSuccessiveDifferencesMilliseconds)]);
    const o2 = put(ox, p => [Date.parse(p.oxygenSaturation?.sampleTime?.physicalTime), num(p.oxygenSaturation?.percentage)]);
    raw.night = { at: Math.round((from - t0) / 6e4), len: Math.round((night.b - from) / 6e4), ...(stages ? { stages: stages } : {}),
      ...(have.length ? { hr: line.map(v => v === null ? null : Math.round(v)) } : {}), ...(hv.some(v => v !== null) ? { hrv: hv } : {}), ...(o2.some(v => v !== null) ? { ox: o2 } : {}) };
    raw.night.lead = Math.round((night.a - from) / 6e4);                                  // the first stage starts this many minutes after `at`
    raw.night.short = short;
    x.wakes = wakes; x.waso = waso; x.deepat = deepat; x.rests = short.length; x.rest = minutesOf(short); x.oob = out.length ? minutesOf(out) : undefined;
    if (have.length >= 24){                                                               // two hours of heart rate at least
      x.hrs = r1(mean(have)); const lo = Math.min(...have), t = from + line.indexOf(lo) * 3e5 - t0;
      x.hrlo = r0(lo); const m = ((Math.round(t / 6e4) % 1440) + 1440) % 1440; x.hrloAt = `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
    }
    const oxs = o2.filter(v => v !== null); if (oxs.length >= 6) x.ox = r1(mean(oxs));
    const awake = [...beat].filter(([t]) => t >= night.b && t < end && !asleepAt(t)).map(([, v]) => v);
    if (awake.length){ x.hra = r1(mean(awake)); x.hrah = r1(awake.length / 12); }
  }
  if (naps.length){
    x.nap = Math.round(naps.reduce((s, n) => s + n.min, 0));
    const clock = t => { const m = ((Math.round((t - t0) / 6e4) % 1440) + 1440) % 1440; return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; };
    const each = [...naps].sort((p, q) => p.a - q.a).map(n => {
      // a short nap may come without stages, only asleep / restless / awake: its restless parts are the restlessness then
      const staged = (n.s.stages || []).some(s => ['LIGHT', 'DEEP', 'REM'].includes(s.type)), from = Math.floor(n.a / 3e5) * 3e5;
      const short = readShort([...(n.s.shortAwakenings || []), ...(staged ? [] : (n.s.stages || []).filter(s => s.type === 'RESTLESS'))], n.a, n.b), { stages } = staged ? readStages(n.s, n.a, n.b) : {};
      const of = t => staged ? [...stages.matchAll(/([ALDR])(\d+)/g)].reduce((s, m) => s + (m[1] === t ? Number(m[2]) : 0), 0) : undefined;
      const line = slots(from, n.b).map((_, i) => r0(beat.get(from + i * 3e5)) ?? null);
      return { x: { from: clock(n.a), to: clock(n.b), asleep: Math.round(n.min), deep: of('D'), light: of('L'), rem: of('R'), awake: of('A'), rests: short.length, rest: minutesOf(short) },
        raw: { at: Math.round((from - t0) / 6e4), len: Math.round((n.b - from) / 6e4), lead: Math.round((n.a - from) / 6e4), ...(stages ? { stages } : {}), short, ...(line.some(v => v !== null) ? { hr: line } : {}) } };
    });
    x.naps = JSON.parse(JSON.stringify(each.map(e => e.x))); raw.naps = each.map(e => e.raw);
  }
  // steps by the minute
  const per = new Array(Math.max(0, Math.ceil((end - t0) / 6e4))).fill(0); let any = false;
  for (const p of steps){ const i = Math.floor((Date.parse(p.steps?.interval?.startTime) - t0) / 6e4), c = num(p.steps?.count) || 0; if (i >= 0 && i < per.length){ per[i] += c; any = true; } }
  if (any){
    raw.st = new Array(Math.ceil(per.length / 15)).fill(0); per.forEach((c, i) => { raw.st[Math.floor(i / 15)] += c; });
    x.brisk = per.filter(c => c >= 100).length;
    x.p30 = r0(mean([...per].sort((a, b) => b - a).slice(0, 30)));
    let run = 0, best = 0;
    if (beat.size) per.forEach((c, i) => { const t = t0 + i * 6e4; run = c < 10 && beat.has(Math.floor(t / 3e5) * 3e5) && !asleepAt(t) ? run + 1 : 0; if (run > best) best = run; });
    if (best) x.still = best;
  }
  for (const k in x) if (x[k] === undefined) delete x[k];
  return { x, raw };
}

const titled = t => t ? (t[0] + t.slice(1).toLowerCase()).replace(/_/g, ' ') : '';
export async function syncDetail(ctx, change, blankDay, stamp, day){
  if (!healthReady(ctx.env)) return { skipped: 'not set up' };
  const now = (await ctx.fs.get(HEALTH_KEY)).value;
  if (!now || !now.connected) return { skipped: 'not connected' };
  if (day < shift(now.since || day, -1)) return { skipped: 'before the Fitbit' };
  const token = await accessToken(ctx); if (!token) return { skipped: 'no token' };              // health.js marks it disconnected
  const t0 = Date.parse(day + 'T00:00:00Z') - ctx.offset * 6e4, end = Math.min(Date.now(), t0 + 864e5), next = shift(day, 1), back = shift(day, -2);
  const failed = [], got = async (name, p, or = []) => { try { return await p; } catch (e){ failed.push(String(e.message || e)); return or; } };
  const within = (name, a, b) => `${name} >= "${a}" AND ${name} < "${b}"`;

  const sleeps = await got('sleep', ask(token, 'sleep/dataPoints:reconcile', { filter: within('sleep.interval.civil_end_time', day, next) }), null);
  if (!sleeps) return { failed };                                                                  // without it every "awake" number would be wrong
  const span = p => ({ a: Date.parse(p.sleep.interval.startTime), b: Date.parse(p.sleep.interval.endTime), s: p.sleep, min: num((p.sleep.summary || {}).minutesAsleep) || 0 });
  const best = nights(sleeps, ctx.offset)[day], night = best ? span(best.p) : null;
  const naps = sleeps.filter(p => p.sleep && p.sleep.interval && p !== (best && best.p)).map(span).filter(n => n.min > 0 && (!night || n.b <= night.a || n.a >= night.b));
  const from = Math.floor(Math.min(t0, night ? night.a : t0) / 3e5) * 3e5;

  const roll = type => ask(token, `${type}/dataPoints:dailyRollUp`, { body: { range: { start: civil(day), end: civil(next) }, windowSizeDays: 1 } }).then(ps => ps[0] || {});
  const list = (type, a = day, b = next) => ask(token, `${type}/dataPoints`, { filter: within(`${type.replace(/-/g, '_')}.date`, a, b) });
  const asleep = type => night ? ask(token, `${type}/dataPoints`, { filter: within(`${type.replace(/-/g, '_')}.sample_time.physical_time`, rfc(night.a), rfc(night.b + 1000)), size: 1440 }) : [];
  // three lots, one after the other: Google allows an unverified app a few requests a second
  const [hr, steps, hrv, ox, breath] = await Promise.all([
    got('heart', ask(token, 'heart-rate/dataPoints:rollUp', { body: { range: { startTime: rfc(from), endTime: rfc(end) }, windowSize: '300s' } })),
    got('steps', ask(token, 'steps/dataPoints:reconcile', { filter: within('steps.interval.civil_start_time', day, next), size: 1440 })),      // a day of minutes; unasked, Google sends 50 at a time
    got('hrv', asleep('heart-rate-variability')), got('oxygen', asleep('oxygen-saturation')), got('breathing', asleep('respiratory-rate-sleep-summary'))]);
  const [act, azm, sed, zone, dist, kcal] = await Promise.all(['active-minutes', 'active-zone-minutes', 'sedentary-period', 'time-in-heart-rate-zone', 'distance', 'total-calories'].map(t => got(t, roll(t), {})));
  const [temp, vo2, limits, work] = await Promise.all([got('temperature', list('daily-sleep-temperature-derivations')), got('vo2', list('daily-vo2-max', back)), got('zones', list('daily-heart-rate-zones')),
    got('exercise', ask(token, 'exercise/dataPoints:reconcile', { filter: within('exercise.interval.civil_start_time', day, next) }))]);

  const { x, raw } = digest({ t0, end, night, naps, hr, steps, hrv, ox });
  const bs = breath.map(p => p.respiratoryRateSleepSummary).filter(Boolean).pop();
  if (bs){ const b = ['deepSleepStats', 'lightSleepStats', 'remSleepStats'].map(k => r1(num(bs[k] && bs[k].breathsPerMinute)) || null); if (b.some(Boolean)) x.br = b; }
  const byLevel = Object.fromEntries((act.activeMinutes?.activeMinutesRollupByActivityLevel || []).map(a => [a.activityLevel, num(a.activeMinutesSum) || 0]));
  if (act.activeMinutes) x.act = ['LIGHT', 'MODERATE', 'VIGOROUS'].map(k => byLevel[k] || 0);
  if (azm.activeZoneMinutes){ const z = azm.activeZoneMinutes; x.azm = (num(z.sumInFatBurnHeartZone) || 0) + (num(z.sumInCardioHeartZone) || 0) + (num(z.sumInPeakHeartZone) || 0); }
  const zt = Object.fromEntries((zone.timeInHeartRateZone?.timeInHeartRateZones || []).map(z => [z.heartRateZone, Math.round((secs(z.duration) || 0) / 60)]));
  if (zone.timeInHeartRateZone) x.zt = ['MODERATE', 'VIGOROUS', 'PEAK'].map(k => zt[k] || 0);
  x.sed = r0(secs(sed.sedentaryPeriod?.durationSum) / 60); x.dist = r0(num(dist.distance?.millimetersSum) / 1000); x.kcal = r0(num(kcal.totalCalories?.kcalSum));
  const T = temp.map(p => p.dailySleepTemperatureDerivations).filter(Boolean).pop();
  if (T && num(T.nightlyTemperatureCelsius) !== undefined && num(T.baselineTemperatureCelsius) !== undefined){ x.tskin = Math.round((T.nightlyTemperatureCelsius - T.baselineTemperatureCelsius) * 100) / 100; x.tsd = num(T.relativeNightlyStddev30dCelsius); }
  const V = vo2.map(p => p.dailyVo2Max).filter(v => v && ymd(v.date) <= day).sort((a, b) => ymd(a.date) < ymd(b.date) ? -1 : 1).pop();
  if (V && num(V.vo2Max)){ x.vo2 = r1(num(V.vo2Max)); x.vo2l = V.cardioFitnessLevel; x.vo2est = V.estimated ? 1 : undefined; }
  const Z = limits.map(p => p.dailyHeartRateZones).filter(Boolean).pop();
  if (Z){ const l = ['MODERATE', 'VIGOROUS', 'PEAK'].map(k => num(((Z.heartRateZones || []).find(z => z.heartRateZoneType === k) || {}).minBeatsPerMinute) || null); if (l.some(Boolean)) x.lim = l; }
  const ex = work.map(p => p.exercise).filter(e => e && e.interval).map(e => ({ n: String(e.displayName || titled(e.exerciseType) || 'Workout').slice(0, 40), type: e.exerciseType, at: Math.round((Date.parse(e.interval.startTime) - t0) / 6e4),
    min: r0(secs(e.activeDuration) / 60) ?? r0((Date.parse(e.interval.endTime) - Date.parse(e.interval.startTime)) / 6e4), hr: num(e.metricsSummary?.averageHeartRateBeatsPerMinute), kcal: r0(num(e.metricsSummary?.caloriesKcal)), gym: GYM.has(e.exerciseType) ? 1 : undefined })).sort((a, b) => a.at - b.at);
  if (ex.length) x.ex = JSON.parse(JSON.stringify(ex));
  const noWorkouts = !ex.length && !failed.some(f => /exercise/.test(f));      // deleted in Google's app: gone here too
  for (const k in x) if (x[k] === undefined || Number.isNaN(x[k])) delete x[k];

  if (Object.keys(raw).length) await change(ctx, RAW_KEY, 'health curves', cur => {
    const c = cur && cur.days ? cur : { days: {} }; c.days[day] = { ...(c.days[day] || {}), ...raw }; if (!naps.length) delete c.days[day].naps;
    for (const k of Object.keys(c.days).sort().slice(0, -RAW_DAYS)) delete c.days[k];
    return c;
  }, { silent: true });
  let gymDone = true;
  await change(ctx, HEALTH_KEY, 'health', cur => {
    if (!cur) return cur;
    cur.days = cur.days || {}; const was = JSON.stringify(cur.days[day]);
    if (Object.keys(x).length) cur.days[day] = { ...(cur.days[day] || {}), ...x };
    if (noWorkouts && cur.days[day]) delete cur.days[day].ex;
    if (!naps.length && cur.days[day]){ delete cur.days[day].nap; delete cur.days[day].naps; }      // a nap deleted in Google's app: gone here too
    gymDone = !!(cur.days[day] || {}).gymauto;
    if (JSON.stringify(cur.days[day]) !== was) cur.synced = stamp(ctx);
    return cur;
  }, { silent: true });
  // a gym workout ticks today's "Went to gym", once. Only today: a day's score locks at midnight
  let gym = false;
  if (day === ctx.today && !gymDone && ex.some(e => e.gym && e.min >= GYM_MIN)){
    await change(ctx, day, 'gym from Google Health', cur => { const e = Object.assign(blankDay(), cur || {}); gym = !e.gym; if (!gym) return cur; e.gym = true; return e; }, { silent: true });
    await change(ctx, HEALTH_KEY, 'health', cur => { if (cur && cur.days && cur.days[day]) cur.days[day].gymauto = 1; return cur; }, { silent: true });
  }
  return { day, ...(gym ? { gym_ticked: true } : {}), numbers: Object.keys(x), points: { hr: hr.length, steps: steps.length, hrv: hrv.length, ox: ox.length }, ...(failed.length ? { failed } : {}) };
}
