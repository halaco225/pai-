// Reading a week of the Fourth labor report. The workbook is made here; nothing is fetched.
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');
const { readWeek } = require('../services/labor-fourth');
const { weekFilterExpression } = require('../services/intel-fourth');

const HEAD = ['Location', 'Week', 'A/F Sales', 'LY Sales', 'Frct Hours', 'Sch Hours', 'Act Hours', 'Sch Labor $', 'Act Labor $', 'FOH Sch Labor $'];
function book(rows, head = HEAD) {
  const file = path.join(os.tmpdir(), `labor-fourth-${Date.now()}-${Math.random()}.xlsx`);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([head, ...rows]), 'Report');
  XLSX.writeFile(wb, file);
  return file;
}

test('one row per store: sales, scheduled and actual labor, ids in the form the rest of P.AI uses', () => {
  const r = readWeek(book([
    ['Rollup', null, 30000, 0, 0, 0, 0, 6000, 0, 1],
    ['(10001) Store One - Pizza Hut', 'Wk 2', 17700, 16000, 300, 310, 0, 3400.5, null, 999],
    ['(010002) Store Two - Pizza Hut', 'Wk 2', '12,300', 0, 0, 0, 0, '$2,600', 0, 999],
  ]));
  expect(r.stores).toEqual([
    { storeId: '010001', sales: 17700, sched: 3400.5, actual: null },
    { storeId: '010002', sales: 12300, sched: 2600, actual: 0 },
  ]);
  expect(r.weekLabel).toBe('Wk 2');
});

test('two rows for one store is refused, not guessed at', () => {
  const row = ['(10001) Store One - Pizza Hut', 'Wk 1', 1, 1, 1, 1, 1, 1, 1, 1];
  expect(() => readWeek(book([row, row]))).toThrow(/more than one row per store/);
});

test('a report with no scheduled labor column is refused', () => {
  expect(() => readWeek(book([['(10001) Store One - Pizza Hut', 5, 5]], ['Location', 'Act OT Hrs', 'Sch OT Hrs']))).toThrow(/no scheduled labor column/);
});

test('the week filter lists all seven days; without an end it is still one day', () => {
  expect(weekFilterExpression('P', '2027-01-05', '2027-01-11').filter.constraint.elements).toHaveLength(7);
  expect(weekFilterExpression('P', '2027-01-05').filter.constraint.elements).toHaveLength(1);
});
