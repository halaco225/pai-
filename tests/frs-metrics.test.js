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
test('a 200-character header fits the 60-character key, and two that share a start stay apart', () => {
  const a = 'Q'.repeat(194) + ' first', b = 'Q'.repeat(193) + ' second';
  const ka = metricKeyForHeader('bottom', a).key, kb = metricKeyForHeader('bottom', b).key;
  expect([a.length, b.length]).toEqual([200, 200]);
  expect(ka.length).toBeLessThanOrEqual(60);
  expect(kb.length).toBeLessThanOrEqual(60);
  expect(ka).not.toBe(kb);
  expect(metricKeyForHeader('bottom', a).key).toBe(ka);
  expect(metricKeyForHeader('top', 'Z'.repeat(200))).toMatchObject({ known: false });
});
test('Avg Prod Time is its own bottom metric, right after Avg Make Time', () => {
  const i = METRICS.findIndex(m => m.key === 'avg_make_time');
  expect(METRICS[i + 1]).toMatchObject({ key: 'avg_prod_time', label: 'Avg Prod Time', block: 'bottom', dir: null, threshold: null });
  expect(metricKeyForHeader('bottom', 'Avg Prod Time').key).toBe('avg_prod_time');
  expect(metricKeyForHeader('bottom', 'Avg Make Time').key).toBe('avg_make_time');
});
test('keys are unique and ten have thresholds', () => {
  expect(new Set(METRICS.map(m => m.key)).size).toBe(METRICS.length);
  expect(METRICS.filter(m => m.threshold !== null)).toHaveLength(10);
});

test('the workbook PTD headers land in P.AI\'s own columns, and fractions become whole percents', () => {
  const { metricKeyForHeader, asPercent } = require('../services/frs-metrics');
  expect(metricKeyForHeader('bottom', 'OTD PTD').key).toBe('otd');
  expect(metricKeyForHeader('bottom', 'Prod Time PTD').key).toBe('avg_prod_time');
  expect(metricKeyForHeader('bottom', 'WIN PTD').key).toBe('win_score');
  expect(metricKeyForHeader('bottom', 'HutBot PTD').key).toBe('hutbot_on_time_pct');
  expect(metricKeyForHeader('top', 'WIN PTD').known).toBe(false);
  expect([asPercent(0.33), asPercent(1), asPercent(52), asPercent(null)]).toEqual([33, 100, 52, null]);
});
