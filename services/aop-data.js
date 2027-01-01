'use strict';
// Turns stored weekly numbers into per-store week / period-to-date / quarter-to-date
// figures, grades and bonus. build is pure; load does the reads.
// Weekly rows: services/labor-db.js getSalesHistory already reads frs_values net_sales as one week per
//   week_start, and smg_win_scores.win_score is a whole percent (intel-smg-winscore.js strips the % sign).
//   Still to confirm on a real load: the sign of the two variance columns.
// Assumed: FRS top-block store rows (net_sales, ly_sales,
//   cos_var_pct, total_labor_var_pct, guest_count) are WEEKLY figures; one FRS load is one fiscal week.
// Variance metrics are negative when unfavourable. FRS `otd` is period-to-date as of its week, and
//   Win Score is not in frs_values: it is the SMG period-to-date score (smg_win_scores / aop_actuals).
// Units: whole percents everywhere (FRS stores whole percents), so config thresholds are whole percents
//   and sales_growth = growth() * 100. Percent values are passed through in FRS's unit unchanged.
const aopDb = require('./aop-db');
const frsDb = require('./frs-db');
const { FISCAL_PERIODS } = require('./fiscal-calendar');
const { normStoreId, weekFromParts } = require('./frs-week');
const { gpa, bonus, nextStep, pace, weighted, growth, quarterOf } = require('./aop-grade');

const ok = n => typeof n === 'number' && isFinite(n);
const KEYS = ['sales_growth', 'cos_var', 'col_var', 'otd', 'win', 'retention'];

function weeksOf(year, periods) {
  const out = [];
  for (const period of periods) for (let w = 1; w <= 4; w++) {
    const wk = weekFromParts(year, period, w);
    if (wk) out.push({ period, week: w, weekStart: wk.weekStart });
  }
  return out;
}

const periodSpan = (year, period) => FISCAL_PERIODS.find(p => p.year === year && p.period === period);

// Periods of the quarter up to and including `period`; BAD_PERIOD if the calendar or config lacks it.
function quarterPeriods(year, period, config) {
  const q = quarterOf(period, config);
  if (q === null || !periodSpan(year, period)) throw new Error('BAD_PERIOD');
  return config.quarters[q].filter(p => p <= period);
}

function build({ storeIds, year, period, config, frsByWeek = {}, actuals = [], goals = [], winPeriods = [] }) {
  const qPeriods = quarterPeriods(year, period, config);
  const qWeeks = weeksOf(year, qPeriods);
  const frs = {}, act = {}, win = {};
  for (const [ws, rows] of Object.entries(frsByWeek)) for (const r of rows || []) {
    const id = r.rowType === 'store' && normStoreId(r.storeId);
    if (id) ((frs[id] ??= {})[ws] ??= {})[r.metricKey] = r.num;
  }
  for (const a of actuals) {
    const id = normStoreId(a.storeId);
    if (id) (((act[id] ??= {})[a.weekStart] ??= {})[a.metric] = a);
  }
  for (const w of winPeriods) {
    const id = normStoreId(w.storeId);
    if (id) (win[id] ??= []).push(w);
  }
  const num = v => (ok(v) ? v : null);

  return Object.fromEntries(storeIds.map(raw => {
    const sid = normStoreId(raw);
    const f = (ws, k) => num(frs[sid]?.[ws]?.[k]);
    const a = (ws, m) => act[sid]?.[ws]?.[m];
    const av = (ws, m) => num(a(ws, m)?.value);
    const grades = values => { const g = gpa(values, config); return { grades: g.grades, gpa: g.gpa, coverage: g.coverage }; };

    // Weekly cells. otd and win are period-to-date as of that week, not that week alone.
    const weekValues = ws => {
      const csr = a(ws, 'otd')?.source === 'csr' ? av(ws, 'otd') : null;
      const otd = csr ?? f(ws, 'otd');
      const g = growth([{ sales: f(ws, 'net_sales'), ly: f(ws, 'ly_sales') }]);
      const v = {
        sales_growth: g === null ? null : g * 100,
        cos_var: f(ws, 'cos_var_pct'), col_var: f(ws, 'total_labor_var_pct'),
        otd, win: av(ws, 'win'), retention: av(ws, 'retention'),
      };
      if (otd !== null && csr === null) v.otdPreview = true;
      if (v.win !== null) v.winPtd = true;
      return v;
    };
    const wk = Object.fromEntries(qWeeks.map(w => [w.weekStart, weekValues(w.weekStart)]));

    // Roll a run of weeks up. otd: true weekly csr actuals if any, else the latest week's PTD figure.
    const roll = weeks => {
      const g = growth(weeks.map(w => ({ sales: f(w.weekStart, 'net_sales'), ly: f(w.weekStart, 'ly_sales') })));
      return g === null ? null : g * 100;
    };
    const wvar = (weeks, key) => weighted(weeks.map(w => ({ value: f(w.weekStart, key), weight: f(w.weekStart, 'net_sales') })));
    const latest = (weeks, m) => { for (let i = weeks.length - 1; i >= 0; i--) { const x = av(weeks[i].weekStart, m); if (x !== null) return x; } return null; };
    const otdOf = weeks => {
      const csr = weeks.map(w => a(w.weekStart, 'otd')).filter(x => x && x.source === 'csr' && ok(x.value));
      if (csr.length) return { value: weighted(csr.map(x => ({ value: x.value, weight: x.weight }))), weight: csr.reduce((s, x) => s + (ok(x.weight) ? x.weight : 1), 0), preview: false };
      for (let i = weeks.length - 1; i >= 0; i--) {
        const v = f(weeks[i].weekStart, 'otd');
        if (v !== null) return { value: v, weight: weeks.reduce((s, w) => s + (f(w.weekStart, 'guest_count') ?? 0), 0) || null, preview: true };
      }
      return { value: null, weight: null, preview: false };
    };
    const winOf = p => {
      const s = periodSpan(year, p);
      const rows = (win[sid] || []).filter(w => s && w.periodEnd >= s.start && w.periodEnd <= s.end).sort((x, y) => (x.periodEnd < y.periodEnd ? -1 : 1));
      const r = rows[rows.length - 1];
      // A zero or missing survey count means unknown, not no say: weight 1.
      return r ? { value: r.value, weight: r.weight || 1 } : { value: null, weight: null };
    };
    const periodValues = p => {
      const ws = qWeeks.filter(w => w.period === p);
      const o = otdOf(ws), w = winOf(p);
      return { ws, o, w, values: { sales_growth: roll(ws), cos_var: wvar(ws, 'cos_var_pct'), col_var: wvar(ws, 'total_labor_var_pct'), otd: o.value, win: w.value, retention: latest(ws, 'retention') } };
    };

    const cur = periodValues(period);
    const ptdValues = cur.values;
    if (cur.o.preview) ptdValues.otdPreview = true;

    const ps = qPeriods.map(periodValues);
    const qtdValues = {
      sales_growth: roll(qWeeks), cos_var: wvar(qWeeks, 'cos_var_pct'), col_var: wvar(qWeeks, 'total_labor_var_pct'),
      // shortcut: if any period lacks guest_count, all periods weigh equally; upgrade if that bites.
      otd: weighted(ps.map(x => ({ value: x.o.value, weight: ps.every(y => y.o.value === null || y.o.weight) ? x.o.weight : 1 }))),
      win: weighted(ps.map(x => ({ value: x.w.value, weight: x.w.weight }))),
      retention: latest(qWeeks, 'retention'),
    };
    if (ps.some(x => x.o.preview)) qtdValues.otdPreview = true;
    const q = grades(qtdValues);

    const g = {};
    for (const r of goals) if (normStoreId(r.storeId) === sid) ((g[r.metric] ??= {})[r.period] = { goal: r.goal, focus: r.focus, tactics: r.tactics });
    const paceOf = Object.fromEntries(config.metrics.map(m => [m.key, pace(ptdValues[m.key], g[m.key]?.[period]?.goal ?? null, m.dir)]));
    // Actual-based metrics report when they were pulled; FRS-based ones the week they cover.
    const pulledOf = k => {
      for (let i = qWeeks.length - 1; i >= 0; i--) {
        const x = a(qWeeks[i].weekStart, k);
        if (x && ok(x.value) && x.pulledAt && (k !== 'otd' || x.source === 'csr')) return new Date(x.pulledAt).toISOString().slice(0, 10);
      }
      return null;
    };
    const fresh = {}, freshKind = {};
    for (const k of KEYS) {
      const p = ['otd', 'win', 'retention'].includes(k) ? pulledOf(k) : null;
      fresh[k] = p ?? qWeeks.filter(w => wk[w.weekStart][k] !== null).map(w => w.weekStart).pop() ?? null;
      freshKind[k] = p ? 'pulled' : 'week';
    }
    // Why a grade is not final yet: something is ungraded, or OTD is still the FRS preview.
    const why = (gr, vals) => {
      const reasons = [];
      if (gr.coverage < 1) reasons.push(Math.round(gr.coverage * 100) + '% of weight graded');
      if (vals.otdPreview) reasons.push('OTD is a preview until the CSR number lands');
      return { provisional: reasons.length > 0, reasons };
    };
    const p = grades(ptdValues);
    // Last week's standing: the period before its latest week with any data, for the week-over-week arrows.
    const lastIdx = cur.ws.map(w => KEYS.some(k => wk[w.weekStart][k] !== null)).lastIndexOf(true);
    let prev = null;
    if (lastIdx > 0) {
      const pw = cur.ws.slice(0, lastIdx);
      const values = { sales_growth: roll(pw), cos_var: wvar(pw, 'cos_var_pct'), col_var: wvar(pw, 'total_labor_var_pct'), otd: otdOf(pw).value, win: latest(pw, 'win'), retention: latest(pw, 'retention') };
      const pg = grades(values);
      prev = { values, gpa: pg.gpa, coverage: pg.coverage };
    }

    return [sid, {
      history: ps.map((x, i) => { const h = grades(x.values); return { period: qPeriods[i], gpa: h.gpa, values: x.values, grades: h.grades }; }),
      weeks: qWeeks.filter(w => w.period === period).map(w => ({ ...w, values: wk[w.weekStart], ...grades(wk[w.weekStart]) })),
      // The scorecard GPA is the period's; the quarter only decides the bonus.
      ptd: { values: ptdValues, ...p, ...why(p, ptdValues), prev, pace: paceOf, next: nextStep(ptdValues, config) },
      qtd: { values: qtdValues, ...q, bonus: bonus(q.gpa, config), ...why(q, qtdValues), next: nextStep(qtdValues, config) },
      goals: g, fresh, freshKind,
    }];
  }));
}

async function load({ storeIds, year, period }) {
  const config = await aopDb.getConfig(year);
  if (!config) throw new Error('NO_CONFIG');
  const ids = storeIds.map(normStoreId).filter(Boolean);
  const qPeriods = quarterPeriods(year, period, config);
  const weeks = weeksOf(year, qPeriods);
  const spans = qPeriods.map(p => periodSpan(year, p));
  const [rows, actuals, goals, winPeriods] = await Promise.all([
    Promise.all(weeks.map(w => frsDb.getValues(w.weekStart))),
    aopDb.getActuals(ids, weeks[0].weekStart, weeks[weeks.length - 1].weekStart),
    aopDb.getGoals(ids, year),
    aopDb.getWinPeriods(ids, spans[0].start, spans[spans.length - 1].end),
  ]);
  const frsByWeek = Object.fromEntries(weeks.map((w, i) => [w.weekStart, rows[i]]));
  return build({ storeIds: ids, year, period, config, frsByWeek, actuals, goals, winPeriods });
}

module.exports = { weeksOf, build, load };
