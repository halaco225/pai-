// FRS Review API. The user is always req.session.user: no role, name or store
// list is ever read from the body or query. Every store and flag is scope-checked
// before anything about it is read out or written.
const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { requireAuth } = require('../middleware/auth');
const db = require('../services/frs-db');
const { normStoreId, weekFromDate, weekFromParts } = require('../services/frs-week');
const { parseFrsFile } = require('../services/parsers/frs-parser');
const { parseSpeedFile, parseRoutinesFile } = require('../services/parsers/frs-extras-parser');
const other = require('../services/parsers/frs-other-parser');
const { suggest } = require('../services/frs-other-ai');
const { nextStatus } = require('../services/frs-flags');
const access = require('../services/frs-access');
const fu = require('../services/frs-followups');
const { loadParsed, settleFollowUps, closeFollowUp, trackerClient } = require('../services/frs-load');
const { pullWeek, easternDay, weekToPull } = require('../services/frs-pull');
const workbook = require('../services/frs-workbook');

const UPLOAD_DIR = '/tmp/uploads';
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 25 * 1024 * 1024 } });

const PARSERS = { frs: parseFrsFile, speed: parseSpeedFile, hutbot: parseRoutinesFile };
const SHEETS = ['.xlsx', '.xls', '.csv'];
const DIRS = ['below', 'above', 'outside'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = ['close', 'reopen', 'clear'];

const fail = (res, code, error) => res.status(code).json({ error });
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  console.error('[FRS]', err);
  if (!res.headersSent) fail(res, 500, 'Something went wrong');
});

// A fiscal week whose start is exactly this date, else null.
const weekOf = s => {
  const w = typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) ? weekFromDate(s) : null;
  return w && w.weekStart === s ? w : null;
};
const storeOf = s => (typeof s === 'string' || typeof s === 'number' ? normStoreId(s) : null);
const isKey = s => typeof s === 'string' && s.length > 0 && s.length <= 60;
const cellExists = (values, storeId, metricKey) =>
  values.some(v => v.rowType === 'store' && v.storeId === storeId && v.metricKey === metricKey);

// ── Tracker follow-ups. P.AI only writes follow_ups rows; RC Tracker sends the texts.
const ymdUtc = ms => new Date(ms).toISOString().slice(0, 10);

// A real YYYY-MM-DD, not before today in Eastern time. Missing means the Eastern tomorrow.
function dueDateOf(s) {
  const today = easternDay(new Date(Date.now()));
  if (s === undefined || s === null) return { date: ymdUtc(Date.parse(today) + 86400000) };
  const ok = typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) && ymdUtc(Date.parse(s)) === s;
  if (!ok) return { error: 'Due date must be YYYY-MM-DD' };
  if (s < today) return { error: 'Due date is in the past' };
  return { date: s };
}

// Waiting flags the user may review, counted by the store's area coach; stores with none apart.
function waitingByCoach(user, flags, a) {
  const byCoach = new Map(), noCoach = new Set();
  for (const f of flags) {
    if (f.status !== 'waiting' || !access.canReview(user, f.storeId, a)) continue;
    const coach = a[f.storeId].area_coach;
    if (coach) byCoach.set(coach, (byCoach.get(coach) || 0) + 1);
    else noCoach.add(f.storeId);
  }
  return { byCoach, noCoach };
}

async function coachesToRemind(user, flags, a, weekStart) {
  const reminded = new Set(await db.getRemindedCoaches(weekStart));
  return [...waitingByCoach(user, flags, a).byCoach.keys()].filter(c => !reminded.has(c)).length;
}

// Store a new follow-up's id; if that fails, complete the follow-up so nobody is
// chased about an item P.AI has lost track of.
async function storeOrComplete(client, id, store) {
  try { return await store(); } catch (e) {
    await fu.completeFollowUp(client, id).catch(() => console.error('[FRS] follow-up left open', id));
    throw e;
  }
}

router.use(requireAuth);

router.get('/weeks', wrap(async (req, res) => {
  const weeks = await db.getWeeks();
  res.json({
    weeks: weeks.map(w => ({ weekStart: w.weekStart, label: (weekFromDate(w.weekStart) || {}).label || null, loads: w.loads })),
    // The upload box's default: the last week that has ended, in Eastern time.
    lastEnded: weekToPull(new Date(Date.now())) || null,
  });
}));

router.get('/week/:weekStart', wrap(async (req, res) => {
  const week = weekOf(req.params.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const user = req.session.user;
  const [a, values, metrics, flags, wins] = await Promise.all([
    db.getAssignments(), db.getValues(week.weekStart), db.getMetrics(week.year, week.period),
    db.getFlags(week.weekStart), db.getWinScores(week.weekEnd),
  ]);
  const byKey = new Map();
  for (const v of access.visibleRows(user, values, a)) {
    let r = byKey.get(v.rowKey);
    if (!r) {
      const name = v.rowType === 'store' && a[v.storeId] ? a[v.storeId].store_name : null;
      r = { rowType: v.rowType, rowKey: v.rowKey, storeId: v.storeId, label: v.rowType === 'store' ? [v.storeId, name].filter(Boolean).join(' ') : v.rowKey, rowOrder: v.rowOrder, cells: {} };
      byKey.set(v.rowKey, r);
    }
    // Speed and HutBot rows carry rowOrder 0; the FRS order is the real one.
    r.rowOrder = Math.max(r.rowOrder, v.rowOrder);
    r.cells[v.metricKey] = { num: v.num, text: v.text };
  }
  const rows = [...byKey.values()].sort((x, y) => x.rowOrder - y.rowOrder);
  // A score saved for this week wins; the SMG pull only fills the gaps.
  for (const r of rows) {
    const have = r.cells.win_score;
    if (r.rowType === 'store' && wins[r.storeId] != null && !(have && have.num != null)) r.cells.win_score = { num: wins[r.storeId], text: null, fromSmg: true };
  }
  const reviewer = access.canUpload(user);
  res.json({
    week, metrics, rows,
    flags: flags.filter(f => access.canComment(user, f.storeId, a)),
    // Reviewing is per store; canUpload is the same reviewer test without one.
    can: { upload: reviewer, review: reviewer, remind: reviewer, thresholds: access.canEditThresholds(user) },
    // For the page's confirm(): coaches with items waiting and no reminder yet this week.
    ...(reviewer ? { coachesToRemind: await coachesToRemind(user, flags, a, week.weekStart) } : {}),
    ...(reviewer ? { lastPull: (await db.lastPullAttempt(week.weekStart)) || null } : {}),
  });
}));

router.get('/open', wrap(async (req, res) => {
  const only = req.query.weekStart;
  if (only !== undefined && !weekOf(only)) return fail(res, 400, 'Not the start of a fiscal week');
  const user = req.session.user;
  const a = await db.getAssignments();
  const flags = (await db.getOpenFlags()).filter(f => (!only || f.weekStart === only) && access.canComment(user, f.storeId, a));
  const labels = {};
  for (const f of flags) {
    const w = weekFromDate(f.weekStart);
    const k = w ? `${w.year}|${w.period}` : '';
    if (!labels[k]) {
      labels[k] = {};
      for (const m of w ? await db.getMetrics(w.year, w.period) : []) labels[k][m.metricKey] = m.label;
    }
    f.week = w;
    f.label = labels[k][f.metricKey] || f.metricKey;
  }
  res.json({
    items: flags.map(({ week, label, ...flag }) => ({
      flag, storeId: flag.storeId, storeName: a[flag.storeId].store_name || null, areaCoach: a[flag.storeId].area_coach || null, metricKey: flag.metricKey,
      label, num: flag.num, weekStart: flag.weekStart, weekLabel: week ? week.label : null,
    })),
  });
}));

router.get('/cell', wrap(async (req, res) => {
  const storeId = storeOf(req.query.storeId);
  if (!storeId) return fail(res, 400, 'Unknown store');
  if (!access.canComment(req.session.user, storeId, await db.getAssignments())) return fail(res, 403, 'Not your store');
  if (!isKey(req.query.metricKey)) return fail(res, 400, 'Unknown column');
  res.json({ history: await db.getCellHistory(storeId, req.query.metricKey, 26) });
}));

// Every comment in the user's scope, newest first; `before` and `beforeId` are the last row's writtenAt and id.
router.get('/comments', wrap(async (req, res) => {
  const { storeId: sid, before, beforeId, limit } = req.query;
  const one = sid === undefined ? null : storeOf(sid);
  if (sid !== undefined && !one) return fail(res, 400, 'Unknown store');
  if (before !== undefined && !(typeof before === 'string' && /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/.test(before) && !isNaN(Date.parse(before)))) return fail(res, 400, 'Bad date');
  if (beforeId !== undefined && !(typeof beforeId === 'string' && UUID.test(beforeId))) return fail(res, 400, 'Bad id');
  const stores = access.storesFor(req.session.user, await db.getAssignments());
  if (one && !stores.has(one)) return fail(res, 403, 'Not your store');
  const n = Math.floor(Number(limit));
  res.json(await db.getCommentHistory({ storeIds: one ? [one] : [...stores], before, beforeId, limit: Number.isFinite(n) ? n : undefined }));
}));

router.post('/comment', wrap(async (req, res) => {
  const b = req.body || {};
  const week = weekOf(b.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const storeId = storeOf(b.storeId);
  if (!storeId) return fail(res, 400, 'Unknown store');
  const user = req.session.user;
  const a = await db.getAssignments();
  if (!access.canComment(user, storeId, a)) return fail(res, 403, 'Not your store');
  if (!isKey(b.metricKey)) return fail(res, 400, 'Unknown column');
  const body = typeof b.body === 'string' ? b.body.trim() : '';
  if (!body) return fail(res, 400, 'Comment is empty');
  if (body.length > 4000) return fail(res, 400, 'Comment is too long');
  if (!cellExists(await db.getValues(week.weekStart), storeId, b.metricKey)) return fail(res, 404, 'No such cell');

  const flag = await db.insertFlag({ weekStart: week.weekStart, storeId, metricKey: b.metricKey, origin: 'manual', status: 'answered', by: user.username });
  let next;
  try { next = nextStatus(flag.status, 'comment'); } catch (e) { return fail(res, 409, e.message); }
  const comment = await db.addComment({ flagId: flag.id, author: user.username, authorName: user.name || user.username, body });
  const saved = await db.setFlagStatus(flag.id, next, user.username);
  if (flag.status === 'waiting' && next !== 'waiting') await settleFollowUps(flag, a);
  res.json({ flag: saved, comment });
}));

router.post('/flag', wrap(async (req, res) => {
  const b = req.body || {};
  const week = weekOf(b.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const storeId = storeOf(b.storeId);
  if (!storeId) return fail(res, 400, 'Unknown store');
  const user = req.session.user;
  const a = await db.getAssignments();
  if (!access.canComment(user, storeId, a)) return fail(res, 403, 'Not your store');
  if (!access.canReview(user, storeId, a)) return fail(res, 403, 'Only a reviewer can do that');
  if (!isKey(b.metricKey)) return fail(res, 400, 'Unknown column');
  if (!cellExists(await db.getValues(week.weekStart), storeId, b.metricKey)) return fail(res, 404, 'No such cell');

  let flag = await db.insertFlag({ weekStart: week.weekStart, storeId, metricKey: b.metricKey, origin: 'manual', status: 'waiting', by: user.username });
  if (flag.status === 'cleared') {
    // A follow-up still open is completed first; if the tracker refuses, the id stays.
    if (flag.followUpId) await closeFollowUp(flag);
    flag = await db.setFlagStatus(flag.id, nextStatus(flag.status, 'reopen'), user.username);
  }
  res.json({ flag });
}));

// Above /flag/:id/:action, which would otherwise take "follow-up" as an action.
router.post('/flag/:id/follow-up', wrap(async (req, res) => {
  const { id } = req.params;
  if (!UUID.test(id)) return fail(res, 404, 'No such item');
  const flag = await db.getFlag(id);
  if (!flag) return fail(res, 404, 'No such item');
  const user = req.session.user;
  const a = await db.getAssignments();
  if (!access.canComment(user, flag.storeId, a)) return fail(res, 403, 'Not your store');
  if (!access.canReview(user, flag.storeId, a)) return fail(res, 403, 'Only a reviewer can do that');
  if (flag.followUpId) return fail(res, 409, 'Already has a follow-up');
  if (flag.status !== 'waiting') return fail(res, 409, 'Nothing is waiting on this item');
  const due = dueDateOf((req.body || {}).dueDate);
  if (due.error) return fail(res, 400, due.error);
  const store = a[flag.storeId];
  if (!store || !store.area_coach) return fail(res, 400, 'No area coach on this store');
  const client = trackerClient();
  if (!client) return fail(res, 503, 'Tracker is not configured');

  const week = weekFromDate(flag.weekStart);
  const metric = (await db.getMetrics(week.year, week.period)).find(m => m.metricKey === flag.metricKey);
  const value = (await db.getValues(flag.weekStart)).find(v => v.rowType === 'store' && v.storeId === flag.storeId && v.metricKey === flag.metricKey);
  const text = fu.followUpText({
    weekLabel: week.label, storeId: flag.storeId, storeName: store.store_name,
    // A text or yes/no cell has no num; its text is the value.
    label: metric ? metric.label : flag.metricKey, num: !value ? null : value.num != null ? value.num : value.text,
  });
  const fuId = await fu.createFollowUp(client, { text, assignedTo: store.area_coach, dueDate: due.date });
  // Lost a race with another send: this one is not kept, so it must not stay open.
  if (!(await storeOrComplete(client, fuId, () => db.setFlagFollowUp(flag.id, fuId)))) {
    await fu.completeFollowUp(client, fuId).catch(() => console.error('[FRS] follow-up left open', fuId));
    return fail(res, 409, 'Already has a follow-up');
  }
  res.json({ flag: await db.getFlag(flag.id) });
}));

// Close a follow-up the tracker did not take when its flag left `waiting`.
router.post('/flag/:id/follow-up/close', wrap(async (req, res) => {
  const { id } = req.params;
  if (!UUID.test(id)) return fail(res, 404, 'No such item');
  const flag = await db.getFlag(id);
  if (!flag) return fail(res, 404, 'No such item');
  const user = req.session.user;
  const a = await db.getAssignments();
  if (!access.canComment(user, flag.storeId, a)) return fail(res, 403, 'Not your store');
  if (!access.canReview(user, flag.storeId, a)) return fail(res, 403, 'Only a reviewer can do that');
  if (!flag.followUpId) return fail(res, 409, 'No follow-up on this item');
  if (!(await closeFollowUp(flag))) return fail(res, 502, 'Tracker did not respond');
  res.json({ flag: await db.getFlag(flag.id) });
}));

router.post('/flag/:id/:action', wrap(async (req, res) => {
  const { id, action } = req.params;
  if (!UUID.test(id)) return fail(res, 404, 'No such item');
  if (!ACTIONS.includes(action)) return fail(res, 400, 'Unknown action');
  const flag = await db.getFlag(id);
  if (!flag) return fail(res, 404, 'No such item');
  const user = req.session.user;
  const a = await db.getAssignments();
  if (!access.canComment(user, flag.storeId, a)) return fail(res, 403, 'Not your store');
  if (!access.canReview(user, flag.storeId, a)) return fail(res, 403, 'Only a reviewer can do that');
  let next;
  try { next = nextStatus(flag.status, action); } catch (e) { return fail(res, 409, e.message); }
  // Back to waiting: a follow-up still open is completed first; if the tracker refuses,
  // the flag reopens anyway and keeps the id, so no second one can be sent.
  if (next === 'waiting' && flag.followUpId) await closeFollowUp(flag);
  const saved = await db.setFlagStatus(flag.id, next, user.username);
  if (flag.status === 'waiting' && next !== 'waiting') await settleFollowUps(flag, a);
  res.json({ flag: saved });
}));

router.post('/week/:weekStart/remind', wrap(async (req, res) => {
  const user = req.session.user;
  if (!access.canUpload(user)) return fail(res, 403, 'Only a reviewer can do that');
  const week = weekOf(req.params.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const due = dueDateOf((req.body || {}).dueDate);
  if (due.error) return fail(res, 400, due.error);
  const client = trackerClient();
  if (!client) return fail(res, 503, 'Tracker is not configured');

  const a = await db.getAssignments();
  const { byCoach, noCoach } = waitingByCoach(user, await db.getFlags(week.weekStart), a);
  const sent = [];
  const skipped = [...noCoach].map(storeId => ({ coach: null, storeId, reason: 'no area coach' }));
  for (const [coach, count] of byCoach) {
    // Claim first: a retry after any failure below finds the row and sends nothing twice.
    if (!(await db.claimReminder({ weekStart: week.weekStart, coach, by: user.username }))) {
      skipped.push({ coach, reason: 'already reminded' });
      continue;
    }
    let fuId;
    try {
      fuId = await fu.createFollowUp(client, { text: fu.summaryText({ weekLabel: week.label, count }), assignedTo: coach, dueDate: due.date });
    } catch (e) {
      console.error('[FRS] tracker refused a reminder for week', week.weekStart);
      await db.deleteReminder(week.weekStart, coach);
      skipped.push({ coach, reason: 'tracker error' });
      continue;
    }
    await storeOrComplete(client, fuId, () => db.setReminderFollowUp(week.weekStart, coach, fuId));
    sent.push({ coach, count });
  }
  res.json({ sent, skipped });
}));

// Permission first, so a refused upload never lands on disk.
const uploader = (req, res, next) => {
  if (!access.canUpload(req.session.user)) return fail(res, 403, 'Only a reviewer can do that');
  upload.single('file')(req, res, err => (err ? fail(res, 400, err.message) : next()));
};

router.post('/upload', uploader, wrap(async (req, res) => {
  try {
    if (!req.file) return fail(res, 400, 'No file provided');
    if (!SHEETS.includes(path.extname(req.file.originalname).toLowerCase())) return fail(res, 400, 'Not a spreadsheet');
    const parse = Object.prototype.hasOwnProperty.call(PARSERS, req.body.kind) ? PARSERS[req.body.kind] : null;
    if (!parse) return fail(res, 400, 'Unknown kind');
    const week = weekOf(req.body.weekStart);
    if (!week) return fail(res, 400, 'Not the start of a fiscal week');

    let parsed;
    try { parsed = parse(req.file.path); } catch (e) { return fail(res, 400, e.message); }
    // A wrong file or an empty template must not load totals or mark the week as loaded.
    if (req.body.kind === 'frs' && !parsed.storeCount) return fail(res, 400, 'No stores found in that file');
    res.json(await loadParsed({ weekStart: week.weekStart, kind: req.body.kind, parsed, fileName: req.file.originalname, loadedBy: req.session.user.username }));
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
}));

// ── The shared Excel workbook for a week that is already loaded: its comments, yellow cells
// and hand-filled columns. Without confirm=yes it only counts, and saves nothing.
router.post('/upload/workbook', uploader, wrap(async (req, res) => {
  try {
    if (!req.file) return fail(res, 400, 'No file provided');
    if (path.extname(req.file.originalname).toLowerCase() !== '.xlsx') return fail(res, 400, 'Not an Excel workbook');
    const week = weekOf(req.body.weekStart);
    if (!week) return fail(res, 400, 'Not the start of a fiscal week');
    let sheet;
    try { sheet = await workbook.readWeek(req.file.path, week); } catch (e) { return fail(res, 400, e.message); }
    // An FRS must be there: on a week with only speed or Hut Bot, every FRS column would count as a blank to fill.
    const loaded = (await db.getWeeks()).find(w => w.weekStart === week.weekStart);
    if (!loaded || !loaded.loads.some(l => l.kind === 'frs' || l.kind === 'import')) return fail(res, 400, 'Load the FRS for that week first');
    res.json(await workbook.mergeWorkbook({
      week, sheet, roster: require('./auth').USER_ROSTER, fileName: req.file.originalname,
      by: req.session.user.username, write: req.body.confirm === 'yes',
    }));
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
}));

// ── Other file: any one-off sheet, lined up by store. The preview writes nothing and
// keeps nothing; the load is sent the file again with the columns the user chose.
const otherWeek = req => {
  if (!req.file) return { error: 'No file provided' };
  if (!SHEETS.includes(path.extname(req.file.originalname).toLowerCase())) return { error: 'Not a spreadsheet' };
  return weekOf(req.body.weekStart) || { error: 'Not the start of a fiscal week' };
};
const assignedIds = async () => new Set(Object.keys(await db.getAssignments()));

router.post('/upload/other/preview', uploader, wrap(async (req, res) => {
  try {
    const week = otherWeek(req);
    if (week.error) return fail(res, 400, week.error);
    const instructions = typeof req.body.instructions === 'string' ? req.body.instructions.trim() : '';
    if (instructions.length > 1000) return fail(res, 400, 'Instructions are too long');
    const known = await assignedIds();
    let rows, p;
    try { rows = other.readRows(req.file.path); p = other.propose(rows, known); } catch (e) { return fail(res, 400, e.message); }

    let columns = p.columns.map(c => ({ index: c.index, header: c.header, label: c.header, include: true, dir: null, threshold: null, samples: c.samples }));
    let note = null;
    if (instructions) {
      try {
        const s = await suggest({ headers: p.columns.map(c => ({ index: c.index, header: c.header })), sampleRows: rows.slice(p.headerRow + 1, p.headerRow + 9), instructions });
        const chosen = new Map(s.columns.map(c => [c.index, c]));
        // A column the answer leaves out is not brought in.
        columns = columns.map(c => {
          const g = chosen.get(c.index);
          return g ? { ...c, label: g.label, include: g.include, dir: g.dir, threshold: g.threshold } : { ...c, include: false };
        });
        note = s.note;
      } catch (e) {
        note = 'Could not read the instructions; showing every column.';
      }
    }
    const head = rows[p.headerRow] || [];
    res.json({
      fileName: req.file.originalname, storeHeader: head[p.storeCol] == null ? '' : String(head[p.storeCol]).trim(),
      columns, matched: p.matched, unmatched: p.unmatched, unmatchedSamples: p.unmatchedSamples, note,
      headerRow: p.headerRow, storeCol: p.storeCol,
    });
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
}));

router.post('/upload/other', uploader, wrap(async (req, res) => {
  try {
    const week = otherWeek(req);
    if (week.error) return fail(res, 400, week.error);
    let mapping = null;
    try { mapping = JSON.parse(req.body.mapping); } catch (e) { /* Bad mapping below */ }
    if (!mapping || typeof mapping !== 'object' || !Array.isArray(mapping.columns)) return fail(res, 400, 'Bad mapping');
    if (!mapping.columns.length) return fail(res, 400, 'Pick at least one column');
    if (mapping.columns.length > 40) return fail(res, 400, 'Too many columns');
    const user = req.session.user;
    const known = await assignedIds();
    // Only index and label are read from each column: the key is made from the label.
    const picked = mapping.columns.map(c => ({ index: c && c.index, label: c && c.label }));
    let applied;
    try { applied = other.apply(other.readRows(req.file.path), { headerRow: mapping.headerRow, storeCol: mapping.storeCol, columns: picked }, known); } catch (e) { return fail(res, 400, e.message); }
    if (!applied.storeCount) return fail(res, 400, 'No stores matched');

    // A rule is set only by someone who may edit thresholds, and never over one already there.
    const mayRule = access.canEditThresholds(user);
    const rulesSkipped = [];
    for (const [i, col] of applied.columns.entries()) {
      const { dir, threshold } = mapping.columns[i];
      const asked = (dir !== null && dir !== undefined && dir !== '') || (threshold !== null && threshold !== undefined && threshold !== '');
      const whole = DIRS.includes(dir) && typeof threshold === 'number' && Number.isFinite(threshold);
      const existing = whole ? await db.getMetric(col.key) : null;
      await db.ensureMetric(col.key, col.label, 'extra', { year: week.year, period: week.period });
      if (!asked) continue;
      // Half a rule (a direction with no number, or the reverse) is never applied.
      if (whole && mayRule && (!existing || !existing.dir)) await db.updateThreshold(col.key, { dir, threshold, active: existing ? existing.active !== false : true });
      else rulesSkipped.push(col.label);
    }
    const r = await loadParsed({
      weekStart: week.weekStart, kind: 'other', parsed: { values: applied.values, storeCount: applied.storeCount },
      fileName: req.file.originalname, loadedBy: user.username,
    });
    res.json({ ...r, columns: applied.columns, rulesSkipped });
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
}));

// Fetch a finished week's FRS from One Data Source. It can take minutes; a failure
// writes only its attempt row and comes back as 502 with the reason.
router.post('/pull', wrap(async (req, res) => {
  const user = req.session.user;
  if (!access.canUpload(user)) return fail(res, 403, 'Only a reviewer can do that');
  const week = weekOf((req.body || {}).weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  if (week.weekEnd >= easternDay(new Date())) return fail(res, 400, 'That week has not ended');
  const r = await pullWeek(week.weekStart, user.username);
  if (!r.ok) return fail(res, 502, r.error);
  res.json(r);
}));

// One-time: fold the workbook's PTD columns into P.AI's own, keep three as fill-in columns,
// drop Schedule Checker. Counts only unless confirm is 'yes'.
router.post('/tidy-columns', wrap(async (req, res) => {
  if (!access.canEditThresholds(req.session.user)) return fail(res, 403, 'Only an admin can do that');
  const r = await db.tidyColumns((req.body || {}).confirm === 'yes');
  if (!r) return fail(res, 503, 'No database');
  res.json(r);
}));

router.get('/metrics', wrap(async (req, res) => {
  const year = Number(req.query.year), period = Number(req.query.period);
  if (!Number.isInteger(year) || !Number.isInteger(period) || !weekFromParts(year, period, 1)) return fail(res, 400, 'Unknown period');
  res.json({ metrics: await db.getMetrics(year, period) });
}));

router.put('/metrics/:key', wrap(async (req, res) => {
  if (!access.canEditThresholds(req.session.user)) return fail(res, 403, 'Only an admin can do that');
  const { dir, threshold, active } = req.body || {};
  const dirOk = ['below', 'above', 'outside'].includes(dir) || (dir === null && threshold === null);
  const thrOk = threshold === null || (typeof threshold === 'number' && Number.isFinite(threshold));
  if (!dirOk || !thrOk || typeof active !== 'boolean') return fail(res, 400, 'Bad threshold');
  if (!(await db.getMetric(req.params.key))) return fail(res, 404, 'No such column');
  await db.updateThreshold(req.params.key, { dir, threshold, active });
  res.json({ metric: await db.getMetric(req.params.key) });
}));

router.post('/metrics', wrap(async (req, res) => {
  const user = req.session.user;
  if (!access.canUpload(user)) return fail(res, 403, 'Only a reviewer can do that');
  const { year, period, inputType } = req.body || {};
  const label = typeof (req.body || {}).label === 'string' ? req.body.label.trim() : '';
  if (!label || label.length > 80 || !/[a-z0-9]/i.test(label)) return fail(res, 400, 'Bad label');
  if (!['text', 'number', 'yesno'].includes(inputType)) return fail(res, 400, 'Bad input type');
  if (!Number.isInteger(year) || !Number.isInteger(period) || !weekFromParts(year, period, 1)) return fail(res, 400, 'Unknown period');
  res.json({ metric: await db.addPeriodColumn({ year, period, label, inputType, createdBy: user.username }) });
}));

router.put('/value', wrap(async (req, res) => {
  const b = req.body || {};
  const week = weekOf(b.weekStart);
  if (!week) return fail(res, 400, 'Not the start of a fiscal week');
  const storeId = storeOf(b.storeId);
  if (!storeId) return fail(res, 400, 'Unknown store');
  if (!access.canComment(req.session.user, storeId, await db.getAssignments())) return fail(res, 403, 'Not your store');
  if (!isKey(b.metricKey)) return fail(res, 400, 'Unknown column');
  // Only this period's columns: another period's column is not writable here.
  const metric = (await db.getMetrics(week.year, week.period)).find(m => m.metricKey === b.metricKey);
  if (!metric) return fail(res, 404, 'No such column');
  if (!metric.inputType) return fail(res, 400, 'This column is not filled in by hand');

  const raw = b.value === null || b.value === undefined ? '' : b.value;
  if (typeof raw !== 'string' && typeof raw !== 'number') return fail(res, 400, 'Bad value');
  const s = String(raw).trim();
  let cell;
  if (metric.inputType === 'yesno') {
    if (!['Yes', 'No', ''].includes(s)) return fail(res, 400, 'Yes, No or empty');
    cell = { num: null, text: s || null };
  } else if (metric.inputType === 'number') {
    const n = Number(s);
    if (s && !Number.isFinite(n)) return fail(res, 400, 'Not a number');
    cell = { num: s ? n : null, text: null };
  } else {
    if (s.length > 200) return fail(res, 400, 'Too long');
    cell = { num: null, text: s || null };
  }
  const row = (await db.getValues(week.weekStart)).find(v => v.rowType === 'store' && v.storeId === storeId);
  if (!row) return fail(res, 404, 'No such store this week');
  await db.upsertValues(week.weekStart, [{ rowType: 'store', rowKey: row.rowKey, storeId, rowOrder: row.rowOrder, metricKey: metric.metricKey, ...cell, source: 'manual' }]);
  res.json({ ok: true });
}));

module.exports = router;
