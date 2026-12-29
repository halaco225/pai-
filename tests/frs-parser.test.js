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

const H = [null, 'Net Sales', 'RGM Hours'];
const keys = (vals, mk) => vals.filter(v => v.metricKey === mk).map(v => v.rowKey);
test('a blank-label row with numbers is not a store', () => {
  const r = parseFrsRows([[null, null, null, null, 'Net Sales', 'RGM Hours'], [null, null, null, null, 5000, 90]]);
  expect(r).toMatchObject({ values: [], storeCount: 0 });
});
test('a repeated total label in one block gets a suffix; across blocks it is one key', () => {
  const r = parseFrsRows([H, ['Total', 1], ['Total', 2], ['Total', 3], [null, 'Count', 'LY Count'], ['Total', 9]]);
  expect(keys(r.values, 'net_sales')).toEqual(['Total', 'Total (2)', 'Total (3)']);
  expect(keys(r.values, 'guest_count')).toEqual(['Total']);
});
test('a store repeated in one block: first row wins', () => {
  const r = parseFrsRows([H, ['S000001', 1], ['S000001', 2]]);
  expect(r.values.map(v => v.num)).toEqual([1]);
  expect(r.storeCount).toBe(1);
});
test('two headers resolving to one key: first column wins, unknown reported once', () => {
  const a = parseFrsRows([[null, 'Net Sales', 'Ttl Labor Var %', 'COS Var %', 'COS Var w/ .7% Waste'], ['S000001', 1, 2, 3, 4]]);
  expect(a.values.filter(v => v.metricKey === 'cos_var_pct').map(v => v.num)).toEqual([3]);
  const b = parseFrsRows([[null, 'Net Sales', 'Foo Bar', 'FOO BAR'], ['S000001', 1, 2, 3]]);
  expect(b.unknownHeaders).toEqual([{ block: 'top', header: 'Foo Bar', key: 'x_top_foo_bar' }]);
});
test('a second header row of the same block later in the sheet takes over the columns', () => {
  const r = parseFrsRows([H, ['S000001', 1, 2], [null, 'Net Sales', 'COS %'], ['S000002', 5, 6]]);
  expect(pick(r.values, '000002', 'cos_pct').num).toBe(6);
  expect(pick(r.values, '000002', 'rgm_hours')).toBeUndefined();
});
test('a store in the top block only is still counted', () =>
  expect(parseFrsRows([H, ['S000001', 1], [null, 'Count', 'LY Count'], ['S000002', 1]]).storeCount).toBe(2));
test('a store label with trailing spaces matches', () =>
  expect(parseFrsRows([H, ['S000001 - First St   ', 1]]).values[0].storeId).toBe('000001'));
test('two 200-character headers that share a start are two columns, each key within 60', () => {
  const a = 'Q'.repeat(194) + ' first', b = 'Q'.repeat(193) + ' second';
  const r = parseFrsRows([[null, 'Net Sales', a, b], ['S000001', 1, 2, 3]]);
  expect(r.unknownHeaders).toHaveLength(2);
  const [ka, kb] = r.unknownHeaders.map(u => u.key);
  expect(ka).not.toBe(kb);
  expect([ka.length <= 60, kb.length <= 60]).toEqual([true, true]);
  expect([pick(r.values, '000001', ka).num, pick(r.values, '000001', kb).num]).toEqual([2, 3]);
});
test('a 300-character total label fits the 120-character row key, and a repeat stays apart', () => {
  const long = 'T'.repeat(300);
  const r = parseFrsRows([H, [long, 1], [long, 2]]);
  const rk = keys(r.values, 'net_sales');
  expect(rk).toHaveLength(2);
  expect(rk.every(k => k.length <= 120)).toBe(true);
  expect(rk[0]).not.toBe(rk[1]);
  expect(rk[1].endsWith(' (2)')).toBe(true);
});
test('a numeric header cell is looked up as text', () => {
  const r = parseFrsRows([[null, 'Net Sales', 2024], ['S000001', 1, 2]]);
  expect(r.unknownHeaders).toEqual([{ block: 'top', header: '2024', key: 'x_top_2024' }]);
});
