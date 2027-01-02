// FRS Review tables and queries. Every function is a no-op (null / []) when
// there is no database. DATE columns come back as 'YYYY-MM-DD' strings and
// NUMERIC as JS numbers, so nothing shifts by time zone or arrives as a string.
const { getPool } = require('./db');
const { METRICS } = require('./frs-metrics');
const { normStoreId } = require('./frs-week');

const D = c => `to_char(${c}, 'YYYY-MM-DD')`;
const num = v => (v === null || v === undefined ? null : Number(v));

const toMetric = r => ({
  metricKey: r.metric_key, label: r.label, block: r.block, sort: r.sort, dir: r.dir,
  threshold: num(r.threshold), active: r.active, inputType: r.input_type,
  fiscalYear: r.fiscal_year, period: r.period,
});
const toValue = r => ({
  rowType: r.row_type, rowKey: r.row_key, storeId: r.store_id, rowOrder: r.row_order,
  metricKey: r.metric_key, num: num(r.num), text: r.txt, source: r.source,
});
const FLAG_SQL = `SELECT f.id, ${D('f.week_start')} AS week_start, f.store_id, f.metric_key, f.origin, f.status, f.follow_up_id,
  (SELECT COUNT(*)::int FROM frs_comments c WHERE c.flag_id = f.id) AS comment_count
  FROM frs_flags f`;
const toFlag = r => ({
  id: r.id, weekStart: r.week_start, storeId: r.store_id, metricKey: r.metric_key,
  origin: r.origin, status: r.status, commentCount: r.comment_count, followUpId: r.follow_up_id || null,
});
const COMMENT_COLS = `id, flag_id, author, author_name, body, written_at, imported`;
const toComment = r => ({
  id: r.id, flagId: r.flag_id, author: r.author, authorName: r.author_name,
  body: r.body, writtenAt: r.written_at, imported: r.imported,
});

async function initFrsDB() {
  const p = getPool();
  if (!p) return;
  await p.query(`CREATE TABLE IF NOT EXISTS frs_week_loads (
    id SERIAL PRIMARY KEY,
    week_start DATE NOT NULL, fiscal_year INT NOT NULL, period INT NOT NULL, week INT NOT NULL,
    kind VARCHAR(10) NOT NULL,
    file_name TEXT, loaded_by VARCHAR(50) NOT NULL,
    loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await p.query(`CREATE TABLE IF NOT EXISTS frs_values (
    week_start DATE NOT NULL, row_type VARCHAR(8) NOT NULL, row_key VARCHAR(120) NOT NULL,
    store_id VARCHAR(6), row_order INT NOT NULL DEFAULT 0,
    metric_key VARCHAR(60) NOT NULL, num NUMERIC, txt TEXT, source VARCHAR(10) NOT NULL,
    PRIMARY KEY (week_start, row_key, metric_key)
  )`);
  await p.query(`CREATE INDEX IF NOT EXISTS idx_frs_values_cell ON frs_values (store_id, metric_key, week_start DESC)`);
  await p.query(`CREATE TABLE IF NOT EXISTS frs_metrics (
    metric_key VARCHAR(60) PRIMARY KEY, label VARCHAR(80) NOT NULL, block VARCHAR(8) NOT NULL,
    sort INT NOT NULL DEFAULT 0, dir VARCHAR(8), threshold NUMERIC, active BOOLEAN NOT NULL DEFAULT TRUE,
    input_type VARCHAR(8),
    fiscal_year INT, period INT,
    created_by VARCHAR(50)
  )`);
  await p.query(`CREATE TABLE IF NOT EXISTS frs_flags (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    week_start DATE NOT NULL, store_id VARCHAR(6) NOT NULL, metric_key VARCHAR(60) NOT NULL,
    origin VARCHAR(6) NOT NULL, status VARCHAR(8) NOT NULL,
    created_by VARCHAR(50), status_by VARCHAR(50),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (week_start, store_id, metric_key)
  )`);
  await p.query(`CREATE TABLE IF NOT EXISTS frs_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    flag_id UUID NOT NULL REFERENCES frs_flags(id),
    author VARCHAR(50), author_name VARCHAR(100) NOT NULL, body TEXT NOT NULL,
    written_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), imported BOOLEAN NOT NULL DEFAULT FALSE
  )`);
  // The tracker's follow_ups.id, as text: it may be a number or a uuid there.
  await p.query(`ALTER TABLE frs_flags ADD COLUMN IF NOT EXISTS follow_up_id TEXT`);
  await p.query(`CREATE TABLE IF NOT EXISTS frs_reminders (
    week_start DATE, coach VARCHAR(100), follow_up_id TEXT,
    created_by VARCHAR(50), created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (week_start, coach)
  )`);
  // A row is claimed (id NULL) before its follow-up exists; tables made before that need the NULL allowed.
  await p.query(`ALTER TABLE frs_reminders ALTER COLUMN follow_up_id DROP NOT NULL`);
  await p.query(`CREATE TABLE IF NOT EXISTS frs_pull_attempts (
    id SERIAL PRIMARY KEY, week_start DATE NOT NULL, ok BOOLEAN NOT NULL, message TEXT,
    "by" VARCHAR(50), at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // DO NOTHING so a threshold an admin changed is never reset by a deploy.
  for (let i = 0; i < METRICS.length; i++) {
    const m = METRICS[i];
    await p.query(
      `INSERT INTO frs_metrics (metric_key, label, block, sort, dir, threshold)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (metric_key) DO NOTHING`,
      [m.key, m.label, m.block, i, m.dir || null, m.threshold === undefined ? null : m.threshold]);
  }
}

async function saveWeekLoad({ weekStart, year, period, week, kind, fileName, loadedBy }) {
  const p = getPool();
  if (!p) return null;
  await p.query(
    `INSERT INTO frs_week_loads (week_start, fiscal_year, period, week, kind, file_name, loaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [weekStart, year, period, week, kind, fileName || null, loadedBy]);
  return { weekStart, year, period, week, kind };
}

async function savePullAttempt({ weekStart, ok, message, by }) {
  const p = getPool();
  if (!p) return null;
  await p.query(`INSERT INTO frs_pull_attempts (week_start, ok, message, "by") VALUES ($1,$2,$3,$4)`,
    [weekStart, ok, message || null, by || null]);
  return { weekStart, ok };
}

async function lastPullAttempt(weekStart) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(
    `SELECT ok, message, at FROM frs_pull_attempts WHERE week_start = $1 ORDER BY at DESC, id DESC LIMIT 1`, [weekStart]);
  return rows[0] || null;
}

async function upsertValues(weekStart, values) {
  const p = getPool();
  if (!p) return null;
  // Last value wins: one statement may not touch the same row twice.
  const uniq = [...new Map(values.map(v => [`${v.rowKey}|${v.metricKey}`, v])).values()];
  const c = await p.connect();
  try {
    await c.query('BEGIN');
    for (let i = 0; i < uniq.length; i += 500) {
    const args = [];
    const rows = uniq.slice(i, i + 500).map(v => {
      args.push(weekStart, v.rowType, v.rowKey, v.storeId || null, v.rowOrder || 0,
                v.metricKey, v.num === undefined ? null : v.num, v.text === undefined ? null : v.text, v.source);
      const n = args.length;
      return `($${n - 8},$${n - 7},$${n - 6},$${n - 5},$${n - 4},$${n - 3},$${n - 2},$${n - 1},$${n})`;
    });
    await c.query(
      `INSERT INTO frs_values (week_start, row_type, row_key, store_id, row_order, metric_key, num, txt, source)
       VALUES ${rows.join(',')}
       ON CONFLICT (week_start, row_key, metric_key) DO UPDATE
       SET row_type = EXCLUDED.row_type, store_id = EXCLUDED.store_id, row_order = EXCLUDED.row_order,
           num = EXCLUDED.num, txt = EXCLUDED.txt, source = EXCLUDED.source`,
      args);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
  return { count: uniq.length };
}

async function getWeeks() {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(
    `SELECT ${D('week_start')} AS week_start, fiscal_year, period, week, kind, file_name, loaded_by, loaded_at
     FROM frs_week_loads ORDER BY week_start DESC, loaded_at DESC`);
  const out = [];
  for (const r of rows) {
    let w = out[out.length - 1];
    if (!w || w.weekStart !== r.week_start) {
      w = { weekStart: r.week_start, year: r.fiscal_year, period: r.period, week: r.week, loads: [] };
      out.push(w);
    }
    w.loads.push({ kind: r.kind, fileName: r.file_name, loadedBy: r.loaded_by, loadedAt: r.loaded_at });
  }
  return out;
}

async function getValues(weekStart) {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(
    `SELECT row_type, row_key, store_id, row_order, metric_key, num, txt, source
     FROM frs_values WHERE week_start = $1 ORDER BY row_order, row_key`, [weekStart]);
  return rows.map(toValue);
}

async function getMetrics(year, period) {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(
    `SELECT * FROM frs_metrics WHERE fiscal_year IS NULL OR (fiscal_year = $1 AND period = $2)
     ORDER BY sort, metric_key`, [year, period]);
  return rows.map(toMetric);
}

async function getMetric(key) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(`SELECT * FROM frs_metrics WHERE metric_key = $1`, [key]);
  return rows[0] ? toMetric(rows[0]) : null;
}

async function updateThreshold(key, { dir, threshold, active }) {
  const p = getPool();
  if (!p) return null;
  await p.query(`UPDATE frs_metrics SET dir = $2, threshold = $3, active = $4 WHERE metric_key = $1`,
    [key, dir || null, threshold === undefined ? null : threshold, active !== false]);
  return { key };
}

async function addPeriodColumn({ year, period, label, inputType, createdBy }) {
  const p = getPool();
  if (!p) return null;
  const slug = String(label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const key = `p_${year}_${period}_${slug}`.slice(0, 60);
  // A repeated label returns the existing column rather than a second one.
  const { rows } = await p.query(
    `INSERT INTO frs_metrics (metric_key, label, block, sort, input_type, fiscal_year, period, created_by)
     VALUES ($1,$2,'extra',(SELECT COALESCE(MAX(sort), 0) + 1 FROM frs_metrics),$3,$4,$5,$6)
     ON CONFLICT (metric_key) DO UPDATE SET label = frs_metrics.label RETURNING *`,
    [key, label, inputType, year, period, createdBy]);
  return toMetric(rows[0]);
}

// scope { year, period }: a new column belongs to that period only, as addPeriodColumn's do.
// The same key loaded in a different period becomes an every-period column, so it keeps
// its name, rule and history; a conflict changes only the scope, never anything else.
async function ensureMetric(key, label, block, scope) {
  const p = getPool();
  if (!p) return null;
  if (scope) {
    await p.query(
      `INSERT INTO frs_metrics (metric_key, label, block, sort, fiscal_year, period)
       VALUES ($1,$2,$3,(SELECT COALESCE(MAX(sort), 0) + 1 FROM frs_metrics),$4,$5)
       ON CONFLICT (metric_key) DO UPDATE SET fiscal_year = NULL, period = NULL
       WHERE frs_metrics.fiscal_year IS NOT NULL
         AND (frs_metrics.fiscal_year, frs_metrics.period) IS DISTINCT FROM (EXCLUDED.fiscal_year, EXCLUDED.period)`,
      [String(key).slice(0, 60), String(label).slice(0, 80), block, scope.year, scope.period]);
    return { key };
  }
  await p.query(
    `INSERT INTO frs_metrics (metric_key, label, block, sort)
     VALUES ($1,$2,$3,(SELECT COALESCE(MAX(sort), 0) + 1 FROM frs_metrics)) ON CONFLICT (metric_key) DO NOTHING`,
    // Cut to the column widths: label comes from file text.
    [String(key).slice(0, 60), String(label).slice(0, 80), block]);
  return { key };
}

async function getFlags(weekStart) {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(`${FLAG_SQL} WHERE f.week_start = $1 ORDER BY f.store_id, f.metric_key`, [weekStart]);
  return rows.map(toFlag);
}

async function getFlag(id) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(`${FLAG_SQL} WHERE f.id = $1`, [id]);
  return rows[0] ? toFlag(rows[0]) : null;
}

async function getOpenFlags() {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(
    `SELECT f.id, ${D('f.week_start')} AS week_start, f.store_id, f.metric_key, f.origin, f.status, f.follow_up_id,
       (SELECT COUNT(*)::int FROM frs_comments c WHERE c.flag_id = f.id) AS comment_count,
       v.num, v.txt
     FROM frs_flags f
     LEFT JOIN frs_values v ON v.week_start = f.week_start AND v.store_id = f.store_id
       AND v.metric_key = f.metric_key AND v.row_type = 'store'
     WHERE f.status = 'waiting' ORDER BY f.week_start DESC, f.store_id, f.metric_key`);
  return rows.map(r => ({ ...toFlag(r), num: num(r.num), text: r.txt }));
}

async function insertFlag({ weekStart, storeId, metricKey, origin, status, by }) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(
    `INSERT INTO frs_flags (week_start, store_id, metric_key, origin, status, created_by, status_by)
     VALUES ($1,$2,$3,$4,$5,$6,$6)
     ON CONFLICT (week_start, store_id, metric_key) DO UPDATE SET updated_at = NOW() RETURNING id`,
    [weekStart, storeId, metricKey, origin, status, by || null]);
  return getFlag(rows[0].id);
}

// A flag with comments is never deleted: the guard is in the SQL, not the caller.
async function deleteFlags(ids) {
  const p = getPool();
  if (!p || !ids || !ids.length) return 0;
  const res = await p.query(
    `DELETE FROM frs_flags WHERE id = ANY($1::uuid[])
     AND NOT EXISTS (SELECT 1 FROM frs_comments c WHERE c.flag_id = frs_flags.id)`, [ids]);
  return res.rowCount;
}

async function setFlagStatus(id, status, by) {
  const p = getPool();
  if (!p) return null;
  await p.query(`UPDATE frs_flags SET status = $2, status_by = $3, updated_at = NOW() WHERE id = $1`,
    [id, status, by || null]);
  return getFlag(id);
}

// Only onto a flag with none, so two concurrent sends cannot both stick. False if it already had one.
async function setFlagFollowUp(id, followUpId) {
  const p = getPool();
  if (!p) return false;
  const res = await p.query(
    `UPDATE frs_flags SET follow_up_id = $2, updated_at = NOW() WHERE id = $1 AND follow_up_id IS NULL`, [id, followUpId]);
  return res.rowCount > 0;
}

// Forget a follow-up id, only if it is still the one that was completed.
async function clearFlagFollowUp(id, followUpId) {
  const p = getPool();
  if (!p) return false;
  const res = await p.query(
    `UPDATE frs_flags SET follow_up_id = NULL, updated_at = NOW() WHERE id = $1 AND follow_up_id = $2`, [id, followUpId]);
  return res.rowCount > 0;
}

async function getReminder(weekStart, coach) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(`SELECT follow_up_id FROM frs_reminders WHERE week_start = $1 AND coach = $2`, [weekStart, coach]);
  return rows[0] ? { weekStart, coach, followUpId: rows[0].follow_up_id } : null;
}

async function getRemindedCoaches(weekStart) {
  const p = getPool();
  if (!p) return [];
  return (await p.query(`SELECT coach FROM frs_reminders WHERE week_start = $1`, [weekStart])).rows.map(r => r.coach);
}

// Claim a coach's reminder for the week before its follow-up exists. False if
// someone already has: that coach counts as reminded.
async function claimReminder({ weekStart, coach, by }) {
  const p = getPool();
  if (!p) return false;
  const res = await p.query(
    `INSERT INTO frs_reminders (week_start, coach, created_by) VALUES ($1,$2,$3)
     ON CONFLICT (week_start, coach) DO NOTHING`, [weekStart, coach, by || null]);
  return res.rowCount > 0;
}

async function setReminderFollowUp(weekStart, coach, followUpId) {
  const p = getPool();
  if (!p) return null;
  await p.query(`UPDATE frs_reminders SET follow_up_id = $3 WHERE week_start = $1 AND coach = $2`, [weekStart, coach, followUpId]);
  return { weekStart, coach, followUpId };
}

async function deleteReminder(weekStart, coach) {
  const p = getPool();
  if (!p) return 0;
  return (await p.query(`DELETE FROM frs_reminders WHERE week_start = $1 AND coach = $2`, [weekStart, coach])).rowCount;
}

async function addComment({ flagId, author, authorName, body, writtenAt, imported }) {
  const p = getPool();
  if (!p) return null;
  const { rows } = await p.query(
    `INSERT INTO frs_comments (flag_id, author, author_name, body, written_at, imported)
     VALUES ($1,$2,$3,$4,COALESCE($5, NOW()),$6) RETURNING ${COMMENT_COLS}`,
    [flagId, author || null, authorName, body, writtenAt || null, !!imported]);
  return toComment(rows[0]);
}

// Every comment on a week's flags, to tell which of a workbook's are already here.
async function getWeekComments(weekStart) {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(
    `SELECT c.flag_id, c.body FROM frs_comments c JOIN frs_flags f ON f.id = c.flag_id WHERE f.week_start = $1`, [weekStart]);
  return rows.map(r => ({ flagId: r.flag_id, body: r.body }));
}

async function countImportedComments(weekStart) {
  const p = getPool();
  if (!p) return 0;
  const { rows } = await p.query(
    `SELECT COUNT(*)::int AS n FROM frs_comments c JOIN frs_flags f ON f.id = c.flag_id
     WHERE c.imported = TRUE AND f.week_start = $1`, [weekStart]);
  return rows[0].n;
}

async function getCellHistory(storeId, metricKey, limit) {
  const p = getPool();
  if (!p) return [];
  const { rows } = await p.query(
    `SELECT ${D('v.week_start')} AS week_start, l.fiscal_year, l.period, l.week, v.num, v.txt
     FROM frs_values v
     JOIN (SELECT DISTINCT ON (week_start) week_start, fiscal_year, period, week
           FROM frs_week_loads ORDER BY week_start, loaded_at DESC) l ON l.week_start = v.week_start
     WHERE v.store_id = $1 AND v.metric_key = $2 AND v.row_type = 'store'
     ORDER BY v.week_start DESC LIMIT $3`, [storeId, metricKey, limit]);
  const flags = (await p.query(`${FLAG_SQL} WHERE f.store_id = $1 AND f.metric_key = $2`, [storeId, metricKey])).rows.map(toFlag);
  const ids = flags.map(f => f.id);
  const comments = ids.length
    ? (await p.query(`SELECT ${COMMENT_COLS} FROM frs_comments WHERE flag_id = ANY($1::uuid[]) ORDER BY written_at`, [ids])).rows.map(toComment)
    : [];
  return rows.map(r => {
    const flag = flags.find(f => f.weekStart === r.week_start) || null;
    return {
      weekStart: r.week_start, year: r.fiscal_year, period: r.period, week: r.week,
      num: num(r.num), text: r.txt, flag,
      comments: flag ? comments.filter(c => c.flagId === flag.id) : [],
    };
  });
}

// Every comment, newest first, with its cell. storeIds null = every store. One row more
// than asked for says there is another page. written_at comes back as text with its
// microseconds; `before` + `beforeId` (the last row's) page on the same order as the
// sort, so comments sharing one instant are neither skipped nor repeated.
async function getCommentHistory({ storeIds = null, before, beforeId, limit } = {}) {
  const p = getPool();
  if (!p || (storeIds && !storeIds.length)) return { comments: [], more: false };
  const n = Math.min(Number.isInteger(limit) && limit > 0 ? limit : 100, 200);
  const args = [], where = [];
  if (storeIds) { args.push(storeIds); where.push(`f.store_id = ANY($${args.length})`); }
  if (before && beforeId) { args.push(before, beforeId); where.push(`(c.written_at, c.id) < ($${args.length - 1}, $${args.length})`); }
  else if (before) { args.push(before); where.push(`c.written_at < $${args.length}`); }
  args.push(n + 1);
  const { rows } = await p.query(
    `SELECT c.id, c.flag_id, ${D('f.week_start')} AS week_start, f.store_id, f.metric_key, f.status,
       c.author_name, c.body, c.imported,
       to_char(c.written_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS written_at
     FROM frs_comments c JOIN frs_flags f ON f.id = c.flag_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY c.written_at DESC, c.id DESC LIMIT $${args.length}`, args);
  return {
    comments: rows.slice(0, n).map(r => ({
      id: r.id, flagId: r.flag_id, weekStart: r.week_start, storeId: r.store_id, metricKey: r.metric_key, status: r.status,
      authorName: r.author_name, body: r.body, writtenAt: r.written_at, imported: r.imported,
    })),
    more: rows.length > n,
  };
}

async function getAssignments() {
  const p = getPool();
  if (!p) return {};
  const { rows } = await p.query(`SELECT store_id, store_name, area_coach, region_coach, vp FROM store_assignments`);
  const out = {};
  for (const r of rows) {
    const id = normStoreId(r.store_id);
    // store_id carries the normalised id too: access checks read it, not the key.
    if (id) out[id] = { ...r, store_id: id };
  }
  return out;
}

// Latest Win Score on or before weekEnd per store. Ordered oldest first so the
// newest wins even when two raw ids normalise to one store.
async function getWinScores(weekEnd) {
  const p = getPool();
  if (!p) return {};
  const { rows } = await p.query(
    `SELECT store_id, win_score FROM smg_win_scores
     WHERE period_end_date <= $1 AND win_score IS NOT NULL ORDER BY period_end_date`, [weekEnd]);
  const out = {};
  for (const r of rows) {
    const id = normStoreId(r.store_id);
    if (id) out[id] = Number(r.win_score);
  }
  return out;
}

// ── One-time tidy of the columns the shared workbook brought in. Counts first; with
// write it changes data, all in one transaction. Safe to run again: a second run finds nothing.
// scale: the workbook held these as fractions of 1, P.AI holds whole percents.
const TIDY_MERGE = [
  { from: 'x_bottom_otd_ptd', to: 'otd', label: 'OTD PTD' },
  { from: 'x_bottom_prod_time_ptd', to: 'avg_prod_time', label: 'Prod Time PTD' },
  { from: 'x_bottom_win_ptd', to: 'win_score', label: 'WIN PTD', scale: true },
  { from: 'x_bottom_hutbot_ptd', to: 'hutbot_on_time_pct', label: 'HutBot PTD', scale: true },
];
const TIDY_KEEP = ['x_top_handbook_pending', 'x_top_i_9_pending', 'x_bottom_deposits_in_transit']; // become fill-in columns
const TIDY_DROP = ['x_top_schedule_checker']; // the Labor page has it
const FILLED = '(b.num IS NOT NULL OR b.txt IS NOT NULL)';
const TWIN_VALUE = `SELECT 1 FROM frs_values b WHERE b.week_start = x.week_start AND b.row_key = x.row_key AND b.metric_key = $2 AND ${FILLED}`;
// A flag on this very cell: its number must stay, or the cell can no longer be opened or answered.
const CELL_FLAG = `SELECT 1 FROM frs_flags f WHERE f.metric_key = v.metric_key AND f.week_start = v.week_start AND f.store_id = v.store_id`;
const LEFT = `SELECT 1 FROM frs_values v WHERE v.metric_key = $1 UNION ALL SELECT 1 FROM frs_flags f WHERE f.metric_key = $1`;
const TWIN_FLAG = `SELECT 1 FROM frs_flags t WHERE t.week_start = f.week_start AND t.store_id = f.store_id AND t.metric_key = $2`;

async function tidyColumns(write) {
  const p = getPool();
  if (!p) return null;
  const c = await p.connect();
  const n = async (sql, args) => (await c.query(sql, args)).rows[0].n;
  try {
    await c.query('BEGIN');
    const merged = [];
    for (const m of TIDY_MERGE) {
      const a = [m.from, m.to];
      const r = {
        from: m.from, to: m.to, label: m.label,
        valuesMoved: await n(`SELECT COUNT(*)::int AS n FROM frs_values x WHERE x.metric_key = $1 AND NOT EXISTS (${TWIN_VALUE})`, a),
        valuesKept: await n(`SELECT COUNT(*)::int AS n FROM frs_values x WHERE x.metric_key = $1 AND EXISTS (${TWIN_VALUE})`, a),
        flagsMoved: await n(`SELECT COUNT(*)::int AS n FROM frs_flags f WHERE f.metric_key = $1 AND NOT EXISTS (${TWIN_FLAG})`, a),
        flagsLeft: await n(`SELECT COUNT(*)::int AS n FROM frs_flags f WHERE f.metric_key = $1 AND EXISTS (${TWIN_FLAG})`, a),
      };
      merged.push(r);
      if (!write) continue;
      // P.AI's own number stays where it has one; an empty cell takes the workbook's.
      await c.query(
        `INSERT INTO frs_values (week_start, row_type, row_key, store_id, row_order, metric_key, num, txt, source)
         SELECT x.week_start, x.row_type, x.row_key, x.store_id, x.row_order, $2,
                CASE WHEN $3::boolean AND ABS(x.num) <= 1.5 THEN x.num * 100 ELSE x.num END, x.txt, x.source
         FROM frs_values x WHERE x.metric_key = $1
         ON CONFLICT (week_start, row_key, metric_key) DO UPDATE SET num = EXCLUDED.num, txt = EXCLUDED.txt, source = EXCLUDED.source
         WHERE frs_values.num IS NULL AND frs_values.txt IS NULL`, [m.from, m.to, !!m.scale]);
      // The flag keeps its id, so its comments and follow-up go with it.
      await c.query(`UPDATE frs_flags f SET metric_key = $2, updated_at = NOW() WHERE f.metric_key = $1 AND NOT EXISTS (${TWIN_FLAG})`, a);
      // After the flags have moved: a flag that could not move keeps its number, so its cell still opens.
      await c.query(`DELETE FROM frs_values v WHERE v.metric_key = $1 AND NOT EXISTS (${CELL_FLAG})`, [m.from]);
      await c.query(`UPDATE frs_metrics SET label = $2 WHERE metric_key = $1`, [m.to, m.label]);
      // The old column goes only once nothing is left in it.
      await c.query(`DELETE FROM frs_metrics WHERE metric_key = $1 AND NOT EXISTS (${LEFT})`, [m.from]);
    }
    const madeFillIn = await n(`SELECT COUNT(*)::int AS n FROM frs_metrics WHERE metric_key = ANY($1) AND input_type IS NULL`, [TIDY_KEEP]);
    const dropValues = await n(`SELECT COUNT(*)::int AS n FROM frs_values v WHERE v.metric_key = ANY($1) AND NOT EXISTS (${CELL_FLAG})`, [TIDY_DROP]);
    const dropFlags = await n(`SELECT COUNT(*)::int AS n FROM frs_flags WHERE metric_key = ANY($1)`, [TIDY_DROP]);
    if (write) {
      // A column that holds any text becomes a text box, so nothing typed there is hidden or lost.
      await c.query(
        `UPDATE frs_metrics m SET fiscal_year = NULL, period = NULL,
           input_type = CASE WHEN EXISTS (SELECT 1 FROM frs_values v WHERE v.metric_key = m.metric_key AND v.txt IS NOT NULL) THEN 'text' ELSE 'number' END
         WHERE m.metric_key = ANY($1) AND m.input_type IS NULL`, [TIDY_KEEP]);
      // A flagged cell keeps its number and its column: a comment must not lose what it was about.
      await c.query(
        `DELETE FROM frs_values v WHERE v.metric_key = ANY($1) AND NOT EXISTS (${CELL_FLAG})`, [TIDY_DROP]);
      await c.query(
        `DELETE FROM frs_metrics m WHERE m.metric_key = ANY($1)
           AND NOT EXISTS (SELECT 1 FROM frs_values v WHERE v.metric_key = m.metric_key)
           AND NOT EXISTS (SELECT 1 FROM frs_flags f WHERE f.metric_key = m.metric_key)`, [TIDY_DROP]);
    }
    await c.query(write ? 'COMMIT' : 'ROLLBACK');
    return { written: !!write, merged, madeFillIn, dropValues, dropFlags };
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

module.exports = {
  tidyColumns, initFrsDB, saveWeekLoad, savePullAttempt, lastPullAttempt, upsertValues, getWeeks, getValues,
  getMetrics, getMetric, updateThreshold, addPeriodColumn, ensureMetric,
  getFlags, getFlag, getOpenFlags, insertFlag, deleteFlags, setFlagStatus,
  setFlagFollowUp, clearFlagFollowUp, getReminder, getRemindedCoaches, claimReminder, setReminderFollowUp, deleteReminder,
  addComment, getWeekComments, countImportedComments, getCellHistory, getCommentHistory, getAssignments, getWinScores,
};
