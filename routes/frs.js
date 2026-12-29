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
const { reconcile, nextStatus } = require('../services/frs-flags');
const access = require('../services/frs-access');
const rcDb = require('../services/rc-db');
const fu = require('../services/frs-followups');

const UPLOAD_DIR = '/tmp/uploads';
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 25 * 1024 * 1024 } });

// The speed report's columns (frs-extras-parser SPEED.cols); an FRS load must not overwrite them.
const SPEED_KEYS = new Set(['avg_delivery', 'pct_lt30', 'pct_gt45', 'prod_lt15', 'otd', 'avg_make_time']);
const PARSERS = { frs: parseFrsFile, speed: parseSpeedFile, hutbot: parseRoutinesFile };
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
const trackerClient = () => rcDb.getServiceClient() || rcDb.getClient();
const ymdUtc = ms => new Date(ms).toISOString().slice(0, 10);

// A real YYYY-MM-DD, not before today (UTC). Missing means tomorrow.
function dueDateOf(s) {
  if (s === undefined || s === null) return { date: ymdUtc(Date.now() + 86400000) };
  const ok = typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) && ymdUtc(Date.parse(s)) === s;
  if (!ok) return { error: 'Due date must be YYYY-MM-DD' };
  if (s < ymdUtc(Date.now())) return { error: 'Due date is in the past' };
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

// Store a new follow-up's id; if that fails, complete the follow-up so nobody is
// chased about an item P.AI has lost track of.
async function storeOrComplete(client, id, store) {
  try { return await store(); } catch (e) {
    await fu.completeFollowUp(client, id).catch(() => console.error('[FRS] follow-up left open', id));
    throw e;
  }
}

// For a flag that has just left `waiting`: complete its follow-up, then the coach's
// weekly reminder once none of their flags that week is waiting. Never throws: the
// change that called it is already saved.
async function settleFollowUps(flag, a) {
  try {
    const coach = a[flag.storeId] && a[flag.storeId].area_coach;
    const reminder = coach ? await db.getReminder(flag.weekStart, coach) : null;
    if (!flag.followUpId && !reminder) return;
    const client = trackerClient();
    if (!client) throw new Error('Tracker is not configured');
    if (flag.followUpId) await fu.completeFollowUp(client, flag.followUpId);
    if (!reminder) return;
    const left = (await db.getFlags(flag.weekStart)).some(f => f.status === 'waiting' && a[f.storeId] && a[f.storeId].area_coach === coach);
    if (left) return;
    await fu.completeFollowUp(client, reminder.followUpId);
    await db.deleteReminder(flag.weekStart, coach);
  } catch (e) {
    console.error('[FRS] tracker follow-up not completed for flag', flag.id);
  }
}

router.use(requireAuth);

router.get('/weeks', wrap(async (req, res) => {
  const weeks = await db.getWeeks();
  res.json({ weeks: weeks.map(w => ({ weekStart: w.weekStart, label: (weekFromDate(w.weekStart) || {}).label || null, loads: w.loads })) });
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
  for (const r of rows) if (r.rowType === 'store' && wins[r.storeId] != null) r.cells.win_score = { num: wins[r.storeId], text: null };
  const reviewer = access.canUpload(user);
  res.json({
    week, metrics, rows,
    flags: flags.filter(f => access.canComment(user, f.storeId, a)),
    // Reviewing is per store; canUpload is the same reviewer test without one.
    can: { upload: reviewer, review: reviewer, remind: reviewer, thresholds: access.canEditThresholds(user) },
    // For the page's confirm(): how many coaches Remind coaches would reach.
    coachesWaiting: reviewer ? waitingByCoach(user, flags, a).byCoach.size : 0,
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
      flag, storeId: flag.storeId, storeName: a[flag.storeId].store_name || null, metricKey: flag.metricKey,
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
    // Its old follow-up stays done; clearing the id lets a reviewer send a new one.
    if (flag.followUpId) await db.setFlagFollowUp(flag.id, null);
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
  if (!store.area_coach) return fail(res, 400, 'No area coach on this store');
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
  res.json({ flag: await storeOrComplete(client, fuId, () => db.setFlagFollowUp(flag.id, fuId)) });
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
  // Back to waiting: the old follow-up stays done; clearing the id lets a reviewer send a new one.
  if (next === 'waiting' && flag.followUpId) await db.setFlagFollowUp(flag.id, null);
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
    if (await db.getReminder(week.weekStart, coach)) { skipped.push({ coach, reason: 'already reminded' }); continue; }
    const fuId = await fu.createFollowUp(client, { text: fu.summaryText({ weekLabel: week.label, count }), assignedTo: coach, dueDate: due.date });
    await storeOrComplete(client, fuId, () => db.saveReminder({ weekStart: week.weekStart, coach, followUpId: fuId, by: user.username }));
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
    if (!['.xlsx', '.xls', '.csv'].includes(path.extname(req.file.originalname).toLowerCase())) return fail(res, 400, 'Not a spreadsheet');
    const parse = Object.prototype.hasOwnProperty.call(PARSERS, req.body.kind) ? PARSERS[req.body.kind] : null;
    if (!parse) return fail(res, 400, 'Unknown kind');
    const week = weekOf(req.body.weekStart);
    if (!week) return fail(res, 400, 'Not the start of a fiscal week');
    const kind = req.body.kind;
    const user = req.session.user;

    let parsed;
    try { parsed = parse(req.file.path); } catch (e) { return fail(res, 400, e.message); }
    const unknownHeaders = parsed.unknownHeaders || [];
    let values = parsed.values;
    for (const u of unknownHeaders) await db.ensureMetric(u.key, u.header, u.block);
    if (kind === 'frs') {
      const loaded = (await db.getWeeks()).find(w => w.weekStart === week.weekStart);
      if (loaded && loaded.loads.some(l => l.kind === 'speed')) values = values.filter(v => !SPEED_KEYS.has(v.metricKey));
    }
    await db.upsertValues(week.weekStart, values);
    await db.saveWeekLoad({ weekStart: week.weekStart, year: week.year, period: week.period, week: week.week, kind, fileName: req.file.originalname, loadedBy: user.username });

    const [all, metrics, flags, a] = await Promise.all([
      db.getValues(week.weekStart), db.getMetrics(week.year, week.period), db.getFlags(week.weekStart), db.getAssignments(),
    ]);
    const { insert, removeIds } = reconcile(flags, all, metrics);
    for (const f of insert) await db.insertFlag({ weekStart: week.weekStart, ...f, origin: 'auto', status: 'waiting', by: user.username });
    const removed = await db.deleteFlags(removeIds);
    // A removed flag no longer waits on anyone: complete its follow-up and, if it was the last, the coach's reminder.
    for (const f of flags) if (removeIds.includes(f.id)) await settleFollowUps(f, a);
    res.json({
      storeCount: parsed.storeCount != null ? parsed.storeCount : new Set(parsed.values.map(v => v.storeId).filter(Boolean)).size,
      flagged: insert.length, removed: removed || 0, unknownHeaders,
      unassigned: access.unassigned(parsed.values, a),
    });
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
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
