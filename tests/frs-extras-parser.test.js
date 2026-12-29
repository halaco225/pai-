const { parseSpeedRows, parseRoutinesRows } = require('../services/parsers/frs-extras-parser');

const SPEED = [
  ['Speed of Service'],
  ['Restaurant', 'Avg Delivery Time', '% Deliveries <30 Min', '% Deliveries >45 Min', 'Prod < 15 Min %', 'Average OTD', 'Avg Make Time'],
  ['S000001 - First St', 28.5, 0.4646, 0.1, 0.9, 22, 6.5],
  ['Report Total', 30, 0.5, 0.1, 0.9, 23, 7],
];

test('speed fractions are scaled to the FRS percent scale', () => {
  const { values } = parseSpeedRows(SPEED);
  const v = values.find(x => x.metricKey === 'pct_lt30');
  expect(v).toMatchObject({ rowType: 'store', rowKey: '000001', storeId: '000001', source: 'speed' });
  expect(v.num).toBeCloseTo(46.46);
  expect(values.find(x => x.metricKey === 'avg_delivery').num).toBe(28.5);
});
test('a speed total row is skipped', () =>
  expect(parseSpeedRows(SPEED).values.every(v => v.storeId === '000001')).toBe(true));
test('a sheet without Average OTD is not a speed export', () =>
  expect(() => parseSpeedRows([['Restaurant', 'Avg Delivery Time']])).toThrow(/Not a speed export/));
test('routines on-time is a percent', () => {
  const { values } = parseRoutinesRows([['Rest. Number', 'On Time %'], [39382, 0.928]]);
  expect(values).toHaveLength(1);
  expect(values[0]).toMatchObject({ storeId: '039382', metricKey: 'hutbot_on_time_pct', source: 'hutbot' });
  expect(values[0].num).toBeCloseTo(92.8);
});
test('a routines sheet without On Time % is rejected', () =>
  expect(() => parseRoutinesRows([['Store #', 'Other']])).toThrow(/Not a routines export/));
