// A stand-in server for looking at the AOP Tracker with made-up stores: the real
// page and the real routes/aop.js, over an in-memory database. No login, no
// Postgres, nothing real - the scorecard below is invented, not the policy.
//   node scripts/aop-demo.js [coach]     - "coach" signs you in as an area coach
const path = require('path');
const express = require('express');

const asCoach = process.argv[2] === 'coach';
const user = asCoach
  ? { username: 'coacha', name: 'Coach A', role: 'area_coach', scope: { type: 'area_coach', ac_name: 'Coach A' } }
  : { username: 'rdox', name: 'Region X', role: 'rdo', admin: true, scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } };

const YEAR = 2027;
const stores = [
  // id, name, coach, weekly sales, growth %, cos var, labor var, otd, win, retention
  ['010001', 'Store One', 'Coach A', 17700, 4, -0.2, 0.1, 9.5, 82, 92],
  ['010002', 'Store Two', 'Coach A', 14600, 1, -0.8, -0.3, 12.5, 61, 75],
  ['010003', 'Store Three', 'Coach A', 29000, -2, -1.4, -0.9, 15, 39, null],
  ['010004', 'Store Four', 'Coach B', 15400, 7, -0.4, 0, 11, 70, 55],
  ['010005', 'Store Five', 'Coach B', 17100, 0, -1.1, -0.6, 13.5, 48, 71],
  ['010006', 'Store Six', 'Coach B'], // no data at all, to show "waiting"
];
const assignments = {};
for (const [id, name, coach] of stores) assignments[id] = { store_id: id, store_name: name, area_coach: coach, region_coach: 'Region X', vp: 'VP One' };

const configs = { [YEAR]: {
  year: YEAR, quarters: { 1: [1, 2, 3], 2: [4, 5, 6], 3: [7, 8, 9], 4: [10, 11, 12, 13] },
  metrics: [
    { key: 'sales_growth', label: 'Sales Growth', unit: '%', weight: 20, dir: 'high', tiers: [5, 2, 0, -2] },
    { key: 'cos_var', label: 'COS Variance', unit: '%', weight: 10, dir: 'high', tiers: [-0.25, -0.75, -1.25, -1.75] },
    { key: 'col_var', label: 'COL Variance', unit: '%', weight: 10, dir: 'high', tiers: [0.5, -0.25, -0.75, -1.25] },
    { key: 'otd', label: 'OTD', unit: 'min', weight: 20, dir: 'low', tiers: [10, 12, 14, 16] },
    { key: 'win', label: 'WIN', unit: '%', weight: 30, dir: 'high', tiers: [80, 60, 40, 20] },
    { key: 'retention', label: 'Team Retention', unit: '%', weight: 10, dir: 'high', tiers: [85, 65, 45, 25] },
  ],
  bonus: [{ min: 4, amount: 400 }, { min: 3, amount: 100 }],
} };

const fake = (id, exports) => { require.cache[require.resolve(id)] = { id, filename: id, loaded: true, exports }; };
fake('../middleware/auth', { requireAuth: (req, res, next) => { req.session = { user }; next(); } });

// Not aop-data's weeksOf: requiring it here would load the real databases before they are faked.
const p1Start = Date.parse(require('../services/fiscal-calendar').FISCAL_PERIODS.find(p => p.year === YEAR && p.period === 1).start);
const p1 = [0, 1, 2].map(i => ({ weekStart: new Date(p1Start + i * 7 * 86400000).toISOString().slice(0, 10) })); // three weeks in, one to go
const wobble = [0.97, 1.02, 1.01];
fake('../services/frs-db', {
  getAssignments: async () => assignments,
  getValues: async weekStart => {
    const i = p1.findIndex(w => w.weekStart === weekStart);
    if (i < 0) return [];
    return stores.filter(s => s.length > 3).flatMap(([id, , , sales, growth, cos, col, otd]) => {
      const net = Math.round(sales * wobble[i]);
      const cell = (metricKey, num) => ({ rowType: 'store', rowKey: id, storeId: id, metricKey, num });
      return [cell('net_sales', net), cell('ly_sales', Math.round(net / (1 + growth / 100))), cell('cos_var_pct', cos - 0.1 * (1 - i)),
        cell('total_labor_var_pct', col + 0.1 * (i - 1)), cell('otd', otd + 0.4 * (2 - i)), cell('guest_count', Math.round(net / 22))];
    });
  },
});

const goals = [], actuals = [];
const upsert = (list, row, keys) => {
  const i = list.findIndex(r => keys.every(k => String(r[k]) === String(row[k])));
  if (i < 0) list.push(row); else list[i] = row;
};
for (const [id, , , , , , , otd, win, ret] of stores) {
  if (win == null) continue;
  [1, 2, 3].forEach(period => {
    goals.push({ storeId: id, period, metric: 'win', goal: win + 2 * period, focus: id === '010002', tactics: id === '010002' ? 'Survey cards at every hand-off' : null });
    goals.push({ storeId: id, period, metric: 'otd', goal: otd - 0.5 * period, focus: false, tactics: null });
  });
  p1.forEach((w, i) => actuals.push({ storeId: id, weekStart: w.weekStart, metric: 'win', value: win - 3 + 1.5 * i, weight: 30 + 10 * i, source: 'smg', pulledAt: w.weekStart }));
  if (ret != null) actuals.push({ storeId: id, weekStart: p1[2].weekStart, metric: 'retention', value: ret, weight: null, source: 'manual', pulledAt: p1[2].weekStart });
}
fake('../services/aop-db', {
  initAopDB: async () => {},
  getConfig: async year => configs[year] || null,
  saveConfig: async (year, config) => { configs[year] = config; },
  getGoals: async ids => goals.filter(g => ids.includes(g.storeId)),
  saveGoal: async g => upsert(goals, g, ['storeId', 'period', 'metric']),
  deleteGoal: async g => { const i = goals.findIndex(r => r.storeId === g.storeId && r.period === g.period && r.metric === g.metric); if (i >= 0) goals.splice(i, 1); },
  getActuals: async (ids, from, to) => actuals.filter(a => ids.includes(a.storeId) && a.weekStart >= from && a.weekStart <= to),
  saveActual: async a => upsert(actuals, { ...a, pulledAt: new Date().toISOString().slice(0, 10) }, ['storeId', 'weekStart', 'metric']),
  getWinPeriods: async ids => stores.filter(s => ids.includes(s[0]) && s[8] != null).map(s => ({ storeId: s[0], periodEnd: '2027-01-25', value: s[8], weight: 120 })),
  snapshotWin: async () => {},
});

const app = express();
app.use(express.json());
app.get('/api/auth/me', (req, res) => res.json({ authenticated: true, user }));
app.use('/api/aop', require('../routes/aop'));
app.get('/aop', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'aop.html')));
app.use(express.static(path.join(__dirname, '..', 'public')));
const port = process.env.PORT || 3112;
app.listen(port, () => console.log(`AOP demo on http://localhost:${port}/aop as ${user.name}`));
