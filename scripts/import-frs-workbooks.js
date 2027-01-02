'use strict';
// One-off: copy the comments (and values) from the old P11-P13 FRS workbooks into the FRS Review tables.
// node scripts/import-frs-workbooks.js --year 2026 [--write] <file.xlsx>...
// Without --write it prints counts only (never a comment, an author or a store) and touches nothing.
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs');
const { normStoreId, weekFromParts } = require('../services/frs-week');
const { metricKeyForHeader } = require('../services/frs-metrics');
const { parseFrsRows, isEmpty } = require('../services/parsers/frs-parser');

const WAITING = ['FFFFFF00'];
const ANSWERED = ['FF92D050', 'FF00B050', 'FFADD8E6', 'FF83CCEB'];
function statusFromFill(argb) {
  if (WAITING.includes(argb)) return 'waiting';
  return ANSWERED.includes(argb) ? 'answered' : null;
}

// Green means closed. The two stock greens, or the theme's green accent in a strong shade.
// shortcut: theme slots 6 and 9 are green in the current Office theme only; a re-themed workbook needs its own list.
// The palest tint is left out: it is used as plain shading on whole columns.
function isGreen(fg) {
  if (!fg) return false;
  if (fg.argb) return fg.argb === 'FF00B050' || fg.argb === 'FF92D050';
  return (fg.theme === 6 || fg.theme === 9) && (fg.tint || 0) < 0.6;
}

function weekFromSheetName(name, year) {
  const m = /^p(\d+)w(\d+)$/i.exec(String(name).trim());
  return m ? weekFromParts(year, +m[1], +m[2]) : null;
}

const attr = (s, n) => { const m = new RegExp(`\\b${n}="([^"]*)"`).exec(s); return m ? unescapeXml(m[1]) : null; };
const unescapeXml = s => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1));
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
});

function parseThreaded(xml, personsXml) {
  const people = {};
  for (const m of personsXml.matchAll(/<person\b[^>]*>/g)) people[attr(m[0], 'id')] = attr(m[0], 'displayName');
  const out = [];
  for (const m of xml.matchAll(/<threadedComment\b([^>]*)>([\s\S]*?)<\/threadedComment>/g)) {
    const t = /<text\b[^>]*>([\s\S]*?)<\/text>/.exec(m[2]);
    out.push({
      ref: attr(m[1], 'ref'), id: attr(m[1], 'id'), parentId: attr(m[1], 'parentId'),
      authorName: people[attr(m[1], 'personId')] || null, writtenAt: attr(m[1], 'dT'), body: t ? unescapeXml(t[1]) : '',
    });
  }
  return out;
}

const normName = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
function matchAuthor(displayName, roster) {
  const n = normName(displayName);
  const [last, first] = n.split(',').map(s => s.trim());
  const flipped = first ? `${first} ${last}` : null;
  const u = roster.find(r => normName(r.name) === n || (flipped && normName(r.name) === flipped));
  return u ? u.username : null;
}

// ---- workbook reading ------------------------------------------------------------------------

const colNum = letters => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const colName = n => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

function plain(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if ('result' in v) return plain(v.result);
    if (v.richText) return v.richText.map(t => t.text).join('');
    if ('text' in v) return plain(v.text);
    return null;
  }
  return v;
}

// Same two rules as the parser: a row with 'Net Sales' opens the top block, 'Count' + 'LY Count' the bottom.
function blockOf(row) {
  const cells = row.map(c => (typeof c === 'string' ? c.trim() : c));
  if (cells.includes('Net Sales')) return 'top';
  if (cells.includes('Count') && cells.includes('LY Count')) return 'bottom';
  return null;
}

// sheet name -> threaded-comment file, through workbook.xml, its rels, and the sheet's own rels.
function threadedFileFor(files, sheetName) {
  const text = p => (files[p] ? files[p].content.toString('utf8') : '');
  const rid = [...text('xl/workbook.xml').matchAll(/<sheet\b[^>]*>/g)].map(m => m[0]).find(t => attr(t, 'name') === sheetName);
  if (!rid) return null;
  const rel = [...text('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map(m => m[0]).find(t => attr(t, 'Id') === attr(rid, 'r:id'));
  if (!rel) return null;
  const sheetFile = path.posix.basename(attr(rel, 'Target'));
  const rels = text(`xl/worksheets/_rels/${sheetFile}.rels`);
  const t = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map(m => m[0]).find(x => /threadedComment/.test(attr(x, 'Type') || ''));
  return t ? path.posix.normalize(path.posix.join('xl/worksheets', attr(t, 'Target'))).replace(/^\//, '') : null;
}

const noteText = n => (typeof n === 'string' ? n : n && n.texts ? n.texts.map(t => t.text).join('') : '');

// Everything one week sheet gives us: values, flags (with their comments), and counts.
function readSheet(ws, wbFiles, personsXml, week) {
  const rows = [];
  for (let r = 1; r <= ws.rowCount; r++) {
    const row = [];
    for (let c = 1; c <= ws.columnCount; c++) row.push(plain(ws.getCell(r, c).value));
    rows.push(row);
  }
  const parsed = parseFrsRows(rows);

  const byRef = new Map();
  const add = c => { if (!byRef.has(c.ref)) byRef.set(c.ref, []); byRef.get(c.ref).push(c); };
  const tf = threadedFileFor(wbFiles, ws.name);
  if (tf && wbFiles[tf]) parseThreaded(wbFiles[tf].content.toString('utf8'), personsXml).forEach(add);
  ws.eachRow({ includeEmpty: false }, row => row.eachCell({ includeEmpty: false }, cell => {
    if (!cell.note || byRef.has(cell.address)) return;
    const m = /^([^:\n]{1,60}):\n([\s\S]*)$/.exec(noteText(cell.note));
    add({ ref: cell.address, id: null, parentId: null, authorName: m ? m[1].trim() : null, writtenAt: week.weekEnd, body: m ? m[2] : noteText(cell.note) });
  }));
  for (const list of byRef.values()) list.sort((a, b) => String(a.writtenAt).localeCompare(String(b.writtenAt)));

  // Walk the rows the way the parser does, to know each cell's block, header and store.
  const flags = [], used = new Set(), seen = { top: new Set(), bottom: new Set() };
  let block = null, cols = [];
  rows.forEach((row, r) => {
    const b = blockOf(row);
    if (b) {
      block = b; cols = []; const keys = new Set();
      row.forEach((h, i) => {
        if (isEmpty(h)) return;
        const { key } = metricKeyForHeader(b, String(h).trim());
        if (!keys.has(key)) { keys.add(key); cols.push({ i, key, header: String(h).trim() }); }
      });
      return;
    }
    if (!block || !cols.length) return;
    const li = row.slice(0, cols[0].i).findIndex(c => !isEmpty(c));
    const storeId = li < 0 ? null : normStoreId(String(row[li]).trim());
    if (!storeId || seen[block].has(storeId)) return;
    seen[block].add(storeId);
    for (const { i, key } of cols) {
      const ref = colName(i + 1) + (r + 1);
      const comments = byRef.get(ref);
      const closed = isGreen(ws.getCell(r + 1, i + 1).fill?.fgColor);
      if (comments) {
        used.add(ref);
        flags.push({ storeId, metricKey: key, origin: 'manual', status: 'answered', comments, closed });
      } else if (statusFromFill(ws.getCell(r + 1, i + 1).fill?.fgColor?.argb) === 'waiting') {
        flags.push({ storeId, metricKey: key, origin: 'auto', status: 'waiting', comments: [] });
      } else if (closed) {
        flags.push({ storeId, metricKey: key, origin: 'manual', status: 'closed', comments: [], closed });
      }
    }
  });
  const all = [...byRef.values()].flat();
  const skipped = all.filter(c => !used.has(c.ref)).length;
  return { parsed, flags, comments: all.length, replies: all.filter(c => c.parentId).length, skipped };
}

async function loadWorkbook(file) {
  const buf = fs.readFileSync(file);
  const xl = XLSX.read(buf, { bookFiles: true });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const p = xl.files['xl/persons/person.xml'];
  return { wb, files: xl.files, personsXml: p ? p.content.toString('utf8') : '' };
}

async function run(argv) {
  const write = argv.includes('--write');
  const yi = argv.indexOf('--year');
  const year = yi >= 0 ? Number(argv[yi + 1]) : NaN;
  const files = argv.filter((a, i) => !a.startsWith('--') && i !== yi + 1);
  if (!Number.isInteger(year) || year < 2020 || year > 2035 || !files.length) {
    console.log('Usage: node scripts/import-frs-workbooks.js --year 2026 [--write] <file.xlsx>...');
    return 1;
  }
  const db = require('../services/frs-db');
  const { getPool } = require('../services/db');
  if (write && !getPool()) { console.log('No database configured'); return 1; }
  const roster = require('../routes/auth').USER_ROSTER;
  const hasPool = !!getPool();
  const weeks = hasPool ? await db.getWeeks() : [];
  const loaded = new Set(weeks.filter(w => w.loads.some(l => l.kind === 'import')).map(w => w.weekStart));
  const live = new Set(weeks.filter(w => w.loads.some(l => l.kind !== 'import')).map(w => w.weekStart));
  const seen = new Set(); // weeks already handled in this run, from any file
  let partial = 0;

  const total = { sheets: 0, comments: 0, replies: 0, skipped: 0, unmatched: 0, waiting: 0, answered: 0 };
  for (const file of files) {
    const { wb, files: wbFiles, personsXml } = await loadWorkbook(file);
    for (const ws of wb.worksheets) {
      const week = weekFromSheetName(ws.name, year);
      if (!week) continue;
      const s = readSheet(ws, wbFiles, personsXml, week);
      s.flags = s.flags.filter(f => f.status !== 'closed'); // green with no comment: only the page's workbook upload uses it
      if (!s.parsed.storeCount) { console.log(`${week.label}: no stores, ignored`); continue; } // an empty template tab
      const action = weekAction({
        hasImportLoad: loaded.has(week.weekStart), seenThisRun: seen.has(week.weekStart), hasLiveLoad: live.has(week.weekStart),
        importedCommentCount: hasPool && !loaded.has(week.weekStart) && !seen.has(week.weekStart) ? await db.countImportedComments(week.weekStart) : 0,
      });
      if (action === 'skip-duplicate') { console.log(`${week.label}: duplicate week, second copy ignored`); continue; }
      seen.add(week.weekStart);
      const unmatched = s.flags.flatMap(f => f.comments).filter(c => !matchAuthor(c.authorName, roster)).length;
      const tally = { waiting: 0, answered: 0 };
      s.flags.forEach(f => tally[f.status]++);
      console.log(`${week.label} ${week.weekStart}: stores ${s.parsed.storeCount}, comments ${s.comments}, replies ${s.replies}, skipped ${s.skipped}, ` +
        `unmatched authors ${unmatched}, waiting ${tally.waiting}, answered ${tally.answered}`);
      total.sheets++; total.comments += s.comments; total.replies += s.replies; total.skipped += s.skipped;
      total.unmatched += unmatched; total.waiting += tally.waiting; total.answered += tally.answered;

      if (action === 'skip-done') console.log(`  ${week.label} already imported${write ? ', skipped' : ''}`);
      if (action === 'skip-live') console.log(`  ${week.label}: already has live data, skipped`);
      if (action === 'skip-partial') {
        partial++;
        console.log(`  ${week.label}: partly imported earlier (${await db.countImportedComments(week.weekStart)} comments)${write ? ', skipped; needs a manual look' : ''}`);
      }
      if (!write || action !== 'import') continue;
      for (const u of s.parsed.unknownHeaders) await db.ensureMetric(u.key, u.header, u.block);
      await db.upsertValues(week.weekStart, s.parsed.values);
      for (const f of s.flags) {
        const flag = await db.insertFlag({ weekStart: week.weekStart, storeId: f.storeId, metricKey: f.metricKey, origin: f.origin, status: f.status, by: 'import' });
        for (const c of f.comments) {
          await db.addComment({ flagId: flag.id, author: matchAuthor(c.authorName, roster), authorName: c.authorName || 'Unknown', body: c.body, writtenAt: c.writtenAt, imported: true });
        }
        if (f.comments.length && flag.status === 'waiting') await db.setFlagStatus(flag.id, 'answered', 'import');
      }
      // Last, so a week that failed half-way is not marked as imported.
      await db.saveWeekLoad({ weekStart: week.weekStart, year: week.year, period: week.period, week: week.week, kind: 'import', fileName: path.basename(file), loadedBy: 'import' });
      loaded.add(week.weekStart);
    }
  }
  console.log(`TOTAL: sheets ${total.sheets}, comments ${total.comments}, replies ${total.replies}, skipped ${total.skipped}, ` +
    `unmatched authors ${total.unmatched}, waiting ${total.waiting}, answered ${total.answered}${write ? '' : ' (dry run, nothing written)'}`);
  return write && partial ? 2 : 0;
}

// Never write a week twice: not from a second file, not after a load, not on top of a half-finished earlier run,
// and never over a week an upload or pull has loaded (its flags and follow-ups are live).
function weekAction({ hasImportLoad, importedCommentCount, seenThisRun, hasLiveLoad }) {
  if (seenThisRun) return 'skip-duplicate';
  if (hasImportLoad) return 'skip-done';
  if (hasLiveLoad) return 'skip-live';
  return importedCommentCount > 0 ? 'skip-partial' : 'import';
}

module.exports = { statusFromFill, weekFromSheetName, parseThreaded, matchAuthor, weekAction, loadWorkbook, readSheet, isGreen };

if (require.main === module) {
  run(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(e.message); process.exit(1); });
}
