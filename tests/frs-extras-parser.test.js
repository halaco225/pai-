const { parseSpeedRows, parseRoutinesRows, SPEED_KEYS } = require('../services/parsers/frs-extras-parser');

// The owner's speed report has more columns than these; only Average OTD and Avg Prod Time are read.
const HS = ['Restaurant', 'Avg Delivery Time', 'Avg Prod Time', 'Average OTD', 'Avg Make Time'];
const SPEED = [
  ['Speed of Service'],
  HS,
  ['000001', 28.5, 12.25, 22, 6.5],
  ['000002', 30, 14, 25, 7],
  [null, 30, 13, 23, 7],
];

test('both wanted columns: two values per store, nothing else read', () => {
  const { values } = parseSpeedRows(SPEED);
  expect(values).toHaveLength(4);
  expect(values.filter(v => v.storeId === '000001')).toEqual([
    { rowType: 'store', rowKey: '000001', storeId: '000001', rowOrder: 0, metricKey: 'otd', num: 22, text: null, source: 'speed' },
    { rowType: 'store', rowKey: '000001', storeId: '000001', rowOrder: 0, metricKey: 'avg_prod_time', num: 12.25, text: null, source: 'speed' },
  ]);
});
test('only Restaurant and Average OTD: one value per store', () => {
  const { values } = parseSpeedRows([['Restaurant', 'Average OTD'], ['000001', 22], ['000002', 25]]);
  expect(values.map(v => [v.storeId, v.metricKey, v.num])).toEqual([['000001', 'otd', 22], ['000002', 'otd', 25]]);
});
test('only Avg Prod Time is enough too', () =>
  expect(parseSpeedRows([['Restaurant', 'Avg Prod Time'], ['000001', 12]]).values.map(v => v.metricKey)).toEqual(['avg_prod_time']));
test('a blank Restaurant (a total row) is skipped', () =>
  expect(parseSpeedRows(SPEED).values.every(v => ['000001', '000002'].includes(v.storeId))).toBe(true));
test('neither wanted column: not a speed export, naming Average OTD', () =>
  expect(() => parseSpeedRows([['Restaurant', 'Avg Delivery Time']])).toThrow('Not a speed export: missing "Average OTD"'));
test('no Restaurant column: not a speed export', () =>
  expect(() => parseSpeedRows([['Store', 'Average OTD']])).toThrow('Not a speed export: missing "Restaurant"'));
test('the speed keys are exactly the two it reads', () => expect(SPEED_KEYS).toEqual(['otd', 'avg_prod_time']));
test('routines on-time is a percent', () => {
  const { values } = parseRoutinesRows([['Rest. Number', 'On Time %'], [39382, 0.928]]);
  expect(values).toHaveLength(1);
  expect(values[0]).toMatchObject({ storeId: '039382', metricKey: 'hutbot_on_time_pct', source: 'hutbot' });
  expect(values[0].num).toBeCloseTo(92.8);
});
test('a routines sheet without On Time % is rejected', () =>
  expect(() => parseRoutinesRows([['Store #', 'Other']])).toThrow(/Not a routines export/));
test('a routines cell written with a % sign is not scaled', () =>
  expect(parseRoutinesRows([['Rest. Number', 'On Time %'], [39382, '92.5%']]).values[0].num).toBe(92.5));
test('scaled values are rounded', () =>
  expect(parseRoutinesRows([['Rest. Number', 'On Time %'], [39382, 0.928]]).values[0].num).toBe(92.8));
test('a repeated store in the speed sheet: first row wins', () => {
  const { values } = parseSpeedRows([['Restaurant', 'Average OTD'], ['000001', 1], ['000001', 2]]);
  expect(values.map(v => v.num)).toEqual([1]);
});
