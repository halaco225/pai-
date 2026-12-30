// The labor checker's arithmetic, pure. Mirrors the "DM Sales & Labor Plan"
// workbook: the HotSchedules target is team + shift + HAM + offset, less DaaS.
// RGM salary cancels out of that sum, so it is never an input here.
//
// plan     = { crewPct (fraction of sales, includes DaaS), hamDollars, offsetDollars,
//              shiftHoursAdj, shiftRate }  - one store, one period, weekly dollars
// settings = { base, threshold, step, subtract } - the model's shift constants,
//              kept in the database because this repo is public
// daasPct  = percent (1.5 means 1.5%)

const ok = n => typeof n === 'number' && isFinite(n);

function target(plan, settings, sales, daasPct) {
  if (!plan || !settings || !ok(sales) || sales < 1 || !ok(daasPct)) return null;
  const team = plan.crewPct * sales;
  const daas = daasPct / 100 * sales;
  const hours = sales < settings.threshold ? settings.base : settings.base + (sales - settings.threshold) / settings.step;
  const shift = (hours + plan.shiftHoursAdj - settings.subtract) * plan.shiftRate;
  const ham = plan.hamDollars, offset = plan.offsetDollars;
  return { team, daas, crew: team - daas, shift, ham, offset, total: team + shift + ham + offset - daas };
}

// The workbook's lower section: the target at each sales step around the forecast.
function ladder(plan, settings, sales, daasPct, stepDollars = 500, each = 2) {
  const out = [];
  for (let k = -each; k <= each; k++) {
    const s = sales + k * stepDollars;
    const t = target(plan, settings, s, daasPct);
    if (t) out.push({ sales: s, target: t.total });
  }
  return out;
}

// weeks = [{ netSales, of1Pct, crewPct }]. FRS percents arrive either as 1.5 or
// 0.015 depending on the export; crew % is never under 1% of sales, so a crewPct
// at or below 1 means the row is in fractions.
function suggest(weeks, planRatio = 1) {
  const used = (weeks || []).filter(w => ok(w.netSales) && w.netSales > 0);
  if (!used.length) return { forecast: null, daasPct: null, weeksUsed: 0 };
  const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  const daas = used.filter(w => ok(w.of1Pct)).map(w => (ok(w.crewPct) && w.crewPct <= 1 ? w.of1Pct * 100 : w.of1Pct));
  return {
    forecast: avg(used.map(w => w.netSales)) * planRatio,
    daasPct: daas.length ? avg(daas) : null,
    weeksUsed: used.length,
  };
}

function status({ target: t, scheduled, approvedAt }) {
  if (!ok(t)) return 'no_plan';
  if (!ok(scheduled)) return 'needs_schedule';
  if (approvedAt) return 'approved';
  return scheduled > t ? 'over' : 'ready';
}

module.exports = { target, ladder, suggest, status };
