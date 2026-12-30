// A synthetic plan workbook, built here: no real store, wage or plan value.
// Columns sit where no real file has them, because the parser must go by header.
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');
const { parsePlanFile } = require('../services/parsers/labor-plan-parser');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labor-plan-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(name, sheets) {
  const wb = XLSX.utils.book_new();
  for (const [n, aoa] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), n);
  const p = path.join(dir, name);
  XLSX.writeFile(wb, p);
  return p;
}

//            0        1       2          3           4             5             6          7          8
const HEAD = ['STORE', 'NAME', 'SHIFT $', 'HAM Hrs', 'Open Hours', 'Add if RBD', 'RGM Hrs', 'SHIFT', 'Subt Loomis',
  // 9..18: period 13 of 2026
  '2025 Sales', 0.03, '2026 Plan', 'WPRA', 'CREW %', 'Add Crew $ (Weekly)', 'SHIFT $', 'HAM $', 'RGM $', 'Add Mgt $ (Weekly)',
  // 19..28: period 1 of 2027
  '2026 Sales', 0.025, '2027 Plan', 'WPRA', 'CREW %', 'Add Crew $ (Weekly)', 'SHIFT $', 'HAM $', 'RGM $', 'Add Mgt $ (Weekly)'];
const TITLES = [];
TITLES[9] = 'Period 13 Sales Growth Plans'; TITLES[13] = 'Period 13 Labor Plan';
TITLES[19] = 'Period 1 2027 Sales Growth Plans'; TITLES[23] = 'Period 1 2027 Labor Plan';
const storeRow = (id, shift) => [id, 'x', 999, 40, 90, 5, 50, shift, 3,
  40000, null, 41200, 10300, 0.12, null, 700, 600, 900, 0,
  41000, null, 42000, 10500, 0.125, null, 720, 610, 910, 50];

const good = () => write('plan.xlsx', {
  'Decoy': [['STORE', 'CREW %'], [1, 0.5]],
  'MASTER SEASONALIZED': [['top'], TITLES, HEAD, storeRow(10001, 15), storeRow('010002', 16), storeRow(10003, null), ['Total', 'x']],
});

test('reads each period block under the year its header names', () => {
  const r = parsePlanFile(good());
  expect(r.periods).toEqual([{ year: 2026, period: 13, stores: 2 }, { year: 2027, period: 1, stores: 2 }]);
  expect(r.storeCount).toBe(2);
  expect(r.rows).toContainEqual({
    year: 2027, period: 1, storeId: '010001', planWpra: 10500, crewPct: 0.125,
    hamDollars: 610, offsetDollars: 50, shiftHoursAdj: 90 + 5 + 3 - 50 - 40, shiftRate: 15,
  });
  expect(r.rows).toContainEqual({
    year: 2026, period: 13, storeId: '010002', planWpra: 10300, crewPct: 0.12,
    hamDollars: 600, offsetDollars: 0, shiftHoursAdj: 8, shiftRate: 16,
  });
});

test('never carries RGM pay', () => {
  for (const row of parsePlanFile(good()).rows) expect(Object.keys(row).join(' ')).not.toMatch(/rgm/i);
  expect(JSON.stringify(parsePlanFile(good()))).not.toContain('910');
});

test('a store with no shift wage is skipped and named', () => {
  const r = parsePlanFile(good());
  expect(r.rows.some(x => x.storeId === '010003')).toBe(false);
  expect(r.warnings).toContain('Store 010003: no shift wage, skipped');
});

test('a block with no year is skipped with a warning', () => {
  const head = HEAD.slice(); head[21] = 'Plan';
  const r = parsePlanFile(write('noyear.xlsx', { 'Master Seasonalized': [TITLES, head, storeRow(10001, 15)] }));
  expect(r.periods).toEqual([{ year: 2026, period: 13, stores: 1 }]);
  expect(r.warnings.some(w => /^Period 1:/.test(w))).toBe(true);
});

test('the wrong workbook says so', () => {
  expect(() => parsePlanFile(write('other.xlsx', { Sheet1: [['STORE'], [1]] }))).toThrow('No labor plan sheet found');
  expect(() => parsePlanFile(write('empty.xlsx', { 'Seasonalized': [HEAD.slice(0, 9), storeRow(10001, 15).slice(0, 9)] }))).toThrow('No period blocks found');
});
