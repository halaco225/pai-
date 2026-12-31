// Turn area coaches' AOP workbooks into the goals file the admin import takes.
//   node scripts/aop-seed.js <folder-with-*AOP*.xlsx> <out.json>
// The folder and the output stay outside the repo (or under reference/, which is gitignored).
const fs = require('fs');
const path = require('path');
const { normStoreId } = require('../services/frs-week');

const YEAR = 2027;
const PERIOD_COLS = { C: 1, D: 2, E: 3 }; // F is period 4, outside Q1
// goalRow; focus sits in K four rows above, tactics in B on the three rows after the goal row.
const METRICS = [
  { metric: 'win', row: 12, min: 20, max: 100 },
  { metric: 'otd', row: 18, min: 8, max: 40 },
  { metric: 'retention', row: 24, min: 20, max: 100 },
  { metric: 'col_var', row: 30, min: -10, max: 10 },
  { metric: 'cos_var', row: 36, min: -10, max: 10 },
];

const text = v => (v == null ? '' : String(v).trim());

function rowsFromSheet(name, cells) {
  const m = /(?<!\d)\d{5,6}(?!\d)/.exec(name) || /(?<!\d)\d{5,6}(?!\d)/.exec(text(cells.F2));
  const storeId = m ? normStoreId(m[0]) : null;
  if (!storeId) return { storeId: null, rows: [], skipped: [] };
  const rows = [];
  const skipped = [];
  for (const { metric, row, min, max } of METRICS) {
    const focus = text(cells['K' + (row - 2)]).toLowerCase() === 'yes';
    const lines = [1, 2, 3].map(i => text(cells['B' + (row + i)])).filter(Boolean);
    const tactics = lines.length ? lines.join('\n') : null;
    for (const [col, period] of Object.entries(PERIOD_COLS)) {
      const raw = cells[col + row];
      const value = typeof raw === 'number' ? raw : /^\s*-?\d+(\.\d+)?\s*$/.test(text(raw)) ? Number(raw) : NaN;
      if (!Number.isFinite(value)) continue;
      if (value >= min && value <= max) rows.push({ storeId, period, metric, goal: value, focus, tactics });
      else if ((metric === 'win' || metric === 'retention') && value > 0 && value < 1) {
        skipped.push({ metric, period, value, reason: 'looks like a fraction, enter a whole percent' });
      } else {
        skipped.push({ metric, period, value, reason: min < 0 ? 'looks like dollars, enter percent variance' : 'out of range' });
      }
    }
  }
  return { storeId, rows, skipped };
}

function main(dir, out) {
  if (!dir || !out) {
    console.error('usage: node scripts/aop-seed.js <folder-with-workbooks> <out.json>');
    process.exit(1);
  }
  const repo = path.resolve(__dirname, '..');
  const dest = path.resolve(out);
  const rel = path.relative(repo, dest);
  const inRepo = rel === '' || !(rel.startsWith('..') || path.isAbsolute(rel));
  if (inRepo && !/^reference[\\/]/.test(rel)) {
    console.error(`Refusing to write ${dest}: inside the repo, which is public. Use a path outside it or under reference/.`);
    process.exit(1);
  }
  const XLSX = require('xlsx');
  const goals = [];
  for (const file of fs.readdirSync(dir).filter(f => /AOP.*\.xlsx$/i.test(f) && !f.startsWith('~$'))) {
    const wb = XLSX.readFile(path.join(dir, file));
    for (const name of wb.SheetNames) {
      if (/^calculator$|^sample/i.test(name.trim())) continue;
      const cells = {};
      for (const [addr, c] of Object.entries(wb.Sheets[name])) if (addr[0] !== '!') cells[addr] = c.v;
      const r = rowsFromSheet(name, cells);
      if (!r.storeId) continue;
      goals.push(...r.rows);
      for (const s of r.skipped) console.log(`skipped ${r.storeId} ${s.metric} P${s.period} (${s.value}): ${s.reason}`);
    }
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify({ year: YEAR, goals }, null, 1));
  console.log(`${goals.length} goals, ${new Set(goals.map(g => g.storeId)).size} stores -> ${dest}`);
}

if (require.main === module) main(...process.argv.slice(2));
module.exports = { rowsFromSheet };
