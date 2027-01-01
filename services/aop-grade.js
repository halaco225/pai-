'use strict';
// The AOP scorecard's arithmetic, pure. The thresholds, weights and bonus bands
// come in as a config object (stored in the database: this repo is public).
// A missing value is null, never 0, and is left out of the GPA.
//
// config = { year, quarters: {1:[periods],...},
//            metrics: [{ key, label, unit, weight, dir:'high'|'low', tiers:[t5,t4,t3,t2] }],
//            bonus: [{ min, amount }] }

const ok = n => typeof n === 'number' && isFinite(n);

// Meeting a threshold exactly earns that grade.
function grade(value, metric) {
  if (!ok(value)) return null;
  const hit = metric.tiers.findIndex(t => (metric.dir === 'low' ? value <= t : value >= t));
  return hit < 0 ? 1 : 5 - hit;
}

function gpa(values, config) {
  const grades = {};
  let points = 0, graded = 0, total = 0;
  for (const m of config.metrics) {
    const g = grade(values[m.key], m);
    grades[m.key] = g;
    total += m.weight;
    if (g !== null) { points += m.weight * g; graded += m.weight; }
  }
  return { gpa: graded ? Math.round(points / graded * 100) / 100 : null, coverage: total ? graded / total : 0, grades };
}

function bonus(gpaValue, config) {
  if (!ok(gpaValue)) return 0;
  return config.bonus.filter(b => gpaValue >= b.min).reduce((best, b) => Math.max(best, b.amount), 0);
}

// The one metric to push next: the cheapest move that reaches a higher bonus
// band, else the biggest GPA gain.
function nextStep(values, config) {
  const now = gpa(values, config);
  if (now.gpa === null) return null;
  const have = bonus(now.gpa, config);
  let best = null;
  for (const m of config.metrics) {
    const g = now.grades[m.key];
    if (g === null || g === 5) continue;
    const target = m.tiers[4 - g]; // threshold of grade g + 1
    const gap = Math.abs(target - values[m.key]);
    const after = gpa({ ...values, [m.key]: target }, config).gpa;
    const pay = bonus(after, config);
    const cand = { key: m.key, target, gap, gpa: after, bonus: pay, crosses: pay > have, cost: gap / (Math.abs(target) || 1) };
    const better = !best || (cand.crosses !== best.crosses ? cand.crosses
      : cand.crosses ? cand.cost < best.cost : cand.gpa > best.gpa);
    if (better) best = cand;
  }
  if (!best) return null;
  const { key, target, gap, gpa: g2, bonus: b2 } = best;
  return { key, target, gap, gpa: g2, bonus: b2 };
}

function pace(actual, goal, dir) {
  if (!ok(actual) || !ok(goal)) return null;
  const diff = dir === 'low' ? goal - actual : actual - goal; // positive is better
  return { status: diff > 0 ? 'ahead' : diff === 0 ? 'on' : 'behind', gap: Math.abs(actual - goal) };
}

// A row with a null weight counts 1; a row with a null value is ignored.
function weighted(rows) {
  let sum = 0, w = 0;
  for (const r of rows) {
    if (!ok(r.value)) continue;
    const wt = ok(r.weight) ? r.weight : 1;
    sum += r.value * wt;
    w += wt;
  }
  return w ? sum / w : null;
}

function growth(rows) {
  let sales = 0, ly = 0;
  for (const r of rows) {
    if (!ok(r.sales) || !ok(r.ly)) continue;
    sales += r.sales;
    ly += r.ly;
  }
  return ly ? sales / ly - 1 : null;
}

function quarterOf(period, config) {
  const q = Object.keys(config.quarters).find(k => config.quarters[k].includes(period));
  return q ? Number(q) : null;
}

module.exports = { grade, gpa, bonus, nextStep, pace, weighted, growth, quarterOf };
