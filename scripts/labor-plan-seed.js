// Turn a quarterly labor plan workbook into the file the server loads at start.
// Only the plan numbers the target needs are kept; RGM pay is never read.
//   node scripts/labor-plan-seed.js <workbook.xlsx> <name> <base> <threshold> <step> <subtract> [fromYear fromPeriod]
// e.g. ... "Q2 plan.xlsx" 2027-q2 113 7000 750 79 2027 4
const fs = require('fs');
const path = require('path');
const { parsePlanFile } = require('../services/parsers/labor-plan-parser');

const [file, name, base, threshold, step, subtract, fromYear, fromPeriod] = process.argv.slice(2);
if (!file || !/^[\w-]+$/.test(name || '') || ![base, threshold, step, subtract].every(v => Number(v) > 0)) {
  console.error('usage: node scripts/labor-plan-seed.js <workbook.xlsx> <name> <base> <threshold> <step> <subtract> [fromYear fromPeriod]');
  process.exit(1);
}
const parsed = parsePlanFile(file);
const from = fromYear ? Number(fromYear) * 100 + Number(fromPeriod || 1) : 0;
const columns = ['year', 'period', 'storeId', 'planWpra', 'crewPct', 'hamDollars', 'offsetDollars', 'shiftHoursAdj', 'shiftRate'];
const DP = { planWpra: 2, crewPct: 6, hamDollars: 2, offsetDollars: 2, shiftHoursAdj: 4, shiftRate: 4 };
const round = (v, d) => (v == null || d == null ? v : Math.round(v * 10 ** d) / 10 ** d);
const rows = parsed.rows.filter(r => r.year * 100 + r.period >= from).map(r => columns.map(k => round(r[k], DP[k])));
const out = { settings: { base: +base, threshold: +threshold, step: +step, subtract: +subtract }, columns, rows };
const dest = path.join(__dirname, '..', 'data', 'labor-plan', name + '.json');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, JSON.stringify(out).replace(/\],\[/g, '],\n['));
console.log(`${rows.length} rows, ${new Set(rows.map(r => r[2])).size} stores, ${[...new Set(rows.map(r => `${r[0]} P${r[1]}`))].join(', ')} -> ${dest}`);
for (const w of parsed.warnings) console.log('warning:', w);
