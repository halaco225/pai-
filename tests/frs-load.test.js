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
