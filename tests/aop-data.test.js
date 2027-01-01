// Invented config and numbers, not the real policy.
jest.mock('../services/db', () => ({ getPool: jest.fn() }));
jest.mock('../services/aop-db', () => ({ getConfig: jest.fn(), getActuals: jest.fn(), getGoals: jest.fn(), getWinPeriods: jest.fn() }));
jest.mock('../services/frs-db', () => ({ getValues: jest.fn() }));
const aopDb = require('../services/aop-db');
const { weeksOf, build, load } = require('../services/aop-data');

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

test('full coverage but FRS otd is still provisional, with the reason', () => {
  const r = run({ winPeriods: [{ storeId: S, periodEnd: '2027-01-25', value: 65, weight: 5 }],
    frsByWeek: { [WK1]: [fr('otd', 11)] }, actuals: [{ storeId: S, weekStart: WK1, metric: 'retention', value: 80, source: 'manual' }] });
  expect(r.qtd.coverage).toBe(1);
  expect(r.qtd.provisional).toBe(true);
  expect(r.qtd.reasons).toEqual(['OTD is a preview until the CSR number lands']);
  expect(r.ptd).toMatchObject({ provisional: true, reasons: ['OTD is a preview until the CSR number lands'] });
});

test('full coverage and csr otd is final, no reasons; pulled date is reported', () => {
  const r = run({ winPeriods: [{ storeId: S, periodEnd: '2027-01-25', value: 65, weight: 5 }], actuals: [
    { storeId: S, weekStart: WK1, metric: 'retention', value: 80, source: 'manual' },
    { storeId: S, weekStart: WK1, metric: 'otd', value: 10, weight: 1, source: 'csr', pulledAt: new Date('2027-01-06T10:00:00Z') }] });
  expect(r.qtd.provisional).toBe(false);
  expect(r.qtd.reasons).toEqual([]);
  expect(r.ptd).toMatchObject({ provisional: false, reasons: [] });
  expect(r.ptd.gpa).not.toBeNull();
  expect(r.ptd).toHaveProperty('next');
  expect(r.fresh.otd).toBe('2027-01-06');
  expect(r.freshKind.otd).toBe('pulled');
  expect(r.freshKind.cos_var).toBe('week');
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
  expect(r.ptd.pace.win.status).toBe('ahead');
});

test('a period outside the calendar or the config is BAD_PERIOD', () => {
  expect(() => build({ storeIds: [S], year: 2027, period: 14, config: cfg })).toThrow('BAD_PERIOD');
  expect(() => build({ storeIds: [S], year: 2027, period: 13, config: { ...cfg, quarters: { 1: [1, 2, 3] } } })).toThrow('BAD_PERIOD');
});

describe('win weighting', () => {
  const p2 = o => build({ storeIds: [S], year: 2027, period: 2, config: cfg, ...o })[S];
  test('a zero survey count counts as weight 1 in the quarter', () => {
    const r = p2({ winPeriods: [
      { storeId: S, periodEnd: '2027-01-25', value: 70, weight: 0 },
      { storeId: S, periodEnd: '2027-02-22', value: 50, weight: 10 }] });
    expect(r.qtd.values.win).toBeCloseTo((70 + 500) / 11);
  });
  test('a lone zero-count period is its own score', () => {
    expect(run({ winPeriods: [{ storeId: S, periodEnd: '2027-01-25', value: 70, weight: 0 }] }).qtd.values.win).toBe(70);
  });
});

test('ptd otd is the latest FRS week of the period', () => {
  const r = run({ frsByWeek: { [WK1]: [fr('otd', 15)], [WK2]: [fr('otd', 12)] } });
  expect(r.ptd.values.otd).toBe(12);
});

test('prev is the period as it stood before the latest week with data', () => {
  const r = run({ frsByWeek: { [WK1]: [fr('otd', 15)], [WK2]: [fr('otd', 12)] } });
  expect(r.ptd.prev.values.otd).toBe(15);
  expect(r.ptd.prev.gpa).toBeLessThan(r.ptd.gpa);
  expect(r.ptd.prev.coverage).toBe(r.ptd.coverage);
  expect(run({ frsByWeek: { [WK1]: [fr('otd', 15)] } }).ptd.prev).toBeNull();
  expect(run({}).ptd.prev).toBeNull();
});

test('history is one GPA per period of the quarter so far', () => {
  const r = build({ storeIds: [S], year: 2027, period: 2, config: cfg, winPeriods: [
    { storeId: S, periodEnd: '2027-01-25', value: 50, weight: 10 },
    { storeId: S, periodEnd: '2027-02-22', value: 70, weight: 10 }] })[S];
  expect(r.history.map(h => h.period)).toEqual([1, 2]);
  expect(r.history[0].gpa).toBeLessThan(r.history[1].gpa);
  expect(r.history[1].gpa).toBe(r.ptd.gpa);
  expect(r.history.map(h => h.values.win)).toEqual([50, 70]);
  expect(r.history[0].grades.win).toBeLessThan(r.history[1].grades.win);
});

describe('load', () => {
  test('no config is NO_CONFIG', async () => {
    aopDb.getConfig.mockResolvedValue(null);
    await expect(load({ storeIds: [S], year: 2027, period: 1 })).rejects.toThrow('NO_CONFIG');
  });
  test('a config without the period in a quarter is BAD_PERIOD', async () => {
    aopDb.getConfig.mockResolvedValue({ ...cfg, quarters: { 1: [1, 2, 3] } });
    await expect(load({ storeIds: [S], year: 2027, period: 13 })).rejects.toThrow('BAD_PERIOD');
  });
});
