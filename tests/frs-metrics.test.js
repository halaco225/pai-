const { METRICS, metricKeyForHeader } = require('../services/frs-metrics');

test('the same letter is two metrics', () => {
  expect(metricKeyForHeader('top', 'Ttl Labor Var %')).toEqual({ key: 'total_labor_var_pct', known: true });
  expect(metricKeyForHeader('bottom', 'Disc %')).toEqual({ key: 'disc_pct', known: true });
});
test('labels that moved between weeks', () => {
  expect(metricKeyForHeader('top', 'COS Var w/ .7% Waste').key).toBe('cos_var_pct');
  expect(metricKeyForHeader('top', 'ATMG $').key).toBe('atmg');
  expect(metricKeyForHeader('top', 'Forgot to Clock Out').key).toBe('forgot_clock_out');
  expect(metricKeyForHeader('bottom', 'PTD OTD').key).toBe('otd');
});
test('spacing and case do not matter', () =>
  expect(metricKeyForHeader('bottom', '  of deliveries ').key).toBe('of_deliveries'));
test('an unknown header is kept, not dropped', () =>
  expect(metricKeyForHeader('top', 'Brand New Column!')).toEqual({ key: 'x_top_brand_new_column', known: false }));
test('keys are unique and ten have thresholds', () => {
  expect(new Set(METRICS.map(m => m.key)).size).toBe(METRICS.length);
  expect(METRICS.filter(m => m.threshold !== null)).toHaveLength(10);
});
