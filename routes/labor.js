// Labor planner API. The user is always req.session.user and every store is
// scope-checked through frs-access before anything about it is read or written.
// Nothing here reads, stores or returns RGM pay: it cancels out of the target.
const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { requireAuth } = require('../middleware/auth');
const db = require('../services/labor-db');
const frsDb = require('../services/frs-db');
const access = require('../services/frs-access');
const { normStoreId, weekFromDate } = require('../services/frs-week');
const { easternDay } = require('../services/frs-pull');
const { parsePlanFile } = require('../services/parsers/labor-plan-parser');
const math = require('../services/labor-math');

const UPLOAD_DIR = '/tmp/uploads';
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 40 * 1024 * 1024 } });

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

// Everything the page shows for one week, for the stores this user may see.
async function build(user, week) {
  const a = await frsDb.getAssignments();
  const ids = [...access.storesFor(user, a)].filter(id => inPilot(a[id])).sort();
  const [plan, settings, saved, hist] = await Promise.all([
    db.getPlan(week.year, week.period),
    db.getSettings(week.year, week.period),
    db.getWeekRows(week.weekStart),
    // Four weeks ending two back: the week before this one is still running while
    // coaches plan, so using it would move the suggestion after targets go out.
    db.getSalesHistory(ids, shift(week.weekStart, -35), shift(week.weekStart, -14)),
  ]);

  // History in another period is scaled by plan weekly sales, new over old.
  const newest = hist.length ? weekFromDate(hist[hist.length - 1].weekStart) : null;
  const crosses = newest && (newest.year !== week.year || newest.period !== week.period);
  const oldPlan = crosses ? await db.getPlan(newest.year, newest.period) : null;

  const stores = ids.map(id => {
    const p = plan[id] || null, row = saved[id] || {};
    const weeks = hist.filter(h => h.storeId === id);
    const from = oldPlan && oldPlan[id];
    const ratio = p && from && p.planWpra > 0 && from.planWpra > 0 ? p.planWpra / from.planWpra : 1;
    const s = math.suggest(weeks, ratio);
    // No history at all: the plan's own weekly sales is the best guess. DaaS has
    // no such fallback, and a target worked out at 0% would be wrong, so it waits.
    const forecastSuggested = s.weeksUsed ? s.forecast : (p ? p.planWpra : null);
    const forecast = row.forecast ?? forecastSuggested;
    const daasPct = row.daasPct ?? s.daasPct;
    const scheduled = row.schedDollars ?? null;
    const t = math.target(p, settings, forecast, daasPct);
    const why = t ? null : !p ? 'no_plan' : !settings ? 'no_settings' : !(forecast >= 1) ? 'needs_forecast' : 'needs_daas';
    return {
      storeId: id, storeName: a[id].store_name || null, areaCoach: a[id].area_coach || null,
      forecast, forecastSuggested, forecastEdited: row.forecast != null,
      daasPct, daasSuggested: s.daasPct, daasEdited: row.daasPct != null,
      weeksUsed: s.weeksUsed, planWeeklySales: p ? p.planWpra : null,
      history: weeks.map(h => ({ weekStart: h.weekStart, label: (weekFromDate(h.weekStart) || {}).label || h.weekStart, netSales: h.netSales })),
      scheduled, target: t, why,
      ladder: t ? math.ladder(p, settings, forecast, daasPct) : [],
      status: math.status({ target: t && t.total, scheduled, approvedAt: row.approvedAt }),
      approvedBy: row.approvedBy || null, approvedAt: row.approvedAt || null,
    };
  });

  const out = {
    week, editable: editable(week), canUpload: access.canUpload(user),
    prev: (weekFromDate(shift(week.weekStart, -7)) || {}).weekStart || null,
    next: (weekFromDate(shift(week.weekStart, 7)) || {}).weekStart || null,
    planLoaded: Object.keys(plan).length > 0 && !!settings, stores,
  };
  if (access.canUpload(user)) {
    const by = new Map();
    for (const s of stores) {
      const k = s.areaCoach || 'No area coach';
      if (!by.has(k)) by.set(k, { coach: k, stores: 0, needsSchedule: 0, notApproved: 0 });
      const c = by.get(k);
      c.stores++;
      if (s.scheduled == null) c.needsSchedule++;
      if (s.status !== 'approved') c.notApproved++;
    }
    out.notDone = [...by.values()].sort((x, y) => x.coach.localeCompare(y.coach));
  }
  return out;
}

router.use(requireAuth);

router.get('/week/:weekStart?', wrap(async (req, res) => {
  // With no week named: the one that starts next, which is the one being planned.
  const week = req.params.weekStart ? weekOf(req.params.weekStart) : weekFromDate(shift(today(), 7));
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  res.json(await build(req.session.user, week));
}));

// One store's week, after the scope and the "not started yet" checks every write shares.
async function storeWeek(req, res) {
  const week = weekOf(req.params.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const storeId = normStoreId(req.params.storeId);
  const a = await frsDb.getAssignments();
  if (!storeId || !access.canComment(req.session.user, storeId, a) || !inPilot(a[storeId])) return fail(res, 403, 'Not one of your stores');
  if (!editable(week)) return fail(res, 409, 'That week has already started');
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
    if (!store || !['ready', 'over', 'approved'].includes(store.status)) return fail(res, 409, 'Enter the scheduled labor first');
  }
  await db.setApproved(at.week.weekStart, at.storeId, approved ? req.session.user.username : null);
  res.json(await build(req.session.user, at.week));
}));

// ── Plan upload. Permission first, so a refused upload never lands on disk.
const uploader = (req, res, next) => {
  if (!access.canUpload(req.session.user)) return fail(res, 403, 'Only a reviewer can do that');
  upload.single('file')(req, res, err => (err ? fail(res, 400, err.message) : next()));
};
// The file is read, then deleted whatever happened: it holds wage tabs we never keep.
const withPlan = fn => wrap(async (req, res) => {
  try {
    if (!req.file) return fail(res, 400, 'No file provided');
    if (path.extname(req.file.originalname).toLowerCase() !== '.xlsx') return fail(res, 400, 'Upload the plan as an .xlsx workbook');
    let parsed;
    try { parsed = parsePlanFile(req.file.path); } catch (e) { return fail(res, 400, e.message); }
    if (!parsed.rows.length) return fail(res, 400, 'No stores found in that file');
    await fn(req, res, parsed);
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
});

router.post('/plan/preview', uploader, withPlan(async (req, res, parsed) => {
  const assigned = new Set(Object.keys(await frsDb.getAssignments()));
  const inFile = new Set(parsed.rows.map(r => r.storeId));
  res.json({
    periods: parsed.periods, storeCount: parsed.storeCount, warnings: parsed.warnings,
    notInAlignment: [...inFile].filter(id => !assigned.has(id)).length,
    missingFromPlan: [...assigned].filter(id => !inFile.has(id)).length,
    settings: await db.latestSettings(),
  });
}));

router.post('/plan', uploader, withPlan(async (req, res, parsed) => {
  const s = {};
  for (const k of ['base', 'threshold', 'step', 'subtract']) {
    s[k] = Number(req.body[k]);
    if (!(req.body[k] !== '' && isFinite(s[k]) && s[k] > 0)) return fail(res, 400, 'All four shift numbers are needed, each above zero');
  }
  await db.savePlan(parsed.rows, req.session.user.username);
  for (const p of parsed.periods) await db.saveSettings(p.year, p.period, s);
  res.json({ periods: parsed.periods, storeCount: parsed.storeCount, warnings: parsed.warnings });
}));

module.exports = router;
