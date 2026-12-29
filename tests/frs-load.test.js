// loadParsed is the upload's load step, shared with the pull. The upload tests in
// frs-routes.test.js cover it end to end; this pins its own arguments and result.
jest.mock('../services/frs-db');
jest.mock('../services/rc-db');

const db = require('../services/frs-db');
const { loadParsed } = require('../services/frs-load');

const WEEK = '2026-12-15';
const sv = (storeId, metricKey, num) => ({ rowType: 'store', rowKey: storeId, storeId, rowOrder: 1, metricKey, num, text: null, source: 'frs' });

beforeEach(() => {
  jest.resetAllMocks();
  db.getWeeks.mockResolvedValue([]);
  db.getValues.mockResolvedValue([sv('000001', 'rgm_hours', 40)]);
  db.getMetrics.mockResolvedValue([{ metricKey: 'rgm_hours', label: 'RGM Hours', dir: 'below', threshold: 47, active: true, inputType: null }]);
  db.getFlags.mockResolvedValue([]);
  db.getAssignments.mockResolvedValue({ '000001': { store_id: '000001', area_coach: 'Coach A' } });
  db.deleteFlags.mockResolvedValue(0);
});

test('saves the values and a load under the given name and user, flags by that user, and counts', async () => {
  const parsed = { values: [sv('000001', 'rgm_hours', 40), sv('000009', 'rgm_hours', 50)], unknownHeaders: [] };
  const r = await loadParsed({ weekStart: WEEK, kind: 'frs', parsed, fileName: 'pulled from One Data Source', loadedBy: 'auto' });
  expect(db.upsertValues).toHaveBeenCalledWith(WEEK, parsed.values);
  expect(db.saveWeekLoad).toHaveBeenCalledWith({ weekStart: WEEK, year: 2026, period: 13, week: 3, kind: 'frs', fileName: 'pulled from One Data Source', loadedBy: 'auto' });
  expect(db.insertFlag).toHaveBeenCalledWith(expect.objectContaining({ storeId: '000001', metricKey: 'rgm_hours', origin: 'auto', by: 'auto' }));
  expect(r).toEqual({ storeCount: 2, flagged: 1, removed: 0, unknownHeaders: [], unassigned: ['000009'] });
});

test('an FRS load after a speed load leaves only the speed file\'s two columns alone', async () => {
  db.getWeeks.mockResolvedValue([{ weekStart: WEEK, loads: [{ kind: 'speed' }] }]);
  const keys = ['otd', 'avg_prod_time', 'avg_delivery', 'pct_lt30', 'pct_gt45', 'prod_lt15', 'avg_make_time', 'rgm_hours'];
  await loadParsed({ weekStart: WEEK, kind: 'frs', parsed: { values: keys.map(k => sv('000001', k, 1)), unknownHeaders: [] }, fileName: 'f.xlsx', loadedBy: 'regionx' });
  expect(db.upsertValues.mock.calls[0][1].map(v => v.metricKey)).toEqual(keys.slice(2));
});

test('an "other" load after one already that week adds its own load record and writes only its own cells', async () => {
  db.getWeeks.mockResolvedValue([{ weekStart: WEEK, loads: [{ kind: 'other' }, { kind: 'speed' }] }]);
  const values = [{ ...sv('000001', 'x_extra_cheese', 2), source: 'other' }];
  const r = await loadParsed({ weekStart: WEEK, kind: 'other', parsed: { values, storeCount: 1 }, fileName: 'b.xlsx', loadedBy: 'regionx' });
  expect(db.upsertValues).toHaveBeenCalledWith(WEEK, values);
  expect(db.saveWeekLoad).toHaveBeenCalledWith(expect.objectContaining({ kind: 'other', fileName: 'b.xlsx' }));
  expect(db.ensureMetric).not.toHaveBeenCalled();
  expect(r).toEqual({ storeCount: 1, flagged: 1, removed: 0, unknownHeaders: [], unassigned: [] });
});

describe('a reload that removes flags with follow-ups', () => {
  const rcDb = require('../services/rc-db');
  const F1 = '11111111-1111-4111-8111-111111111111', F2 = '22222222-2222-4222-8222-222222222222', F3 = '33333333-3333-4333-8333-333333333333';
  const fl = (id, storeId, followUpId) => ({ id, weekStart: WEEK, storeId, metricKey: 'rgm_hours', origin: 'auto', status: 'waiting', commentCount: 0, followUpId });
  const parsed = { values: [sv('000001', 'rgm_hours', 50)], unknownHeaders: [] };
  let errSpy, updates;
  const tracker = refuse => ({ from: () => ({ update: () => ({ eq: async (col, id) => { updates.push(id); return { error: refuse.includes(id) ? { message: 'x' } : null }; } }) }) });

  beforeEach(() => {
    updates = [];
    db.getValues.mockResolvedValue([sv('000001', 'rgm_hours', 50), sv('000002', 'rgm_hours', 50), sv('000003', 'rgm_hours', 50)]);
    db.getFlags.mockResolvedValue([fl(F1, '000001', '55'), fl(F2, '000002', '66'), fl(F3, '000003', null)]);
    db.deleteFlags.mockImplementation(async ids => ids.length);
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => errSpy.mockRestore());

  test('the follow-up is completed before its flag is deleted; one the tracker refuses keeps its flag', async () => {
    rcDb.getServiceClient.mockReturnValue(tracker(['66']));
    const r = await loadParsed({ weekStart: WEEK, kind: 'frs', parsed, fileName: 'f.xlsx', loadedBy: 'regionx' });
    expect(updates).toEqual(['55', '66']);
    expect(db.deleteFlags).toHaveBeenCalledTimes(1);
    expect(db.deleteFlags).toHaveBeenCalledWith([F1, F3]);
    expect(db.clearFlagFollowUp.mock.invocationCallOrder[0]).toBeLessThan(db.deleteFlags.mock.invocationCallOrder[0]);
    expect(r.removed).toBe(2);
    expect(errSpy.mock.calls).toEqual([['[FRS] tracker follow-up not completed for flag', F2]]);
  });

  test('no tracker: every flag with a follow-up is kept, the rest go, and the load still succeeds', async () => {
    const r = await loadParsed({ weekStart: WEEK, kind: 'frs', parsed, fileName: 'f.xlsx', loadedBy: 'regionx' });
    expect(db.deleteFlags).toHaveBeenCalledWith([F3]);
    expect(r.removed).toBe(1);
    expect(db.saveWeekLoad).toHaveBeenCalled();
    expect(errSpy.mock.calls.map(c => c[1])).toEqual([F1, F2]);
  });
});
