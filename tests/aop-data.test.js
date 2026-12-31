// Invented config and numbers, not the real policy.
jest.mock('../services/db', () => ({ getPool: jest.fn() }));
const { weeksOf, build } = require('../services/aop-data');

const cfg = { year: 2027, quarters: { 1: [1, 2, 3], 2: [4, 5, 6], 3: [7, 8, 9], 4: [10, 11, 12, 13] },
  metrics: [
    { key: 'win', label: 'Win', unit: '%', weight: 50, dir: 'high', tiers: [80, 60, 40, 20] },
    { key: 'otd', label: 'OTD', unit: 'min', weight: 30, dir: 'low', tiers: [10, 12, 14, 16] },
    { key: 'retention', label: 'Ret', unit: '%', weight: 20, dir: 'high', tiers: [90, 70, 50, 30] }],
  bonus: [{ min: 4, amount: 400 }, { min: 3, amount: 100 }] };
const S = '012345';
const fr = (metricKey, num, storeId = S) => ({ rowType: 'store', rowKey: storeId, storeId, metricKey, num });
const WK1 = '2026-12-29', WK2 = '2027-01-05';
const run = o => build({ storeIds: [S], year: 2027, period: 1, config: cfg, ...o })[S];

test('weeksOf', () => {
  const w = weeksOf(2027, [1]);
  expect(w).toHaveLength(4);
  expect(w[0].weekStart).toBe('2026-12-29');
});

test('a store with no rows: every value null, no bonus, no next step', () => {
  const r = run({});
  expect(Object.values(r.qtd.values).every(v => v === null)).toBe(true);
  expect(r.qtd).toMatchObject({ gpa: null, bonus: 0, next: null });
  expect(r.weeks).toHaveLength(4);
});

test('win: quarter weights period rows, period is the current period row', () => {
  const r = build({ storeIds: [S], year: 2027, period: 2, config: cfg, winPeriods: [
    { storeId: 'S012345', periodEnd: '2027-01-25', value: 50, weight: 10 },
    { storeId: S, periodEnd: '2027-02-22', value: 70, weight: 10 }] })[S];
  expect(r.qtd.values.win).toBe(60);
  expect(r.ptd.values.win).toBe(70);
});

test('retention missing is provisional at 0.8 coverage', () => {
  const r = run({ winPeriods: [{ storeId: S, periodEnd: '2027-01-25', value: 65, weight: 5 }],
    frsByWeek: { [WK1]: [fr('otd', 11)] } });
  expect(r.qtd.coverage).toBe(0.8);
  expect(r.qtd.provisional).toBe(true);
  expect(r.ptd.values.otdPreview).toBe(true);
});

test('a csr actual overrides FRS otd and is weighted across weeks', () => {
  const r = run({ frsByWeek: { [WK1]: [fr('otd', 20)] }, actuals: [
    { storeId: S, weekStart: WK1, metric: 'otd', value: 10, weight: 1, source: 'csr' },
    { storeId: S, weekStart: WK2, metric: 'otd', value: 14, weight: 3, source: 'csr' }] });
  expect(r.ptd.values.otd).toBe(13);
  expect(r.ptd.values.otdPreview).toBeFalsy();
  expect(r.weeks[0].values.otd).toBe(10);
  expect(r.weeks[0].values.otdPreview).toBeFalsy();
});

test('growth is rolled up, not averaged, in whole percents; variances weight by sales', () => {
  const r = run({ frsByWeek: {
    [WK1]: [fr('net_sales', 110), fr('ly_sales', 100), fr('cos_var_pct', -1)],
    [WK2]: [fr('net_sales', 300), fr('ly_sales', 300), fr('cos_var_pct', -3)] } });
  expect(r.ptd.values.sales_growth).toBeCloseTo(2.5);
  expect(r.ptd.values.cos_var).toBeCloseTo(-2.463, 2);
  expect(r.fresh.sales_growth).toBe(WK2);
  expect(r.fresh.win).toBeNull();
});

test('weekly win comes from the snapshot and is marked period-to-date', () => {
  const r = run({ actuals: [{ storeId: S, weekStart: WK1, metric: 'win', value: 55, weight: 4, source: 'smg' }] });
  expect(r.weeks[0].values).toMatchObject({ win: 55, winPtd: true });
  expect(r.weeks[1].values.win).toBeNull();
});

test('goals come back keyed by metric and period, and pace uses the period goal', () => {
  const r = run({ goals: [{ storeId: S, period: 1, metric: 'win', goal: 60, focus: true, tactics: 't' }],
    winPeriods: [{ storeId: S, periodEnd: '2027-01-25', value: 62, weight: 1 }] });
  expect(r.goals.win[1]).toEqual({ goal: 60, focus: true, tactics: 't' });
  expect(r.ptd.pace.win.status).toBe('on');
});
