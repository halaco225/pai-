// An invented config, not the real policy: the real one lives in the database only.
const { grade, gpa, bonus, nextStep, pace, weighted, growth, quarterOf } = require('../services/aop-grade');

const cfg = { year: 2099, quarters: { 1: [1, 2, 3], 2: [4, 5, 6], 3: [7, 8, 9], 4: [10, 11, 12, 13] },
  metrics: [
    { key: 'win', label: 'Win', unit: '%', weight: 50, dir: 'high', tiers: [80, 60, 40, 20] },
    { key: 'otd', label: 'OTD', unit: 'min', weight: 30, dir: 'low', tiers: [10, 12, 14, 16] },
    { key: 'retention', label: 'Ret', unit: '%', weight: 20, dir: 'high', tiers: [90, 70, 50, 30] }],
  bonus: [{ min: 4, amount: 400 }, { min: 3, amount: 100 }] };
const [win, otd] = cfg.metrics;

describe('grade', () => {
  test('high is better: meeting a threshold exactly earns that grade', () => {
    expect(grade(80, win)).toBe(5);
    expect(grade(79.99, win)).toBe(4);
    expect(grade(19, win)).toBe(1);
  });
  test('low is better', () => {
    expect(grade(10, otd)).toBe(5);
    expect(grade(10.01, otd)).toBe(4);
    expect(grade(16.01, otd)).toBe(1);
  });
  test('missing is null, zero is a value', () => {
    expect(grade(null, win)).toBeNull();
    expect(grade(NaN, win)).toBeNull();
    expect(grade(0, win)).toBe(1);
  });
});

describe('gpa', () => {
  test('a missing metric is left out, not counted as zero', () => {
    expect(gpa({ win: 60, otd: 12, retention: null }, cfg)).toEqual({ gpa: 4, coverage: 0.8, grades: { win: 4, otd: 4, retention: null } });
  });
  test('nothing graded is null', () => {
    expect(gpa({}, cfg).gpa).toBeNull();
  });
});

test('bonus', () => {
  expect(bonus(4, cfg)).toBe(400);
  expect(bonus(3.99, cfg)).toBe(100);
  expect(bonus(2.99, cfg)).toBe(0);
  expect(bonus(null, cfg)).toBe(0);
});

describe('nextStep', () => {
  test('no band is in reach: biggest GPA gain wins', () => {
    const n = nextStep({ win: 59, otd: 14, retention: 50 }, cfg);
    expect(n).toMatchObject({ key: 'win', target: 60, gap: 1, gpa: 3.5, bonus: 100 });
  });
  test('prefers the move that reaches a higher bonus band', () => {
    const n = nextStep({ win: 60, otd: 14, retention: 90 }, cfg);
    expect(n).toMatchObject({ key: 'otd', target: 12, gap: 2, bonus: 400 });
  });
  test('a next threshold of 0 still gives a finite cost and a sensible pick', () => {
    const c = { metrics: [
      { key: 'var', weight: 50, dir: 'high', tiers: [10, 5, 0, -5] },
      { key: 'cnt', weight: 50, dir: 'high', tiers: [40, 30, 20, 10] }],
    bonus: [{ min: 2, amount: 100 }] };
    // Both moves reach the band; 0.5 away from a threshold of 0 is cheaper than 6 away from 10.
    expect(nextStep({ var: -0.5, cnt: 4 }, c)).toMatchObject({ key: 'var', target: 0, gap: 0.5, bonus: 100 });
  });
  test('null when everything is 5 or nothing is graded', () => {
    expect(nextStep({ win: 90, otd: 9, retention: 95 }, cfg)).toBeNull();
    expect(nextStep({}, cfg)).toBeNull();
  });
});

test('pace', () => {
  expect(pace(18, 17, 'low')).toEqual({ status: 'behind', gap: 1 });
  expect(pace(62, 60, 'high')).toEqual({ status: 'ahead', gap: 2 });
  expect(pace(60, 60, 'high')).toEqual({ status: 'on', gap: 0 });
  expect(pace(15, 17, 'low').status).toBe('ahead');
  expect(pace(null, 60, 'high')).toBeNull();
  expect(pace(60, null, 'high')).toBeNull();
});

test('weighted', () => {
  expect(weighted([{ value: 10, weight: 1 }, { value: 20, weight: 3 }])).toBe(17.5);
  expect(weighted([{ value: 10, weight: null }, { value: 20, weight: 1 }, { value: null, weight: 9 }])).toBe(15);
  expect(weighted([])).toBeNull();
});

test('growth', () => {
  expect(growth([{ sales: 110, ly: 100 }, { sales: 90, ly: 100 }])).toBe(0);
  expect(growth([])).toBeNull();
});

test('quarterOf', () => {
  expect(quarterOf(13, cfg)).toBe(4);
  expect(quarterOf(1, cfg)).toBe(1);
});
