'use strict';
/**
 * Intel ODS — Pull reports from OneData via REST API.
 * Reuses the same auth flow as velocity-ods.js but supports multiple report URIs.
 * Covers: DBS, SOS (already in velocity), Forgot-to-Clock-Out
 */
const fs   = require('fs');
const path = require('path');
const { parseCsrf } = require('./parsers/ods-csrf');

const ODS_URL  = 'https://bi.onedatasource.com';
const ODS_ORG  = process.env.ODS_ORG  || 'dgi';
const ODS_USER = process.env.ODS_USER || 'hlacoste';
const ODS_PASS = process.env.ODS_PASSWORD || '';

// A value may be a plain URI, or { uri, params } when the report needs more than
// a date. SUS_DBS is scoped by an organizational level rather than by the login,
// so without its parameters it returns the viewer's own region instead of the
// territory -- a quiet wrong answer rather than an error.
const TERRITORY_ID = process.env.ODS_TERRITORY_ID || '26';   // 26 = Matt Hester

// The organisational scope to ask for. Without it a report comes back as the
// login's own region, which for hlacoste is one of the territory's three.
const ORG_SCOPE = { orgType: 'territory', orgTypeValue: TERRITORY_ID };

// Reports that get ORG_SCOPE added on top of their own params. SUS_DBS already
// carries it. Set ODS_TERRITORY_SCOPE=off to go back to region-only pulls
// without a deploy.
const ORG_SCOPED_REPORTS = new Set(['DBS', 'SOS', 'PAYROLL', 'CHANGE_DOWN', 'CANCEL_TENDER', 'SUS_DBS', 'FRS']);

const REPORTS = {
  DBS:            '/Reports/Pizza_Hut/Operations/PH_DGIDBS_1',
  SOS:            '/Reports/Pizza_Hut/Operations/PH_Speed_Of_Service',
  PAYROLL:        '/Reports/Pizza_Hut/Payroll/PH_ForgotToClockOut',
  CHANGE_DOWN:    '/Reports/Pizza_Hut/Operations/PH_ChangeDownReport',
  CANCEL_TENDER:  '/Reports/Pizza_Hut/Operations/PH_Cancels_After_Tender',
  FRS:            process.env.ODS_FRS_REPORT || '/Reports/Pizza_Hut/Operations/PH_DGIFRS',
  SUS_DBS: {
    uri: '/Reports/Pizza_Hut/Operations/SUS_DBS',
    params: {
      groupBy:                'store_number',
      includeDeliveryCharges: 'false',
      showHistoricalGrowth:   'false',
      // storeIdsPH is deliberately absent: empty means every store in the
      // territory, so no store list has to be maintained as the market changes.
    },
  },
};

function reportUri(key)    { const r = REPORTS[key]; return typeof r === 'string' ? r : r && r.uri; }
function reportParams(key) { const r = REPORTS[key]; return (typeof r === 'string' ? null : r && r.params) || {}; }

// The params to ask for, and the params to fall back to. A report whose input
// controls do not include orgType would fail the whole pull, so the territory
// ask is always retried without it rather than losing the day's data.
function paramSets(key) {
  const base = reportParams(key);
  if (process.env.ODS_TERRITORY_SCOPE === 'off' || !ORG_SCOPED_REPORTS.has(key)) return [base];
  return [{ ...base, ...ORG_SCOPE }, base];
}

const POLL_INTERVAL_MS  = 5000;
const POLL_MAX_ATTEMPTS = 60;

function fetch(...args) { return require('node-fetch')(...args); }
function parseCookies(r) { return (r.headers.raw()['set-cookie'] || []).map(c => c.split(';')[0]); }
function mergeCookies(...arrs) {
  const map = new Map();
  arrs.flat().forEach(c => { map.set(c.split('=')[0], c); });
  return Array.from(map.values()).join('; ');
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function getCsrf(cookieStr) {
  const r = await fetch(`${ODS_URL}/asp/JavaScriptServlet`, {
    method: 'POST',
    headers: { Cookie: cookieStr, 'FETCH-CSRF-TOKEN': '1', 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': 'Mozilla/5.0' },
  });
  const text  = await r.text();
  const { name, value } = parseCsrf(text, r.status);
  return { name, value, cookies: parseCookies(r) };
}

async function login() {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
  const r1   = await fetch(`${ODS_URL}/asp/login.html`, { headers: { 'User-Agent': UA } });
  const c1   = parseCookies(r1);
  const csrf1 = await getCsrf(mergeCookies(c1));
  const body  = [
    `orgId=${encodeURIComponent(ODS_ORG)}`,
    `j_username=${encodeURIComponent(ODS_USER)}`,
    `j_password=${encodeURIComponent(ODS_PASS)}`,
    `j_password_pseudo=${encodeURIComponent(ODS_PASS)}`,
    `${csrf1.name}=${encodeURIComponent(csrf1.value)}`,
  ].join('&');
  const r3 = await fetch(`${ODS_URL}/asp/j_spring_security_check`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: mergeCookies(c1, csrf1.cookies), Referer: `${ODS_URL}/asp/login.html`,
      Origin: ODS_URL, 'User-Agent': UA },
    body,
  });
  const c3  = parseCookies(r3);
  if ((r3.headers.get('location')||'').includes('error')) throw new Error('ODS login failed — check ODS_USER / ODS_PASSWORD');
  const csrf2 = await getCsrf(mergeCookies(c1, csrf1.cookies, c3));
  console.log('[IntelODS] Login OK');
  return { cookie: mergeCookies(c1, csrf1.cookies, c3, csrf2.cookies), csrfName: csrf2.name, csrfValue: csrf2.value, ua: UA };
}

async function downloadReport(session, reportKey, targetDate, outPath, extra = null) {
  const { cookie, csrfName, csrfValue, ua } = session;
  const reportURI = reportUri(reportKey);
  if (!reportURI) throw new Error(`Unknown report key: ${reportKey}`);
  if (!extra) extra = reportParams(reportKey);

  const hdrs = { Cookie: cookie, 'User-Agent': ua, Accept: 'application/json',
                 'X-Requested-With': 'XMLHttpRequest' };
  hdrs[csrfName] = csrfValue;

  const execRes = await fetch(`${ODS_URL}/asp/rest_v2/reportExecutions`, {
    method: 'POST',
    headers: { ...hdrs, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reportUnitUri: reportURI, async: true, outputFormat: 'xlsx',
      parameters: {
        reportParameter: [
          // The real target date rather than the report's own "YESTERDAY" token,
          // so a backfill or a re-run of a missed day gets that day's numbers
          // instead of whatever yesterday is at the moment it reruns.
          { name: 'date', value: [targetDate] },
          ...Object.entries(extra).map(([name, v]) => ({ name, value: [v] })),
        ],
      },
    }),
  });
  if (!execRes.ok) { const t = await execRes.text(); throw new Error(`Exec failed ${execRes.status}: ${t.substring(0,200)}`); }
  const exec = await execRes.json();
  const { requestId, exports } = exec;
  const expId = exports?.[0]?.id;
  if (!requestId || !expId) throw new Error(`No requestId/exportId: ${JSON.stringify(exec)}`);
  console.log(`[IntelODS] ${reportKey} queued: ${requestId}`);

  let ready = false;
  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    await sleep(POLL_INTERVAL_MS);
    const st = await (await fetch(`${ODS_URL}/asp/rest_v2/reportExecutions/${requestId}`, { headers: hdrs })).json();
    const es = st.status, xs = st.exports?.[0]?.status;
    console.log(`[IntelODS] Poll ${i+1}/${POLL_MAX_ATTEMPTS}: exec=${es} export=${xs}`);
    if (es === 'ready' && xs === 'ready') { ready = true; break; }
    if (es === 'failed' || es === 'cancelled') throw new Error(`Execution ${es}`);
  }
  if (!ready) throw new Error(`ODS report did not complete after ${POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS / 1000}s — report may be too large or ODS is slow`);

  const dlRes = await fetch(`${ODS_URL}/asp/rest_v2/reportExecutions/${requestId}/exports/${expId}/outputResource`, { headers: hdrs });
  if (!dlRes.ok) throw new Error(`Download failed: ${dlRes.status}`);
  const buf = await dlRes.buffer();
  if (buf.length < 1000) throw new Error(`File too small (${buf.length} bytes)`);
  fs.writeFileSync(outPath, buf);
  console.log(`[IntelODS] ${reportKey} saved — ${buf.length} bytes`);
  return { success: true, bytes: buf.length };
}

async function pullReport(reportKey, targetDate) {
  const tmpDir = path.join(__dirname, '..', 'uploads');
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
  const outPath = path.join(tmpDir, `intel-${reportKey.toLowerCase()}-${targetDate}.xlsx`);
  try {
    if (!ODS_PASS) throw new Error('ODS_PASSWORD env var not set');
    const session = await login();
    const sets = paramSets(reportKey);
    for (let i = 0; i < sets.length; i++) {
      try {
        await downloadReport(session, reportKey, targetDate, outPath, sets[i]);
        if (i > 0) console.warn(`[IntelODS] ${reportKey}: territory scope was rejected — pulled region-only instead. Stores outside ${ODS_USER}'s own region are missing from today's ${reportKey}.`);
        return { success: true, filePath: outPath, reportKey, date: targetDate, scope: i === 0 && sets.length > 1 ? 'territory' : 'region' };
      } catch (err) {
        if (i === sets.length - 1) throw err;
        console.warn(`[IntelODS] ${reportKey} territory-scoped pull failed (${err.message}) — retrying unscoped`);
      }
    }
  } catch (err) {
    console.error(`[IntelODS] ${reportKey} pull failed:`, err.message);
    return { success: false, error: err.message, reportKey };
  }
}

module.exports = { pullReport, REPORTS, paramSets };
