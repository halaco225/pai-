'use strict';
// The speed-of-service report and the HutBot routines summary: one row per store, a few columns each.
const XLSX = require('xlsx');
const { normStoreId } = require('../frs-week');
const { cellValue, isEmpty } = require('./frs-parser');

const norm = s => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

// cols: [[header, metricKey, scale]]; storeHeaders: accepted names for the store column.
function parseExtras(rows, { kind, source, storeHeaders, cols }) {
  const wanted = storeHeaders.map(norm);
  const hr = rows.findIndex(r => (r || []).some(c => wanted.includes(norm(c))));
  const miss = name => new Error(`Not a ${kind} export: missing "${name}"`);
  if (hr < 0) throw miss(storeHeaders[0]);
  const head = rows[hr].map(norm);
  const storeCol = head.findIndex(h => wanted.includes(h));
  const idx = cols.map(([name]) => {
    const i = head.indexOf(norm(name));
    if (i < 0) throw miss(name);
    return i;
  });
  const values = [], seen = new Set();
  for (const row of rows.slice(hr + 1)) {
    const storeId = row && normStoreId(row[storeCol]);
    if (!storeId || seen.has(storeId)) continue;
    seen.add(storeId);
    cols.forEach(([, metricKey, scale], k) => {
      const c = row[idx[k]];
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
  cols: [
    ['Avg Delivery Time', 'avg_delivery', 1],
    ['% Deliveries <30 Min', 'pct_lt30', 100],
    ['% Deliveries >45 Min', 'pct_gt45', 100],
    ['Prod < 15 Min %', 'prod_lt15', 100],
    ['Average OTD', 'otd', 1],
    ['Avg Make Time', 'avg_make_time', 1],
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
  parseSpeedRows: rows => parseExtras(rows, SPEED),
  parseRoutinesRows: rows => parseExtras(rows, ROUTINES),
  parseSpeedFile: p => parseExtras(readRows(p), SPEED),
  parseRoutinesFile: p => parseExtras(readRows(p), ROUTINES),
};
