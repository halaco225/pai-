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
  // Phase 3: the plan as it stood when it went out, and a typed actual.
  for (const c of ['frozen_at TIMESTAMPTZ', 'frozen_forecast NUMERIC', 'frozen_daas_pct NUMERIC', 'frozen_sched NUMERIC', 'frozen_target NUMERIC', 'actual_labor NUMERIC', 'actual_by VARCHAR(50)'])
    await p.query(`ALTER TABLE labor_week ADD COLUMN IF NOT EXISTS ${c}`);
  // What HotSchedules (Fourth) said about a week when it was last asked.
  await p.query(`CREATE TABLE IF NOT EXISTS labor_hs (
    week_start DATE NOT NULL, store_id VARCHAR(6) NOT NULL,
    sales NUMERIC, sched_dollars NUMERIC, act_dollars NUMERIC,
    pulled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (week_start, store_id)
  )`);
  for (const c of ['wtd_sales NUMERIC', 'wtd_actual NUMERIC', 'wtd_through DATE', 'wtd_sched NUMERIC'])
    await p.query(`ALTER TABLE labor_hs ADD COLUMN IF NOT EXISTS ${c}`);
  await p.query(`CREATE TABLE IF NOT EXISTS labor_contact (
    id SERIAL PRIMARY KEY, store_id VARCHAR(6) NOT NULL,
    kind VARCHAR(5) NOT NULL, address VARCHAR(200) NOT NULL, label VARCHAR(60),
    opted_out BOOLEAN NOT NULL DEFAULT FALSE,
    added_by VARCHAR(50) NOT NULL, added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (store_id, kind, address)
  )`);
  await p.query(`CREATE TABLE IF NOT EXISTS labor_send (
    id SERIAL PRIMARY KEY, week_start DATE NOT NULL, store_id VARCHAR(6) NOT NULL,
    kind VARCHAR(5) NOT NULL, address VARCHAR(200) NOT NULL, body TEXT NOT NULL,
    ok BOOLEAN NOT NULL, error TEXT, sent_by VARCHAR(50) NOT NULL, sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await p.query(`CREATE INDEX IF NOT EXISTS idx_labor_send_week ON labor_send (week_start, store_id)`);
  // 'target' or 'pace': a pacing text must not read as the target having gone out.
  await p.query(`ALTER TABLE labor_send ADD COLUMN IF NOT EXISTS what VARCHAR(8) NOT NULL DEFAULT 'target'`);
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
    `SELECT store_id, forecast, daas_pct, sched_dollars, approved_by, approved_at, updated_by,
            frozen_at, frozen_forecast, frozen_daas_pct, frozen_sched, frozen_target, actual_labor
     FROM labor_week WHERE week_start = $1`, [weekStart]);
  const out = {};
  for (const r of rows) out[r.store_id] = {
    forecast: num(r.forecast), daasPct: num(r.daas_pct), schedDollars: num(r.sched_dollars),
    approvedBy: r.approved_by, approvedAt: r.approved_at, updatedBy: r.updated_by,
    frozenAt: r.frozen_at, actualLabor: num(r.actual_labor),
    frozen: r.frozen_at ? { forecast: num(r.frozen_forecast), daasPct: num(r.frozen_daas_pct), scheduled: num(r.frozen_sched), target: num(r.frozen_target) } : null,
  };
  return out;
}

// Keep the plan as it stands now. A store already frozen is left alone, so the
// first snapshot is the one the post check is held to.
async function freeze(weekStart, rows) {
  const p = getPool();
  if (!p || !rows.length) return;
  const col = k => rows.map(r => r[k] ?? null);
  await p.query(
    `INSERT INTO labor_week (week_start, store_id, frozen_at, frozen_forecast, frozen_daas_pct, frozen_sched, frozen_target)
     SELECT $1::date, s, NOW(), f, d, x, t FROM unnest($2::text[], $3::numeric[], $4::numeric[], $5::numeric[], $6::numeric[]) AS u(s, f, d, x, t)
     ON CONFLICT (week_start, store_id) DO UPDATE SET
       frozen_at = EXCLUDED.frozen_at, frozen_forecast = EXCLUDED.frozen_forecast, frozen_daas_pct = EXCLUDED.frozen_daas_pct,
       frozen_sched = EXCLUDED.frozen_sched, frozen_target = EXCLUDED.frozen_target
     WHERE labor_week.frozen_at IS NULL`,
    [weekStart, col('storeId'), col('forecast'), col('daasPct'), col('scheduled'), col('target')]);
}

// Un-approving lets the plan follow HotSchedules and the history again.
async function thaw(weekStart, storeId) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `UPDATE labor_week SET frozen_at = NULL, frozen_forecast = NULL, frozen_daas_pct = NULL, frozen_sched = NULL, frozen_target = NULL
     WHERE week_start = $1 AND store_id = $2`, [weekStart, storeId]);
}

// A typed actual wins over the HotSchedules figure; null goes back to it.
async function saveActual(weekStart, storeId, value, by) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO labor_week (week_start, store_id, actual_labor, actual_by) VALUES ($1, $2, $3::numeric, $4::varchar)
     ON CONFLICT (week_start, store_id) DO UPDATE SET actual_labor = EXCLUDED.actual_labor, actual_by = EXCLUDED.actual_by`,
    [weekStart, storeId, value, by]);
}

async function saveHs(weekStart, rows) {
  const p = getPool();
  if (!p || !rows.length) return;
  const col = k => rows.map(r => r[k] ?? null);
  await p.query(
    `INSERT INTO labor_hs (week_start, store_id, sales, sched_dollars, act_dollars, wtd_sales, wtd_actual, wtd_through, wtd_sched)
     SELECT $1::date, s, a, b, c, d, e, f::date, g
     FROM unnest($2::text[], $3::numeric[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[], $8::text[], $9::numeric[]) AS u(s, a, b, c, d, e, f, g)
     ON CONFLICT (week_start, store_id) DO UPDATE SET
       sales = EXCLUDED.sales, sched_dollars = EXCLUDED.sched_dollars, act_dollars = EXCLUDED.act_dollars,
       wtd_sales = EXCLUDED.wtd_sales, wtd_actual = EXCLUDED.wtd_actual, wtd_through = EXCLUDED.wtd_through, wtd_sched = EXCLUDED.wtd_sched, pulled_at = NOW()`,
    [weekStart, col('storeId'), col('sales'), col('sched'), col('actual'), col('wtdSales'), col('wtdActual'), col('wtdThrough'), col('wtdSched')]);
}

// Keyed "store|week", like the period rows.
async function getHs(fromWeek, toWeek) {
  const p = getPool();
  if (!p) return {};
  const { rows } = await p.query(
    `SELECT store_id, ${D('week_start')} AS week_start, sales, sched_dollars, act_dollars, pulled_at,
            wtd_sales, wtd_actual, wtd_sched, ${D('wtd_through')} AS wtd_through FROM labor_hs
     WHERE week_start BETWEEN $1 AND $2`, [fromWeek, toWeek]);
  const out = {};
  for (const r of rows) out[`${r.store_id}|${r.week_start}`] = { sales: num(r.sales), sched: num(r.sched_dollars), actual: num(r.act_dollars), pulledAt: r.pulled_at, wtdSales: num(r.wtd_sales), wtdActual: num(r.wtd_actual), wtdSched: num(r.wtd_sched), wtdThrough: r.wtd_through };
  return out;
}

// Typed actuals and the forecast each plan went out with, across a run of weeks.
async function getPeriodRows(fromWeek, toWeek) {
  const p = getPool();
  if (!p) return {};
  const { rows } = await p.query(
    `SELECT store_id, ${D('week_start')} AS week_start, actual_labor, frozen_forecast FROM labor_week
     WHERE week_start BETWEEN $1 AND $2 AND (actual_labor IS NOT NULL OR frozen_forecast IS NOT NULL)`, [fromWeek, toWeek]);
  const out = {};
  for (const r of rows) out[`${r.store_id}|${r.week_start}`] = { actualLabor: num(r.actual_labor), forecast: num(r.frozen_forecast) };
  return out;
}

// HotSchedules' daily labor % and sales, as the daily business summary stored them.
// Store ids come back as that table has them; the caller puts them in one form.
async function getDailyLabor(fromDay, toDay) {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(
    `SELECT store_id, ${D('metric_date')} AS day, net_sales_day, act_labor_pct_day FROM intel_dbs_metrics
     WHERE metric_date BETWEEN $1 AND $2`, [fromDay, toDay]);
  return rows.map(r => ({ storeId: r.store_id, day: r.day, sales: num(r.net_sales_day), pct: num(r.act_labor_pct_day) }));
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
       approved_by = NULL, approved_at = NULL, updated_by = EXCLUDED.updated_by, updated_at = NOW(),
       frozen_at = NULL, frozen_forecast = NULL, frozen_daas_pct = NULL, frozen_sched = NULL, frozen_target = NULL`,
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
// What FRS says labor actually was, role by role, for each store's newest week in the range.
const ROLE_KEYS = { crew_pct: 'crewPct', of1_labor_pct: 'daasPct', total_crew_pct: 'totalCrewPct', plan_crew_pct: 'planCrewPct',
  shift_am_hours: 'shiftAmHours', rgm_hours: 'rgmHours', total_mgmt_hours: 'mgmtHours', mgt_hours_plan: 'mgmtHoursPlan',
  total_labor_pct: 'totalLaborPct', total_labor_plan_pct: 'totalLaborPlanPct' };
async function getRoleActuals(storeIds, fromWeek, toWeek) {
  const p = getPool();
  if (!p || !storeIds.length) return {};
  const { rows } = await p.query(
    `SELECT store_id, ${D('week_start')} AS week_start, metric_key, num FROM frs_values
     WHERE row_type = 'store' AND store_id = ANY($1::text[]) AND week_start BETWEEN $2 AND $3
       AND metric_key = ANY($4::text[]) AND num IS NOT NULL
     ORDER BY week_start`, [storeIds, fromWeek, toWeek, Object.keys(ROLE_KEYS)]);
  const out = {};
  for (const r of rows) {
    // Rows come oldest first, so a newer week replaces an older one.
    if (!out[r.store_id] || out[r.store_id].weekStart !== r.week_start) out[r.store_id] = { weekStart: r.week_start };
    out[r.store_id][ROLE_KEYS[r.metric_key]] = num(r.num);
  }
  return out;
}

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

// ── Store contacts and the send log (phase 2).
const toContact = r => ({ id: r.id, storeId: r.store_id, kind: r.kind, address: r.address, label: r.label, optedOut: r.opted_out });

async function getContacts(storeIds) {
  const p = getPool();
  if (!p || !storeIds.length) return [];
  const { rows } = await p.query(
    `SELECT id, store_id, kind, address, label, opted_out FROM labor_contact WHERE store_id = ANY($1::text[]) ORDER BY id`, [storeIds]);
  return rows.map(toContact);
}

async function getContact(id) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(`SELECT id, store_id, kind, address, label, opted_out FROM labor_contact WHERE id = $1`, [id]);
  return rows[0] ? toContact(rows[0]) : null;
}

// Saving a contact again just renames it; it never clears an opt-out.
async function addContact({ storeId, kind, address, label, by }) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO labor_contact (store_id, kind, address, label, added_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (store_id, kind, address) DO UPDATE SET label = EXCLUDED.label`, [storeId, kind, address, label || null, by]);
}

async function removeContact(id) {
  const p = getPool();
  if (!p) return;
  await p.query(`DELETE FROM labor_contact WHERE id = $1`, [id]);
}

async function markOptedOut(id) {
  const p = getPool();
  if (!p) return;
  await p.query(`UPDATE labor_contact SET opted_out = TRUE WHERE id = $1`, [id]);
}

async function logSend({ weekStart, storeId, kind, address, body, ok, error, by, what = 'target' }) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO labor_send (week_start, store_id, kind, address, body, ok, error, sent_by, what) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [weekStart, storeId, kind, address, body, ok, error || null, by, what]);
}

// The latest target that went through, per store, for one week.
async function getLastSends(weekStart) {
  const p = getPool();
  if (!p) return {};
  const { rows } = await p.query(
    `SELECT DISTINCT ON (store_id) store_id, sent_at, sent_by FROM labor_send
     WHERE week_start = $1 AND ok AND what = 'target' ORDER BY store_id, sent_at DESC`, [weekStart]);
  const out = {};
  for (const r of rows) out[r.store_id] = { at: r.sent_at, by: r.sent_by };
  return out;
}

// Which of these addresses P.AI has already reached, in any week.
async function reachedBefore(addresses) {
  const p = getPool();
  if (!p || !addresses.length) return [];
  const { rows } = await p.query(`SELECT DISTINCT address FROM labor_send WHERE ok AND address = ANY($1::text[])`, [addresses]);
  return rows.map(r => r.address);
}

module.exports = {
  getContacts, getContact, addContact, removeContact, markOptedOut, logSend, getLastSends, reachedBefore,
  initLaborDB, savePlan, getPlan, getPlanPeriods, saveSettings, getSettings, latestSettings,
  freeze, thaw, saveActual, getPeriodRows, getDailyLabor, saveHs, getHs,
  getWeekRows, saveWeekRow, setApproved, getSalesHistory, getRoleActuals,
};
