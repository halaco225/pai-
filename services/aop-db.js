// AOP Tracker tables and queries. Like labor-db: every function is a no-op
// (null / []) when there is no database, DATE comes back as 'YYYY-MM-DD' and
// NUMERIC as a JS number.
const { getPool } = require('./db');
const { normStoreId } = require('./frs-week');

const D = c => `to_char(${c}, 'YYYY-MM-DD')`;
const num = v => (v === null || v === undefined ? null : Number(v));

async function initAopDB() {
  const p = getPool();
  if (!p) return;
  await p.query(`CREATE TABLE IF NOT EXISTS aop_config (
    fiscal_year INT PRIMARY KEY, config JSONB NOT NULL,
    updated_by VARCHAR(50), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await p.query(`CREATE TABLE IF NOT EXISTS aop_goals (
    store_id VARCHAR(6) NOT NULL, fiscal_year INT NOT NULL, period INT NOT NULL, metric VARCHAR(20) NOT NULL,
    goal NUMERIC, focus BOOLEAN NOT NULL DEFAULT FALSE, tactics TEXT,
    updated_by VARCHAR(50), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (store_id, fiscal_year, period, metric)
  )`);
  await p.query(`CREATE TABLE IF NOT EXISTS aop_actuals (
    store_id VARCHAR(6) NOT NULL, week_start DATE NOT NULL, metric VARCHAR(20) NOT NULL,
    value NUMERIC, weight NUMERIC, source VARCHAR(12),
    pulled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_by VARCHAR(50),
    PRIMARY KEY (store_id, week_start, metric)
  )`);
}

async function getConfig(year) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(`SELECT config FROM aop_config WHERE fiscal_year = $1`, [year]);
  return rows[0] ? rows[0].config : null;
}

async function saveConfig(year, config, by) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO aop_config (fiscal_year, config, updated_by) VALUES ($1, $2::jsonb, $3::varchar)
     ON CONFLICT (fiscal_year) DO UPDATE SET config = EXCLUDED.config, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [year, JSON.stringify(config), by]);
}

async function getGoals(storeIds, year) {
  const p = getPool();
  if (!p || !storeIds.length) return [];
  const { rows } = await p.query(
    `SELECT store_id, period, metric, goal, focus, tactics FROM aop_goals
     WHERE store_id = ANY($1::text[]) AND fiscal_year = $2 ORDER BY store_id, period, metric`, [storeIds, year]);
  return rows.map(r => ({ storeId: r.store_id, period: r.period, metric: r.metric, goal: num(r.goal), focus: r.focus, tactics: r.tactics }));
}

async function saveGoal({ storeId, year, period, metric, goal, focus, tactics, by }) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO aop_goals (store_id, fiscal_year, period, metric, goal, focus, tactics, updated_by)
     VALUES ($1, $2, $3, $4, $5::numeric, $6::boolean, $7, $8::varchar)
     ON CONFLICT (store_id, fiscal_year, period, metric) DO UPDATE SET
       goal = EXCLUDED.goal, focus = EXCLUDED.focus, tactics = EXCLUDED.tactics,
       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [storeId, year, period, metric, goal ?? null, !!focus, tactics ?? null, by]);
}

async function deleteGoal({ storeId, year, period, metric }) {
  const p = getPool();
  if (!p) return;
  await p.query(`DELETE FROM aop_goals WHERE store_id = $1 AND fiscal_year = $2 AND period = $3 AND metric = $4`, [storeId, year, period, metric]);
}

async function getActuals(storeIds, fromWeek, toWeek) {
  const p = getPool();
  if (!p || !storeIds.length) return [];
  const { rows } = await p.query(
    `SELECT store_id, ${D('week_start')} AS week_start, metric, value, weight, source, pulled_at FROM aop_actuals
     WHERE store_id = ANY($1::text[]) AND week_start BETWEEN $2 AND $3 ORDER BY week_start, store_id, metric`,
    [storeIds, fromWeek, toWeek]);
  return rows.map(r => ({ storeId: r.store_id, weekStart: r.week_start, metric: r.metric, value: num(r.value), weight: num(r.weight), source: r.source, pulledAt: r.pulled_at }));
}

async function saveActual({ storeId, weekStart, metric, value, weight, source, by }) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO aop_actuals (store_id, week_start, metric, value, weight, source, updated_by)
     VALUES ($1, $2::date, $3, $4::numeric, $5::numeric, $6::varchar, $7::varchar)
     ON CONFLICT (store_id, week_start, metric) DO UPDATE SET
       value = EXCLUDED.value, weight = EXCLUDED.weight, source = EXCLUDED.source,
       updated_by = EXCLUDED.updated_by, pulled_at = NOW()`,
    [storeId, weekStart, metric, value ?? null, weight ?? null, source ?? null, by]);
}

// Period-to-date Win Score rows, one per store per SMG period end. smg_win_scores
// holds ids in other shapes, so filter after normalising (as frs-db.getWinScores does).
async function getWinPeriods(storeIds, fromDate, toDate) {
  const p = getPool();
  if (!p || !storeIds.length) return [];
  const { rows } = await p.query(
    `SELECT store_id, ${D('period_end_date')} AS period_end, win_score, survey_count FROM smg_win_scores
     WHERE period_end_date BETWEEN $1 AND $2 AND win_score IS NOT NULL ORDER BY period_end_date`, [fromDate, toDate]);
  const want = new Set(storeIds);
  const out = [];
  for (const r of rows) {
    const id = normStoreId(r.store_id);
    if (id && want.has(id)) out.push({ storeId: id, periodEnd: r.period_end, value: Number(r.win_score), weight: num(r.survey_count) });
  }
  return out;
}

// Copy each store's latest Win Score (period end on or after weekStart) into
// aop_actuals for that week, so the weekly view keeps the as-of-that-week figure.
async function snapshotWin(weekStart) {
  const p = getPool();
  if (!p) return;
  await p.query(
    `INSERT INTO aop_actuals (store_id, week_start, metric, value, weight, source, updated_by)
     SELECT DISTINCT ON (sid) sid, $1::date, 'win', win_score, survey_count, 'smg', 'snapshot' FROM (
       SELECT lpad((regexp_match(store_id, '^\\s*(?:S|1P)?(\\d{5,6})(?!\\d)', 'i'))[1], 6, '0') AS sid,
              win_score, survey_count, period_end_date
       FROM smg_win_scores WHERE period_end_date >= $1::date AND win_score IS NOT NULL) w
     WHERE sid IS NOT NULL ORDER BY sid, period_end_date DESC
     ON CONFLICT (store_id, week_start, metric) DO UPDATE SET
       value = EXCLUDED.value, weight = EXCLUDED.weight, source = EXCLUDED.source,
       updated_by = EXCLUDED.updated_by, pulled_at = NOW()`, [weekStart]);
}

module.exports = { initAopDB, getConfig, saveConfig, getGoals, saveGoal, deleteGoal, getActuals, saveActual, getWinPeriods, snapshotWin };
