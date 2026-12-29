'use strict';
// A one-off spreadsheet lined up by store: find the store column, offer the other
// columns, then read the chosen ones as extra cells. Pure apart from readRows.
const XLSX = require('xlsx');
const { normStoreId } = require('../frs-week');
const { metricKeyForHeader } = require('../frs-metrics');
const { cellValue, isEmpty } = require('./frs-parser');

const norm = s => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const STORE_HEADERS = ['store', 'store #', 'store number', 'store no', 'store id', 'restaurant',
  'rest. number', 'rest number', 'unit', 'unit #', 'location'];
const SCAN = 30;

function findStoreColumn(rows, known) {
  for (let r = 0; r < Math.min(rows.length, SCAN); r++) {
    const c = (rows[r] || []).findIndex(h => STORE_HEADERS.includes(norm(h)));
    if (c >= 0) return { headerRow: r, storeCol: c };
  }
  // No named column: the one with the most known store numbers; its header is the row above its first.
  let best = null;
  for (let c = 0; c < SCAN; c++) {
    let hits = 0, first = -1;
    rows.forEach((row, r) => {
      if (known.has(normStoreId((row || [])[c]))) { hits++; if (first < 0) first = r; }
    });
    if (hits && (!best || hits > best.hits)) best = { hits, headerRow: first - 1, storeCol: c };
  }
  if (!best) throw new Error('No store numbers found in that file');
  if (best.headerRow < 0) throw new Error('No header row above the store numbers');
  return { headerRow: best.headerRow, storeCol: best.storeCol };
}

function propose(rows, known) {
  const { headerRow, storeCol } = findStoreColumn(rows, known);
  const body = rows.slice(headerRow + 1).map(r => r || []);
  const columns = [];
  (rows[headerRow] || []).forEach((h, index) => {
    if (index === storeCol || isEmpty(h)) return;
    const samples = body.map(r => r[index]).filter(c => !isEmpty(c)).slice(0, 3).map(c => String(c).trim());
    columns.push({ index, header: String(h).trim(), samples });
  });
  const matched = new Set(), misses = [];
  for (const r of body) {
    const cell = r[storeCol];
    if (isEmpty(cell)) continue;
    const id = normStoreId(cell);
    if (known.has(id)) matched.add(id);
    else misses.push(String(cell).trim());
  }
  return { headerRow, storeCol, columns, matched: matched.size, unmatched: misses.length, unmatchedSamples: misses.slice(0, 5) };
}

function apply(rows, { headerRow, storeCol, columns }, known) {
  const head = Number.isInteger(headerRow) && headerRow >= 0 && rows[headerRow];
  const width = head ? head.length : 0;
  const keys = new Set();
  const cols = columns.map(c => {
    if (!c || !Number.isInteger(c.index) || c.index < 0 || c.index >= width || c.index === storeCol) throw new Error('Bad column choice');
    const label = typeof c.label === 'string' ? c.label.trim() : '';
    if (!label || label.length > 80) throw new Error('Bad column name');
    // The key is always made here from the name, never taken from the client.
    const { key } = metricKeyForHeader('extra', label);
    if (keys.has(key)) throw new Error('Two columns have the same name');
    keys.add(key);
    return { index: c.index, key, label };
  });
  if (!Number.isInteger(storeCol) || storeCol < 0 || storeCol >= width) throw new Error('Bad column choice');
  const values = [], seen = new Set();
  for (const row of rows.slice(headerRow + 1)) {
    const storeId = row && normStoreId(row[storeCol]);
    if (!storeId || !known.has(storeId) || seen.has(storeId)) continue;
    seen.add(storeId);
    for (const { index, key } of cols) {
      if (isEmpty(row[index])) continue;
      values.push({ rowType: 'store', rowKey: storeId, storeId, rowOrder: 0, metricKey: key, ...cellValue(row[index]), source: 'other' });
    }
  }
  return { values, columns: cols.map(({ key, label }) => ({ key, label })), storeCount: seen.size };
}

const readRows = p => {
  const wb = XLSX.readFile(p);
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: null });
};

module.exports = { propose, apply, readRows };
