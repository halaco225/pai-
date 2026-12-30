// Local check only: does P.AI's target match a filled checker tab in a real
// workbook? Reads, never writes. The workbook holds wage data, so it stays off
// the repo; pass its path. The four shift constants are passed too, never stored here.
//
//   node scripts/labor-parity.js <workbook.xlsx> "<checker tab>" <base> <threshold> <step> <subtract> [year]
const XLSX = require('xlsx');
const { parsePlanFile } = require('../services/parsers/labor-plan-parser');
const { target } = require('../services/labor-math');
const { normStoreId } = require('../services/frs-week');

const [file, tab, base, threshold, step, subtract, yearArg] = process.argv.slice(2);
if (!file || !tab || !subtract) {
  console.error('usage: node scripts/labor-parity.js <workbook.xlsx> "<checker tab>" <base> <threshold> <step> <subtract> [year]');
  process.exit(2);
}
const settings = { base: +base, threshold: +threshold, step: +step, subtract: +subtract };
const plan = parsePlanFile(file);
const ws = XLSX.readFile(file, { sheets: [tab] }).Sheets[tab];
if (!ws) { console.error(`No tab "${tab}"`); process.exit(2); }
const v = a => (ws[a] ? ws[a].v : null);
const period = +v('B3');
const years = [...new Set(plan.rows.filter(r => r.period === period).map(r => r.year))];
const year = yearArg ? +yearArg : years[0];
console.log(`period ${period}, plan years with that period: ${years.join(', ')}; using ${year}`);

let max = 0, n = 0;
// Store columns E, H, K ... AF; the % sits one column to the right.
for (let c = 4; c <= 31; c += 3) {
  const L = XLSX.utils.encode_col(c);
  const storeId = normStoreId(v(`${L}5`));
  const sales = v(`${L}7`), daas = v(`${L}9`), want = v(`${L}20`);
  if (!storeId || !(sales > 0)) continue;
  const p = plan.rows.find(r => r.storeId === storeId && r.period === period && r.year === year);
  const got = target(p, settings, sales, (daas || 0) * 100);
  const diff = got ? Math.abs(got.total - want) : NaN;
  n++;
  if (!(diff <= max)) max = diff;
  console.log(`col ${L}: workbook ${Math.round(want)}  P.AI ${got ? Math.round(got.total) : 'no plan'}  diff ${isNaN(diff) ? 'n/a' : diff.toFixed(2)}`);
}
console.log(`${n} stores, max difference $${isNaN(max) ? 'n/a' : max.toFixed(2)}`);
process.exit(max < 1 ? 0 : 1);
