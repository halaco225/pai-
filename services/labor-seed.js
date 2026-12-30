// The labor plan lives in the repo, one file per quarter under data/labor-plan,
// and is loaded into the database every time the server starts. Nobody uploads
// anything: a new quarter is a new file and a deploy. Unlike the audit seeds,
// the file is the truth each time, so a corrected file corrects the site.
//   node scripts/labor-plan-seed.js <workbook.xlsx> <name> <base> <threshold> <step> <subtract> [fromYear fromPeriod]
const fs = require('fs');
const path = require('path');
const db = require('./labor-db');

const DIR = path.join(__dirname, '..', 'data', 'labor-plan');

function readPlanFile(file) {
  const f = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = f.rows.map(r => Object.fromEntries(f.columns.map((k, i) => [k, r[i]])));
  for (const r of rows) {
    if (!Number.isInteger(r.year) || !Number.isInteger(r.period) || !/^\d{6}$/.test(r.storeId)) throw new Error(`${path.basename(file)}: bad row for ${r.storeId}`);
  }
  for (const k of ['base', 'threshold', 'step', 'subtract']) if (!(f.settings && f.settings[k] > 0)) throw new Error(`${path.basename(file)}: ${k} is missing`);
  return { rows, settings: f.settings };
}

// Files load in name order, so a later quarter wins where two overlap.
async function loadPlans(dir = DIR) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort() : [];
  let count = 0;
  for (const name of files) {
    const { rows, settings } = readPlanFile(path.join(dir, name));
    await db.savePlan(rows, 'plan-file');
    for (const k of new Set(rows.map(r => `${r.year}|${r.period}`))) {
      const [year, period] = k.split('|').map(Number);
      await db.saveSettings(year, period, settings);
    }
    count += rows.length;
  }
  return { files: files.length, rows: count };
}

module.exports = { loadPlans, readPlanFile, DIR };
