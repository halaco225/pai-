// Labor planner API. The user is always req.session.user and every store is
// scope-checked through frs-access before anything about it is read or written.
// Nothing here reads, stores or returns RGM pay: it cancels out of the target.
const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const db = require('../services/labor-db');
const frsDb = require('../services/frs-db');
const access = require('../services/frs-access');
const { normStoreId, weekFromDate } = require('../services/frs-week');
const { easternDay } = require('../services/frs-pull');
const math = require('../services/labor-math');
const sender = require('../services/labor-send');
const fourth = require('../services/labor-fourth');

const DAY = 86400000;
const shift = (ymd, days) => new Date(Date.parse(ymd) + days * DAY).toISOString().slice(0, 10);
const fail = (res, code, error) => res.status(code).json({ error });
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  console.error('[LABOR]', err);
  if (!res.headersSent) fail(res, 500, 'Something went wrong');
});
const weekOf = s => {
  const w = typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) ? weekFromDate(s) : null;
  return w && w.weekStart === s ? w : null;
};
const today = () => easternDay(new Date(Date.now()));
// A week can be planned until the day it starts.
const editable = week => today() < week.weekStart;

// Labor is being tried in one region first. LABOR_REGIONS (comma-separated region
// coach names) overrides the list; set it to an empty string to open it to everyone.
const pilotRegions = () => (process.env.LABOR_REGIONS ?? 'Harold Lacoste').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
function inPilot(store) {
  const regions = pilotRegions();
  return !regions.length || regions.includes(String((store && store.region_coach) || '').trim().toLowerCase());
}

// ── HotSchedules. A pull takes a while, so one runs at a time per week, and the
// page is never kept waiting for one it did not ask for.
const pulling = new Map(), attempts = new Map();
const STALE_MS = 3 * 60 * 60 * 1000, RETRY_MS = 30 * 60 * 1000;
function hsState(week, hs) {
  const at = Object.entries(hs).filter(([k]) => k.endsWith('|' + week.weekStart)).map(([, v]) => +new Date(v.pulledAt));
  const pulledAt = at.length ? new Date(Math.max(...at)).toISOString() : null;
  // Worth asking about from a week ahead until two weeks after it ends.
  const inWindow = today() >= shift(week.weekStart, -14) && today() <= shift(week.weekEnd, 14);
  const afterEnd = pulledAt && easternDay(new Date(pulledAt)) > week.weekEnd;
  // While the week runs, the running total should reach yesterday; a read from before that is stale.
  const running = today() > week.weekStart && today() <= week.weekEnd;
  const behind = running && pulledAt && Date.now() - Date.parse(pulledAt) > RETRY_MS
    && !Object.entries(hs).some(([k, v]) => k.endsWith('|' + week.weekStart) && v.wtdThrough === shift(today(), -1) && v.wtdSched != null);
  const stale = !pulledAt || behind || (today() > week.weekEnd ? !afterEnd : Date.now() - Date.parse(pulledAt) > STALE_MS);
  // A pull that just failed is not tried again behind the page for a while: it is the
  // same login the morning brief uses, and a tab left open would hammer it.
  const last = attempts.get(week.weekStart);
  const resting = !!last && Date.now() - last.at < RETRY_MS;
  return {
    configured: fourth.configured(), canPull: fourth.configured() && inWindow, pulledAt, stale,
    pulling: pulling.has(week.weekStart), error: (last && last.error) || null, auto: stale && !resting,
  };
}
function pullHs(week) {
  if (!pulling.has(week.weekStart)) {
    pulling.set(week.weekStart, fourth.pullWeek(week, today())
      .then(async r => { await db.saveHs(week.weekStart, r.stores); attempts.delete(week.weekStart); return r; },
        e => { attempts.set(week.weekStart, { at: Date.now(), error: e.message }); throw e; })
      .finally(() => pulling.delete(week.weekStart)));
  }
  return pulling.get(week.weekStart);
}

// FRS Review can carry a "Labor Checker" column for a period, which coaches used
// to fill in by hand. Where it exists, the post result fills it: Yes/No, dollars
// under (minus is over), or words, by the column's type. A typed cell is left alone.
async function fillChecker(week, stores) {
  const col = (await frsDb.getMetrics(week.year, week.period)).find(m => m.inputType && /labor\s*check/i.test(m.label));
  const done = stores.filter(s => s.post && s.post.hit != null);
  if (!col || !done.length) return;
  const values = await frsDb.getValues(week.weekStart), out = [];
  for (const s of done) {
    const row = values.find(v => v.rowType === 'store' && v.storeId === s.storeId);
    const cell = values.find(v => v.storeId === s.storeId && v.metricKey === col.metricKey);
    if (!row || (cell && cell.source === 'manual' && (cell.num != null || cell.text))) continue;
    const d = Math.round(s.post.diff), words = `$${Math.abs(d).toLocaleString('en-US')} ${d >= 0 ? 'under' : 'over'}`;
    const v = col.inputType === 'yesno' ? { num: null, text: s.post.hit ? 'Yes' : 'No' } : col.inputType === 'number' ? { num: d, text: null } : { num: null, text: words };
    if (cell && cell.num === v.num && (cell.text || null) === v.text) continue;
    out.push({ rowType: 'store', rowKey: row.rowKey, storeId: s.storeId, rowOrder: row.rowOrder, metricKey: col.metricKey, ...v, source: 'labor' });
  }
  if (out.length) await frsDb.upsertValues(week.weekStart, out);
}

// FRS percents arrive as 22.5 or 0.225 depending on the export; crew % at or below 1 means shares.
function roleOf(r) {
  if (!r) return null;
  const frac = r.crewPct != null ? r.crewPct <= 1 : (r.totalLaborPct != null && r.totalLaborPct <= 1);
  const pc = v => (v == null ? null : frac ? v * 100 : v);
  return {
    weekStart: r.weekStart, label: (weekFromDate(r.weekStart) || {}).label || r.weekStart,
    crewPct: pc(r.crewPct), daasPct: pc(r.daasPct), totalCrewPct: pc(r.totalCrewPct), planCrewPct: pc(r.planCrewPct),
    totalLaborPct: pc(r.totalLaborPct), totalLaborPlanPct: pc(r.totalLaborPlanPct),
    shiftAmHours: r.shiftAmHours ?? null, rgmHours: r.rgmHours ?? null, mgmtHours: r.mgmtHours ?? null, mgmtHoursPlan: r.mgmtHoursPlan ?? null,
  };
}

// Everything the page shows for one week, for the stores this user may see.
async function build(user, week) {
  const a = await frsDb.getAssignments();
  const ids = [...access.storesFor(user, a)].filter(id => inPilot(a[id])).sort();
  const started0 = !editable(week);
  const [plan, settings, saved, contacts, sends, recent] = await Promise.all([
    db.getPlan(week.year, week.period),
    db.getSettings(week.year, week.period),
    db.getWeekRows(week.weekStart),
    db.getContacts(ids),
    db.getLastSends(week.weekStart),
    // Four weeks ending two back: the week before this one is still running while
    // coaches plan, so using it would move the suggestion after targets go out.
    // DaaS % is taken from the newest FRS week there is, so this reaches further back and up to last week.
    db.getSalesHistory(ids, shift(week.weekStart, -91), shift(week.weekStart, -7)),
  ]);
  // A week that has started shows its own FRS week once that loads; until then, the newest one before it.
  const roleBy = (await db.getRoleActuals(ids, shift(week.weekStart, -91), started0 ? week.weekStart : shift(week.weekStart, -7))) || {};
  const hist = recent.filter(h => h.weekStart >= shift(week.weekStart, -35) && h.weekStart <= shift(week.weekStart, -14));

  // History in another period is scaled by plan weekly sales, new over old.
  const newest = hist.length ? weekFromDate(hist[hist.length - 1].weekStart) : null;
  const crosses = newest && (newest.year !== week.year || newest.period !== week.period);
  const oldPlan = crosses ? await db.getPlan(newest.year, newest.period) : null;

  // Once the week has started: what actually happened, for every week of the period so far.
  const started = !editable(week);
  const periodWeeks = [];
  for (let w = week; started && w && w.year === week.year && w.period === week.period; w = weekFromDate(shift(w.weekStart, -7))) periodWeeks.unshift(w);
  const first = started ? periodWeeks[0].weekStart : null;
  const hs = await db.getHs(first || week.weekStart, week.weekStart);
  const hsNow = hsState(week, hs);
  const [actuals, daily, typed] = started ? await Promise.all([
    db.getSalesHistory(ids, first, week.weekStart), db.getDailyLabor(first, week.weekEnd), db.getPeriodRows(first, week.weekStart),
  ]) : [[], [], {}];
  const dailyBy = new Map();
  for (const d of daily) {
    const w = weekFromDate(d.day), k = w && `${normStoreId(d.storeId)}|${w.weekStart}`;
    if (k) dailyBy.set(k, [...(dailyBy.get(k) || []), d]);
  }
  const toFreeze = [];
  // Still running: pace it. Weeks left in the period: what it takes to finish on target.
  const running = started && today() <= week.weekEnd;
  let weeksLeft = 0;
  for (let w = weekFromDate(shift(week.weekStart, 7)); w && w.year === week.year && w.period === week.period; w = weekFromDate(shift(w.weekStart, 7))) weeksLeft++;

  // DaaS % per store: its newest FRS week that has one. A store with none takes the
  // average of the others, and with nothing at all 0%, flagged, so every store gets a target.
  const pctOf = h => math.suggest([{ ...h, netSales: h.netSales > 0 ? h.netSales : 1 }]).daasPct;
  const lastDaasBy = new Map();
  for (const h of recent) if (h.of1Pct != null) lastDaasBy.set(h.storeId, h);
  const known = [...lastDaasBy.values()].map(pctOf).filter(v => v != null);
  const avgDaas = known.length ? known.reduce((n, v) => n + v, 0) / known.length : null;

  const stores = ids.map(id => {
    const p = plan[id] || null, row = saved[id] || {}, fz = row.frozen || null;
    const weeks = hist.filter(h => h.storeId === id);
    const from = oldPlan && oldPlan[id];
    const ratio = p && from && p.planWpra > 0 && from.planWpra > 0 ? p.planWpra / from.planWpra : 1;
    const s = math.suggest(weeks, ratio);
    // DaaS %: the newest FRS week that has one, not an average. Last week's is the best guide to this week's.
    const lastDaas = lastDaasBy.get(id) || null;
    s.daasPct = lastDaas ? pctOf(lastDaas) : avgDaas ?? 0;
    const daasFrom = lastDaas ? (weekFromDate(lastDaas.weekStart) || {}).label || lastDaas.weekStart : avgDaas != null ? 'average' : 'assumed';
    // No history at all: the plan's own weekly sales is the best guess. DaaS has
    // no such fallback, and a target worked out at 0% would be wrong, so it waits.
    // What the store itself forecast and scheduled in HotSchedules comes first; the
    // FRS average is the fallback, and the plan's weekly sales the last resort.
    const h = hs[`${id}|${week.weekStart}`] || null;
    const hsForecast = h && h.sales > 0 ? h.sales : null, hsSched = h && h.sched > 0 ? h.sched : null;
    const forecastSuggested = hsForecast ?? (s.weeksUsed ? s.forecast : (p ? p.planWpra : null));
    // A frozen plan is shown as it went out, whatever the plan or the history say now.
    const forecast = (fz ? fz.forecast : row.forecast) ?? forecastSuggested;
    const daasPct = (fz ? fz.daasPct : row.daasPct) ?? s.daasPct;
    // A plan frozen before HotSchedules was read can still gain its schedule from there.
    const scheduled = fz ? fz.scheduled ?? hsSched : row.schedDollars ?? hsSched;
    const t = math.target(p, settings, forecast, daasPct);
    if (t && fz && fz.target != null) t.total = fz.target;
    // Freezing on a first look waits for HotSchedules, so the snapshot has the schedule in it.
    if (started && !fz && !(hsNow.canPull && hsNow.auto)) toFreeze.push({ storeId: id, forecast, daasPct, scheduled, target: t ? t.total : null });
    const soFar = running && h && h.wtdSales > 0 && h.wtdActual > 0
      ? { sales: h.wtdSales, labor: h.wtdActual, through: h.wtdThrough, days: Math.round((Date.parse(h.wtdThrough) - Date.parse(week.weekStart)) / DAY) + 1 } : null;
    const tally = periodWeeks.map(w => {
      const k = `${id}|${w.weekStart}`, typedV = (typed[k] || {}).actualLabor ?? null;
      // Actual labor dollars from the week's own HotSchedules pull, once it was pulled
      // after the week ended; before that, the daily summary's seven days.
      const hw = hs[k], whole = hw && hw.actual > 0 && easternDay(new Date(hw.pulledAt)) > w.weekEnd ? hw.actual : null;
      const hs7 = math.actualLabor(dailyBy.get(k)), hsx = { days: whole != null ? 7 : hs7.days, dollars: whole ?? hs7.dollars };
      const planned = w.weekStart === week.weekStart ? forecast : (typed[k] || {}).forecast ?? null;
      const labor = typedV ?? hsx.dollars;
      // FRS lands the Tuesday after. Until then a HotSchedules read taken after the week
      // ended has the week's real sales; DaaS is not in it, so the planned % stands in.
      const frs = actuals.find(x => x.storeId === id && x.weekStart === w.weekStart);
      const early = !frs && hw && hw.sales > 0 && easternDay(new Date(hw.pulledAt)) > w.weekEnd && w.weekStart === week.weekStart
        ? { netSales: hw.sales, of1Pct: daasPct, crewPct: 100 } : null;
      const r = math.post(p, settings, frs || early, labor)
        || { sales: null, daasPct: null, target: null, labor, diff: null, hit: null };
      return { weekStart: w.weekStart, label: `W${w.week}`, ...r, salesSource: r.sales == null ? null : frs ? 'frs' : 'hotschedules', forecast: planned, laborSource: typedV != null ? 'typed' : hsx.dollars != null ? 'hotschedules' : null, hsLabor: hsx.dollars, daysLoaded: hsx.days };
    });
    const done = tally.filter(w => w.diff != null);
    const sum = k => done.reduce((n, w) => n + w[k], 0);
    // Forecast against what sales really were, over every week that has both.
    const both = tally.filter(w => w.sales != null && w.forecast != null);
    const fc = both.reduce((n, w) => n + w.forecast, 0), sold = both.reduce((n, w) => n + w.sales, 0);
    const sent = sends[id] || null;
    let status = math.status({ target: t && t.total, scheduled, approvedAt: row.approvedAt });
    // Sent only counts while what was sent is still what is approved.
    if (status === 'approved' && sent && new Date(sent.at) >= new Date(row.approvedAt)) status = 'sent';
    const why = t ? null : !p ? 'no_plan' : !settings ? 'no_settings' : !(forecast >= 1) ? 'needs_forecast' : 'needs_daas';
    return {
      storeId: id, storeName: a[id].store_name || null, areaCoach: a[id].area_coach || null,
      forecast, forecastSuggested, forecastEdited: row.forecast != null,
      forecastFrom: hsForecast != null ? 'hotschedules' : s.weeksUsed ? 'history' : 'plan', historyForecast: s.weeksUsed ? s.forecast : null,
      // Why a schedule is missing: HotSchedules has the store with nothing scheduled, or does not list it at all.
      // While the week runs: sales and labor through yesterday, a true running total.
      soFar,
      hsSeen: !!h, hsForecast, hsScheduled: hsSched, scheduledFrom: scheduled == null ? null : (fz || row.schedDollars == null) && hsSched != null && scheduled === hsSched ? 'hotschedules' : 'typed',
      daasPct, daasSuggested: s.daasPct, daasFrom, daasEdited: row.daasPct != null,
      weeksUsed: s.weeksUsed, planWeeklySales: p ? p.planWpra : null,
      history: weeks.map(h => ({ weekStart: h.weekStart, label: (weekFromDate(h.weekStart) || {}).label || h.weekStart, netSales: h.netSales })),
      scheduled, target: t, why,
      roles: roleOf(roleBy[id]),
      // Day by day for the week on screen, from the daily summary: sales, and labor as dollars and percent.
      days: (dailyBy.get(`${id}|${week.weekStart}`) || []).filter(d => d.sales > 0 && d.pct > 0).sort((x, y) => (x.day < y.day ? -1 : 1))
        .map(d => { const pct = d.pct <= 1 ? d.pct * 100 : d.pct; return { day: d.day, sales: d.sales, pct, labor: d.sales * pct / 100 }; }),
      post: tally.length ? tally[tally.length - 1] : null, tally,
      accuracy: both.length ? { weeks: both.length, forecast: fc, sales: sold, pct: (fc / sold - 1) * 100 } : null,
      // With the schedule split at yesterday: labor used plus what is still scheduled, against
      // the target. Without it, labor so far against the target's share of sales so far.
      pace: !running ? null : soFar && t && forecast > 0
        ? { days: soFar.days, sales: soFar.sales, labor: soFar.labor, laborPct: soFar.labor / soFar.sales * 100, targetPct: t.total / forecast * 100,
          ...(h.sched > 0 && h.wtdSched != null
            ? (left => ({ left, projected: soFar.labor + left, target: t.total, diff: t.total - soFar.labor - left }))(Math.max(0, h.sched - h.wtdSched))
            : { diff: t.total / forecast * soFar.sales - soFar.labor }) }
        : math.pace(p, settings, dailyBy.get(`${id}|${week.weekStart}`), daasPct),
      ptd: done.length ? { weeks: done.length, sales: sum('sales'), target: sum('target'), labor: sum('labor'), diff: sum('diff') } : null,
      ladder: t ? math.ladder(p, settings, forecast, daasPct) : [],
      status, approvedBy: row.approvedBy || null, approvedAt: row.approvedAt || null,
      // Why HotSchedules no longer moves this store's forecast and schedule, so the page can say so.
      locked: started ? 'week' : !fz ? null : sent ? 'sent' : 'approved',
      sentAt: sent ? sent.at : null,
      contacts: contacts.filter(c => c.storeId === id).map(({ id: cid, kind, address, label, optedOut }) => ({ id: cid, kind, address, label, optedOut })),
    };
  });

  await db.freeze(week.weekStart, toFreeze);
  if (started) await fillChecker(week, stores).catch(e => console.error('[LABOR] Labor Checker column not filled:', e.message));

  const out = {
    hs: hsNow,
    // Which week this is to someone reading the page today.
    when: running ? 'this week' : !started && today() >= shift(week.weekStart, -7) ? 'next week' : started && today() <= shift(week.weekEnd, 7) ? 'last week' : null,
    week, editable: !started, started, running, weeksLeft, canUpload: access.canUpload(user),
    // Targets can go out until the week is over.
    canSend: today() <= week.weekEnd, channels: sender.configured(),
    prev: (weekFromDate(shift(week.weekStart, -7)) || {}).weekStart || null,
    next: (weekFromDate(shift(week.weekStart, 7)) || {}).weekStart || null,
    planLoaded: Object.keys(plan).length > 0 && !!settings, stores,
  };
  if (access.canUpload(user)) {
    const by = new Map();
    for (const s of stores) {
      const k = s.areaCoach || 'No area coach';
      if (!by.has(k)) by.set(k, { coach: k, stores: 0, needsSchedule: 0, notApproved: 0, notSent: 0 });
      const c = by.get(k);
      c.stores++;
      if (s.scheduled == null) c.needsSchedule++;
      if (!['approved', 'sent'].includes(s.status)) c.notApproved++;
      if (!s.sentAt) c.notSent++;
    }
    out.notDone = [...by.values()].sort((x, y) => x.coach.localeCompare(y.coach));
  }
  return out;
}

router.use(requireAuth);

router.get('/week/:weekStart?', wrap(async (req, res) => {
  // With no week named: the one we are in. Next week's planning is one step ahead.
  const week = req.params.weekStart ? weekOf(req.params.weekStart) : weekFromDate(today());
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const out = await build(req.session.user, week);
  // Keep HotSchedules fresh behind the page: the answer shows on the next look.
  if (out.hs.canPull && out.hs.auto && !out.hs.pulling && out.stores.length) {
    pullHs(week).catch(e => console.error('[LABOR] HotSchedules pull failed:', e.message));
    out.hs.pulling = true;
  }
  res.json(out);
}));

// Ask HotSchedules now and wait for the answer.
router.post('/week/:weekStart/pull', wrap(async (req, res) => {
  const week = weekOf(req.params.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  if (!fourth.configured()) return fail(res, 409, 'HotSchedules is not set up on the server');
  // Same limits as the pull behind the page: your own stores, and a week near enough to matter.
  const before = await build(req.session.user, week);
  if (!before.stores.length) return fail(res, 403, 'No stores are assigned to you');
  if (!before.hs.canPull) return fail(res, 409, 'That week is too far off to ask HotSchedules about');
  let r;
  try { r = await pullHs(week); } catch (e) { return fail(res, 502, 'HotSchedules: ' + e.message); }
  const out = await build(req.session.user, week);
  res.json({ pulled: r.stores.length, reportWeek: r.weekLabel, week: out });
}));

// One store's week, after the scope check every write shares. The plan can change
// until the week starts; an actual can only be typed once it has.
async function storeWeek(req, res, wantStarted = false) {
  const week = weekOf(req.params.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const storeId = normStoreId(req.params.storeId);
  const a = await frsDb.getAssignments();
  if (!storeId || !access.canComment(req.session.user, storeId, a) || !inPilot(a[storeId])) return fail(res, 403, 'Not one of your stores');
  if (editable(week) === wantStarted) return fail(res, 409, wantStarted ? 'That week has not started yet' : 'That week has already started');
  return { week, storeId };
}

const FIELDS = { forecast: 'forecast', daasPct: 'daasPct', scheduled: 'schedDollars' };
const LIMIT = { forecast: 1e7, daasPct: 100, scheduled: 1e7 };

router.put('/week/:weekStart/store/:storeId', wrap(async (req, res) => {
  const at = await storeWeek(req, res);
  if (!at || !at.week) return;
  const body = req.body || {}, change = {};
  for (const [k, col] of Object.entries(FIELDS)) {
    if (!(k in body)) continue;
    const v = body[k];
    // null puts the suggestion back; otherwise a plain number in a sane range.
    if (v !== null && !(typeof v === 'number' && isFinite(v) && v >= 0 && v <= LIMIT[k])) return fail(res, 400, `${k} must be a number`);
    change[col] = v;
  }
  if (!Object.keys(change).length) return fail(res, 400, 'Nothing to change');
  await db.saveWeekRow(at.week.weekStart, at.storeId, change, req.session.user.username);
  res.json(await build(req.session.user, at.week));
}));

router.post('/week/:weekStart/store/:storeId/approve', wrap(async (req, res) => {
  const at = await storeWeek(req, res);
  if (!at || !at.week) return;
  const approved = (req.body || {}).approved;
  if (typeof approved !== 'boolean') return fail(res, 400, 'approved must be true or false');
  if (approved) {
    const store = (await build(req.session.user, at.week)).stores.find(s => s.storeId === at.storeId);
    if (!store || !['ready', 'over', 'approved', 'sent'].includes(store.status)) return fail(res, 409, 'Enter the scheduled labor first');
    // What was ticked is what stays: HotSchedules is read again every few hours and
    // must not move an approved number. Un-ticking lets it follow again.
    await db.freeze(at.week.weekStart, [{ storeId: at.storeId, forecast: store.forecast, daasPct: store.daasPct, scheduled: store.scheduled, target: store.target.total }]);
  } else await db.thaw(at.week.weekStart, at.storeId);
  await db.setApproved(at.week.weekStart, at.storeId, approved ? req.session.user.username : null);
  res.json(await build(req.session.user, at.week));
}));

// Actual hourly labor, typed. It wins over the HotSchedules figure; null puts that back.
router.put('/week/:weekStart/store/:storeId/actual', wrap(async (req, res) => {
  const at = await storeWeek(req, res, true);
  if (!at || !at.week) return;
  const v = (req.body || {}).actualLabor;
  if (v !== null && !(typeof v === 'number' && isFinite(v) && v >= 0 && v <= LIMIT.scheduled)) return fail(res, 400, 'actualLabor must be a number');
  await db.saveActual(at.week.weekStart, at.storeId, v, req.session.user.username);
  res.json(await build(req.session.user, at.week));
}));

// ── Contacts. A store's phone numbers and email addresses, saved once.
const inScope = async (user, storeId) => {
  const a = await frsDb.getAssignments();
  return !!storeId && access.canComment(user, storeId, a) && inPilot(a[storeId]);
};

router.post('/contact', wrap(async (req, res) => {
  const b = req.body || {};
  const storeId = normStoreId(b.storeId);
  if (!(await inScope(req.session.user, storeId))) return fail(res, 403, 'Not one of your stores');
  if (!['sms', 'email'].includes(b.kind)) return fail(res, 400, 'Choose text or email');
  const address = b.kind === 'sms' ? sender.normPhone(b.address) : sender.normEmail(b.address);
  if (!address) return fail(res, 400, b.kind === 'sms' ? 'Enter a 10-digit US phone number' : 'Enter an email address');
  if (b.label != null && (typeof b.label !== 'string' || b.label.length > 60)) return fail(res, 400, 'Label is too long');
  await db.addContact({ storeId, kind: b.kind, address, label: (b.label || '').trim() || null, by: req.session.user.username });
  res.json({ ok: true });
}));

router.delete('/contact/:id', wrap(async (req, res) => {
  const id = /^\d{1,9}$/.test(req.params.id) ? +req.params.id : null;
  const c = id && await db.getContact(id);
  // Same answer whether it is missing or someone else's: an id says nothing about a store.
  if (!c || !(await inScope(req.session.user, c.storeId))) return fail(res, 403, 'Not one of your stores');
  await db.removeContact(id);
  res.json({ ok: true });
}));

// ── Sending targets. One message per approved store, to every saved contact.
const dayText = ymd => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// What would go out, store by store, and why a store is held back.
async function outbox(user, week, what = 'target') {
  const data = await build(user, week);
  const texted = new Set(await db.reachedBefore(data.stores.flatMap(s => s.contacts.filter(c => c.kind === 'sms').map(c => c.address))));
  return data.stores.map(s => {
    const to = s.contacts.filter(c => !c.optedOut && data.channels[c.kind]);
    // The target goes out first and the schedule is built to it, so sending waits on neither a schedule nor a tick.
    const held = what === 'pace' && !(s.pace && s.pace.projected != null) ? (data.running ? 'No pacing yet' : 'Pacing is for the week in progress')
      : !s.target ? 'No target yet'
      : !s.contacts.length ? 'No contact saved'
      : !to.length ? 'No contact can be reached' : null;
    const at = d => s.ladder.find(r => r.sales === s.forecast + d);
    const label = `P${week.period} W${week.week}`, from = String(user.name || '').split(' ')[0];
    const text = first => (what === 'pace' ? (s.pace && s.pace.projected != null
      ? sender.paceMessage({ storeName: s.storeName || s.storeId, label, diff: s.pace.diff, sender: from, first }) : null)
      : s.target ? sender.message({
      storeName: s.storeName || s.storeId, label: `P${week.period} W${week.week}`, range: `${dayText(week.weekStart)}-${dayText(week.weekEnd)}`,
      forecast: s.forecast, target: s.target.total, up: at(1000), down: at(-1000),
      sender: String(user.name || '').split(' ')[0], first,
    }) : null);
    return {
      storeId: s.storeId, storeName: s.storeName, held, alreadySent: !!s.sentAt, body: text(false),
      plan: { storeId: s.storeId, forecast: s.forecast, daasPct: s.daasPct, scheduled: s.scheduled, target: s.target ? s.target.total : null },
      stopLine: to.some(c => c.kind === 'sms' && !texted.has(c.address)),
      to: to.map(c => ({ ...c, body: text(c.kind === 'sms' && !texted.has(c.address)) })),
    };
  });
}

router.get('/week/:weekStart/send', wrap(async (req, res) => {
  const week = weekOf(req.params.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const box = await outbox(req.session.user, week, req.query.what === 'pace' ? 'pace' : 'target');
  res.json({ channels: sender.configured(), stores: box.map(({ to, plan, ...s }) => ({ ...s, to: to.map(({ id, kind, address, label }) => ({ id, kind, address, label })) })) });
}));

router.post('/week/:weekStart/send', wrap(async (req, res) => {
  const week = weekOf(req.params.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  if (today() > week.weekEnd) return fail(res, 409, 'That week is over');
  const want = (req.body || {}).storeIds, what = (req.body || {}).what === 'pace' ? 'pace' : 'target';
  if (!Array.isArray(want) || !want.length || want.length > 500) return fail(res, 400, 'Choose at least one store');
  const ids = new Set(want.map(normStoreId));
  // The outbox is built from this user's scope, so a store they cannot see is simply not in it.
  const box = (await outbox(req.session.user, week, what)).filter(s => ids.has(s.storeId) && !s.held);
  const results = [];
  for (const s of box) {
    for (const c of s.to) {
      let ok = true, error = null;
      try {
        if (c.kind === 'sms') await sender.sendSms(c.address, c.body);
        else await sender.sendEmail(c.address, `${s.storeName || s.storeId} labor ${what === 'pace' ? 'pacing' : 'target'}, P${week.period} W${week.week}`, c.body);
      } catch (e) {
        ok = false; error = e.message;
        if (e.optedOut) await db.markOptedOut(c.id);
      }
      await db.logSend({ weekStart: week.weekStart, storeId: s.storeId, kind: c.kind, address: c.address, body: c.body, ok, error, by: req.session.user.username, what });
      results.push({ storeId: s.storeId, kind: c.kind, address: c.address, ok, error });
    }
  }
  // What a store was told is what it is held to: freeze every plan that got through.
  if (what === 'target') await db.freeze(week.weekStart, box.filter(s => results.some(r => r.ok && r.storeId === s.storeId)).map(s => s.plan));
  res.json({ results, week: await build(req.session.user, week) });
}));

// Tests start each case with no pull in flight and none remembered.
router.forgetPulls = () => { pulling.clear(); attempts.clear(); };

module.exports = router;
