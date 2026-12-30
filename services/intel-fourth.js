'use strict';
/**
 * Fourth Analytics — exports Labor and OT reports via GoodData Classic REST API.
 *
 * Pure HTTP approach — no Playwright/browser needed.
 *
 * Auth flow:
 *   1. POST /gdc/account/login   → sets GDCAuthSST cookie
 *   2. GET  /gdc/account/token   → sets GDCAuthTT cookie
 *
 * Export flow:
 *   3. GET  /gdc/md/{project}/query/reports  → list all reports
 *   4. POST /gdc/app/projects/{project}/execute/raw/ { report_req: { report: uri } }
 *      → returns { uri: resultUri }
 *   5. GET resultUri (poll until 200) → xlsx bytes
 */
const https = require('https');
const fs    = require('fs');
const path  = require('path');

const FOURTH_HOST = 'analytics.na1.fourth.com';
const PROJECT_ID  = 'q0t16mq5dgsreqiq8macw3ghv3k1iuqc';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── HTTP helper with cookie jar ───────────────────────────────────────────────

function httpRequest(method, urlPath, { headers = {}, body, binary = false, cookieJar = [] } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const cookieHeader = cookieJar.length ? cookieJar.join('; ') : undefined;
    const reqHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      ...headers,
    };

    const req = https.request({
      hostname: FOURTH_HOST,
      path: urlPath,
      method,
      headers: reqHeaders,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        // Extract Set-Cookie headers and add to jar
        const setCookies = res.headers['set-cookie'] || [];
        const newCookies = setCookies.map(c => c.split(';')[0]);
        resolve({
          status:     res.statusCode,
          headers:    res.headers,
          newCookies,
          body:       binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    const timer = setTimeout(() => req.destroy(new Error(`Fourth timeout: ${method} ${urlPath}`)), 60000);
    req.on('error', e => { clearTimeout(timer); reject(e); });
    req.on('close', () => clearTimeout(timer));
    if (data) req.write(data);
    req.end();
  });
}

// ── Step 1: Login → get GDCAuthSST + GDCAuthTT cookies ───────────────────────

async function getAuthCookies(user, pass) {
  console.log('[Fourth] Logging in via REST API...');
  const loginResp = await httpRequest('POST', '/gdc/account/login', {
    body: { postUserLogin: { login: user, password: pass, remember: 1, captcha: '', verifyCaptcha: '' } },
  });

  if (loginResp.status !== 200 && loginResp.status !== 201) {
    throw new Error(`Fourth login failed: HTTP ${loginResp.status} — ${loginResp.body.slice(0, 200)}`);
  }

  const sstCookies = loginResp.newCookies.filter(c => c.startsWith('GDCAuthSST'));
  if (!sstCookies.length) {
    throw new Error(`Fourth login: no GDCAuthSST cookie in response. Cookies: ${loginResp.newCookies.join(', ')}`);
  }
  const jar = [...sstCookies];
  console.log('[Fourth] Got GDCAuthSST — refreshing token...');

  // Step 2: GET /gdc/account/token to get GDCAuthTT
  const tokenResp = await httpRequest('GET', '/gdc/account/token', { cookieJar: jar });
  if (tokenResp.status !== 200) {
    throw new Error(`Fourth token refresh failed: HTTP ${tokenResp.status}`);
  }
  const ttCookies = tokenResp.newCookies.filter(c => c.startsWith('GDCAuthTT'));
  if (ttCookies.length) jar.push(...ttCookies);

  console.log(`[Fourth] Auth cookies ready (${jar.length} cookies)`);
  return jar;
}

// ── Step 2: List reports, filter by keyword ───────────────────────────────────

async function findReportUris(jar, reportKey) {
  console.log('[Fourth] Querying report list...');
  const resp = await httpRequest('GET', `/gdc/md/${PROJECT_ID}/query/reports`, { cookieJar: jar });
  if (resp.status !== 200) {
    throw new Error(`Failed to list reports: HTTP ${resp.status} — ${resp.body.slice(0, 200)}`);
  }

  const data    = JSON.parse(resp.body);
  const entries = data.query?.entries || [];
  console.log(`[Fourth] Total reports in project: ${entries.length}`);

  // Target the exact tabular "by Location" reports the parsers expect.
  // Priority: exact name match → prefix match → keyword fallback.
  // Real titles, read from the project's report list on 2026-10-04 rather than
  // guessed. The guesses were missing the "LABOR - " prefix, so the exact match
  // never hit and the keyword fallback picked "FA - Labor Details by Locations"
  // -- a department-level report with one "Hours" column and no Act/Sch split.
  const exactNames = reportKey === 'LABOR'
    ? ['LABOR - Overview Report By Location']
    : ['LABOR - Actual/Scheduled Overtime Hours By Org Level 3',
       'Overtime / Double Time / Special By Location'];

  // Case- and whitespace-insensitive. The real report is titled "Overview
  // Report by Location" with a lower-case "by"; matching it with === against
  // "By" never hit, so LABOR fell through to the keyword fallbacks and picked
  // an OVERTIME report. The file then had "Act OT Hrs" where the parser wanted
  // "Act Hrs", no column matched, and the step wrote nothing while reporting
  // success. Confirmed against the live report on 2026-10-03.
  const norm = t => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();

  // A labor pull must never land on an overtime report. If the titles ever
  // drift again, no result is better than the wrong numbers.
  const isOvertime = t => /overtime|double ?time|\bot\b|\bdt\b/.test(norm(t));
  const labourSafe = e => reportKey !== 'LABOR' || !isOvertime(e.title);

  // Try exact matches first, in exactNames PRIORITY order -- not in whatever
  // order the API happens to list reports. Both "Overview Report by Location"
  // and "Labor Details by Locations" exist; taking the API's order grabbed the
  // department-level one, which has a single "Hours" column and no Act/Sch
  // split at all.
  let uris = [];
  for (const n of exactNames) {
    for (const e of entries) {
      if (norm(e.title) === norm(n) && labourSafe(e)) uris.push(e.link);
    }
    if (uris.length) break;          // first name that matches anything wins
  }

  // Fall back to "by Location" tabular reports containing keyword
  if (!uris.length) {
    uris = entries
      .filter(e => {
        const t = norm(e.title);
        if (reportKey === 'LABOR') {
          // Must be the overview, not a details/department cut. Matching any
          // report with "labor" in the title is how this went wrong twice.
          return t.includes('overview report') && t.includes('by location') && !t.includes('department');
        }
        return t.includes('overtime') && (t.includes('by location') || t.includes('by locations'));
      })
      .filter(labourSafe)
      .map(e => e.link);
  }

  // Last resort: any report containing keyword (excludes KPI tiles which are single numbers)
  // No third guess for LABOR. Its old last resort was "labor details", which is
  // the department report that caused this. Finding nothing is the right answer.
  if (!uris.length && reportKey !== 'LABOR') {
    uris = entries
      .filter(e => norm(e.title).includes('overtime') && !String(e.title || '').startsWith('KPI'))
      .filter(labourSafe)
      .map(e => e.link);
  }

  console.log(`[Fourth] Using ${uris.length} report URI(s) for ${reportKey}: ${uris.slice(0,3).join(', ')}`);
  return uris;
}

// ── Step 3: Execute report → poll → download xlsx ─────────────────────────────

// ── Fiscal-week date filter ───────────────────────────────────────────────────
//
// The export runs standalone, so it inherits nothing from the dashboard and
// returns every period ever recorded -- Senoia came back with 37,847 hours
// against the 282 on screen. The dashboard filters DATE (FinancialDay) to the
// fiscal week (WK40 FY26 = Tue 9/29 - Mon 10/5), and that is what labor should
// be measured over, so the same filter is applied here.
//
// Date (FinancialDay) is obj/588882; its elements are ids counting days from
// 1900-01-01, where 1900-01-01 is 1. Verified against the live metadata:
// 2026-09-29 is 46293 and 2026-10-05 is 46299.
const FINANCIAL_DAY_ATTR = '588882';
// yyyy-mm-dd display form of that attribute, which is where elements live.
const FINANCIAL_DAY_DF   = '588920';

function dateElementId(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const days = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1900, 0, 1)) / 86400000);
  return days + 1;
}

// Pizza Hut's fiscal week runs Tuesday to Monday. Returns the week containing
// `dateStr`, so a mid-week run naturally gives week-to-date: the days after
// today simply have no data yet.
function fiscalWeekBounds(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  const dow = new Date(t).getUTCDay();          // 0 Sun .. 6 Sat
  const backToTuesday = (dow - 2 + 7) % 7;      // 2 = Tuesday
  const start = new Date(t - backToTuesday * 86400000);
  const end   = new Date(start.getTime() + 6 * 86400000);
  const iso = x => x.toISOString().slice(0, 10);
  return { start: iso(start), end: iso(end) };
}

// A MAQL BETWEEN expression was rejected outright -- the execute call failed
// and the whole download reported "all report URIs failed". The dashboard's
// own filters use GoodData's `list` constraint, and a week is only seven days,
// so the range is expressed as an explicit list of day elements instead.
// Single day, not the week. The brief reports yesterday, and Harold reads the
// last column of Overview Report by Location -- Act Hrs minus Sch Hrs for that
// one day. Filtering to the fiscal week summed seven days into it and produced
// -365h where the real figure was +34.
// The labor planner asks for a whole week (endStr): there the sum of seven days
// is exactly what is wanted. Leaving endStr out keeps the single day.
function weekFilterExpression(projectId, dateStr, endStr) {
  const start = dateStr, end = endStr || dateStr;
  const attr = `/gdc/md/${projectId}/obj/${FINANCIAL_DAY_ATTR}`;
  const from = dateElementId(start), to = dateElementId(end);

  const elements = [];
  for (let id = from; id <= to; id++) elements.push(`${attr}/elements?id=${id}`);

  return {
    expression: `[${attr}] BETWEEN [${attr}/elements?id=${from}] AND [${attr}/elements?id=${to}]`,
    filter: { uri: `/gdc/md/${projectId}/obj/${FINANCIAL_DAY_DF}`,
              constraint: { type: 'list', elements } },
    start, end, elements,
  };
}

async function executeAndDownload(jar, reportUri, outPath, targetDate, endDate) {
  console.log(`[Fourth] Executing report: ${reportUri}`);

  const report_req = { report: reportUri };
  if (targetDate) {
    const f = weekFilterExpression(PROJECT_ID, targetDate, endDate);
    // Filters live under context; GoodData rejects them beside `report`.
    report_req.context = { filters: [f.filter] };
    console.log(`[Fourth] Filtering to fiscal week ${f.start} .. ${f.end}`);
  }

  const execResp = await httpRequest('POST', `/gdc/app/projects/${PROJECT_ID}/execute/raw/`, {
    cookieJar: jar,
    body: { report_req },
  });

  if (execResp.status !== 200 && execResp.status !== 201) {
    throw new Error(`Execute failed: HTTP ${execResp.status} — ${execResp.body.slice(0, 200)}`);
  }

  const resultUri = JSON.parse(execResp.body).uri;
  if (!resultUri) throw new Error('Execute response missing result URI');
  console.log(`[Fourth] Export queued → ${resultUri}`);

  // Poll until ready
  for (let i = 1; i <= 40; i++) {
    await sleep(3000);
    const pollResp = await httpRequest('GET', resultUri, { cookieJar: jar, binary: true });
    console.log(`[Fourth] Poll ${i}: HTTP ${pollResp.status} (${pollResp.body.length} bytes)`);

    if (pollResp.status === 200) {
      const buf = pollResp.body;
      if (buf.length < 500) throw new Error(`Response too small (${buf.length} bytes) — likely an error page`);
      if (buf.slice(0, 4).toString() === '%PDF') throw new Error('Got PDF instead of xlsx');
      fs.writeFileSync(outPath, buf);
      console.log(`[Fourth] Saved → ${outPath} (${buf.length} bytes)`);
      return true;
    }
    if (pollResp.status !== 202) {
      throw new Error(`Unexpected poll status ${pollResp.status} — ${pollResp.body.toString().slice(0, 200)}`);
    }
  }
  throw new Error('Export timed out after 40 polls (2 min)');
}

// ── Main export function ───────────────────────────────────────────────────────

async function downloadFourthReport(reportKey, targetDate, endDate) {
  const tmpDir  = '/tmp/uploads';
  fs.mkdirSync(tmpDir, { recursive: true });
  const outPath = path.join(tmpDir, `intel-fourth-${reportKey.toLowerCase()}-${targetDate}${endDate ? '-to-' + endDate : ''}.xlsx`);

  const user = process.env.FOURTH_USER     || '';
  const pass = process.env.FOURTH_PASSWORD || '';
  if (!user || !pass) {
    return { success: false, error: 'FOURTH_USER / FOURTH_PASSWORD env vars not set' };
  }

  try {
    const jar        = await getAuthCookies(user, pass);
    const reportUris = await findReportUris(jar, reportKey);

    const failures = [];
    for (const uri of reportUris) {
      try {
        await executeAndDownload(jar, uri, outPath, targetDate, endDate);
        return { success: true, filePath: outPath };
      } catch (err) {
        console.warn(`[Fourth] ${uri} failed: ${err.message}`);
        failures.push(`${uri}: ${err.message}`);
      }
    }

    // Carry the real reasons out. The generic message sent me chasing a filter
    // shape that GoodData had already accepted, because the actual failure was
    // only ever written to a log I cannot read.
    return {
      success: false,
      error: failures.length
        ? `All report URIs failed — ${failures.join(' | ')}`
        : `No report URI matched for ${reportKey}`,
    };

  } catch (err) {
    console.error(`[Fourth] ${reportKey} FAILED:`, err.message);
    return { success: false, error: err.message };
  }
}

// List every report title in the project. "Overview Report by Location" is the
// one Harold uses, but it may be a dashboard widget rather than a saved report
// under that exact name -- and guessing names is what put this on an overtime
// report and then a department report. Read the list instead.
async function listReportTitles() {
  const user = process.env.FOURTH_USER, pass = process.env.FOURTH_PASSWORD;
  if (!user || !pass) throw new Error('FOURTH_USER / FOURTH_PASSWORD are not set');
  const jar = await getAuthCookies(user, pass);
  const resp = await httpRequest('GET', `/gdc/md/${PROJECT_ID}/query/reports`, { cookieJar: jar });
  if (resp.status !== 200) throw new Error(`query/reports HTTP ${resp.status}`);
  const entries = (JSON.parse(resp.body).query || {}).entries || [];
  return entries.map(e => e.title).filter(Boolean);
}

// Fetch a metadata object or run a query, so the date-filter plumbing can be
// read rather than guessed. Read-only.
async function inspectMeta(pathSuffix) {
  const user = process.env.FOURTH_USER, pass = process.env.FOURTH_PASSWORD;
  if (!user || !pass) throw new Error('FOURTH_USER / FOURTH_PASSWORD are not set');
  const jar = await getAuthCookies(user, pass);
  const resp = await httpRequest('GET', pathSuffix, { cookieJar: jar });
  if (resp.status !== 200) throw new Error(`${pathSuffix} HTTP ${resp.status}`);
  return JSON.parse(resp.body);
}

async function labourReportUri() {
  const user = process.env.FOURTH_USER, pass = process.env.FOURTH_PASSWORD;
  const jar = await getAuthCookies(user, pass);
  const uris = await findReportUris(jar, 'LABOR');
  return uris[0] || null;
}

// Run execute/raw directly and hand back whatever GoodData says, unswallowed.
// Two filter shapes were rejected and the only message that reached me was
// "all report URIs failed", which says nothing about why.
async function rawExecuteProbe(filters) {
  const user = process.env.FOURTH_USER, pass = process.env.FOURTH_PASSWORD;
  const jar  = await getAuthCookies(user, pass);
  const uris = await findReportUris(jar, 'LABOR');
  if (!uris.length) return { error: 'no labour report uri' };

  const report_req = { report: uris[0] };
  if (filters) Object.assign(report_req, filters);   // caller supplies the shape

  const resp = await httpRequest('POST', `/gdc/app/projects/${PROJECT_ID}/execute/raw/`, {
    cookieJar: jar, body: { report_req },
  });
  return { status: resp.status, body: String(resp.body).slice(0, 1200), sentFilters: filters || null };
}

module.exports = { downloadFourthReport, listReportTitles, inspectMeta, labourReportUri,
  PROJECT_ID, fiscalWeekBounds, dateElementId, weekFilterExpression, rawExecuteProbe };
