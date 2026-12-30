// Reads the quarterly labor plan workbook: per store, per period, the handful of
// numbers the checker needs. Everything is found by header text, never by column
// position, because positions differ between versions of the workbook. Cached
// cell values only. RGM salary is deliberately never read.
const XLSX = require('xlsx');
const { normStoreId } = require('../frs-week');

const txt = v => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());
const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
const PER_STORE = { open: 'Open Hours', rbd: 'Add if RBD', loomis: 'Subt Loomis', rgmHrs: 'RGM Hrs', hamHrs: 'HAM Hrs', rate: 'SHIFT' };

function parsePlanFile(filePath) {
  const name = XLSX.readFile(filePath, { bookSheets: true }).SheetNames.find(n => /seasonal/i.test(n));
  if (!name) throw new Error('No labor plan sheet found');
  // Only that sheet: the workbook's other tabs hold wage tables we have no use for.
  const sheet = XLSX.readFile(filePath, { sheets: [name] }).Sheets[name];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });

  const h = rows.slice(0, 8).findIndex(r => txt(r && r[0]).toUpperCase() === 'STORE');
  if (h < 0) throw new Error('No labor plan sheet found');
  const head = rows[h].map(txt);
  const title = c => rows.slice(0, h).map(r => txt(r[c])).join(' ');
  const col = label => head.findIndex(x => x.toLowerCase() === label.toLowerCase());

  const warnings = [];
  const store = {};
  for (const [k, label] of Object.entries(PER_STORE)) {
    store[k] = col(label);
    if (store[k] < 0) throw new Error(`Column "${label}" not found`);
  }

  const starts = [];
  head.forEach((x, c) => {
    const m = x === 'CREW %' && /Period\s+(\d+).*Labor Plan/i.exec(title(c));
    if (m) starts.push({ c, period: +m[1] });
  });
  if (!starts.length) throw new Error('No period blocks found');

  const blocks = [];
  starts.forEach((b, i) => {
    const end = Math.min(i + 1 < starts.length ? starts[i + 1].c : Infinity, b.c + 13, head.length);
    const within = test => { for (let c = b.c + 1; c < end; c++) if (test(head[c])) return c; return -1; };
    const left = test => { for (let c = b.c - 1; c >= Math.max(0, b.c - 6); c--) if (test(head[c])) return c; return -1; };
    const yearCol = left(x => /^\d{4} Plan$/.test(x));
    const blk = {
      period: b.period, crew: b.c,
      ham: within(x => x === 'HAM $'), offset: within(x => /^Add Mgt/i.test(x)), wpra: left(x => x === 'WPRA'),
      year: yearCol < 0 ? null : +head[yearCol].slice(0, 4),
    };
    if (!blk.year || blk.ham < 0 || blk.wpra < 0) warnings.push(`Period ${b.period}: block skipped, its year, HAM $ or WPRA column was not found`);
    else blocks.push(blk);
  });
  if (!blocks.length) throw new Error('No period blocks found');

  const out = [], stores = new Set();
  for (const r of rows.slice(h + 1)) {
    const storeId = normStoreId(r && r[0]);
    if (!storeId) continue;
    const rate = num(r[store.rate]);
    if (!(rate > 0)) { warnings.push(`Store ${storeId}: no shift wage, skipped`); continue; }
    const n = k => num(r[store[k]]) || 0;
    const shiftHoursAdj = n('open') + n('rbd') + n('loomis') - n('rgmHrs') - n('hamHrs');
    for (const b of blocks) {
      let crewPct = num(r[b.crew]);
      if (crewPct === null) continue;
      if (crewPct > 1) crewPct /= 100;
      stores.add(storeId);
      out.push({
        year: b.year, period: b.period, storeId,
        planWpra: num(r[b.wpra]), crewPct,
        hamDollars: num(r[b.ham]) || 0, offsetDollars: (b.offset < 0 ? 0 : num(r[b.offset])) || 0,
        shiftHoursAdj, shiftRate: rate,
      });
    }
  }
  const periods = blocks
    .map(b => ({ year: b.year, period: b.period, stores: out.filter(r => r.year === b.year && r.period === b.period).length }))
    .sort((a, b) => a.year - b.year || a.period - b.period);
  return { rows: out, periods, storeCount: stores.size, warnings };
}

module.exports = { parsePlanFile };
