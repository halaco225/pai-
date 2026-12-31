const { rowsFromSheet } = require('../scripts/aop-seed');

describe('aop-seed rowsFromSheet', () => {
  test('keeps in-range goals for periods 1-3 only, with focus and tactics', () => {
    const cells = { C12: 60, D12: 61, E12: 62, F12: 63, K10: 'yes', B13: 'Do a thing', B14: '  ', B15: 'Another' };
    const r = rowsFromSheet('12345 Anytown', cells);
    expect(r.storeId).toBe('012345');
    expect(r.rows).toEqual([1, 2, 3].map(p => ({
      storeId: '012345', period: p, metric: 'win', goal: 59 + p, focus: true, tactics: 'Do a thing\nAnother',
    })));
    expect(r.skipped).toEqual([]);
  });

  test('finds the store id in F2 when the sheet name has none', () => {
    const r = rowsFromSheet('Sheet1', { F2: 'Anytown 12345', C18: 20, K16: 'No' });
    expect(r.storeId).toBe('012345');
    expect(r.rows).toEqual([{ storeId: '012345', period: 1, metric: 'otd', goal: 20, focus: false, tactics: null }]);
  });

  test('skips a dollar-sized variance with a reason', () => {
    const r = rowsFromSheet('12345 Anytown', { C30: 400, D30: -2 });
    expect(r.rows.map(x => x.goal)).toEqual([-2]);
    expect(r.skipped).toEqual([{ metric: 'col_var', period: 1, value: 400, reason: 'looks like dollars, enter percent variance' }]);
  });

  test('fractions and out-of-range values are reported, text and blanks are ignored', () => {
    const r = rowsFromSheet('12345 Anytown', { C12: 0.6, C24: 150, C18: 'Enter Variance to Plan', D18: '', E18: null });
    expect(r.rows).toEqual([]);
    expect(r.skipped).toEqual([
      { metric: 'win', period: 1, value: 0.6, reason: 'looks like a fraction, enter a whole percent' },
      { metric: 'retention', period: 1, value: 150, reason: 'out of range' },
    ]);
  });

  test('a blank template sheet yields nothing', () => {
    expect(rowsFromSheet('Template', { C12: 50 })).toEqual({ storeId: null, rows: [], skipped: [] });
  });
});
