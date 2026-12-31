// No database here: the pool is a mock, so these check the SQL text and the
// shaping of rows, not Postgres itself.
jest.mock('../services/db', () => ({ getPool: jest.fn() }));
const { getPool } = require('../services/db');
const aop = require('../services/aop-db');

let q;
beforeEach(() => {
  q = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  getPool.mockReturnValue({ query: q });
});

test('with no database every reader is empty and every writer is a no-op', async () => {
  getPool.mockReturnValue(null);
  await aop.initAopDB();
  expect(await aop.getConfig(2099)).toBeNull();
  expect(await aop.getGoals(['012345'], 2099)).toEqual([]);
  expect(await aop.getActuals(['012345'], '2099-01-06', '2099-01-27')).toEqual([]);
  await aop.saveConfig(2099, {}, 'u');
  await aop.saveGoal({ storeId: '012345', year: 2099, period: 1, metric: 'm', goal: 1, by: 'u' });
  await aop.saveActual({ storeId: '012345', weekStart: '2099-01-06', metric: 'm', value: 1, by: 'u' });
  expect(q).not.toHaveBeenCalled();
});

test('initAopDB creates the three tables', async () => {
  await aop.initAopDB();
  expect(q).toHaveBeenCalledTimes(3);
  const sql = q.mock.calls.map(c => c[0]).join('\n');
  for (const t of ['aop_config', 'aop_goals', 'aop_actuals']) expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
});

test('saveGoal is an upsert with the eight values in order', async () => {
  await aop.saveGoal({ storeId: '012345', year: 2099, period: 3, metric: 'metric_a', goal: 1.5, focus: true, tactics: 'plan', by: 'coach' });
  const [sql, args] = q.mock.calls[0];
  expect(sql).toContain('ON CONFLICT (store_id, fiscal_year, period, metric) DO UPDATE');
  expect(args).toEqual(['012345', 2099, 3, 'metric_a', 1.5, true, 'plan', 'coach']);
});

test('deleteGoal deletes by the four keys', async () => {
  await aop.deleteGoal({ storeId: '012345', year: 2099, period: 3, metric: 'metric_a' });
  const [sql, args] = q.mock.calls[0];
  expect(sql).toContain('DELETE FROM aop_goals');
  expect(args).toEqual(['012345', 2099, 3, 'metric_a']);
});

test('getConfig returns the stored object, or null when there is none', async () => {
  expect(await aop.getConfig(2099)).toBeNull();
  q.mockResolvedValue({ rows: [{ config: { a: 1 } }] });
  expect(await aop.getConfig(2099)).toEqual({ a: 1 });
});

test('getGoals with no stores returns [] without querying', async () => {
  expect(await aop.getGoals([], 2099)).toEqual([]);
  expect(q).not.toHaveBeenCalled();
});

test('getGoals and getActuals shape rows: numbers as Number, dates as strings', async () => {
  q.mockResolvedValueOnce({ rows: [{ store_id: '012345', period: 3, metric: 'metric_a', goal: '1.5', focus: true, tactics: 't' }] });
  expect(await aop.getGoals(['012345'], 2099)).toEqual([{ storeId: '012345', period: 3, metric: 'metric_a', goal: 1.5, focus: true, tactics: 't' }]);
  const at = new Date('2099-01-07T00:00:00Z');
  q.mockResolvedValueOnce({ rows: [{ store_id: '012345', week_start: '2099-01-06', metric: 'metric_a', value: '2.5', weight: null, source: 'csr', pulled_at: at }] });
  expect(await aop.getActuals(['012345'], '2099-01-06', '2099-01-27')).toEqual([
    { storeId: '012345', weekStart: '2099-01-06', metric: 'metric_a', value: 2.5, weight: null, source: 'csr', pulledAt: at }]);
});

test('saveConfig and saveActual upsert', async () => {
  await aop.saveConfig(2099, { a: 1 }, 'u');
  expect(q.mock.calls[0][0]).toContain('ON CONFLICT (fiscal_year) DO UPDATE');
  expect(q.mock.calls[0][1]).toEqual([2099, JSON.stringify({ a: 1 }), 'u']);
  await aop.saveActual({ storeId: '012345', weekStart: '2099-01-06', metric: 'm', value: 1, weight: 2, source: 'csr', by: 'u' });
  expect(q.mock.calls[1][0]).toContain('ON CONFLICT (store_id, week_start, metric) DO UPDATE');
  expect(q.mock.calls[1][1]).toEqual(['012345', '2099-01-06', 'm', 1, 2, 'csr', 'u']);
});

test('getWinPeriods normalises ids and drops other stores', async () => {
  q.mockResolvedValueOnce({ rows: [
    { store_id: 'S012345 - Street', period_end: '2027-01-25', win_score: '61.5', survey_count: 12 },
    { store_id: '999999', period_end: '2027-01-25', win_score: '70', survey_count: 3 }] });
  expect(await aop.getWinPeriods(['012345'], '2027-01-01', '2027-01-31'))
    .toEqual([{ storeId: '012345', periodEnd: '2027-01-25', value: 61.5, weight: 12 }]);
});

test('snapshotWin is one upsert into aop_actuals, and a no-op without a pool', async () => {
  await aop.snapshotWin('2027-01-05');
  expect(q).toHaveBeenCalledTimes(1);
  const [sql, args] = q.mock.calls[0];
  expect(sql).toContain('INSERT INTO aop_actuals');
  expect(sql).toContain('ON CONFLICT (store_id, week_start, metric) DO UPDATE');
  expect(args).toEqual(['2027-01-05']);
  getPool.mockReturnValue(null);
  q.mockClear();
  await aop.snapshotWin('2027-01-05');
  expect(q).not.toHaveBeenCalled();
});
