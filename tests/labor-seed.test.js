// The plan file in the repo, and loading it at startup.
jest.mock('../services/labor-db');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../services/labor-db');
const { loadPlans, readPlanFile, DIR } = require('../services/labor-seed');

beforeEach(() => jest.resetAllMocks());
const dirWith = files => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'labor-plan-'));
  for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(d, n), JSON.stringify(body));
  return d;
};
const columns = ['year', 'period', 'storeId', 'planWpra', 'crewPct', 'hamDollars', 'offsetDollars', 'shiftHoursAdj', 'shiftRate'];
const settings = { base: 100, threshold: 6000, step: 500, subtract: 70 };

test('every file is loaded, with its shift numbers for each period it covers', async () => {
  const d = dirWith({ 'a.json': { settings, columns, rows: [[2027, 1, '010001', 10000, 0.2, 500, 0, 10, 15], [2027, 2, '010001', 11000, 0.2, 500, 0, 10, 15]] } });
  expect(await loadPlans(d)).toEqual({ files: 1, rows: 2 });
  expect(db.savePlan).toHaveBeenCalledWith([expect.objectContaining({ year: 2027, period: 1, storeId: '010001', planWpra: 10000, shiftRate: 15 }), expect.objectContaining({ period: 2 })], 'plan-file');
  expect(db.saveSettings.mock.calls).toEqual([[2027, 1, settings], [2027, 2, settings]]);
});

test('a file with a bad store id or a missing shift number stops the load before anything is saved', async () => {
  await expect(loadPlans(dirWith({ 'a.json': { settings, columns, rows: [[2027, 1, '1', 1, 1, 1, 1, 1, 1]] } }))).rejects.toThrow(/bad row/);
  await expect(loadPlans(dirWith({ 'a.json': { settings: { ...settings, step: 0 }, columns, rows: [] } }))).rejects.toThrow(/step is missing/);
  expect(db.savePlan).not.toHaveBeenCalled();
});

test('no folder, no plan, no error', async () => {
  expect(await loadPlans(path.join(os.tmpdir(), 'no-such-labor-plan-folder'))).toEqual({ files: 0, rows: 0 });
});

test('the plan files in the repo are well formed and hold numbers only: no names, no RGM pay', () => {
  const files = fs.readdirSync(DIR).filter(n => n.endsWith('.json'));
  expect(files.length).toBeGreaterThan(0);
  for (const n of files) {
    const { rows } = readPlanFile(path.join(DIR, n));
    expect(rows.length).toBeGreaterThan(100);
    expect(Object.keys(rows[0])).toEqual(columns);
    for (const r of rows) for (const k of columns.slice(3)) expect(r[k] === null || typeof r[k] === 'number').toBe(true);
    expect(fs.readFileSync(path.join(DIR, n), 'utf8')).not.toMatch(/rgm|salary|@/i);
  }
});
