// Load a parsed FRS, speed or Hut Bot report into a week. An upload and a pull
// both come through here, so both reconcile flags the same way.
const db = require('./frs-db');
const { weekFromDate } = require('./frs-week');
const { reconcile } = require('./frs-flags');
const access = require('./frs-access');
const rcDb = require('./rc-db');
const fu = require('./frs-followups');

// The speed report's columns (frs-extras-parser SPEED.cols); an FRS load must not overwrite them.
const SPEED_KEYS = new Set(['avg_delivery', 'pct_lt30', 'pct_gt45', 'prod_lt15', 'otd', 'avg_make_time']);

// ── Tracker follow-ups. P.AI only writes follow_ups rows; RC Tracker sends the texts.
const trackerClient = () => rcDb.getServiceClient() || rcDb.getClient();

// Complete a flag's follow-up, then forget its id. The id is forgotten only once the
// tracker has taken the completion, so a follow-up that is still open stays visible.
// Never throws; false means it is still open.
async function closeFollowUp(flag) {
  try {
    const client = trackerClient();
    if (!client) throw new Error('Tracker is not configured');
    await fu.completeFollowUp(client, flag.followUpId);
    await db.clearFlagFollowUp(flag.id, flag.followUpId);
    return true;
  } catch (e) {
    console.error('[FRS] tracker follow-up not completed for flag', flag.id);
    return false;
  }
}

// For a flag that has just left `waiting`: complete its follow-up, then the coach's
// weekly reminder once none of their flags that week is waiting. Never throws: the
// change that called it is already saved.
async function settleFollowUps(flag, a) {
  if (flag.followUpId && !(await closeFollowUp(flag))) return;
  try {
    const coach = a[flag.storeId] && a[flag.storeId].area_coach;
    const reminder = coach ? await db.getReminder(flag.weekStart, coach) : null;
    // No id yet: a remind is still creating it, so leave the claim alone.
    if (!reminder || !reminder.followUpId) return;
    const client = trackerClient();
    if (!client) throw new Error('Tracker is not configured');
    const left = (await db.getFlags(flag.weekStart)).some(f => f.status === 'waiting' && a[f.storeId] && a[f.storeId].area_coach === coach);
    if (left) return;
    await fu.completeFollowUp(client, reminder.followUpId);
    await db.deleteReminder(flag.weekStart, coach);
  } catch (e) {
    console.error('[FRS] coach reminder not completed for flag', flag.id);
  }
}

// weekStart must already be a validated fiscal week start.
async function loadParsed({ weekStart, kind, parsed, fileName, loadedBy }) {
  const week = weekFromDate(weekStart);
  const unknownHeaders = parsed.unknownHeaders || [];
  let values = parsed.values;
  for (const u of unknownHeaders) await db.ensureMetric(u.key, u.header, u.block);
  if (kind === 'frs') {
    const loaded = (await db.getWeeks()).find(w => w.weekStart === week.weekStart);
    if (loaded && loaded.loads.some(l => l.kind === 'speed')) values = values.filter(v => !SPEED_KEYS.has(v.metricKey));
  }
  await db.upsertValues(week.weekStart, values);
  await db.saveWeekLoad({ weekStart: week.weekStart, year: week.year, period: week.period, week: week.week, kind, fileName, loadedBy });

  const [all, metrics, flags, a] = await Promise.all([
    db.getValues(week.weekStart), db.getMetrics(week.year, week.period), db.getFlags(week.weekStart), db.getAssignments(),
  ]);
  const { insert, removeIds } = reconcile(flags, all, metrics);
  for (const f of insert) await db.insertFlag({ weekStart: week.weekStart, ...f, origin: 'auto', status: 'waiting', by: loadedBy });
  // A flag's follow-up is completed before the flag goes, so none is left open with
  // nothing pointing at it. One the tracker will not close keeps its flag (closeFollowUp logs its id).
  const going = [];
  for (const f of flags) {
    if (!removeIds.includes(f.id)) continue;
    if (!f.followUpId || (await closeFollowUp(f))) going.push(f);
  }
  const removed = await db.deleteFlags(going.map(f => f.id));
  // Then the coach's reminder, if that was their last waiting item. Its own follow-up is already done.
  for (const f of going) await settleFollowUps({ ...f, followUpId: null }, a);
  return {
    storeCount: parsed.storeCount != null ? parsed.storeCount : new Set(parsed.values.map(v => v.storeId).filter(Boolean)).size,
    flagged: insert.length, removed: removed || 0, unknownHeaders,
    unassigned: access.unassigned(parsed.values, a),
  };
}

module.exports = { loadParsed, settleFollowUps, closeFollowUp, trackerClient };
