// AOP Tracker API. The user is always req.session.user; every store id is
// normalised and scope-checked through frs-access before it is read or written.
// A missing value is null, never 0. The scorecard policy lives in the database.
const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const aopDb = require('../services/aop-db');
const aopData = require('../services/aop-data');
const frsDb = require('../services/frs-db');
const access = require('../services/frs-access');
const { normStoreId, weekFromDate } = require('../services/frs-week');
const { getCurrentFiscalPeriod } = require('../services/fiscal-calendar');
const { gpa, weighted, quarterOf } = require('../services/aop-grade');

const KEYS = ['sales_growth', 'cos_var', 'col_var', 'otd', 'win', 'retention'];
const fail = (res, code, error) => res.status(code).json({ error });
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  if (err && err.message === 'NO_CONFIG') return fail(res, 409, `The scorecard is not set up for FY${req._aopYear} yet`);
  if (err && err.message === 'BAD_PERIOD') return fail(res, 400, 'That period is not in the fiscal calendar');
  console.error('[AOP]', err);
  if (!res.headersSent) fail(res, 500, 'Something went wrong');
});
const ok = n => typeof n === 'number' && isFinite(n);
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const PLAIN = 'Enter a plain number in the unit shown (no % or $ sign)';
// A JSON number or a plain numeric string ("62"); "62%" and "$400" are not numbers.
const plain = v => (ok(v) ? v : typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : null);

// Year and period from the query; the current fiscal period when not given.
function fiscal(req) {
  const cur = getCurrentFiscalPeriod(new Date(Date.now()));
  const year = req.query.year === undefined ? cur && cur.year : Number(req.query.year);
  const period = req.query.period === undefined ? cur && cur.period : Number(req.query.period);
  req._aopYear = year;
  return int(year, 2000, 2100) && int(period, 1, 13) ? { year, period } : null;
}

const scopeIds = async user => {
  const a = await frsDb.getAssignments();
  return { a, ids: [...access.storesFor(user, a)].sort() };
};

// Rank by period GPA, highest first, nulls last; ties keep a stable order.
const rankBy = (items, gpaOf, tie) => {
  const sorted = [...items].sort((x, y) => (gpaOf(y) ?? -1) - (gpaOf(x) ?? -1) || tie(x, y));
  return new Map(sorted.map((it, i) => [it, i + 1]));
};

router.use(requireAuth);

router.get('/summary', wrap(async (req, res) => {
  const fp = fiscal(req);
  if (!fp) return fail(res, 400, 'Choose a fiscal year and period 1-13');
  const config = await aopDb.getConfig(fp.year);
  if (!config) return fail(res, 409, `The scorecard is not set up for FY${fp.year} yet`);
  const { a, ids } = await scopeIds(req.session.user);
  // No stores in scope: the bonus table is not for them.
  if (!ids.length) return fail(res, 403, 'No stores are assigned to you');
  const built = await aopData.load({ storeIds: ids, ...fp });
  // Reviewers are rdo/vp (frs-access); any one in-scope store answers the role question.
  const canEnterRetention = access.canReview(req.session.user, ids[0], a);

  const stores = ids.filter(id => built[id]).map(id => ({
    storeId: id, storeName: a[id].store_name || null, areaCoach: a[id].area_coach || null,
    qtd: built[id].qtd, ptd: built[id].ptd, history: built[id].history, weeks: built[id].weeks, goals: built[id].goals, rank: null,
  }));
  // Rank inside each area, over this user's stores only.
  const byArea = new Map();
  for (const s of stores) byArea.set(s.areaCoach, [...(byArea.get(s.areaCoach) || []), s]);
  for (const list of byArea.values()) {
    const r = rankBy(list, s => s.ptd.gpa, (x, y) => (x.storeId < y.storeId ? -1 : 1));
    for (const s of list) s.rank = r.get(s);
  }
  // shortcut: equal-weight area rollup, upgrade to sales-weighted when build() exposes per-store weights
  const areas = [...byArea].map(([areaCoach, list]) => {
    const values = Object.fromEntries(config.metrics.map(m => [m.key, weighted(list.map(s => ({ value: s.ptd.values[m.key], weight: 1 })))]));
    return { areaCoach, gpa: gpa(values, config).gpa, rank: null };
  });
  const ar = rankBy(areas, x => x.gpa, (x, y) => String(x.areaCoach).localeCompare(String(y.areaCoach)));
  for (const x of areas) x.rank = ar.get(x);
  areas.sort((x, y) => x.rank - y.rank);

  res.json({ canEnterRetention, ...fp, quarter: quarterOf(fp.period, config), config: { metrics: config.metrics, bonus: config.bonus, quarters: config.quarters }, stores, areas });
}));

router.get('/store/:id', wrap(async (req, res) => {
  const id = normStoreId(req.params.id);
  const { a, ids } = await scopeIds(req.session.user);
  if (!id || !ids.includes(id)) return fail(res, 403, 'Not one of your stores');
  const fp = fiscal(req);
  if (!fp) return fail(res, 400, 'Choose a fiscal year and period 1-13');
  const built = await aopData.load({ storeIds: [id], ...fp });
  res.json({ storeId: id, storeName: a[id].store_name || null, areaCoach: a[id].area_coach || null, ...fp, ...built[id] });
}));

// One goal row, checked. Returns { error } or { value }.
function checkGoal(b, allowClear) {
  if (!int(b.year, 2000, 2100)) return { error: 'Choose a fiscal year' };
  if (!int(b.period, 1, 13)) return { error: 'Period must be 1 to 13' };
  if (!KEYS.includes(b.metric)) return { error: 'Unknown metric' };
  if (allowClear && (b.goal === null || b.goal === '')) return { clear: true, value: { year: b.year, period: b.period, metric: b.metric } };
  const goal = plain(b.goal);
  if (goal === null) return { error: PLAIN };
  if (b.metric === 'otd' && !(goal > 0)) return { error: 'The OTD goal must be more than 0' };
  if (b.tactics != null && (typeof b.tactics !== 'string' || b.tactics.length > 1000)) return { error: 'Tactics are too long' };
  return { value: { year: b.year, period: b.period, metric: b.metric, goal, focus: !!b.focus, tactics: b.tactics || null } };
}

router.put('/goals', wrap(async (req, res) => {
  const b = req.body || {}, storeId = normStoreId(b.storeId);
  const { ids } = await scopeIds(req.session.user);
  if (!storeId || !ids.includes(storeId)) return fail(res, 403, 'Not one of your stores');
  const c = checkGoal(b, true);
  if (c.error) return fail(res, 400, c.error);
  if (c.clear) { await aopDb.deleteGoal({ storeId, ...c.value }); return res.json({ ok: true }); }
  await aopDb.saveGoal({ storeId, ...c.value, by: req.session.user.username });
  res.json({ ok: true });
}));

router.put('/actuals', wrap(async (req, res) => {
  const b = req.body || {}, storeId = normStoreId(b.storeId);
  const { a, ids } = await scopeIds(req.session.user);
  if (!storeId || !ids.includes(storeId)) return fail(res, 403, 'Not one of your stores');
  if (!access.canReview(req.session.user, storeId, a)) return fail(res, 403, 'Retention is entered by your region coach');
  if (b.metric !== 'retention') return fail(res, 400, 'Only retention can be entered');
  const w = typeof b.weekStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.weekStart) ? weekFromDate(b.weekStart) : null;
  if (!w || w.weekStart !== b.weekStart) return fail(res, 400, 'Not the start of a fiscal week');
  const value = plain(b.value);
  if (value === null) return fail(res, 400, PLAIN);
  if (value < 0 || value > 100) return fail(res, 400, 'Retention is a percent from 0 to 100');
  await aopDb.saveActual({ storeId, weekStart: b.weekStart, metric: 'retention', value, weight: null, source: 'manual', by: req.session.user.username });
  res.json({ ok: true });
}));

// The whole scorecard policy, checked before it is stored.
function checkConfig(year, c) {
  if (!c || !Array.isArray(c.metrics) || !c.metrics.length) return { error: 'Add the metrics' };
  const seen = new Set(), metrics = [];
  for (const m of c.metrics) {
    if (!m || !KEYS.includes(m.key) || seen.has(m.key)) return { error: 'Each metric must be a known key, once' };
    seen.add(m.key);
    if (!ok(m.weight) || !(m.weight > 0)) return { error: `Weight for ${m.key} must be more than 0` };
    if (m.dir !== 'high' && m.dir !== 'low') return { error: `Direction for ${m.key} must be high or low` };
    if (!Array.isArray(m.tiers) || m.tiers.length !== 4 || !m.tiers.every(ok)) return { error: `${m.key} needs four numeric tiers` };
    const t = m.tiers;
    if (!t.every((x, i) => i === 0 || (m.dir === 'high' ? x < t[i - 1] : x > t[i - 1]))) return { error: `Tiers for ${m.label || m.key} are out of order` };
    metrics.push({ key: m.key, label: String(m.label || m.key), unit: String(m.unit || ''), weight: m.weight, dir: m.dir, tiers: m.tiers });
  }
  if (Math.abs(metrics.reduce((n, m) => n + m.weight, 0) - 100) > 1e-9) return { error: 'Weights must add up to 100' };
  if (!Array.isArray(c.bonus) || !c.bonus.every(b => b && ok(b.min) && ok(b.amount))) return { error: 'Each bonus band needs a minimum and an amount' };
  const q = c.quarters;
  if (!q || typeof q !== 'object' || ![1, 2, 3, 4].every(k => Array.isArray(q[k]) && q[k].length && q[k].every(p => int(p, 1, 13)))) return { error: 'Quarters 1 to 4 need their periods' };
  return { value: { year, quarters: { 1: q[1], 2: q[2], 3: q[3], 4: q[4] }, metrics, bonus: c.bonus.map(({ min, amount }) => ({ min, amount })) } };
}

const adminOnly = (req, res) => access.canEditThresholds(req.session.user) || (fail(res, 403, 'Admins only'), false);

router.put('/config', wrap(async (req, res) => {
  if (!adminOnly(req, res)) return;
  const b = req.body || {};
  if (!int(b.year, 2000, 2100)) return fail(res, 400, 'Choose a fiscal year');
  const c = checkConfig(b.year, b.config);
  if (c.error) return fail(res, 400, c.error);
  await aopDb.saveConfig(b.year, c.value, req.session.user.username);
  res.json({ ok: true });
}));

router.post('/goals/import', wrap(async (req, res) => {
  if (!adminOnly(req, res)) return;
  const b = req.body || {};
  if (!int(b.year, 2000, 2100) || !Array.isArray(b.goals) || b.goals.length > 5000) return fail(res, 400, 'Send a year and a list of goals');
  const a = await frsDb.getAssignments();
  let saved = 0;
  const skipped = [];
  for (const g of b.goals) {
    const storeId = normStoreId(g && g.storeId);
    if (!storeId || !a[storeId]) { skipped.push({ storeId: (g && g.storeId) ?? null, reason: 'Not an assigned store' }); continue; }
    const c = checkGoal({ ...g, year: b.year });
    if (c.error) { skipped.push({ storeId, reason: c.error }); continue; }
    await aopDb.saveGoal({ storeId, ...c.value, by: req.session.user.username });
    saved++;
  }
  res.json({ saved, skipped });
}));

module.exports = router;
