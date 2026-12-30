// Made-up plan numbers and constants: the real ones live in the database only.
const { target, ladder, suggest, status } = require('../services/labor-math');

const plan = { crewPct: 0.12, hamDollars: 700, offsetDollars: 50, shiftHoursAdj: 10, shiftRate: 15 };
const settings = { base: 100, threshold: 6000, step: 500, subtract: 70 };

test('target is team + shift + HAM + offset, less DaaS', () => {
  const t = target(plan, settings, 10000, 2);
  expect(t.team).toBeCloseTo(1200);
  expect(t.daas).toBeCloseTo(200);
  expect(t.crew).toBeCloseTo(1000);
  expect(t.shift).toBeCloseTo(720); // (100 + 8 + 10 - 70) x 15
  expect(t.total).toBeCloseTo(2470);
});

test('shift hours stay at the base below the threshold', () => {
  expect(target(plan, settings, 5000, 2).shift).toBeCloseTo(600);
});

test('no plan, no settings or no sales means no target, never a zero one', () => {
  expect(target(null, settings, 10000, 2)).toBeNull();
  expect(target(plan, null, 10000, 2)).toBeNull();
  expect(target(plan, settings, 0, 2)).toBeNull();
  expect(target(plan, settings, 10000, null)).toBeNull();
});

test('ladder steps $500 either side of the forecast', () => {
  const l = ladder(plan, settings, 10000, 2);
  expect(l.map(r => r.sales)).toEqual([9000, 9500, 10000, 10500, 11000]);
  expect(l[2].target).toBeCloseTo(2470);
  expect(ladder(null, settings, 10000, 2)).toEqual([]);
});

test('suggest averages the weeks it is given', () => {
  expect(suggest([{ netSales: 10000, of1Pct: 1.5, crewPct: 17 }, { netSales: 12000, of1Pct: 2.5, crewPct: 18 }]))
    .toEqual({ forecast: 11000, daasPct: 2, weeksUsed: 2 });
});

test('suggest reads fraction percents as percents', () => {
  expect(suggest([{ netSales: 10000, of1Pct: 0.015, crewPct: 0.17 }]).daasPct).toBeCloseTo(1.5);
});

test('suggest scales the forecast, not DaaS, by the plan ratio', () => {
  const s = suggest([{ netSales: 10000, of1Pct: 2, crewPct: 17 }], 1.1);
  expect(s.forecast).toBeCloseTo(11000);
  expect(s.daasPct).toBe(2);
});

test('suggest skips weeks with no sales and says how many it used', () => {
  expect(suggest([{ netSales: 0, of1Pct: 1, crewPct: 17 }, { netSales: null }])).toEqual({ forecast: null, daasPct: null, weeksUsed: 0 });
  expect(suggest([])).toEqual({ forecast: null, daasPct: null, weeksUsed: 0 });
});

test('status walks no plan -> needs schedule -> over / ready -> approved', () => {
  expect(status({ target: null, scheduled: 100, approvedAt: 'x' })).toBe('no_plan');
  expect(status({ target: 2470, scheduled: null, approvedAt: 'x' })).toBe('needs_schedule');
  expect(status({ target: 2470, scheduled: 2500, approvedAt: null })).toBe('over');
  expect(status({ target: 2470, scheduled: 2400, approvedAt: null })).toBe('ready');
  expect(status({ target: 2470, scheduled: 2500, approvedAt: 'x' })).toBe('approved');
});
