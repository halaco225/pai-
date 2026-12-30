// Labor planner tables and queries. Like frs-db: every function is a no-op
// (null / {} / []) when there is no database, DATE comes back as 'YYYY-MM-DD'
// and NUMERIC as a JS number. No salary is stored here: RGM pay cancels out of
// the HotSchedules target, so the plan upload never reads it.
const { getPool } = require('./db');

const D = c => `to_char(${c}, 'YYYY-MM-DD')`;
const num = v => (v === null || v === undefined ? null : Number(v));
const toSettings = r => (r ? { base: num(r.base), threshold: num(r.threshold), step: num(r.step), subtract: num(r.subtract) } : null);

async function initLaborDB() {
  const p = getPool();
  if (!p) return;
  await p.query(`CREATE TABLE IF NOT EXISTS labor_plan (
    fiscal_year INT NOT NULL, period INT NOT NULL, store_id VARCHAR(6) NOT NULL,
    plan_wpra NUMERIC, crew_pct NUMERIC NOT NULL, ham_dollars NUMERIC NOT NULL, offset_dollars NUMERIC NOT NULL,
    shift_hours_adj NUMERIC NOT NULL, shift_rate NUMERIC NOT NULL,
    loaded_by VARCHAR(50) NOT NULL, loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (fiscal_year, period, store_id)
  )`);
  await p.query(`CREATE TABLE IF NOT EXISTS labor_settings (
    fiscal_year INT NOT NULL, period INT NOT NULL,
    base NUMERIC NOT NULL, threshold NUMERIC NOT NULL, step NUMERIC NOT NULL, subtract NUMERIC NOT NULL,
    PRIMARY KEY (fiscal_year, period)
  )`);
  await p.query(`CREATE TABLE IF NOT EXISTS labor_week (
    week_start DATE NOT NULL, store_id VARCHAR(6) NOT NULL,
    forecast NUMERIC, daas_pct NUMERIC, sched_dollars NUMERIC,
    approved_by VARCHAR(50), approved_at TIMESTAMPTZ,
    updated_by VARCHAR(50), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (week_start, store_id)
  )`);
}

// One statement, so a failed upload leaves the old plan whole. Stores are
// upserted, never deleted: a store dropped from the workbook keeps its last plan.
async function savePlan(rows, by) {
  const p = getPool();
  if (!p || !rows.length) return 0;
  const col = k => rows.map(r => r[k]);
  const { rowCount } = await p.query(
    `INSERT INTO labor_plan (fiscal_year, period, store_id, plan_wpra, crew_pct, ham_dollars, offset_dollars, shift_hours_adj, shift_rate, loaded_by)
     SELECT *, $10::varchar FROM unnest($1::int[], $2::int[], $3::text[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[], $8::numeric[], $9::numeric[])
     ON CONFLICT (fiscal_year, period, store_id) DO UPDATE SET
       plan_wpra = EXCLUDED.plan_wpra, crew_pct = EXCLUDED.crew_pct, ham_dollars = EXCLUDED.ham_dollars,
       offset_dollars = EXCLUDED.offset_dollars, shift_hours_adj = EXCLUDED.shift_hours_adj, shift_rate = EXCLUDED.shift_rate,
       loaded_by = EXCLUDED.loaded_by, loaded_at = NOW()`,
    [col('year'), col('period'), col('storeId'), col('planWpra'), col('crewPct'), col('hamDollars'), col('offsetDollars'), col('shiftHoursAdj'), col('shiftRate'), by]);
  return rowCount;
}

async function getPlan(year, period) {
  const p = getPool();
  if (!p) return {};
  const { rows } = await p.query(
    `SELECT store_id, plan_wpra, crew_pct, ham_dollars, offset_dollars, shift_hours_adj, shift_rate
     FROM labor_plan WHERE fiscal_year = $1 AND period = $2`, [year, period]);
  const out = {};
  for (const r of rows) out[r.store_id] = {
    planWpra: num(r.plan_wpra), crewPct: num(r.crew_pct), hamDollars: num(r.ham_dollars), offsetDollars: num(r.offset_dollars),
    shiftHoursAdj: num(r.shift_hours_adj), shiftRate: num(r.shift_rate),
  };
  return out;
}

async function getPlanPeriods() {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(
    `SELECT fiscal_year, period, COUNT(*)::int AS stores, MAX(loaded_at) AS loaded_at
     FROM labor_plan GROUP BY fiscal_year, period ORDER BY fiscal_year, period`);
  return rows.map(r => ({ year: r.fiscal_year, period: r.period, stores: r.stores, loadedAt: r.loaded_at }));
}

async function saveSettings(year, period, s) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO labor_settings (fiscal_year, period, base, threshold, step, subtract) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (fiscal_year, period) DO UPDATE SET base = EXCLUDED.base, threshold = EXCLUDED.threshold, step = EXCLUDED.step, subtract = EXCLUDED.subtract`,
    [year, period, s.base, s.threshold, s.step, s.subtract]);
}

async function getSettings(year, period) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(`SELECT base, threshold, step, subtract FROM labor_settings WHERE fiscal_year = $1 AND period = $2`, [year, period]);
  return toSettings(rows[0]);
}

async function latestSettings() {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(`SELECT base, threshold, step, subtract FROM labor_settings ORDER BY fiscal_year DESC, period DESC LIMIT 1`);
  return toSettings(rows[0]);
}

async function getWeekRows(weekStart) {
  const p = getPool();
  if (!p) return {};
  const { rows } = await p.query(
    `SELECT store_id, forecast, daas_pct, sched_dollars, approved_by, approved_at, updated_by FROM labor_week WHERE week_start = $1`, [weekStart]);
  const out = {};
  for (const r of rows) out[r.store_id] = {
    forecast: num(r.forecast), daasPct: num(r.daas_pct), schedDollars: num(r.sched_dollars),
    approvedBy: r.approved_by, approvedAt: r.approved_at, updatedBy: r.updated_by,
  };
  return out;
}

// undefined leaves a number alone; null clears it back to the suggestion. Any
// change clears the approval: what was approved is no longer what is planned.
async function saveWeekRow(weekStart, storeId, { forecast, daasPct, schedDollars }, by) {
  const p = getPool();
  if (!p) return;
  const has = v => v !== undefined;
  await p.query(
    `INSERT INTO labor_week (week_start, store_id, forecast, daas_pct, sched_dollars, updated_by)
     VALUES ($1, $2, $3::numeric, $4::numeric, $5::numeric, $9::varchar)
     ON CONFLICT (week_start, store_id) DO UPDATE SET
       forecast      = CASE WHEN $6::boolean THEN EXCLUDED.forecast      ELSE labor_week.forecast END,
       daas_pct      = CASE WHEN $7::boolean THEN EXCLUDED.daas_pct      ELSE labor_week.daas_pct END,
       sched_dollars = CASE WHEN $8::boolean THEN EXCLUDED.sched_dollars ELSE labor_week.sched_dollars END,
       approved_by = NULL, approved_at = NULL, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [weekStart, storeId, forecast ?? null, daasPct ?? null, schedDollars ?? null, has(forecast), has(daasPct), has(schedDollars), by]);
}

async function setApproved(weekStart, storeId, by) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO labor_week (week_start, store_id, approved_by, approved_at, updated_by)
     VALUES ($1, $2, $3::varchar, CASE WHEN $3::varchar IS NULL THEN NULL ELSE NOW() END, $3::varchar)
     ON CONFLICT (week_start, store_id) DO UPDATE SET approved_by = EXCLUDED.approved_by, approved_at = EXCLUDED.approved_at`,
    [weekStart, storeId, by]);
}

// FRS weeks from..to (inclusive, week starts) for these stores, one row per store-week.
async function getSalesHistory(storeIds, fromWeek, toWeek) {
  const p = getPool();
  if (!p || !storeIds.length) return [];
  const { rows } = await p.query(
    `SELECT store_id, ${D('week_start')} AS week_start, metric_key, num FROM frs_values
     WHERE row_type = 'store' AND store_id = ANY($1::text[]) AND week_start BETWEEN $2 AND $3
       AND metric_key IN ('net_sales', 'of1_labor_pct', 'crew_pct')
     ORDER BY week_start`, [storeIds, fromWeek, toWeek]);
  const KEY = { net_sales: 'netSales', of1_labor_pct: 'of1Pct', crew_pct: 'crewPct' };
  const by = new Map();
  for (const r of rows) {
    const k = `${r.store_id}|${r.week_start}`;
    if (!by.has(k)) by.set(k, { storeId: r.store_id, weekStart: r.week_start, netSales: null, of1Pct: null, crewPct: null });
    by.get(k)[KEY[r.metric_key]] = num(r.num);
  }
  return [...by.values()];
}

module.exports = {
  initLaborDB, savePlan, getPlan, getPlanPeriods, saveSettings, getSettings, latestSettings,
  getWeekRows, saveWeekRow, setApproved, getSalesHistory,
};
