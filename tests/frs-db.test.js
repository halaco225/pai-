// No database here: the pool is a mock, so these check the SQL text and the
// shaping of rows, not Postgres itself.
jest.mock('../services/db', () => ({ getPool: jest.fn() }));
const { getPool } = require('../services/db');
const frs = require('../services/frs-db');

let q;
const sqls = () => q.mock.calls.map(c => c[0]);
beforeEach(() => {
  q = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  getPool.mockReturnValue({ query: q });
});

test('initFrsDB creates the seven tables and seeds without resetting thresholds', async () => {
  await frs.initFrsDB();
  for (const t of ['frs_week_loads', 'frs_values', 'frs_metrics', 'frs_flags', 'frs_comments', 'frs_reminders', 'frs_pull_attempts']) {
    expect(sqls().some(s => s.includes(`CREATE TABLE IF NOT EXISTS ${t}`))).toBe(true);
  }
  expect(sqls()).toContain('ALTER TABLE frs_flags ADD COLUMN IF NOT EXISTS follow_up_id TEXT');
  expect(sqls().some(s => s.includes('ON CONFLICT (metric_key) DO NOTHING'))).toBe(true);
});

// On an existing database DO NOTHING inserts only the new key; the rows above it
// keep the sorts they were seeded with, so it lands right after Avg Make Time.
test('initFrsDB seeds avg_prod_time without disturbing the rows before it', async () => {
  const { METRICS } = require('../services/frs-metrics');
  await frs.initFrsDB();
  const seeds = q.mock.calls.filter(c => /INSERT INTO frs_metrics/.test(c[0]));
  expect(seeds.every(c => c[0].includes('ON CONFLICT (metric_key) DO NOTHING'))).toBe(true);
  const at = seeds.findIndex(c => c[1][0] === 'avg_prod_time');
  expect(seeds[at][1]).toEqual(['avg_prod_time', 'Avg Prod Time', 'bottom', at, null, null]);
  expect(seeds[at - 1][1].slice(0, 4)).toEqual(['avg_make_time', 'Avg Make Time', 'bottom', at - 1]);
  // Every row before it is seeded exactly as it was before the new row existed.
  expect(seeds.slice(0, at).map(c => c[1][3])).toEqual(METRICS.slice(0, at).map((_, i) => i));
});

test('claimReminder is false when the coach already has a row', async () => {
  q.mockResolvedValueOnce({ rows: [], rowCount: 0 });
  await expect(frs.claimReminder({ weekStart: '2026-12-15', coach: 'Coach A', by: 'u' })).resolves.toBe(false);
  expect(q.mock.calls[0][0]).toContain('ON CONFLICT (week_start, coach) DO NOTHING');
  q.mockResolvedValueOnce({ rows: [], rowCount: 1 });
  await expect(frs.claimReminder({ weekStart: '2026-12-15', coach: 'Coach A', by: 'u' })).resolves.toBe(true);
});

test('setFlagFollowUp only fills an empty id and says whether it did', async () => {
  await expect(frs.setFlagFollowUp('f1', '9')).resolves.toBe(false);
  expect(q.mock.calls[0][0]).toContain('follow_up_id IS NULL');
  q.mockResolvedValueOnce({ rows: [], rowCount: 1 });
  await expect(frs.setFlagFollowUp('f1', '9')).resolves.toBe(true);
});

test('clearFlagFollowUp clears only the id that was completed', async () => {
  await frs.clearFlagFollowUp('f1', '9');
  expect(q.mock.calls[0]).toEqual([expect.stringContaining('follow_up_id = NULL'), ['f1', '9']]);
  expect(q.mock.calls[0][0]).toContain('AND follow_up_id = $2');
});

test('deleteFlags cannot delete a flag that has comments', async () => {
  await frs.deleteFlags(['a']);
  expect(q.mock.calls[0][0]).toMatch(/NOT EXISTS[\s\S]*frs_comments/);
});

test('ensureMetric cuts the key to 60 and the label to 80, the column widths', async () => {
  await frs.ensureMetric('x_top_' + 'k'.repeat(100), 'L'.repeat(200), 'top');
  const [key, label, block] = q.mock.calls[0][1];
  expect([key.length, label.length, block]).toEqual([60, 80, 'top']);
});

test('ensureMetric with a period scope writes fiscal_year and period; another period widens it to every period', async () => {
  await frs.ensureMetric('x_extra_cheese', 'Cheese', 'extra', { year: 2026, period: 13 });
  const [sql, args] = q.mock.calls[0];
  expect(sql).toBe(
    `INSERT INTO frs_metrics (metric_key, label, block, sort, fiscal_year, period)
       VALUES ($1,$2,$3,(SELECT COALESCE(MAX(sort), 0) + 1 FROM frs_metrics),$4,$5)
       ON CONFLICT (metric_key) DO UPDATE SET fiscal_year = NULL, period = NULL
       WHERE frs_metrics.fiscal_year IS NOT NULL
         AND (frs_metrics.fiscal_year, frs_metrics.period) IS DISTINCT FROM (EXCLUDED.fiscal_year, EXCLUDED.period)`);
  // A conflict touches nothing but the scope: no label, rule, sort, block or input type.
  expect(sql.split('DO UPDATE SET')[1]).not.toMatch(/label|dir|threshold|sort|block|input_type|active/);
  expect(args).toEqual(['x_extra_cheese', 'Cheese', 'extra', 2026, 13]);
});

test('ensureMetric without a scope runs the same SQL as before', async () => {
  await frs.ensureMetric('x_top_a', 'A', 'top');
  expect(q.mock.calls[0]).toEqual([
    `INSERT INTO frs_metrics (metric_key, label, block, sort)
     VALUES ($1,$2,$3,(SELECT COALESCE(MAX(sort), 0) + 1 FROM frs_metrics)) ON CONFLICT (metric_key) DO NOTHING`,
    ['x_top_a', 'A', 'top'],
  ]);
});

test('insertFlag SQL carries the ON CONFLICT clause', async () => {
  q.mockResolvedValueOnce({ rows: [{ id: 'f1' }] }).mockResolvedValueOnce({ rows: [] });
  await frs.insertFlag({ weekStart: '2026-12-15', storeId: '000001', metricKey: 'x', origin: 'auto', status: 'waiting', by: 'u' });
  expect(q.mock.calls[0][0]).toContain('ON CONFLICT (week_start, store_id, metric_key)');
});

test('no pool: reads are empty and init does not throw', async () => {
  getPool.mockReturnValue(null);
  await expect(frs.getValues('2026-12-15')).resolves.toEqual([]);
  await expect(frs.initFrsDB()).resolves.toBeUndefined();
  await expect(frs.getFlag('x')).resolves.toBeNull();
});

test('getAssignments keys on the normalised store id and skips bad ones', async () => {
  q.mockResolvedValueOnce({ rows: [{ store_id: 'S039382', store_name: 'A' }, { store_id: 'junk', store_name: 'B' }] });
  const a = await frs.getAssignments();
  expect(Object.keys(a)).toEqual(['039382']);
  expect(a['039382'].store_id).toBe('039382');
});

test('getWinScores: latest on or before the week end, keyed on the normalised id', async () => {
  q.mockResolvedValueOnce({ rows: [{ store_id: '1P039382', win_score: '70.5' }, { store_id: 'S039382', win_score: '81' }, { store_id: 'junk', win_score: '9' }] });
  expect(await frs.getWinScores('2026-12-21')).toEqual({ '039382': 81 });
  expect(q.mock.calls[0][0]).toMatch(/period_end_date <= \$1[\s\S]*ORDER BY period_end_date/);
  expect(q.mock.calls[0][1]).toEqual(['2026-12-21']);
  getPool.mockReturnValue(null);
  await expect(frs.getWinScores('2026-12-21')).resolves.toEqual({});
});

test('getMetric returns one metric or null', async () => {
  q.mockResolvedValueOnce({ rows: [{ metric_key: 'm', label: 'M', block: 'top', sort: 0, dir: null, threshold: null, active: true, input_type: null, fiscal_year: null, period: null }] });
  expect((await frs.getMetric('m')).metricKey).toBe('m');
  expect(await frs.getMetric('none')).toBeNull();
});

test('NUMERIC strings come back as numbers', async () => {
  q.mockResolvedValueOnce({ rows: [{ row_type: 'store', row_key: 'k', store_id: '000001', row_order: 0, metric_key: 'm', num: '12.5', txt: null, source: 'frs' }] });
  expect((await frs.getValues('2026-12-15'))[0].num).toBe(12.5);
  q.mockResolvedValueOnce({ rows: [{ metric_key: 'm', label: 'M', block: 'top', sort: 0, dir: 'below', threshold: '47', active: true, input_type: null, fiscal_year: null, period: null }] });
  expect((await frs.getMetrics(2026, 12))[0].threshold).toBe(47);
});

test('getFlag and getOpenFlags are camelCase', async () => {
  const row = { id: 'f1', week_start: '2026-12-15', store_id: '000001', metric_key: 'm', origin: 'auto', status: 'waiting', comment_count: 2, follow_up_id: '55' };
  q.mockResolvedValueOnce({ rows: [row] });
  expect(await frs.getFlag('f1')).toEqual({ id: 'f1', weekStart: '2026-12-15', storeId: '000001', metricKey: 'm', origin: 'auto', status: 'waiting', commentCount: 2, followUpId: '55' });
  q.mockResolvedValueOnce({ rows: [{ ...row, num: '3', txt: null }] });
  const [o] = await frs.getOpenFlags();
  expect(o).toMatchObject({ weekStart: '2026-12-15', commentCount: 2, num: 3, text: null });
});

describe('upsertValues', () => {
  let c;
  const v = (i, k = `k${i}`) => ({ rowType: 'store', rowKey: k, storeId: '000001', rowOrder: i, metricKey: 'm', num: i, source: 'frs' });
  beforeEach(() => {
    c = { query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() };
    getPool.mockReturnValue({ query: q, connect: jest.fn().mockResolvedValue(c) });
  });

  test('batches 500 rows per statement inside one transaction', async () => {
    await frs.upsertValues('2026-12-15', Array.from({ length: 501 }, (_, i) => v(i)));
    const s = c.query.mock.calls.map(x => x[0]);
    expect(s[0]).toBe('BEGIN');
    expect(s[3]).toBe('COMMIT');
    expect(c.query.mock.calls[1][1]).toHaveLength(500 * 9);
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  test('duplicate (rowKey, metricKey) collapses to one row, last value wins', async () => {
    await frs.upsertValues('2026-12-15', [v(1, 'dup'), v(2, 'dup')]);
    const args = c.query.mock.calls[1][1];
    expect(args).toHaveLength(9);
    expect(args[6]).toBe(2);
  });

  test('a failing batch rolls back, releases the client and rejects', async () => {
    c.query.mockImplementation(async sql => { if (/INSERT/.test(sql)) throw new Error('boom'); return { rows: [] }; });
    await expect(frs.upsertValues('2026-12-15', [v(1)])).rejects.toThrow('boom');
    expect(c.query.mock.calls.map(x => x[0])).toContain('ROLLBACK');
    expect(c.release).toHaveBeenCalledTimes(1);
  });
});

test('countImportedComments counts imported comments of one week; 0 with no pool', async () => {
  q.mockResolvedValueOnce({ rows: [{ n: 7 }] });
  expect(await frs.countImportedComments('2026-12-01')).toBe(7);
  expect(q.mock.calls[0][0]).toMatch(/imported = TRUE[\s\S]*f\.week_start = \$1/);
  expect(q.mock.calls[0][1]).toEqual(['2026-12-01']);
  getPool.mockReturnValue(null);
  expect(await frs.countImportedComments('2026-12-01')).toBe(0);
});

describe('getCommentHistory', () => {
  const row = (n, over = {}) => ({
    id: `c${n}`, flag_id: 'f1', week_start: '2026-12-15', store_id: '000001', metric_key: 'rgm_hours', status: 'answered',
    author_name: 'Coach A', body: `note ${n}`, written_at: `2026-12-2${n}T10:00:00.000000Z`, imported: false, ...over,
  });

  test('newest first, joined to its flag, camelCase, no username', async () => {
    q.mockResolvedValueOnce({ rows: [row(2), row(1, { imported: true })] });
    const r = await frs.getCommentHistory({ storeIds: null });
    expect(q.mock.calls[0][0]).toMatch(/FROM frs_comments c JOIN frs_flags f ON f\.id = c\.flag_id/);
    expect(q.mock.calls[0][0]).toMatch(/ORDER BY c\.written_at DESC/);
    expect(q.mock.calls[0][0]).not.toMatch(/ANY|WHERE/);
    expect(r.more).toBe(false);
    expect(r.comments[0]).toEqual({
      id: 'c2', flagId: 'f1', weekStart: '2026-12-15', storeId: '000001', metricKey: 'rgm_hours', status: 'answered',
      authorName: 'Coach A', body: 'note 2', writtenAt: '2026-12-22T10:00:00.000000Z', imported: false,
    });
    expect(r.comments[1].imported).toBe(true);
  });

  test('stores are filtered in SQL with a parameter, never by string', async () => {
    await frs.getCommentHistory({ storeIds: ['000001', '000002'] });
    expect(q.mock.calls[0][0]).toMatch(/f\.store_id = ANY\(\$1\)/);
    expect(q.mock.calls[0][1][0]).toEqual(['000001', '000002']);
  });

  test('an empty store list returns nothing and does not query', async () => {
    expect(await frs.getCommentHistory({ storeIds: [] })).toEqual({ comments: [], more: false });
    expect(q).not.toHaveBeenCalled();
  });

  test('before pages with a strict less-than on written_at', async () => {
    await frs.getCommentHistory({ storeIds: null, before: '2026-12-20T00:00:00.000000Z' });
    expect(q.mock.calls[0][0]).toMatch(/c\.written_at < \$1/);
    expect(q.mock.calls[0][1][0]).toBe('2026-12-20T00:00:00.000000Z');
  });

  test('limit is capped at 200, defaults to 100, and one extra row says there is more', async () => {
    await frs.getCommentHistory({ storeIds: null, limit: 5000 });
    expect(q.mock.calls[0][1]).toEqual([201]);
    await frs.getCommentHistory({ storeIds: null });
    expect(q.mock.calls[1][1]).toEqual([101]);
    q.mockResolvedValueOnce({ rows: [row(3), row(2), row(1)] });
    const r = await frs.getCommentHistory({ storeIds: null, limit: 2 });
    expect(r.comments.map(c => c.id)).toEqual(['c3', 'c2']);
    expect(r.more).toBe(true);
  });

  // A fake pool that runs the page's WHERE and ORDER over a list, from the SQL text and its args.
  test('three comments at one instant: page size 2 then the rest, none skipped or repeated', async () => {
    const T = '2026-12-22T10:00:00.000000Z';
    const all = [row(1, { id: 'a1', written_at: T }), row(2, { id: 'b2', written_at: T }), row(3, { id: 'c3', written_at: T })];
    q.mockImplementation(async (sql, args) => {
      let rows = [...all].sort((x, y) => (y.written_at.localeCompare(x.written_at) || y.id.localeCompare(x.id)));
      const tuple = /\(c\.written_at, c\.id\) < \(\$(\d+), \$(\d+)\)/.exec(sql);
      const plain = /c\.written_at < \$(\d+)/.exec(sql);
      if (tuple) {
        const [w, id] = [args[tuple[1] - 1], args[tuple[2] - 1]];
        rows = rows.filter(r => r.written_at < w || (r.written_at === w && r.id < id));
      } else if (plain) rows = rows.filter(r => r.written_at < args[plain[1] - 1]);
      return { rows: rows.slice(0, args[args.length - 1]) };
    });
    const one = await frs.getCommentHistory({ storeIds: null, limit: 2 });
    expect(one.comments.map(c => c.id)).toEqual(['c3', 'b2']);
    expect(one.more).toBe(true);
    const last = one.comments[1];
    const two = await frs.getCommentHistory({ storeIds: null, limit: 2, before: last.writtenAt, beforeId: last.id });
    expect(two.comments.map(c => c.id)).toEqual(['a1']);
    expect(two.more).toBe(false);
    expect(q.mock.calls[1][0]).toMatch(/\(c\.written_at, c\.id\) < \(\$1, \$2\)/);
    expect(q.mock.calls[1][1]).toEqual([T, 'b2', 3]);
  });

  test('no pool gives an empty page', async () => {
    getPool.mockReturnValue(null);
    expect(await frs.getCommentHistory({ storeIds: null })).toEqual({ comments: [], more: false });
  });
});

describe('tidyColumns', () => {
  let cq;
  const csql = () => cq.mock.calls.map(c => c[0]);
  beforeEach(() => {
    cq = jest.fn().mockResolvedValue({ rows: [{ n: 3 }], rowCount: 0 });
    getPool.mockReturnValue({ query: q, connect: async () => ({ query: cq, release: jest.fn() }) });
  });

  test('a count-only run reads, changes nothing and rolls back', async () => {
    const r = await frs.tidyColumns(false);
    expect(r).toMatchObject({ written: false, madeFillIn: 3, dropValues: 3, dropFlags: 3 });
    expect(r.merged.map(m => [m.from, m.to, m.valuesMoved])).toEqual([
      ['x_bottom_otd_ptd', 'otd', 3], ['x_bottom_prod_time_ptd', 'avg_prod_time', 3],
      ['x_bottom_win_ptd', 'win_score', 3], ['x_bottom_hutbot_ptd', 'hutbot_on_time_pct', 3],
    ]);
    expect(csql().filter(s => /^\s*(INSERT|UPDATE|DELETE)/.test(s))).toEqual([]);
    expect(csql()[0]).toBe('BEGIN');
    expect(csql()[csql().length - 1]).toBe('ROLLBACK');
  });

  test('a confirmed run moves, scales only the two percent columns, and commits', async () => {
    const r = await frs.tidyColumns(true);
    expect(r.written).toBe(true);
    const moves = cq.mock.calls.filter(c => c[0].includes('INSERT INTO frs_values'));
    expect(moves.map(c => c[1])).toEqual([
      ['x_bottom_otd_ptd', 'otd', false], ['x_bottom_prod_time_ptd', 'avg_prod_time', false],
      ['x_bottom_win_ptd', 'win_score', true], ['x_bottom_hutbot_ptd', 'hutbot_on_time_pct', true],
    ]);
    // P.AI's own number is never replaced: the update only fires on an empty cell.
    expect(moves[0][0]).toContain('WHERE frs_values.num IS NULL AND frs_values.txt IS NULL');
    // Flags move by key, so comments and follow-ups stay attached; nothing deletes a flag or a comment.
    expect(csql().some(s => s.includes('UPDATE frs_flags f SET metric_key = $2'))).toBe(true);
    expect(csql().some(s => /DELETE FROM frs_(flags|comments)/.test(s))).toBe(false);
    // Flags move first; then a number goes only if no flag is still on its cell.
    const at = t => csql().findIndex(x => x.includes(t));
    expect(at('UPDATE frs_flags f SET metric_key')).toBeLessThan(at('DELETE FROM frs_values v WHERE v.metric_key = $1 AND NOT EXISTS'));
    expect(csql().filter(x => x.startsWith('DELETE FROM frs_values')).every(x => x.includes('f.store_id = v.store_id'))).toBe(true);
    expect(cq.mock.calls.find(c => c[0].includes("THEN 'text' ELSE 'number' END"))[1]).toEqual([['x_top_handbook_pending', 'x_top_i_9_pending', 'x_bottom_deposits_in_transit']]);
    expect(csql()[csql().length - 1]).toBe('COMMIT');
  });

  test('a failure rolls everything back', async () => {
    cq.mockImplementation(async s => { if (s.includes('DELETE FROM frs_values')) throw new Error('boom'); return { rows: [{ n: 1 }] }; });
    await expect(frs.tidyColumns(true)).rejects.toThrow('boom');
    expect(csql()[csql().length - 1]).toBe('ROLLBACK');
    expect(csql()).not.toContain('COMMIT');
  });
});
