'use strict';
/**
 * Intel Pipeline — orchestrates all 7 data sources.
 * Called by routes/intel.js automation endpoint.
 * Run order:
 *   1. DBS (OneData REST)
 *   2. SOS (OneData REST) — also evaluates stacked soft flags
 *   3. Fourth Labor (Playwright)
 *   4. Fourth OT (Playwright) — Sun/Mon only
 *   5. Forgot to Clock Out (OneData REST)
 *   6. SMG Comments (Playwright + Claude Haiku)
 *   7. Hut Bot (Playwright)
 *   8. Generate intel_cache per user
 */
const fs   = require('fs');
const path = require('path');

const { pullReport }           = require('./intel-ods');
const { processDBS }           = require('./parsers/dbs-parser');
const { parseSusDbs }          = require('./parsers/sus-dbs-parser');
const { processSOS }           = require('./parsers/sos-parser');
const { processFourthLabor }   = require('./parsers/fourth-labor-parser');
const { processFourthOT }      = require('./parsers/fourth-ot-parser');
const { processForgotClockOut }= require('./parsers/forgot-clockout-parser');
const { processSMG, processSMGFromComments } = require('./parsers/smg-parser');
const { processHutBot }        = require('./intel-hutbot');
const { downloadFourthReport } = require('./intel-fourth');
const { downloadSMGCommentsAPI } = require('./intel-smg-api');
// The HTTP version in ./intel-smg-winscore drives a saved SMG favourite that is
// region-level and rolling-30-day. A region-level report returns one aggregate
// row with no store id, so its parser found no store rows and wrote nothing —
// which is why smg_win_scores sat empty while this step logged success every
// night. The browser version rebuilds the report Harold's way and is the one
// /api/brief/winscore/run has been using by hand.
const { pullAndStore: pullWinScores } = require('./intel-smg-winscore-browser');
const db   = require('./db');
const { USER_ROSTER } = require('../routes/auth');
const Anthropic = require('@anthropic-ai/sdk');

function getYesterdayEST() {
  const now = new Date();
  const est = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  est.setDate(est.getDate() - 1);
  return est.toISOString().split('T')[0];
}

function cleanupFile(fp) {
  try { if (fp && fs.existsSync(fp)) fs.unlinkSync(fp); } catch (_) {}
}

async function logStep(step, result, targetDate) {
  try {
    await db.logIntelJob({
      jobType: `step:${step}`, targetDate,
      status: result.success ? 'success' : (result.skipped ? 'skipped' : 'error'),
      storesProcessed: result.storesProcessed || 0,
      flagsCreated: result.flagsWritten || 0,
      message: result.error || JSON.stringify(result)
    });
  } catch (_) {}
}

// Archive all open flags from before the current business week (week starts Tuesday).
// Runs only when the batch processes a Tuesday (i.e. Wednesday morning run).
async function clearWeeklyFlags(targetDate) {
  const d = new Date(targetDate + 'T12:00:00');
  const dow = d.getDay(); // 0=Sun 1=Mon 2=Tue 3=Wed 4=Thu 5=Fri 6=Sat
  if (dow !== 2) return { skipped: true, reason: `Not Tuesday (dow=${dow})` };
  // targetDate IS the Tuesday — archive everything before it
  const pool = db.getPool();
  if (!pool) return { skipped: true, reason: 'No pool' };
  const r = await pool.query(
    `UPDATE intel_flags SET status='archived'
     WHERE metric_date < $1 AND status NOT IN ('addressed','archived')`,
    [targetDate]
  );
  console.log(`[Intel] Weekly clear: archived ${r.rowCount} flags older than ${targetDate}`);
  return { success: true, archived: r.rowCount, weekStart: targetDate };
}

async function runIntelPipeline(targetDate) {
  if (!targetDate) targetDate = getYesterdayEST();
  console.log(`\n[Intel Pipeline] Starting for ${targetDate}`);
  const results = { targetDate, steps: {}, errors: [] };

  await db.logIntelJob({ jobType: 'pipeline:start', targetDate, status: 'running', message: 'Pipeline started' });

  // ── Weekly flag clear (archives prior-week flags when processing a Tuesday) ─
  results.steps.weeklyClean = await clearWeeklyFlags(targetDate);
  if (!results.steps.weeklyClean.skipped) {
    console.log(`[Intel Pipeline] Weekly clear: ${results.steps.weeklyClean.archived} flags archived`);
  }

  // ── Step 1: DBS ────────────────────────────────────────────────────────────
  console.log('[Intel Pipeline] Step 1: DBS');
  try {
    const pull = await pullReport('DBS', targetDate);
    if (!pull.success) throw new Error(pull.error);
    const r = await processDBS(pull.filePath, targetDate);
    cleanupFile(pull.filePath);
    results.steps.dbs = r;
  } catch (err) {
    results.errors.push(`DBS: ${err.message}`);
    results.steps.dbs = { success: false, error: err.message };
    console.error('[Intel Pipeline] DBS failed:', err.message);
  }
  await logStep('dbs', results.steps.dbs, targetDate);

  // ── Step 1b: SUS_DBS cheese usage ─────────────────────────────────────────
  // Its own step rather than part of Step 1: this is a different report with a
  // different scope, and a failure here must not cost us the DBS metrics that
  // the whole brief is built on.
  console.log('[Intel Pipeline] Step 1b: SUS_DBS cheese');
  try {
    const pull = await pullReport('SUS_DBS', targetDate);
    if (!pull.success) throw new Error(pull.error);
    const { softIndicators, skipped } = parseSusDbs(pull.filePath, targetDate);
    for (const si of softIndicators) await db.upsertSoftIndicator(si);
    cleanupFile(pull.filePath);
    if (skipped.length) {
      console.log(`[Intel Pipeline] SUS_DBS: ${skipped.length} store(s) had no cheese number: ${skipped.join(', ')}`);
    }
    results.steps.susDbs = { success: true, written: softIndicators.length, skipped: skipped.length };
  } catch (err) {
    results.errors.push(`SUS_DBS: ${err.message}`);
    results.steps.susDbs = { success: false, error: err.message };
    console.error('[Intel Pipeline] SUS_DBS failed:', err.message);
  }
  await logStep('susDbs', results.steps.susDbs, targetDate);

  // ── Step 2: SOS ────────────────────────────────────────────────────────────
  console.log('[Intel Pipeline] Step 2: SOS');
  try {
    const pull = await pullReport('SOS', targetDate);
    if (!pull.success) throw new Error(pull.error);
    const r = await processSOS(pull.filePath, targetDate);
    cleanupFile(pull.filePath);
    results.steps.sos = r;
  } catch (err) {
    results.errors.push(`SOS: ${err.message}`);
    results.steps.sos = { success: false, error: err.message };
    console.error('[Intel Pipeline] SOS failed:', err.message);
  }
  await logStep('sos', results.steps.sos, targetDate);

  // ── Step 3: Fourth Labor (scheduled vs actual by location) ───────────────
  console.log('[Intel Pipeline] Step 3: Fourth Labor');
  try {
    const pull = await downloadFourthReport('LABOR', targetDate);
    if (!pull.success) throw new Error(pull.error);
    const r = await processFourthLabor(pull.filePath, targetDate);
    cleanupFile(pull.filePath);
    results.steps.fourthLabor = r;
  } catch (err) {
    results.errors.push(`FourthLabor: ${err.message}`);
    results.steps.fourthLabor = { success: false, error: err.message };
    console.error('[Intel Pipeline] Fourth Labor failed:', err.message);
  }
  await logStep('fourthLabor', results.steps.fourthLabor, targetDate);

  // ── Step 4: Fourth OT (Sun/Mon only) ──────────────────────────────────────
  console.log('[Intel Pipeline] Step 4: Fourth OT');
  try {
    const pull = await downloadFourthReport('OT', targetDate);
    if (!pull.success) throw new Error(pull.error);
    const r = await processFourthOT(pull.filePath, targetDate);
    cleanupFile(pull.filePath);
    results.steps.fourthOT = r;
  } catch (err) {
    results.errors.push(`FourthOT: ${err.message}`);
    results.steps.fourthOT = { success: false, error: err.message };
    console.error('[Intel Pipeline] Fourth OT failed:', err.message);
  }
  await logStep('fourthOT', results.steps.fourthOT, targetDate);

  // ── Step 4b: Change Down Report (ODS) ─────────────────────────────────────
  console.log('[Intel Pipeline] Step 4b: Change Down Report');
  try {
    const pull = await pullReport('CHANGE_DOWN', targetDate);
    if (!pull.success) throw new Error(pull.error);
    const { processChangeDown } = require('./parsers/change-down-parser');
    const r = await processChangeDown(pull.filePath, targetDate);
    cleanupFile(pull.filePath);
    results.steps.changeDown = r;
  } catch (err) {
    results.errors.push(`ChangeDown: ${err.message}`);
    results.steps.changeDown = { success: false, error: err.message };
    console.error('[Intel Pipeline] Change Down failed:', err.message);
  }
  await logStep('changeDown', results.steps.changeDown, targetDate);

  // ── Step 4c: Cancel After Tender (ODS) ────────────────────────────────────
  console.log('[Intel Pipeline] Step 4c: Cancel After Tender');
  try {
    const pull = await pullReport('CANCEL_TENDER', targetDate);
    if (!pull.success) throw new Error(pull.error);
    const { processCancelTender } = require('./parsers/cancel-tender-parser');
    const r = await processCancelTender(pull.filePath, targetDate);
    cleanupFile(pull.filePath);
    results.steps.cancelTender = r;
  } catch (err) {
    results.errors.push(`CancelTender: ${err.message}`);
    results.steps.cancelTender = { success: false, error: err.message };
    console.error('[Intel Pipeline] Cancel Tender failed:', err.message);
  }
  await logStep('cancelTender', results.steps.cancelTender, targetDate);

  // ── Step 5: Forgot to Clock Out ────────────────────────────────────────────
  console.log('[Intel Pipeline] Step 5: Forgot to Clock Out');
  try {
    const pull = await pullReport('PAYROLL', targetDate);
    if (!pull.success) throw new Error(pull.error);
    const r = await processForgotClockOut(pull.filePath, targetDate);
    cleanupFile(pull.filePath);
    results.steps.clockOut = r;
  } catch (err) {
    results.errors.push(`ClockOut: ${err.message}`);
    results.steps.clockOut = { success: false, error: err.message };
    console.error('[Intel Pipeline] Clock Out failed:', err.message);
  }
  await logStep('clockOut', results.steps.clockOut, targetDate);

  // ── Step 6: SMG Comments — REST API (no Playwright needed) ──────────────────
  console.log('[Intel Pipeline] Step 6: SMG Comments (API)');
  try {
    const dl = await downloadSMGCommentsAPI(targetDate);
    if (!dl.success) throw new Error(dl.error);
    if (dl.comments && dl.comments.length > 0) {
      const r = await processSMGFromComments(dl.comments, targetDate);
      results.steps.smg = r;
    } else {
      results.steps.smg = { success: true, commentsProcessed: 0, message: 'No comments for date' };
    }
  } catch (err) {
    results.errors.push(`SMG: ${err.message}`);
    results.steps.smg = { success: false, error: err.message };
    console.error('[Intel Pipeline] SMG API failed:', err.message);
  }
  await logStep('smg', results.steps.smg, targetDate);

  // Step 6b: SMG WIN Score (auto-pull daily)
  console.log('[Intel Pipeline] Step 6b: SMG WIN Score');
  try {
    // No target date: Win Score is period-to-date and the report carries its
    // own "Current Fiscal Period" dates, so the period comes back from SMG.
    const wr = await pullWinScores();
    // A pull that writes no store rows is a failed pull, not a quiet success.
    // Reporting success on zero rows is how this went unnoticed for months.
    results.steps.winScore = wr.written > 0
      ? { success: true, ...wr }
      : { success: false, error: `Win Score pull wrote no store rows (period ending ${wr.periodEnd || 'unknown'})`, ...wr };
    if (wr.written > 0) {
      try { // AOP keeps the as-of-this-week Win Score; a failure here must not fail the pull
        const { easternDay } = require('./frs-pull');
        await require('./aop-db').snapshotWin(require('./frs-week').weekFromDate(easternDay(new Date())).weekStart);
      } catch (e) { console.error('[Intel Pipeline] AOP win snapshot failed:', e.message); }
    }
  } catch (err) {
    console.error('[Intel Pipeline] WIN score error:', err.message);
    results.steps.winScore = { success: false, error: err.message };
  }
  await logStep('winScore', results.steps.winScore, targetDate);

  // ── Step 7: Hut Bot ────────────────────────────────────────────────────────
  console.log('[Intel Pipeline] Step 7: Hut Bot');
  try {
    const r = await processHutBot(targetDate);
    results.steps.hutBot = r;
  } catch (err) {
    results.errors.push(`HutBot: ${err.message}`);
    results.steps.hutBot = { success: false, error: err.message };
    console.error('[Intel Pipeline] Hut Bot failed:', err.message);
  }
  await logStep('hutBot', results.steps.hutBot, targetDate);

  // ── Step 8: Archive old recovering flags ───────────────────────────────────
  await db.archiveOldRecoveringFlags(targetDate);

  // ── Step 9: Generate intel_cache for all users ─────────────────────────────
  console.log('[Intel Pipeline] Step 9: Generating intel cache');
  try {
    await generateIntelCache(targetDate);
    results.steps.cache = { success: true };
  } catch (err) {
    results.errors.push(`Cache: ${err.message}`);
    results.steps.cache = { success: false, error: err.message };
    console.error('[Intel Pipeline] Cache generation failed:', err.message);
  }

  // ── Step 10: Pre-generate morning briefs for all users ────────────────────
  console.log('[Intel Pipeline] Step 10: Pre-generating morning briefs');
  try {
    await generateMorningBriefs(targetDate);
    results.steps.morning_briefs = { success: true };
  } catch (err) {
    results.errors.push(`Morning briefs: ${err.message}`);
    results.steps.morning_briefs = { success: false, error: err.message };
    console.error('[Intel Pipeline] Morning brief generation failed:', err.message);
  }

  // ── Coverage: did the day's data actually reach every region? ─────────────
  // A source that comes back as one region instead of the territory does not
  // fail — it just returns fewer stores, which is invisible unless counted.
  try {
    results.coverage = await coverageByRegion(targetDate);
    for (const row of results.coverage) {
      const short = row.assigned - row.withData;
      console.log(`[Intel Pipeline] Coverage ${row.region_coach} (${row.vp}): ${row.withData}/${row.assigned} stores${short > 0 ? ` — ${short} with no data` : ''}`);
    }
    const empty = results.coverage.filter(r => r.withData === 0).map(r => r.region_coach);
    if (empty.length) console.warn(`[Intel Pipeline] NO DATA for: ${empty.join(', ')} — the pull is coming back narrower than the territory`);
  } catch (err) {
    console.warn('[Intel Pipeline] Coverage check failed:', err.message);
  }

  const successCount = Object.values(results.steps).filter(s => s.success || s.skipped).length;
  const totalSteps = Object.keys(results.steps).length;
  console.log(`\n[Intel Pipeline] Complete — ${successCount}/${totalSteps} steps OK, ${results.errors.length} errors`);

  try {
    await db.logIntelJob({
      jobType: 'pipeline',
      targetDate,
      status: results.errors.length === 0 ? 'success' : (successCount === 0 ? 'error' : 'partial'),
      storesProcessed: results.steps.dbs?.storesProcessed || 0,
      flagsCreated: Object.values(results.steps).reduce((s, r) => s + (r.flagsWritten || 0), 0),
      message: JSON.stringify({ steps: results.steps, errors: results.errors, coverage: results.coverage || null })
    });
  } catch (logErr) {
    console.error('[Intel Pipeline] Failed to write job log:', logErr.message);
  }

  return results;
}

/**
 * Stores with data today vs stores assigned, per region coach.
 * Assignments are company-wide, so this answers "whose stores did the pull
 * miss" without anyone having to know what the pull asked for.
 */
async function coverageByRegion(targetDate) {
  const p = db.getPool();
  if (!p) return [];
  const res = await p.query(`
    SELECT sa.region_coach, sa.vp,
           COUNT(DISTINCT sa.store_id)::int AS assigned,
           COUNT(DISTINCT m.store_id)::int  AS with_data
      FROM store_assignments sa
      LEFT JOIN intel_dbs_metrics m
        ON m.store_id = sa.store_id AND m.metric_date = $1
     WHERE sa.region_coach IS NOT NULL
     GROUP BY sa.region_coach, sa.vp
     ORDER BY sa.vp, sa.region_coach
  `, [targetDate]);
  return res.rows.map(r => ({
    region_coach: r.region_coach, vp: r.vp, assigned: r.assigned, withData: r.with_data,
  }));
}

async function generateIntelCache(targetDate) {
  const assignments = await db.getStoreAssignments();
  const client = new Anthropic();

  for (const user of USER_ROSTER) {
    const { username, name, role, scope } = user;

    // Get flags in this user's scope
    let flags = [];
    if (role === 'rdo') {
      // Query by region_coach name OR area_coach IN scope list (handles hierarchy detection mismatches)
      const p = db.getPool();
      if (p) {
        const areaCoaches = scope?.area_coaches || [];
        const res = await p.query(
          `SELECT * FROM intel_flags WHERE metric_date=$1
           AND (region_coach=$2 OR area_coach = ANY($3::text[]))
           ORDER BY severity DESC, consecutive_days_out DESC`,
          [targetDate, scope?.rc_name || name, areaCoaches]
        );
        flags = res.rows;
      }
    } else if (role === 'area_coach') {
      const acName = scope?.ac_name || name;
      const p = db.getPool();
      if (p) {
        const res = await p.query(
          `SELECT * FROM intel_flags WHERE metric_date=$1
           AND (area_coach=$2 OR region_coach=$2)
           ORDER BY severity DESC, consecutive_days_out DESC`,
          [targetDate, acName]
        );
        flags = res.rows;
      }
    } else if (role === 'vp') {
      // VP sees all — get flags where territory_vp matches OR region_coach is one of their RDOs
      const p = db.getPool();
      if (p) {
        const rdoNames = scope?.region_coaches || [];
        const res = await p.query(
          `SELECT * FROM intel_flags WHERE metric_date=$1
           AND (territory_vp=$2 OR region_coach = ANY($3::text[]))
           ORDER BY severity DESC, consecutive_days_out DESC`,
          [targetDate, scope?.vp_name || name, rdoNames]
        );
        flags = res.rows;
      }
    }

    const highCount   = flags.filter(f => f.severity === 'high').length;
    const mediumCount = flags.filter(f => f.severity === 'medium').length;
    const recovering  = flags.filter(f => f.trend_direction === 'recovering');

    // Generate 2-3 sentence AI narrative (cheap — claude-sonnet-4-6, very short)
    let trend_summary = '';
    if (flags.length > 0 && process.env.ANTHROPIC_API_KEY) {
      try {
        const flagSummary = flags.slice(0, 20).map(f =>
          `${f.store_name||f.store_id}: ${f.metric_type} (${f.severity}, ${f.consecutive_days_out}d)`
        ).join('; ');
        const msg = await client.messages.create({
          model:      'claude-sonnet-4-6',
          max_tokens: 150,
          messages: [{
            role:    'user',
            content: `Write a 2-sentence morning briefing for a Pizza Hut ${role === 'rdo' ? 'Region Coach' : role === 'vp' ? 'VP' : 'Area Coach'}. \nFlags today: ${flagSummary}\nBe direct. No fluff. Plain text only.`,
          }],
        });
        trend_summary = msg.content[0].text.trim();
      } catch (_) { trend_summary = `${highCount} high-priority and ${mediumCount} medium-priority flags require attention today.`; }
    } else {
      trend_summary = `${highCount} high-priority and ${mediumCount} medium-priority flags require attention today.`;
    }

    const { getFiscalContextString } = require('./fiscal-calendar');
    const fiscal_context = getFiscalContextString ? getFiscalContextString() : '';

    const payload = {
      user_id:           username,
      role,
      generated_at:      new Date().toISOString(),
      fiscal_context,
      high_severity_count:   highCount,
      medium_severity_count: mediumCount,
      flags:             flags.slice(0, 100), // cap for cache size
      trend_summary,
      recovering_stores: recovering.map(f => ({ store_id: f.store_id, store_name: f.store_name, metric_type: f.metric_type })),
    };

    await db.upsertIntelCache({ user_id: username, cache_date: targetDate, role, payload });
  }
  console.log(`[Intel Pipeline] Cache generated for ${USER_ROSTER.length} users`);
}

// ── Generate and cache morning briefs for all users ──────────────────────────
async function generateMorningBriefs(targetDate) {
  const p = db.getPool();
  if (!p) { console.log('[Intel Pipeline] Morning briefs skipped — no DB pool'); return; }

  const { generateMorningBrief } = require('./claude');
  const { buildScorecard } = require('./scorecard');
  const { getFiscalContextString } = require('./fiscal-calendar');
  const fiscal = getFiscalContextString ? getFiscalContextString() : '';

  for (const user of USER_ROSTER) {
    const { username, name, role, scope } = user;
    try {
      // Scope filters (mirrors /morning-brief route logic)
      let flagWhere    = `metric_date=$1 AND status!='archived'`;
      let metricsWhere = `metric_date=$1`;
      const fp = [targetDate], mp = [targetDate];

      if (role === 'rdo') {
        const acs = scope?.area_coaches || [];
        if (acs.length) {
          fp.push(acs); flagWhere    += ` AND area_coach=ANY($${fp.length}::text[])`;
          mp.push(acs); metricsWhere += ` AND area_coach=ANY($${mp.length}::text[])`;
        } else {
          const rc = scope?.rc_name || name;
          fp.push(rc); flagWhere    += ` AND region_coach=$${fp.length}`;
          mp.push(rc); metricsWhere += ` AND region_coach=$${mp.length}`;
        }
      } else if (role === 'area_coach') {
        const ac = scope?.ac_name || name;
        fp.push(ac); flagWhere    += ` AND area_coach=$${fp.length}`;
        mp.push(ac); metricsWhere += ` AND area_coach=$${mp.length}`;
      } else if (role === 'vp') {
        const vp = scope?.vp_name || name;
        fp.push(vp); flagWhere    += ` AND territory_vp=$${fp.length}`;
        mp.push(vp); metricsWhere += ` AND territory_vp=$${mp.length}`;
      }

      // Velocity scope
      const vp2 = [targetDate];
      let vj = 'JOIN store_assignments sa ON v.store_id=sa.store_id';
      if (role === 'rdo') {
        const acs = scope?.area_coaches || [];
        if (acs.length) { vp2.push(acs); vj += ` AND sa.area_coach=ANY($${vp2.length}::text[])`; }
        else { vp2.push(scope?.rc_name || name); vj += ` AND sa.region_coach=$${vp2.length}`; }
      } else if (role === 'area_coach') {
        vp2.push(scope?.ac_name || name); vj += ` AND sa.area_coach=$${vp2.length}`;
      }

      const [flagsRes, metricsRes, acRes, storeRes, shoutRes, velRes, followRes] = await Promise.all([
        p.query(`SELECT store_id,store_name,area_coach,metric_type,value,severity,consecutive_days_out,status,details
                 FROM intel_flags WHERE ${flagWhere}
                 ORDER BY CASE severity WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,consecutive_days_out DESC LIMIT 100`, fp),
        p.query(`SELECT COUNT(DISTINCT store_id)::int as store_count,
                        COALESCE(SUM(net_sales_day),0)::float as net_sales_day,
                        AVG(growth_pct_day)::float as avg_growth_day
                 FROM intel_dbs_metrics WHERE ${metricsWhere}`, mp),
        p.query(`SELECT area_coach,COUNT(DISTINCT store_id)::int as store_count,
                        COALESCE(SUM(net_sales_day),0)::float as net_sales_day,
                        AVG(growth_pct_day)::float as avg_growth_day
                 FROM intel_dbs_metrics WHERE ${metricsWhere}
                 GROUP BY area_coach ORDER BY net_sales_day DESC`, mp),
        // Per-store for hierarchy-aware brief
        p.query(`SELECT store_id, store_name, area_coach,
                        net_sales_day::float, growth_pct_day::float
                 FROM intel_dbs_metrics WHERE ${metricsWhere}
                 ORDER BY area_coach, net_sales_day DESC NULLS LAST`, mp),
        p.query(`SELECT s.store_id,COALESCE(a.store_name,s.store_id) as store_name,
                        s.summary,s.full_comment AS comment_text,a.area_coach
                 FROM intel_shoutouts s LEFT JOIN store_assignments a ON s.store_id=a.store_id
                 WHERE s.shoutout_date=$1 LIMIT 10`, [targetDate]),
        // Velocity rollup now comes from buildScorecard, which bridges the
        // "S039377" vs "039377" store-id mismatch this join never handled.
        Promise.resolve({ rows: [] }),
        p.query(`SELECT ack.acknowledged_by,ack.action_taken,ack.acknowledged_at,
                        f.store_id,f.store_name,f.area_coach,f.metric_type,
                        f.status as flag_status,f.consecutive_days_out
                 FROM intel_acknowledgments ack JOIN intel_flags f ON f.id=ack.flag_id
                 WHERE ack.acknowledged_at>=NOW()-INTERVAL '7 days'
                   AND (f.status!='resolved' OR f.consecutive_days_out>=3)
                 LIMIT 15`)
      ]);

      const acFlagCounts = {};
      for (const fl of flagsRes.rows) if (fl.severity === 'high') acFlagCounts[fl.area_coach] = (acFlagCounts[fl.area_coach] || 0) + 1;
      const byAC = acRes.rows.map(a => ({ ...a, high_flags: acFlagCounts[a.area_coach] || 0 }));

      // Operational alerts for attack list
      const opAlertTypes = ['ROUTINE_MISSED','ROUTINE_LATE','FORGOT_CLOCKOUT','CHANGE_DOWN_CASH','CHANGE_DOWN_LARGE','LABOR_OVER_BUDGET','PRODUCTION_TIME','GUEST_COMPLAINT','CANCEL_TENDER'];
      const oap = [...fp, opAlertTypes];
      const opWhereBase = flagWhere.replace(/metric_date=\$1/, 'metric_date=$1').replace(/status!='archived'/, `metric_type=ANY($${oap.length}::text[])`);
      const opRes = await p.query(
        `SELECT store_id,store_name,area_coach,region_coach,territory_vp,metric_type,value,details,consecutive_days_out
         FROM intel_flags WHERE metric_date=$1 AND metric_type=ANY($${oap.length}::text[])
         ${flagWhere.includes('area_coach=ANY') ? `AND area_coach=ANY($2::text[])` :
           flagWhere.includes('region_coach=') ? `AND region_coach=$2` :
           flagWhere.includes('territory_vp=') ? `AND territory_vp=$2` :
           flagWhere.includes('area_coach=$') ? `AND area_coach=$2` : ''}
         ORDER BY area_coach,metric_type`, oap);
      const opRows = opRes.rows;
      const operationalAlerts = {
        hutbot:     opRows.filter(r => ['ROUTINE_MISSED','ROUTINE_LATE'].includes(r.metric_type)),
        clockOut:   opRows.filter(r => r.metric_type === 'FORGOT_CLOCKOUT'),
        labor:      opRows.filter(r => r.metric_type === 'LABOR_OVER_BUDGET'),
        otd:        opRows.filter(r => r.metric_type === 'PRODUCTION_TIME' && (r.value||0) > 23),
        changeDown: opRows.filter(r => ['CHANGE_DOWN_CASH','CHANGE_DOWN_LARGE'].includes(r.metric_type)),
        cancelTender: opRows.filter(r => r.metric_type === 'CANCEL_TENDER'),
        smg: opRows.filter(r => r.metric_type === 'GUEST_COMPLAINT').flatMap(r => {
          const det = r.details || {};
          const complaints = det.complaints || [];
          if (complaints.length) return complaints.map(c => ({ ...c, store_id: r.store_id, store_name: r.store_name, area_coach: r.area_coach }));
          return [{ store_id: r.store_id, store_name: r.store_name, area_coach: r.area_coach,
            comment_text: det.summary || '', categories: det.top_categories || [],
            name_mentioned: det.names_mentioned?.[0] || null }];
        }),
      };

      // Own level + the level directly beneath, five metrics, computed not written.
      let scorecard = null;
      try {
        scorecard = await buildScorecard({ pool: p, targetDate, role, name, scope });
      } catch (scErr) {
        console.error(`[Intel Pipeline] Scorecard failed for ${username}:`, scErr.message);
      }

      const memo_text = await generateMorningBrief({
        date: targetDate, userName: name, userRole: role, fiscalContext: fiscal,
        regionMetrics: metricsRes.rows[0] || {}, byAC, byStore: storeRes.rows,
        velocity: velRes.rows, flags: flagsRes.rows,
        shoutouts: shoutRes.rows, followUps: followRes.rows, operationalAlerts,
        scorecard,
      });

      await db.upsertIntelCache({
        user_id:    username + '::brief',
        cache_date: targetDate,
        role:       'morning_brief',
        payload:    { memo_text, generated_at: new Date().toISOString() }
      });
      console.log(`[Intel Pipeline] Morning brief cached for ${username}`);
    } catch (err) {
      console.error(`[Intel Pipeline] Brief generation failed for ${username}:`, err.message);
    }
  }
}

module.exports = { runIntelPipeline, generateIntelCache, generateMorningBriefs, coverageByRegion };
