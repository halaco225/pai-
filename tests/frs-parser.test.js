const { parseFrsRows } = require('../services/parsers/frs-parser');

const SHEET = [
  [null, null, null, null, 'Sales Performance'],
  [null, null, null, null, 'Net Sales', 'RGM Hours', 'Ttl Labor Var %', 'Mystery Col'],
  ['Region X', null, null, null, 5000, 90, 1.2, 7],
  ['Coach A'],
  ['S000001 - First St', null, null, null, 2000, 36, -1.2, 1],
  ['S000002 - Second St', null, null, null, 3000, '*****', 0.4, null],
  ['Coach A Total', null, null, null, 5000, 90, 1.2, 7],
  [],
  [null, null, null, null, 'Count', 'LY Count', 'Disc %'],
  ['Coach A'],
  ['S000001 - First St', null, null, null, 700, 650, 1.5],
];

const pick = (vals, rowKey, metricKey) => vals.find(v => v.rowKey === rowKey && v.metricKey === metricKey);

test('a store row carries values from both blocks under one key', () => {
  const { values, storeCount } = parseFrsRows(SHEET);
  expect(storeCount).toBe(2);
  expect(pick(values, '000001', 'rgm_hours')).toMatchObject({ rowType: 'store', storeId: '000001', num: 36, source: 'frs' });
  expect(pick(values, '000001', 'disc_pct').num).toBe(1.5);
  expect(pick(values, '000001', 'total_labor_var_pct').num).toBe(-1.2);
});
test('rowOrder is the sheet row of first appearance', () => {
  const { values } = parseFrsRows(SHEET);
  expect(pick(values, '000001', 'disc_pct').rowOrder).toBe(4);
});
test('totals are kept as totals', () =>
  expect(pick(parseFrsRows(SHEET).values, 'Coach A Total', 'net_sales')).toMatchObject({ rowType: 'total', storeId: null, num: 5000 }));
test('a heading row emits nothing', () =>
  expect(parseFrsRows(SHEET).values.some(v => v.rowKey === 'Coach A')).toBe(false));
test('a non-number is text, not zero', () =>
  expect(pick(parseFrsRows(SHEET).values, '000002', 'rgm_hours')).toMatchObject({ num: null, text: '*****' }));
test('numeric strings become numbers', () => {
  const rows = [[null, 'Net Sales', 'RGM Hours', 'Disc %'], ['S000003', ' 1,234 ', '$5'], ['S000004', '2.5%', '  ']];
  const { values } = parseFrsRows(rows);
  expect(pick(values, '000003', 'net_sales').num).toBe(1234);
  expect(pick(values, '000003', 'rgm_hours').num).toBe(5);
  expect(pick(values, '000004', 'net_sales').num).toBe(2.5);
  expect(pick(values, '000004', 'rgm_hours')).toBeUndefined();
});
test('an empty cell emits nothing', () =>
  expect(pick(parseFrsRows(SHEET).values, '000002', 'x_top_mystery_col')).toBeUndefined());
test('an unknown header is kept and reported', () => {
  const r = parseFrsRows(SHEET);
  expect(r.unknownHeaders).toEqual([{ block: 'top', header: 'Mystery Col', key: 'x_top_mystery_col' }]);
  expect(pick(r.values, '000001', 'x_top_mystery_col').num).toBe(1);
});
test('a repeated header keeps the first column', () => {
  const { values } = parseFrsRows([[null, 'Net Sales', 'Net Sales'], ['S000001', 1, 2]]);
  expect(values.filter(v => v.metricKey === 'net_sales').map(v => v.num)).toEqual([1]);
});
test('a sheet with no header row gives nothing', () =>
  expect(parseFrsRows([['S000001 - First St', 1, 2]])).toMatchObject({ values: [], storeCount: 0 }));
