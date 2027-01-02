// The shared Excel FRS workbook, merged into a week that is already loaded: its comments,
// its yellow "needs a comment" cells, and the columns people filled in by hand.
// It never changes a number the week already holds, and a second run adds nothing.
const db = require('./frs-db');
const { nextStatus } = require('./frs-flags');
const { settleFollowUps } = require('./frs-load');
const { loadWorkbook, readSheet, weekFromSheetName, matchAuthor } = require('../scripts/import-frs-workbooks');

const { PERCENT_KEYS, asPercent } = require('./frs-metrics');
const NO_NAME = 'FRS workbook'; // Excel kept no name for a guest of the shared file
const cell = (storeId, metricKey) => `${storeId}|${metricKey}`;
const tidy = s => String(s || '').trim().slice(0, 4000);
const done = s => s === 'closed' || s === 'cleared';
const close = (a, b) => Math.abs(a - b) <= 0.005 + Math.abs(b) * 0.0005;

// The tab for this week ('p13w4'), read the way the one-off import reads it.
async function readWeek(filePath, week) {
  const { wb, files, personsXml } = await loadWorkbook(filePath);
  const ws = wb.worksheets.find(s => { const w = weekFromSheetName(s.name, week.year); return w && w.weekStart === week.weekStart; });
  if (!ws) throw new Error(`No p${week.period}w${week.week} tab in that workbook`);
  const sheet = readSheet(ws, files, personsXml, week);
  if (!sheet.parsed.storeCount) throw new Error('No stores found on that tab');
  return sheet;
}

// write false: counts only, nothing saved.
async function mergeWorkbook({ week, sheet, roster, fileName, by, write }) {
  const ws = week.weekStart;
  const [live, flags, had, a] = await Promise.all([db.getValues(ws), db.getFlags(ws), db.getWeekComments(ws), db.getAssignments()]);
  const liveCell = new Map(live.filter(v => v.rowType === 'store').map(v => [cell(v.storeId, v.metricKey), v]));
  if (!liveCell.size) throw new Error('Load the FRS for that week first');
  const order = new Map([...liveCell.values()].map(v => [v.storeId, v.rowOrder]));

  // Numbers: compare what both hold, keep the workbook's only where the week has none.
  // Left out: a stray number in a header row, and Schedule Checker (the Labor page has it).
  const junk = new Set(sheet.parsed.unknownHeaders.filter(u => /^[\d.\s]+$/.test(u.header) || u.key === 'x_top_schedule_checker').map(u => u.key));
  const fill = [], differBy = {};
  let same = 0, differ = 0;
  for (const raw of sheet.parsed.values) {
    const v = PERCENT_KEYS.includes(raw.metricKey) ? { ...raw, num: asPercent(raw.num) } : raw;
    if (v.rowType !== 'store' || junk.has(v.metricKey) || !order.has(v.storeId)) continue;
    const l = liveCell.get(cell(v.storeId, v.metricKey));
    if (!l || (l.num == null && l.text == null)) fill.push({ ...v, rowKey: v.storeId, rowOrder: order.get(v.storeId), source: 'workbook' });
    else if (typeof v.num === 'number' && typeof l.num === 'number') {
      if (close(v.num, l.num)) same++; else { differ++; differBy[v.metricKey] = (differBy[v.metricKey] || 0) + 1; }
    }
  }
  const filled = new Set(fill.map(v => v.metricKey));
  const newColumns = sheet.parsed.unknownHeaders.filter(u => filled.has(u.key));

  // Comments and highlights, cell by cell.
  const flagAt = new Map(flags.map(f => [cell(f.storeId, f.metricKey), f]));
  const hadAt = new Map(); // flag id -> body -> how many the week already holds
  for (const c of had) {
    const m = hadAt.get(c.flagId) || hadAt.set(c.flagId, new Map()).get(c.flagId);
    const b = tidy(c.body); // the one-off import stored bodies untrimmed
    m.set(b, (m.get(b) || 0) + 1);
  }
  const todo = [], inSheet = new Set();
  const n = { commentsAdded: 0, commentsAlready: 0, noName: 0, cellsMatched: 0, cellsNew: 0, highlightsNew: 0, highlightsMatched: 0, closed: 0, notInWeek: 0 };
  for (const f of sheet.flags) {
    const k = cell(f.storeId, f.metricKey);
    if (!liveCell.has(k) && !fill.some(v => cell(v.storeId, v.metricKey) === k)) { n.notInWeek += f.comments.length || 1; continue; }
    inSheet.add(k);
    const ex = flagAt.get(k);
    const seen = new Map(ex ? hadAt.get(ex.id) : null);
    const fresh = [];
    for (const c of f.comments) {
      const body = tidy(c.body);
      if (!body) continue;
      if (seen.get(body) > 0) { seen.set(body, seen.get(body) - 1); n.commentsAlready++; continue; }
      fresh.push({ ...c, body });
      if (!c.authorName) n.noName++;
    }
    n.commentsAdded += fresh.length;
    // Green in the workbook: close it, unless it is already closed or cleared here. Green with no comment and no flag here has nothing to close.
    const toClose = !!f.closed && (ex ? !done(ex.status) : f.comments.length > 0);
    if (toClose) n.closed++;
    if (f.status === 'closed') { if (toClose) todo.push({ f, fresh, toClose }); continue; }
    if (f.comments.length) n[ex ? 'cellsMatched' : 'cellsNew']++; else n[ex ? 'highlightsMatched' : 'highlightsNew']++;
    // A waiting flag that already has this sheet's comments is a run that stopped half-way: finish it.
    const stuck = !!ex && ex.status === 'waiting' && f.comments.length > 0;
    if (fresh.length || !ex || stuck || toClose) todo.push({ f, fresh, stuck, toClose });
  }
  const piOnly = flags.filter(f => f.status === 'waiting' && !inSheet.has(cell(f.storeId, f.metricKey))).length;

  if (write) {
    for (const u of newColumns) await db.ensureMetric(u.key, u.header, u.block);
    if (fill.length) await db.upsertValues(ws, fill);
    for (const { f, fresh, stuck, toClose } of todo) {
      // Made by hand, not 'auto': a reload removes an auto flag that no rule backs.
      // Born waiting and answered only after its comments are in, so a stop half-way is picked up next run.
      const flag = await db.insertFlag({ weekStart: ws, storeId: f.storeId, metricKey: f.metricKey, origin: 'manual', status: 'waiting', by });
      if (!fresh.length && !stuck && !toClose) continue;
      for (const c of fresh) {
        await db.addComment({ flagId: flag.id, author: matchAuthor(c.authorName, roster), authorName: String(c.authorName || NO_NAME).slice(0, 100), body: c.body, writtenAt: c.writtenAt, imported: true });
      }
      let next = flag.status;
      if (fresh.length || stuck) next = nextStatus(next === 'cleared' ? nextStatus('cleared', 'reopen') : next, 'comment');
      if (toClose && !done(next)) next = nextStatus(next, 'close');
      if (next !== flag.status) await db.setFlagStatus(flag.id, next, by);
      if (flag.status === 'waiting' && next !== 'waiting') await settleFollowUps(flag, a);
    }
    await db.saveWeekLoad({ weekStart: ws, year: week.year, period: week.period, week: week.week, kind: 'workbook', fileName, loadedBy: by });
  }
  return {
    written: !!write, storeCount: sheet.parsed.storeCount, ...n, piOnly,
    notOnStoreRows: sheet.skipped, numbersSame: same, numbersDiffer: differ, differBy,
    valuesFilled: fill.length, newColumns: newColumns.map(u => u.header),
  };
}

module.exports = { readWeek, mergeWorkbook };
