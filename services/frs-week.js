// Store ids and fiscal weeks for FRS Review. A week is keyed by its Tuesday (weekStart).
const { FISCAL_PERIODS } = require('./fiscal-calendar');

const DAY = 86400000;
const utc = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const iso = ms => new Date(ms).toISOString().slice(0, 10);

// "S039382 - Street", "1P039382", 39382 -> "039382"; totals and short ids -> null.
function normStoreId(raw) {
  const m = /^\s*(?:S|1P)?(\d{5,6})(?!\d)/i.exec(String(raw ?? ''));
  return m ? m[1].padStart(6, '0') : null;
}

function shape(p, k) {
  const startMs = utc(p.start) + k * 7 * DAY;
  const week = k + 1;
  return {
    year: p.year, period: p.period, week,
    weekStart: iso(startMs), weekEnd: iso(startMs + 6 * DAY),
    label: `P${p.period}W${week}`,
  };
}

function weekFromDate(dateStr) {
  const p = FISCAL_PERIODS.find(q => dateStr >= q.start && dateStr <= q.end);
  return p ? shape(p, Math.floor((utc(dateStr) - utc(p.start)) / (7 * DAY))) : null;
}

function weekFromParts(year, period, week) {
  const p = FISCAL_PERIODS.find(q => q.year === year && q.period === period);
  return p && week >= 1 && week <= 4 ? shape(p, week - 1) : null;
}

module.exports = { normStoreId, weekFromDate, weekFromParts };
