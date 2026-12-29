const { propose, apply } = require('../services/parsers/frs-other-parser');

const KNOWN = new Set(['000001', '000002', '000003']);
const SHEET = [
  ['Cheese check', null, null],
  [null, null, null],
  ['Store #', 'Cheese Variance', 'Net Sales', ''],
  ['S000001 - First St', 1.5, 900, 'x'],
  ['000002', '2.5%', 800, null],
  ['Coach A Total', 2, 1700, null],
  ['999999', 3, 10, null],
  ['000001', 9, 9, null],
];

describe('propose', () => {
  test('finds the header row by a store header name', () => {
    const p = propose(SHEET, KNOWN);
    expect(p).toMatchObject({ headerRow: 2, storeCol: 0, matched: 2, unmatched: 2 });
    expect(p.columns).toEqual([
      { index: 1, header: 'Cheese Variance', samples: ['1.5', '2.5%', '2'] },
      { index: 2, header: 'Net Sales', samples: ['900', '800', '1700'] },
    ]);
  });

  test('totals and unknown store numbers are counted as unmatched, with their labels', () => {
    const p = propose(SHEET, KNOWN);
    expect(p.unmatchedSamples).toEqual(['Coach A Total', '999999']);
  });

  test('with no known header, the column with the most store numbers is the store column', () => {
    const rows = [
      ['Report', null, null],
      ['Name', 'Unit Code', 'Score'],
      ['Alpha', 'S000001', 4],
      ['Beta', '000003', 5],
      ['Gamma', 'junk', 6],
    ];
    const p = propose(rows, KNOWN);
    expect(p).toMatchObject({ headerRow: 1, storeCol: 1, matched: 2, unmatched: 1, unmatchedSamples: ['junk'] });
    expect(p.columns.map(c => c.header)).toEqual(['Name', 'Score']);
  });

  test('store numbers from the very first row, with no header above them -> refused', () =>
    expect(() => propose([['000001', 1], ['000002', 2]], KNOWN)).toThrow('No header row above the store numbers'));

  test('no store numbers anywhere -> refused', () =>
    expect(() => propose([['A', 'B'], ['x', 1], ['y', 2]], KNOWN)).toThrow('No store numbers found in that file'));

  test('header names are matched trimmed, single-spaced and in any case', () =>
    expect(propose([['  rest.   NUMBER ', 'X'], ['000001', 1]], KNOWN).storeCol).toBe(0));
});

describe('apply', () => {
  const base = { headerRow: 2, storeCol: 0 };
  const run = columns => apply(SHEET, { ...base, columns }, KNOWN);

  test('one value per matched store, from the chosen column, first row wins', () => {
    const r = run([{ index: 1, label: 'Cheese Variance' }]);
    expect(r.columns).toEqual([{ key: 'x_extra_cheese_variance', label: 'Cheese Variance' }]);
    expect(r.storeCount).toBe(2);
    expect(r.values).toEqual([
      { rowType: 'store', rowKey: '000001', storeId: '000001', rowOrder: 0, metricKey: 'x_extra_cheese_variance', num: 1.5, text: null, source: 'other' },
      { rowType: 'store', rowKey: '000002', storeId: '000002', rowOrder: 0, metricKey: 'x_extra_cheese_variance', num: 2.5, text: null, source: 'other' },
    ]);
  });

  test('empty cells are skipped', () => {
    const r = run([{ index: 3, label: 'Note' }]);
    expect(r.values.map(v => [v.storeId, v.text])).toEqual([['000001', 'x']]);
  });

  test('keys always start x_extra_, and Net Sales is not the FRS Net Sales', () => {
    const r = run([{ index: 2, label: 'Net Sales' }, { index: 1, label: '  Cheese  ' }]);
    expect(r.columns.map(c => c.key)).toEqual(['x_extra_net_sales', 'x_extra_cheese']);
    expect(r.columns[1].label).toBe('Cheese');
    expect(r.values.every(v => v.metricKey.startsWith('x_extra_'))).toBe(true);
  });

  test('a key sent with a column is ignored', () =>
    expect(run([{ index: 1, label: 'Cheese', key: 'net_sales' }]).columns[0].key).toBe('x_extra_cheese'));

  test('refuses the store column itself', () => expect(() => run([{ index: 0, label: 'A' }])).toThrow('Bad column choice'));
  test('refuses an index outside the header row', () => {
    expect(() => run([{ index: 4, label: 'A' }])).toThrow('Bad column choice');
    expect(() => run([{ index: -1, label: 'A' }])).toThrow('Bad column choice');
    expect(() => run([{ index: 1.5, label: 'A' }])).toThrow('Bad column choice');
  });
  test('refuses an empty or over-long name', () => {
    expect(() => run([{ index: 1, label: '   ' }])).toThrow('Bad column name');
    expect(() => run([{ index: 1, label: 'L'.repeat(81) }])).toThrow('Bad column name');
    expect(() => run([{ index: 1 }])).toThrow('Bad column name');
  });
  test('refuses two columns that come to one name', () =>
    expect(() => run([{ index: 1, label: 'Cheese' }, { index: 2, label: 'cheese!' }])).toThrow('Two columns have the same name'));
  test('a header row outside the sheet is a bad column choice, not a crash', () =>
    expect(() => apply(SHEET, { headerRow: 99, storeCol: 0, columns: [{ index: 1, label: 'A' }] }, KNOWN)).toThrow('Bad column choice'));
});
