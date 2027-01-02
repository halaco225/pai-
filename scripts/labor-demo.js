// A stand-in server for looking at the Labor page with made-up stores: the real
// page and the real routes/labor.js, over an in-memory database. No login, no
// Postgres, nothing real. Run it, open http://localhost:3111/labor.
//   node scripts/labor-demo.js [coach]     - "coach" signs you in as an area coach
const path = require('path');
const express = require('express');

process.env.LABOR_REGIONS = ''; // the demo's made-up region is not the real pilot one
const asCoach =process.argv[2] === 'coach';
const user = asCoach
  ? { username: 'coacha', name: 'Coach A', role: 'area_coach', scope: { type: 'area_coach', ac_name: 'Coach A' } }
  : { username: 'rdox', name: 'Region X', role: 'rdo', scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } };

const stores = [
  ['010001', 'Store One', 'Coach A', 17700, 1.4], ['010002', 'Store Two', 'Coach A', 14600, 2.3], ['010003', 'Store Three', 'Coach A', 29000, 1.3],
  ['010004', 'Store Four', 'Coach B', 15400, 1.5], ['010005', 'Store Five', 'Coach B', 17100, 3.6], ['010006', 'Store Six', 'Coach B', 0, 0],
];
const assignments = {}, plan = {}, weeks = {};
for (const [id, name, coach, sales] of stores) {
  assignments[id] = { store_id: id, store_name: name, area_coach: coach, region_coach: 'Region X', vp: 'VP One' };
  // Store Six has no plan row, to show what that looks like.
  if (sales) plan[id] = { planWpra: sales * 0.98, crewPct: 0.12, hamDollars: 700, offsetDollars: 0, shiftHoursAdj: 10, shiftRate: 15 };
}
let settings = { base: 100, threshold: 6000, step: 500, subtract: 70 };
const DAY = 86400000;

const fake = (id, exports) => { require.cache[require.resolve(id)] = { id, filename: id, loaded: true, exports }; };
fake('../middleware/auth', { requireAuth: (req, res, next) => { req.session = { user }; next(); } });
fake('../services/frs-db', { getAssignments: async () => assignments, getMetrics: async () => [], getValues: async () => [], upsertValues: async () => {} });
fake('../services/frs-pull', { easternDay: d => d.toISOString().slice(0, 10) });
// HotSchedules stand-in: five stores have a forecast, three have built a schedule.
const hsRows = {};
let pulls = 0;
fake('../services/labor-fourth', {
  configured: () => true,
  // Each pull after the first moves the numbers a little, the way a store editing its schedule would.
  pullWeek: async () => (up => ({ weekLabel: 'demo', stores: stores.slice(0, 5).map(([id, , , sales], i) => ({ storeId: id, sales: Math.round(sales * 1.03 * up), sched: i < 3 ? Math.round(sales * 0.19 * up) : 0, actual: null,
    wtdSales: Math.round(sales * 0.13), wtdActual: Math.round(sales * 0.13 * (0.185 + i * 0.01)), wtdSched: Math.round(sales * 0.13 * 0.19), wtdThrough: new Date(Date.now() - DAY).toISOString().slice(0, 10) })) }))(1 + 0.02 * pulls++),
});
// The demo never sends anything: the senders are stand-ins that only log.
const realSend = require('../services/labor-send');
fake('../services/labor-send', {
  ...realSend, configured: () => ({ sms: true, email: true }),
  sendSms: async (to, body) => console.log('[demo text]', to, body),
  sendEmail: async (to, subject) => console.log('[demo email]', to, subject),
});
let contacts = [{ id: 1, storeId: '010001', kind: 'sms', address: '+15552010101', label: 'RGM', optedOut: false }], nextId = 2;
const sends = [];
fake('../services/labor-db', {
  getContacts: async ids => contacts.filter(c => ids.includes(c.storeId)),
  getContact: async id => contacts.find(c => c.id === id) || null,
  addContact: async c => { if (!contacts.some(x => x.storeId === c.storeId && x.address === c.address)) contacts.push({ id: nextId++, optedOut: false, ...c }); },
  removeContact: async id => { contacts = contacts.filter(c => c.id !== id); },
  markOptedOut: async () => {},
  logSend: async s => { sends.push({ ...s, at: new Date().toISOString() }); },
  getLastSends: async w => Object.fromEntries(sends.filter(s => s.weekStart === w && s.ok && s.what !== 'pace').map(s => [s.storeId, { at: s.at, by: s.by }])),
  reachedBefore: async a => [...new Set(sends.filter(s => s.ok && a.includes(s.address)).map(s => s.address))],
  freeze: async (w, rows) => { for (const r of rows) { const x = ((weeks[w] = weeks[w] || {})[r.storeId] = weeks[w][r.storeId] || {}); if (!x.frozenAt) Object.assign(x, { frozenAt: new Date().toISOString(), frozen: { forecast: r.forecast, daasPct: r.daasPct, scheduled: r.scheduled, target: r.target } }); } },
  saveActual: async (w, id, v) => { ((weeks[w] = weeks[w] || {})[id] = weeks[w][id] || {}).actualLabor = v; },
  getPeriodRows: async (from, to) => Object.fromEntries(Object.entries(weeks).filter(([w]) => w >= from && w <= to)
    .flatMap(([w, rows]) => Object.entries(rows).map(([id, r]) => [`${id}|${w}`, { actualLabor: r.actualLabor ?? null, forecast: r.frozen ? r.frozen.forecast : null }]))),
  // Every past day has a made-up HotSchedules figure, except Store Six, which has none.
  getDailyLabor: async (from, to) => {
    const out = [], today = new Date().toISOString().slice(0, 10);
    for (let t = Date.parse(from); t <= Date.parse(to); t += DAY) {
      const day = new Date(t).toISOString().slice(0, 10);
      if (day < today) stores.slice(0, 5).forEach(([id], i) => out.push({ storeId: 'S' + id, day, sales: 2100 + i * 160, pct: 19 + i * 0.7 }));
    }
    return out;
  },
  thaw: async (w, id) => { const r = (weeks[w] || {})[id]; if (r) { r.frozenAt = null; r.frozen = null; } },
  saveHs: async (w, rows) => { for (const r of rows) hsRows[`${r.storeId}|${w}`] = { ...r, pulledAt: new Date().toISOString() }; },
  getHs: async (from, to) => Object.fromEntries(Object.entries(hsRows).filter(([k]) => { const w = k.split('|')[1]; return w >= from && w <= to; })),
  getPlan: async () => plan,
  getSettings: async () => settings,
  latestSettings: async () => settings,
  getWeekRows: async w => weeks[w] || {},
  saveWeekRow: async (w, id, ch) => {
    const r = ((weeks[w] = weeks[w] || {})[id] = weeks[w][id] || {});
    Object.assign(r, ch, { approvedAt: null, approvedBy: null });
  },
  setApproved: async (w, id, by) => {
    const r = ((weeks[w] = weeks[w] || {})[id] = weeks[w][id] || {});
    r.approvedBy = by; r.approvedAt = by ? new Date().toISOString() : null;
  },
  getRoleActuals: async ids => Object.fromEntries(ids.map((id, i) => [id, { weekStart: '2026-12-22', crewPct: 13.2 + i, daasPct: 1.4, totalCrewPct: 14.6 + i, planCrewPct: 14, shiftAmHours: 96.5, rgmHours: 47.5, mgmtHours: 144, mgmtHoursPlan: 140, totalLaborPct: 24.8 + i, totalLaborPlanPct: 24.1 }])),
  getSalesHistory: async (ids, from, to) => {
    const out = [];
    for (const [id, , , sales, daas] of stores) {
      if (!ids.includes(id) || !sales) continue;
      let k = 0;
      for (let t = Date.parse(from); t <= Date.parse(to); t += 7 * DAY, k++) {
        if (t + 7 * DAY > Date.now()) continue; // FRS only has weeks that are over
        out.push({ storeId: id, weekStart: new Date(t).toISOString().slice(0, 10), netSales: sales * (0.97 + 0.02 * k), of1Pct: daas, crewPct: 17 });
      }
    }
    return out.sort((a, b) => a.weekStart.localeCompare(b.weekStart));
  },
  savePlan: async () => {}, saveSettings: async (y, p, s) => { settings = s; },
});

const app = express();
app.use(express.json());
app.get('/api/auth/me', (req, res) => res.json({ authenticated: true, user }));
app.use('/api/labor', require('../routes/labor'));
app.get('/labor', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'labor.html')));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.listen(3111, () => console.log(`Labor demo (${user.name}) on http://localhost:3111/labor`));
