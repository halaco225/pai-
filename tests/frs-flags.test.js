const { breaches, reconcile, nextStatus } = require('../services/frs-flags');
const M = [
  { metricKey: 'rgm_hours', dir: 'below', threshold: 47, active: true },
  { metricKey: 'disc_pct', dir: 'above', threshold: 1.2, active: true },
  { metricKey: 'cash_over_short', dir: 'outside', threshold: 25, active: true },
];
const v = (storeId, metricKey, num, text = null) => ({ rowType: 'store', rowKey: storeId, storeId, metricKey, num, text });
const f = (id, storeId, metricKey, over = {}) => ({ id, storeId, metricKey, origin: 'auto', status: 'waiting', commentCount: 0, ...over });

test.each([
  [M[0], 46.9, true], [M[0], 47, false], [M[1], 1.21, true], [M[1], 1.2, false],
  [M[2], -54, true], [M[2], 30, true], [M[2], -25, false],
  [M[0], null, false], [M[0], NaN, false],
  [{ ...M[0], active: false }, 1, false], [{ ...M[0], threshold: null }, 1, false],
])('breaches %#', (m, n, out) => expect(breaches(m, n)).toBe(out));

test('a new breach is flagged; a text cell and a total never are', () => {
  const values = [v('000001', 'rgm_hours', 36), v('000002', 'rgm_hours', null, '*****'),
    { rowType: 'total', rowKey: 'Coach A Total', storeId: null, metricKey: 'rgm_hours', num: 1 }];
  expect(reconcile([], values, M)).toEqual({ insert: [{ storeId: '000001', metricKey: 'rgm_hours' }], removeIds: [] });
});
test('an untouched auto flag that no longer breaches goes away', () =>
  expect(reconcile([f('a', '000001', 'rgm_hours')], [v('000001', 'rgm_hours', 50)], M).removeIds).toEqual(['a']));
test('an untouched auto flag with no value at all goes away', () =>
  expect(reconcile([f('a', '000001', 'rgm_hours')], [], M).removeIds).toEqual(['a']));
test('an existing flag that still breaches is neither inserted nor removed', () =>
  expect(reconcile([f('a', '000001', 'rgm_hours')], [v('000001', 'rgm_hours', 10)], M)).toEqual({ insert: [], removeIds: [] }));
test.each([
  ['has a comment while waiting', { commentCount: 1 }],
  ['has a comment and is answered', { commentCount: 1, status: 'answered' }],
  ['is manual', { origin: 'manual' }],
  ['is closed', { status: 'closed' }],
  ['was cleared', { status: 'cleared' }],
])('a flag that %s survives a re-load, with no value or a non-breaching one', (_n, over) => {
  const flag = f('a', '000001', 'rgm_hours', over);
  expect(reconcile([flag], [], M)).toEqual({ insert: [], removeIds: [] });
  expect(reconcile([flag], [v('000001', 'rgm_hours', 50)], M)).toEqual({ insert: [], removeIds: [] });
});
test('a cleared flag is not raised again', () =>
  expect(reconcile([f('a', '000001', 'rgm_hours', { status: 'cleared' })], [v('000001', 'rgm_hours', 10)], M).insert).toEqual([]));
test('a metric not in the catalogue never breaches', () =>
  expect(reconcile([], [v('000001', 'mystery', -999)], M).insert).toEqual([]));
test('a repeated cell is inserted once', () =>
  expect(reconcile([], [v('000001', 'rgm_hours', 36), v('000001', 'rgm_hours', 36)], M).insert)
    .toEqual([{ storeId: '000001', metricKey: 'rgm_hours' }]));

test.each([
  ['waiting', 'comment', 'answered'], ['answered', 'comment', 'answered'], ['closed', 'comment', 'closed'],
  ['answered', 'close', 'closed'], ['waiting', 'close', 'closed'],
  ['closed', 'reopen', 'waiting'], ['cleared', 'reopen', 'waiting'],
  ['waiting', 'clear', 'cleared'],
])('nextStatus %s + %s -> %s', (cur, action, out) => expect(nextStatus(cur, action)).toBe(out));
test.each([
  ['answered', 'clear'], ['cleared', 'comment'], ['closed', 'close'], ['waiting', 'reopen'], ['closed', 'clear'],
])('nextStatus %s + %s throws', (cur, action) =>
  expect(() => nextStatus(cur, action)).toThrow(`Cannot ${action} a ${cur} flag`));
test.each([['toString', 'comment'], ['waiting', 'constructor']])('nextStatus %s + %s throws', (cur, action) =>
  expect(() => nextStatus(cur, action)).toThrow(`Cannot ${action} a ${cur} flag`));
