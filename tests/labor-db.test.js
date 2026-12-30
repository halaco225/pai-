// No database here: the pool is a mock, so these check the SQL text and the
// shaping of rows, not Postgres itself.
jest.mock('../services/db', () => ({ getPool: jest.fn() }));
const { getPool } = require('../services/db');
const labor = require('../services/labor-db');

let q;
beforeEach(() => {
  q = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  getPool.mockReturnValue({ query: q });
});

test('with no database every reader is empty and every writer is a no-op', async () => {
  getPool.mockReturnValue(null);
  await labor.initLaborDB();
  expect(await labor.getPlan(2027, 1)).toEqual({});
  expect(await labor.getPlanPeriods()).toEqual([]);
  expect(await labor.getSettings(2027, 1)).toBeNull();
  expect(await labor.latestSettings()).toBeNull();
  expect(await labor.getWeekRows('2027-01-05')).toEqual({});
  expect(await labor.getSalesHistory(['010001'], '2026-12-01', '2026-12-22')).toEqual([]);
  await labor.savePlan([{ year: 2027 }], 'u');
  await labor.saveSettings(2027, 1, {});
  await labor.saveWeekRow('2027-01-05', '010001', {}, 'u');
  await labor.setApproved('2027-01-05', '010001', 'u');
  expect(q).not.toHaveBeenCalled();
});

test('initLaborDB creates the three tables and none of them holds RGM pay', async () => {
  await labor.initLaborDB();
  const sql = q.mock.calls.map(c => c[0]).join('\n');
  for (const t of ['labor_plan', 'labor_settings', 'labor_week']) expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
  expect(sql).not.toMatch(/rgm/i);
});

test('savePlan is one upsert, so a failure cannot leave half a plan', async () => {
  await labor.savePlan([
    { year: 2027, period: 1, storeId: '010001', planWpra: 1, crewPct: 0.1, hamDollars: 2, offsetDollars: 0, shiftHoursAdj: 3, shiftRate: 4 },
    { year: 2027, period: 2, storeId: '010001', planWpra: 1, crewPct: 0.1, hamDollars: 2, offsetDollars: 0, shiftHoursAdj: 3, shiftRate: 4 },
  ], 'rdo');
  expect(q).toHaveBeenCalledTimes(1);
  expect(q.mock.calls[0][0]).toContain('ON CONFLICT (fiscal_year, period, store_id) DO UPDATE');
  expect(q.mock.calls[0][0]).not.toMatch(/DELETE/i);
  expect(q.mock.calls[0][1][1]).toEqual([1, 2]);
});

test('saveWeekRow leaves an unmentioned number alone, clears a null one, and drops the approval', async () => {
  await labor.saveWeekRow('2027-01-05', '010001', { forecast: null, schedDollars: 2500 }, 'coach');
  const [sql, args] = q.mock.calls[0];
  expect(args.slice(2, 9)).toEqual([null, null, 2500, true, false, true, 'coach']);
  expect(sql).toContain('approved_by = NULL, approved_at = NULL');
});

test('getSalesHistory folds the metric rows into one row per store-week', async () => {
  q.mockResolvedValue({ rows: [
    { store_id: '010001', week_start: '2026-12-01', metric_key: 'net_sales', num: '10000' },
    { store_id: '010001', week_start: '2026-12-01', metric_key: 'of1_labor_pct', num: '1.5' },
    { store_id: '010001', week_start: '2026-12-08', metric_key: 'net_sales', num: '12000' },
  ] });
  expect(await labor.getSalesHistory(['010001'], '2026-12-01', '2026-12-22')).toEqual([
    { storeId: '010001', weekStart: '2026-12-01', netSales: 10000, of1Pct: 1.5, crewPct: null },
    { storeId: '010001', weekStart: '2026-12-08', netSales: 12000, of1Pct: null, crewPct: null },
  ]);
});
