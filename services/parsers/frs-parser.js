'use strict';
// Reads the FRS export: two stacked blocks (top, bottom), each introduced by its own header row.
const XLSX = require('xlsx');
const { normStoreId } = require('../frs-week');
const { metricKeyForHeader } = require('../frs-metrics');

const isEmpty = c => c === null || c === undefined || (typeof c === 'string' && c.trim() === '');
const NUM = /^[$-]?\s*\$?\s*-?\d[\d,]*(\.\d+)?\s*%?$|^-?\.\d+\s*%?$/;

// A number cell, or text that is entirely a number ("1,234", "$5", "2.5%"), -> { num }; else { text }.
function cellValue(c) {
  if (typeof c === 'number') return Number.isFinite(c) ? { num: c, text: null } : { num: null, text: String(c) };
  if (typeof c === 'string' && NUM.test(c.trim())) {
    const n = Number(c.trim().replace(/[$,%\s]/g, ''));
    if (Number.isFinite(n)) return { num: n, text: null };
  }
  return { num: null, text: typeof c === 'string' ? c : String(c) };
}

function blockOf(row) {
  const cells = row.map(c => (typeof c === 'string' ? c.trim() : c));
  if (cells.includes('Net Sales')) return 'top';
  if (cells.includes('Count') && cells.includes('LY Count')) return 'bottom';
  return null;
}

function parseFrsRows(rows) {
  const values = [], unknownHeaders = [], stores = new Set();
  const seen = { top: new Set(), bottom: new Set() }; // store ids already read in each block
  const totals = { top: {}, bottom: {} };             // label -> times seen in each block
  const order = new Map();
  let block = null, cols = [];
  rows.forEach((row, r) => {
    row = row || [];
    const b = blockOf(row);
    if (b) {
      block = b; cols = []; const keys = new Set();
      row.forEach((h, i) => {
        if (isEmpty(h)) return;
        const text = String(h).trim();
        const { key, known } = metricKeyForHeader(b, text);
        if (keys.has(key)) return;
        keys.add(key);
        cols.push({ i, key });
        if (!known && !unknownHeaders.some(u => u.block === b && u.key === key)) unknownHeaders.push({ block: b, header: text, key });
      });
      return;
    }
    if (!block || !cols.length) return;
    // The label sits left of the first header column; a blank-label row is not a store.
    const li = row.slice(0, cols[0].i).findIndex(c => !isEmpty(c));
    if (li < 0) return;
    // row_key is VARCHAR(120): a total's label is cut before it is counted, and a repeat's suffix fits inside.
    const label = String(row[li]).trim().slice(0, 120);
    const storeId = normStoreId(label);
    const cells = cols.filter(c => !isEmpty(row[c.i]));
    if (!storeId && !cells.length) return;
    let rowKey = storeId || label;
    if (storeId) {
      if (seen[block].has(storeId)) return;
      seen[block].add(storeId);
      stores.add(storeId);
    } else {
      const n = totals[block][label] = (totals[block][label] || 0) + 1;
      if (n > 1) rowKey = `${label.slice(0, 120 - ` (${n})`.length)} (${n})`;
    }
    if (!order.has(rowKey)) order.set(rowKey, r);
    for (const { i, key } of cells) {
      values.push({ rowType: storeId ? 'store' : 'total', rowKey, storeId, rowOrder: order.get(rowKey), metricKey: key, ...cellValue(row[i]), source: 'frs' });
    }
  });
  return { values, unknownHeaders, storeCount: stores.size };
}

function parseFrsFile(filePath) {
  const wb = XLSX.readFile(filePath);
  const ws = wb.Sheets.PH_FRSReport || wb.Sheets[wb.SheetNames[0]];
  return parseFrsRows(XLSX.utils.sheet_to_json(ws, { header: 1, defval: null }));
}

module.exports = { parseFrsRows, parseFrsFile, cellValue, isEmpty };
