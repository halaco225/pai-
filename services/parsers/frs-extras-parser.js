'use strict';
// The speed-of-service report and the HutBot routines summary: one row per store, a few columns each.
const XLSX = require('xlsx');
const { normStoreId } = require('../frs-week');
const { cellValue, isEmpty } = require('./frs-parser');

const norm = s => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

// cols: [[header, metricKey, scale]]; storeHeaders: accepted names for the store column.
// A wanted column that is absent is skipped; the file is refused only when none is there.
function parseExtras(rows, { kind, source, storeHeaders, cols }) {
  const wanted = storeHeaders.map(norm);
  const hr = rows.findIndex(r => (r || []).some(c => wanted.includes(norm(c))));
  const miss = name => new Error(`Not a ${kind} export: missing "${name}"`);
  if (hr < 0) throw miss(storeHeaders[0]);
  const head = rows[hr].map(norm);
  const storeCol = head.findIndex(h => wanted.includes(h));
  const present = cols.map(([name, metricKey, scale]) => ({ i: head.indexOf(norm(name)), metricKey, scale })).filter(c => c.i >= 0);
  if (!present.length) throw miss(cols[0][0]);
  const values = [], seen = new Set();
  for (const row of rows.slice(hr + 1)) {
    const storeId = row && normStoreId(row[storeCol]);
    if (!storeId || seen.has(storeId)) continue;
    seen.add(storeId);
    present.forEach(({ i, metricKey, scale }) => {
      const c = row[i];
      if (isEmpty(c)) return;
      const v = cellValue(c);
      // A cell written with a % sign is already a percentage.
      if (v.num !== null && scale !== 1 && !(typeof c === 'string' && c.includes('%'))) v.num = Math.round(v.num * scale * 1e4) / 1e4;
      values.push({ rowType: 'store', rowKey: storeId, storeId, rowOrder: 0, metricKey, ...v, source });
    });
  }
  return { values };
}

const SPEED = {
  kind: 'speed', source: 'speed', storeHeaders: ['Restaurant'],
  // Period-to-date, as the owner reads them; every other column in the export is ignored.
  cols: [
    ['Average OTD', 'otd', 1],
    ['Avg Prod Time', 'avg_prod_time', 1],
  ],
};
const ROUTINES = {
  kind: 'routines', source: 'hutbot', storeHeaders: ['Rest. Number', 'Store #'],
  cols: [['On Time %', 'hutbot_on_time_pct', 100]],
};

const readRows = p => {
  const wb = XLSX.readFile(p);
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: null });
};

module.exports = {
  SPEED_KEYS: SPEED.cols.map(c => c[1]),
  parseSpeedRows: rows => parseExtras(rows, SPEED),
  parseRoutinesRows: rows => parseExtras(rows, ROUTINES),
  parseSpeedFile: p => parseExtras(readRows(p), SPEED),
  parseRoutinesFile: p => parseExtras(readRows(p), ROUTINES),
};
