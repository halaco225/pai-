// The AOP API against mocks only. Pins down scope, validation and ranking.
// All values are invented: the real scorecard policy is confidential.
const express = require('express');
const request = require('supertest');

let mockUser;
jest.mock('../middleware/auth', () => ({
  requireAuth: (req, res, next) => {
    if (!mockUser) return res.status(401).json({ error: 'Not signed in' });
    req.session = { user: mockUser };
    next();
  },
}));
jest.mock('../routes/auth', () => ({ USER_ROSTER: [] }));
jest.mock('../services/aop-db');
jest.mock('../services/aop-data');
jest.mock('../services/frs-db');

const aopDb = require('../services/aop-db');
const aopData = require('../services/aop-data');
const frsDb = require('../services/frs-db');

const app = express();
app.use(express.json());
app.use('/api/aop', require('../routes/aop'));

const cfg = { year: 2099, quarters: { 1: [1, 2, 3], 2: [4, 5, 6], 3: [7, 8, 9], 4: [10, 11, 12, 13] },
  metrics: [
    { key: 'win', label: 'Win', unit: '%', weight: 50, dir: 'high', tiers: [80, 60, 40, 20] },
    { key: 'otd', label: 'OTD', unit: 'min', weight: 30, dir: 'low', tiers: [10, 12, 14, 16] },
    { key: 'retention', label: 'Ret', unit: '%', weight: 20, dir: 'high', tiers: [90, 70, 50, 30] }],
  bonus: [{ min: 4, amount: 400 }, { min: 3, amount: 100 }] };
const assignments = {
  '010001': { store_id: '010001', store_name: 'Store One', area_coach: 'Coach A', region_coach: 'Region X' },
  '010002': { store_id: '010002', store_name: 'Store Two', area_coach: 'Coach A', region_coach: 'Region X' },
  '010003': { store_id: '010003', store_name: 'Store Three', area_coach: 'Coach A', region_coach: 'Region X' },
  '010004': { store_id: '010004', store_name: 'Store Four', area_coach: 'Coach B', region_coach: 'Region X' },
};
const coachA = { username: 'coacha', name: 'Coach A', role: 'area_coach', scope: { type: 'area_coach', ac_name: 'Coach A' } };
const rdo = { username: 'rdox', name: 'Region X', role: 'rdo', admin: true, scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } };
const q = (gpaV, values = {}) => { const v = { gpa: gpaV, values: { win: null, otd: null, retention: null, ...values }, next: null }; return { qtd: v, ptd: v, weeks: [], goals: {}, fresh: {} }; };
const Q = '?year=2099&period=2';

beforeEach(() => {
  jest.resetAllMocks();
  mockUser = coachA;
  frsDb.getAssignments.mockResolvedValue(assignments);
  aopDb.getConfig.mockResolvedValue(cfg);
  aopData.load.mockImplementation(async ({ storeIds }) => Object.fromEntries(storeIds.map(id => [id, q(3)])));
});

test('signed out is 401', async () => {
  mockUser = null;
  expect((await request(app).get('/api/aop/summary' + Q)).status).toBe(401);
});

describe('summary', () => {
  test('only in-scope stores, ranked inside the area, null last', async () => {
    aopData.load.mockResolvedValue({ '010001': q(3.2), '010002': q(null), '010003': q(4.1) });
    const r = await request(app).get('/api/aop/summary' + Q);
    expect(r.status).toBe(200);
    expect(aopData.load).toHaveBeenCalledWith({ storeIds: ['010001', '010002', '010003'], year: 2099, period: 2 });
    expect(r.body.stores.map(s => [s.storeId, s.rank])).toEqual([['010001', 2], ['010002', 3], ['010003', 1]]);
    expect(r.body).toMatchObject({ year: 2099, period: 2, quarter: 1, config: { metrics: cfg.metrics, bonus: cfg.bonus, quarters: cfg.quarters } });
    expect(r.body.stores[0]).toMatchObject({ storeName: 'Store One', areaCoach: 'Coach A' });
    expect(JSON.stringify(r.body)).not.toMatch(/Store Four|Coach B/);
  });
  test('area GPA comes from pooled values, not an average of store GPAs', async () => {
    mockUser = rdo;
    aopData.load.mockResolvedValue({
      '010001': q(5, { win: 80 }), '010002': q(1, { win: 0 }), '010003': q(1, { win: 0 }), '010004': q(5, { win: 80 }),
    });
    const r = await request(app).get('/api/aop/summary' + Q);
    // Coach A pools win to 26.67 -> grade 2 (gpa 2); the average of 5, 1, 1 would be 2.33.
    expect(r.body.areas).toEqual([{ areaCoach: 'Coach B', gpa: 5, rank: 1 }, { areaCoach: 'Coach A', gpa: 2, rank: 2 }]);
  });
  test('no config for the year is a 409 with the message', async () => {
    aopDb.getConfig.mockResolvedValue(null);
    const r = await request(app).get('/api/aop/summary' + Q);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('The scorecard is not set up for FY2099 yet');
  });
  test('NO_CONFIG thrown while loading is the same 409', async () => {
    aopData.load.mockRejectedValue(new Error('NO_CONFIG'));
    expect((await request(app).get('/api/aop/summary' + Q)).status).toBe(409);
  });
  test.each([['year=abc&period=2'], ['year=2099&period=0'], ['year=2099&period=14']])('?%s is a 400', async qs => {
    expect((await request(app).get('/api/aop/summary?' + qs)).status).toBe(400);
  });
  test('BAD_PERIOD from load is a 400 with the message', async () => {
    aopData.load.mockRejectedValue(new Error('BAD_PERIOD'));
    const r = await request(app).get('/api/aop/summary' + Q);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('That period is not in the fiscal calendar');
  });
  test('a user with no stores gets a 403 and no scorecard', async () => {
    mockUser = { username: 'nobody', name: 'Nobody', role: null, scope: null };
    const r = await request(app).get('/api/aop/summary' + Q);
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toMatch(/amount|tiers/);
  });
  test('a store load returned nothing for is skipped', async () => {
    aopData.load.mockResolvedValue({ '010001': q(3), '010003': q(4) });
    const r = await request(app).get('/api/aop/summary' + Q);
    expect(r.status).toBe(200);
    expect(r.body.stores.map(s => s.storeId)).toEqual(['010001', '010003']);
  });
});

test('summary says who may enter retention', async () => {
  expect((await request(app).get('/api/aop/summary')).body.canEnterRetention).toBe(false);
  mockUser = rdo;
  expect((await request(app).get('/api/aop/summary')).body.canEnterRetention).toBe(true);
});

describe('store', () => {
  test("another coach's store is a 403 and nothing is read", async () => {
    const r = await request(app).get('/api/aop/store/010004' + Q);
    expect(r.status).toBe(403);
    expect(aopData.load).not.toHaveBeenCalled();
  });
  test('BAD_PERIOD from load is a 400', async () => {
    aopData.load.mockRejectedValue(new Error('BAD_PERIOD'));
    expect((await request(app).get('/api/aop/store/010001' + Q)).status).toBe(400);
  });
  test('an in-scope store returns its entry with name and coach', async () => {
    const r = await request(app).get('/api/aop/store/S010001' + Q);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ storeId: '010001', storeName: 'Store One', areaCoach: 'Coach A', qtd: { gpa: 3 } });
  });
});

describe('goals', () => {
  const goal = (over = {}) => ({ storeId: '010001', year: 2099, period: 2, metric: 'win', goal: 62, focus: true, tactics: 'x', ...over });
  const put = body => request(app).put('/api/aop/goals').send(body);
  test('saves in scope; a numeric string is fine', async () => {
    expect((await put(goal({ goal: '62' }))).status).toBe(200);
    expect(aopDb.saveGoal).toHaveBeenCalledWith({ storeId: '010001', year: 2099, period: 2, metric: 'win', goal: 62, focus: true, tactics: 'x', by: 'coacha' });
  });
  test("another coach's store is a 403 and saveGoal is not called", async () => {
    expect((await put(goal({ storeId: '010004' }))).status).toBe(403);
    expect(aopDb.saveGoal).not.toHaveBeenCalled();
  });
  test.each([['62%'], ['$400']])('goal %p is a 400 asking for a plain number', async g => {
    const r = await put(goal({ goal: g }));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/plain number/);
    expect(aopDb.saveGoal).not.toHaveBeenCalled();
  });
  test.each([[null], ['']])('goal %p clears the goal', async g => {
    expect((await put(goal({ goal: g }))).status).toBe(200);
    expect(aopDb.deleteGoal).toHaveBeenCalledWith({ storeId: '010001', year: 2099, period: 2, metric: 'win' });
    expect(aopDb.saveGoal).not.toHaveBeenCalled();
  });
  test("clearing another coach's goal is a 403", async () => {
    expect((await put(goal({ storeId: '010004', goal: '' }))).status).toBe(403);
    expect(aopDb.deleteGoal).not.toHaveBeenCalled();
  });
  test('otd goal of 0, unknown metric, bad period are 400s', async () => {
    expect((await put(goal({ metric: 'otd', goal: 0 }))).status).toBe(400);
    expect((await put(goal({ metric: 'bogus' }))).status).toBe(400);
    expect((await put(goal({ period: 14 }))).status).toBe(400);
  });
});

describe('actuals', () => {
  const WEEK = '2026-12-29'; // a Tuesday that starts a fiscal week
  const put = body => request(app).put('/api/aop/actuals').send({ storeId: '010001', weekStart: WEEK, metric: 'retention', value: 55, ...body });
  test('an area coach cannot enter retention', async () => {
    expect((await put({})).status).toBe(403);
    expect(aopDb.saveActual).not.toHaveBeenCalled();
  });
  test('saves retention as a manual number', async () => {
    mockUser = rdo;
    expect((await put({ value: '55' })).status).toBe(200);
    expect(aopDb.saveActual).toHaveBeenCalledWith(expect.objectContaining({ storeId: '010001', weekStart: WEEK, metric: 'retention', value: 55, source: 'manual', by: 'rdox' }));
  });
  test('only retention, only a plain number, only your stores, only a week start', async () => {
    mockUser = rdo;
    expect((await put({ metric: 'win' })).status).toBe(400);
    expect((await put({ value: '55%' })).status).toBe(400);
    expect((await put({ storeId: '010009' })).status).toBe(403);
    expect((await put({ weekStart: '2026-12-30' })).status).toBe(400);
    expect(aopDb.saveActual).not.toHaveBeenCalled();
  });
});

describe('config', () => {
  const put = config => request(app).put('/api/aop/config').send({ year: 2099, config });
  test('non-admin is a 403', async () => {
    expect((await put(cfg)).status).toBe(403);
    expect(aopDb.saveConfig).not.toHaveBeenCalled();
  });
  test('admin saves a valid config', async () => {
    mockUser = rdo;
    const bare = { ...cfg, metrics: cfg.metrics };
    expect((await put(bare)).status).toBe(200);
    expect(aopDb.saveConfig).toHaveBeenCalledWith(2099, expect.objectContaining({ year: 2099, metrics: cfg.metrics, bonus: cfg.bonus }), 'rdox');
  });
  test.each([
    ['weights summing to 90', c => { c.metrics[0].weight = 40; }],
    ['a zero weight', c => { c.metrics[0].weight = 0; c.metrics[1].weight = 80; }],
    ['three tiers', c => { c.metrics[0].tiers = [80, 60, 40]; }],
    ['a non-numeric tier', c => { c.metrics[0].tiers[1] = '60'; }],
    ['an unknown key', c => { c.metrics[0].key = 'bogus'; }],
    ['a bad direction', c => { c.metrics[0].dir = 'up'; }],
    ['a bonus band with no amount', c => { c.bonus[0] = { min: 4 }; }],
    ['high tiers ascending', c => { c.metrics[0].tiers = [20, 40, 60, 80]; }],
    ['low tiers descending', c => { c.metrics[1].tiers = [16, 14, 12, 10]; }],
    ['equal tiers', c => { c.metrics[0].tiers = [80, 80, 40, 20]; }],
    ['missing quarters', c => { delete c.quarters; }],
  ])('%s is a 400', async (_n, mutate) => {
    mockUser = rdo;
    const c = JSON.parse(JSON.stringify(cfg));
    mutate(c);
    expect((await put(c)).status).toBe(400);
    expect(aopDb.saveConfig).not.toHaveBeenCalled();
  });
});

describe('goals import', () => {
  const post = body => request(app).post('/api/aop/goals/import').send(body);
  test('non-admin is a 403', async () => {
    expect((await post({ year: 2099, goals: [] })).status).toBe(403);
  });
  test('saves what it can and reports the rest', async () => {
    mockUser = rdo;
    const r = await post({ year: 2099, goals: [
      { storeId: '010001', period: 1, metric: 'win', goal: 60 },
      { storeId: '999999', period: 1, metric: 'win', goal: 60 },
      { storeId: '010002', period: 1, metric: 'otd', goal: 0 },
    ] });
    expect(r.body.saved).toBe(1);
    expect(r.body.skipped).toEqual([{ storeId: '999999', reason: 'Not an assigned store' }, { storeId: '010002', reason: expect.any(String) }]);
    expect(aopDb.saveGoal).toHaveBeenCalledTimes(1);
  });
});
