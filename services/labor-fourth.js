// One fiscal week of HotSchedules numbers per store, from the same Fourth report
// the morning brief reads a day at a time ("LABOR - Overview Report By Location"):
// forecast sales, scheduled labor $ and actual labor $. Asked for a week that has
// not happened yet, the sales column is the forecast and the schedule is whatever
// has been built so far.
const fs = require('fs');
const XLSX = require('xlsx');
const { downloadFourthReport } = require('./intel-fourth');
const { detectColumns, parseLocation, num } = require('./parsers/fourth-labor-parser');
const { normStoreId } = require('./frs-week');

// One row per store, or nothing. Two rows for a store means the report came back
// by day or by week instead of summed, and picking one would be a quiet wrong number.
function readWeek(filePath) {
  const wb = XLSX.readFile(filePath, { cellDates: false, raw: true });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: null });
  const C = detectColumns(rows);
  const head = rows.slice(0, 5).find(r => r && r.some(c => /sch(ed)? ?lab(or)? ?\$/i.test(String(c || ''))));
  if (!head) throw new Error('The HotSchedules report has no scheduled labor column');
  const weekCol = head.findIndex(c => /^week$/i.test(String(c || '').trim()));
  const out = new Map();
  let weekLabel = null;
  for (const r of rows) {
    const loc = r && parseLocation(r[0]), storeId = loc && normStoreId(loc.store_id);
    if (!storeId) continue;
    if (out.has(storeId)) throw new Error('The HotSchedules report came back with more than one row per store, so the week could not be read');
    if (weekCol >= 0 && weekLabel == null && r[weekCol] != null) weekLabel = String(r[weekCol]);
    out.set(storeId, { storeId, sales: num(r[C.af_sales]), sched: num(r[C.sch_lab_dollar]), actual: num(r[C.act_lab_dollar]) });
  }
  return { stores: [...out.values()], weekLabel };
}

async function pullRange(from, to) {
  const dl = await downloadFourthReport('LABOR', from, to);
  if (!dl.success) throw new Error(dl.error || 'HotSchedules did not answer');
  try { return readWeek(dl.filePath); } finally { fs.unlink(dl.filePath, () => {}); }
}

// The whole week, and while it is running a second read of just the days that are
// over (through yesterday): there the sales are actual, so sales and labor so far
// are a true running total rather than actual days mixed with forecast ones.
async function pullWeek(week, today) {
  const full = await pullRange(week.weekStart, week.weekEnd);
  if (!(today > week.weekStart && today <= week.weekEnd)) return full;
  const through = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  const soFar = new Map((await pullRange(week.weekStart, through)).stores.map(s => [s.storeId, s]));
  for (const s of full.stores) {
    const w = soFar.get(s.storeId);
    Object.assign(s, { wtdSales: w ? w.sales : null, wtdActual: w ? w.actual : null, wtdSched: w ? w.sched : null, wtdThrough: through });
  }
  return full;
}

const configured = () => !!(process.env.FOURTH_USER && process.env.FOURTH_PASSWORD);

module.exports = { pullWeek, readWeek, configured };
