const { normStoreId, weekFromDate, weekFromParts } = require('../services/frs-week');

test.each([
  ['S039382 - Some Street', '039382'],
  ['S039382', '039382'],
  ['1P039382', '039382'],
  ['039382', '039382'],
  [39382, '039382'],
  ['39382', '039382'],
  ['039382,123 MAIN ST', '039382'],
])('normStoreId(%p) is %p', (raw, id) => expect(normStoreId(raw)).toBe(id));

test.each([['Report Total'], ['Coach A Total'], [''], [null], ['S12']])(
  'normStoreId(%p) is null', raw => expect(normStoreId(raw)).toBeNull());

test('a date inside P13 W3 of FY2026', () => {
  expect(weekFromDate('2026-12-17')).toEqual({
    year: 2026, period: 13, week: 3,
    weekStart: '2026-12-15', weekEnd: '2026-12-21', label: 'P13W3',
  });
});
test('the Tuesday belongs to its own week', () =>
  expect(weekFromDate('2026-12-15').weekStart).toBe('2026-12-15'));
test('the Monday still belongs to that week', () =>
  expect(weekFromDate('2026-12-21').weekStart).toBe('2026-12-15'));
test('parts and date agree', () =>
  expect(weekFromParts(2026, 13, 3)).toEqual(weekFromDate('2026-12-17')));
test('week 5 does not exist', () => expect(weekFromParts(2026, 13, 5)).toBeNull());
test('a date outside the calendar is null', () => expect(weekFromDate('2019-01-01')).toBeNull());
