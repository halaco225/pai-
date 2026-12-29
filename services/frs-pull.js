// Fetch last week's FRS from One Data Source at 9 a.m. Eastern. Upload stays the
// fallback: a failed pull writes nothing but its attempt row, and a scheduled pull
// never runs over a week that already has an FRS load.
const fs = require('fs');
const db = require('./frs-db');
const { weekFromDate } = require('./frs-week');
const { pullReport } = require('./intel-ods');
const { parseFrsFile } = require('./parsers/frs-parser');
const { loadParsed } = require('./frs-load');

const TZ = 'America/New_York';
const MIN_STORES = 20;
const HOUR = 3600000;

function eastern(now) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now)) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}
const easternDay = now => eastern(now).day;

// The week before the one today (Eastern) falls in: the last one that has ended.
function weekToPull(now) {
  const cur = weekFromDate(easternDay(now));
  return cur && weekFromDate(new Date(Date.parse(cur.weekStart) - 86400000).toISOString().slice(0, 10));
}

// 09:00-09:59 Eastern on any day; days after Tuesday catch up a missed pull.
const isDue = now => eastern(now).hour === 9;

// One pull at a time: the button and the schedule would share one download path.
let pulling = false;
async function pullWeek(weekStart, by) {
  if (pulling) return { ok: false, error: 'A pull is already running' };
  pulling = true;
  try {
    const week = weekFromDate(weekStart);
    let file = null, result;
    try {
      const got = await pullReport('FRS', week.weekEnd);
      if (!got.success) throw new Error(got.error || 'The report did not download');
      file = got.filePath;
      // The territory scope was rejected and pullReport fell back to the login's region.
      if (got.scope === 'region') throw new Error('Report came back for one region only');
      const parsed = parseFrsFile(file);
      const n = parsed.storeCount != null ? parsed.storeCount : new Set(parsed.values.map(v => v.storeId).filter(Boolean)).size;
      // A wrong report or an empty week must not look like a load.
      if (n < MIN_STORES) throw new Error(`The report had ${n} stores, expected at least ${MIN_STORES}`);
      result = { ok: true, ...(await loadParsed({ weekStart, kind: 'frs', parsed, fileName: 'pulled from One Data Source', loadedBy: by })) };
    } catch (e) {
      result = { ok: false, error: e.message };
    } finally {
      if (file) fs.rmSync(file, { force: true });
    }
    try {
      await db.savePullAttempt({ weekStart, ok: result.ok, message: result.ok ? null : result.error, by });
    } catch (e) {
      // The week is loaded; a lost attempt row must not report it as failed.
      if (!result.ok) throw e;
      console.error(`[FRS] pull ${weekStart}: attempt not saved: ${e.message}`);
    }
    return result;
  } finally {
    pulling = false;
  }
}

let running = false;
// FRS_AUTO_PULL=off stops the schedule only; the Pull button still works.
async function tick(now) {
  if (process.env.FRS_AUTO_PULL === 'off') return;
  if (running || !isDue(now)) return;
  running = true;
  try {
    const week = weekToPull(now);
    if (!week) return;
    const loaded = (await db.getWeeks()).find(w => w.weekStart === week.weekStart);
    if (loaded && loaded.loads.some(l => l.kind === 'frs')) return;
    const last = await db.lastPullAttempt(week.weekStart);
    if (last && now - new Date(last.at) < HOUR) return;
    const r = await pullWeek(week.weekStart, 'auto');
    console.log(`[FRS] pull ${week.weekStart}: ${r.ok ? `loaded ${r.storeCount} stores, ${r.flagged} flagged` : `failed: ${r.error}`}`);
  } catch (e) {
    console.error('[FRS] pull tick failed:', e.message);
  } finally {
    running = false;
  }
}

module.exports = { weekToPull, isDue, pullWeek, tick, easternDay };
