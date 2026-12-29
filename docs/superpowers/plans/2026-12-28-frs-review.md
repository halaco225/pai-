# FRS Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `/frs` section in P.AI where a week of FRS numbers is uploaded, outliers are flagged by threshold, coaches comment on them, and every comment is kept per store and metric across weeks and periods.

**Architecture:** Pure modules do the thinking (store ids and fiscal weeks, the metric catalogue, file parsers, flag rules, access rules) and are unit-tested with synthetic data. One data module owns five Postgres tables. One Express router exposes them, scoped from the session user. One static page renders three views. A one-off script imports the P11–P13 workbooks.

**Tech Stack:** Node, Express, `pg`, `multer`, `xlsx` (parsers), `exceljs` (import script, for cell fills), Jest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-28-frs-review-design.md`

## Global Constraints

- **The repo is public.** No real person's name, store comment or export file in code, fixtures, tests or commit messages. Fixtures are synthetic: stores `S000001`…, coaches "Coach A", "Region X". Tests that need a roster build their own user objects; they do not import `USER_ROSTER` for names.
- Stage file by file. Never `git add -A`. `routes/auth.js` has an unrelated uncommitted change on this branch: do not stage it.
- A comment is never deleted by any code path. There is no delete-comment endpoint.
- Scope comes from `req.session.user`, never from the request body or query.
- Canonical store id inside FRS code is six digits, zero padded, no prefix: `"039382"`.
- A week is identified everywhere by `week_start`, the Tuesday, as `YYYY-MM-DD`.
- Tables are created with `CREATE TABLE IF NOT EXISTS` in an init function, as `services/db.js` does.
- Before saying it is ready: `npm test && npm run preflight`.

## Review Focus

1. **Loading the wrong file onto a week that already has comments.** Nothing with a comment, nothing manual, closed or cleared may change. Test in Task 5 (`reconcile`).
2. **A header the catalogue has never seen** (labels move between weeks). The column is kept under a generated key and reported, not dropped. Test in Task 4.
3. **A store in the file that is not in `store_assignments`.** It loads, is visible to nobody, and the upload response lists it under `unassigned`. Test in Task 6.
4. **Cells that are not numbers** (`*****`, blank, `N/A`, a formula error string). Stored as text, never flagged. Tests in Tasks 4 and 5.
5. **Two people acting on the same cell at once.** One flag row per week + store + metric, enforced by a unique constraint and `ON CONFLICT`; the second comment lands on the same flag. Test in Task 7.

---

## File Structure

| File | Responsibility |
|---|---|
| `services/frs-week.js` | Store id normaliser; fiscal week ↔ date |
| `services/frs-metrics.js` | Metric catalogue: keys, labels, header aliases, seed thresholds |
| `services/parsers/frs-parser.js` | FRS export → cell values |
| `services/parsers/frs-extras-parser.js` | Speed export and routines summary → cell values |
| `services/frs-flags.js` | Breach rule, re-load reconciliation, status transitions |
| `services/frs-access.js` | Who may see, comment, review, upload, edit thresholds |
| `services/frs-db.js` | Tables and every query |
| `routes/frs.js` | `/api/frs/*` |
| `public/frs.html` | The page |
| `scripts/import-frs-workbooks.js` | One-off import of old workbooks |
| `server.js`, `public/dashboard.html` | Mount, page route, card |

---

### Task 1: Store ids and fiscal weeks

**Files:**
- Create: `services/frs-week.js`
- Test: `tests/frs-week.test.js`

**Interfaces:**
- Produces:
  - `normStoreId(raw: any): string | null` — six digits or `null`.
  - `weekFromDate(dateStr: string): { year, period, week, weekStart, weekEnd, label } | null` — `label` like `"P13W3"`.
  - `weekFromParts(year: number, period: number, week: number): same shape | null`.
- Consumes: `FISCAL_PERIODS`, `getCurrentFiscalPeriod` from `services/fiscal-calendar.js`.

- [ ] **Step 1: Write the failing tests**

```js
const { normStoreId, weekFromDate, weekFromParts } = require('../services/frs-week');

test.each([
  ['S039382 - Some Street', '039382'],
  ['S039382', '039382'],
  ['1P039382', '039382'],
  ['039382', '039382'],
  [39382, '039382'],
  ['39382', '039382'],
  ['039382,123 MAIN ST', '039382'],
])('normStoreId(%p) is %p', (raw, id) => expect(normStoreId(raw)).toBe(id));

test.each([['Report Total'], ['Coach A Total'], [''], [null], ['S12']])(
  'normStoreId(%p) is null', raw => expect(normStoreId(raw)).toBeNull());

test('a date inside P13 W3 of FY2026', () => {
  expect(weekFromDate('2026-12-17')).toEqual({
    year: 2026, period: 13, week: 3,
    weekStart: '2026-12-15', weekEnd: '2026-12-21', label: 'P13W3',
  });
});
test('the Tuesday belongs to its own week', () =>
  expect(weekFromDate('2026-12-15').weekStart).toBe('2026-12-15'));
test('the Monday still belongs to that week', () =>
  expect(weekFromDate('2026-12-21').weekStart).toBe('2026-12-15'));
test('parts and date agree', () =>
  expect(weekFromParts(2026, 13, 3)).toEqual(weekFromDate('2026-12-17')));
test('week 5 does not exist', () => expect(weekFromParts(2026, 13, 5)).toBeNull());
test('a date outside the calendar is null', () => expect(weekFromDate('2019-01-01')).toBeNull());
```

- [ ] **Step 2: Run** `npx jest tests/frs-week.test.js` — expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Do the date arithmetic on `YYYY-MM-DD` strings in UTC (`Date.UTC`), not local time; `getCurrentFiscalPeriod` mixes the two and is off by a day near midnight. If the FY2026 P13 start in `FISCAL_PERIODS` is not `2026-12-01`, stop and report it rather than changing the test.
- [ ] **Step 4: Run** the test file — expected: PASS.
- [ ] **Step 5: Commit** `git add services/frs-week.js tests/frs-week.test.js && git commit -m "FRS: one store id shape and fiscal week keys"`

---

### Task 2: Metric catalogue

**Files:**
- Create: `services/frs-metrics.js`
- Test: `tests/frs-metrics.test.js`

**Interfaces:**
- Produces:
  - `METRICS: Array<{ key, label, block: 'top'|'bottom'|'extra', aliases: string[], dir: 'below'|'above'|'outside'|null, threshold: number|null }>`
  - `metricKeyForHeader(block: 'top'|'bottom', header: string): { key: string, known: boolean }` — match is case-insensitive on trimmed, single-spaced text. Unknown headers return `{ key: 'x_' + block + '_' + slug, known: false }`.

Catalogue (header text → key). The same header in different blocks is a different metric, which is why `block` is part of the lookup.

Top block: Net Sales `net_sales` · LY Sales `ly_sales` · Growth % `growth_pct` · Carryout % `carryout_pct` · Delivery % `delivery_pct` · Crew % `crew_pct` · OF1 Labor % `of1_labor_pct` · Total Crew % `total_crew_pct` · Plan Crew % `plan_crew_pct` · Variance to Plan `crew_var_to_plan` · Shift + AM Hours `shift_am_hours` · RGM Hours `rgm_hours` · Total Manageme / Total Management `total_mgmt_hours` · MGT Hours Plan `mgt_hours_plan` · MGT Hours Variance `mgt_hours_var` · Total Labor % `total_labor_pct` · Ttl Labor Plan % `total_labor_plan_pct` · Ttl Labor Var % `total_labor_var_pct` · Forgot to Clock Out `forgot_clock_out` · ATMG $ `atmg` · Crew/Shift OT $ `crew_ot` · HAM OT $ `ham_ot` · COS % `cos_pct` · PCA % `pca_pct` · COS Var % / COS Var w/ .7% Waste / COS Var % w/ .7% Waste `cos_var_pct` · Days in Inv `days_in_inv`.

Bottom block: Count `guest_count` · LY Count `ly_count` · Count Var % `count_var_pct` · GCA `gca` · B/W GCA `bw_gca` · GC % +/- `gc_pct_change` · Average Delivery `avg_delivery` · % <30 `pct_lt30` · % > 45 `pct_gt45` · Prod % < 15 `prod_lt15` · OTD / PTD OTD `otd` · Avg Make Time `avg_make_time` · Turn % < 1 `turn_lt1` · Rack Time `rack_time` · OF Deliveries `of_deliveries` · Miles Changed `miles_changed` · Driver Reim Avg `driver_reim_avg` · Promo % `promo_pct` · Cancel Made % `cancel_made_pct` · Disc % `disc_pct` · Allowances % `allowances_pct` · Surp Promo $ `surp_promo` · Cancel Unmade % `cancel_unmade_pct` · Change Down $ `change_down` · Cash +/- `cash_over_short` · Cust Refund `cust_refund` · Paid Outs `paid_outs`.

Extra: `win_score` (Win Score) · `hutbot_on_time_pct` (Hut Bot).

Seed thresholds, copied from the spec:

| key | dir | threshold |
|---|---|---|
| `rgm_hours` | below | 47 |
| `total_labor_var_pct` | below | -0.5 |
| `cos_var_pct` | below | -1.0 |
| `disc_pct` | above | 1.2 |
| `cancel_unmade_pct` | above | 1.4 |
| `cancel_made_pct` | above | 1.8 |
| `allowances_pct` | above | 1.85 |
| `miles_changed` | above | 1 |
| `cust_refund` | above | 30 |
| `cash_over_short` | outside | 25 |

- [ ] **Step 1: Write the failing tests**

```js
const { METRICS, metricKeyForHeader } = require('../services/frs-metrics');

test('the same letter is two metrics', () => {
  expect(metricKeyForHeader('top', 'Ttl Labor Var %')).toEqual({ key: 'total_labor_var_pct', known: true });
  expect(metricKeyForHeader('bottom', 'Disc %')).toEqual({ key: 'disc_pct', known: true });
});
test('labels that moved between weeks', () => {
  expect(metricKeyForHeader('top', 'COS Var w/ .7% Waste').key).toBe('cos_var_pct');
  expect(metricKeyForHeader('top', 'ATMG $').key).toBe('atmg');
  expect(metricKeyForHeader('top', 'Forgot to Clock Out').key).toBe('forgot_clock_out');
  expect(metricKeyForHeader('bottom', 'PTD OTD').key).toBe('otd');
});
test('spacing and case do not matter', () =>
  expect(metricKeyForHeader('bottom', '  of deliveries ').key).toBe('of_deliveries'));
test('an unknown header is kept, not dropped', () =>
  expect(metricKeyForHeader('top', 'Brand New Column!')).toEqual({ key: 'x_top_brand_new_column', known: false }));
test('keys are unique and ten have thresholds', () => {
  expect(new Set(METRICS.map(m => m.key)).size).toBe(METRICS.length);
  expect(METRICS.filter(m => m.threshold !== null)).toHaveLength(10);
});
```

- [ ] **Step 2: Run** `npx jest tests/frs-metrics.test.js` — FAIL.
- [ ] **Step 3: Implement** the catalogue above.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `git add services/frs-metrics.js tests/frs-metrics.test.js && git commit -m "FRS: metric catalogue keyed on header text"`

---

### Task 3: Tables and queries

**Files:**
- Create: `services/frs-db.js`
- Modify: `server.js` — call `initFrsDB()` where the other `init*DB()` calls are made at startup.
- Test: `tests/frs-db.test.js`

**Interfaces:**
- Consumes: `getPool()` from `services/db.js`; `METRICS` (Task 2).
- Produces (all `async`, all return plain objects/arrays, all no-ops returning `null`/`[]` when there is no pool):
  - `initFrsDB()`
  - `saveWeekLoad({ weekStart, year, period, week, kind, fileName, loadedBy })`
  - `upsertValues(weekStart, values: Value[])` where `Value = { rowType: 'store'|'total', rowKey, storeId|null, rowOrder, metricKey, num|null, text|null, source }`
  - `getWeeks(): [{ weekStart, year, period, week, loads: [...] }]`
  - `getValues(weekStart): Value[]`
  - `getMetrics(year, period): Metric[]`, `updateThreshold(key, { dir, threshold, active })`, `addPeriodColumn({ year, period, label, inputType, createdBy }): Metric`, `ensureMetric(key, label, block)`
  - `getFlags(weekStart): Flag[]` where `Flag = { id, weekStart, storeId, metricKey, origin: 'auto'|'manual', status, commentCount }`
  - `insertFlag({ weekStart, storeId, metricKey, origin, status, by }): Flag` — `ON CONFLICT (week_start, store_id, metric_key) DO UPDATE SET updated_at = NOW() RETURNING *`, so a second caller gets the existing row.
  - `deleteFlags(ids: string[])` — deletes only rows with zero comments; enforce it in the SQL (`AND NOT EXISTS (SELECT 1 FROM frs_comments …)`), not in the caller.
  - `setFlagStatus(id, status, by)`
  - `addComment({ flagId, author, authorName, body, writtenAt?, imported? }): Comment`
  - `getCellHistory(storeId, metricKey, limit): [{ weekStart, year, period, week, num, text, flag|null, comments: Comment[] }]` newest first
  - `getAssignments(): { [storeId]: { store_id, store_name, area_coach, region_coach, vp } }` keyed by `normStoreId(store_id)`

Schema:

```sql
CREATE TABLE IF NOT EXISTS frs_week_loads (
  id SERIAL PRIMARY KEY,
  week_start DATE NOT NULL, fiscal_year INT NOT NULL, period INT NOT NULL, week INT NOT NULL,
  kind VARCHAR(10) NOT NULL,            -- frs | speed | hutbot | import
  file_name TEXT, loaded_by VARCHAR(50) NOT NULL,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS frs_values (
  week_start DATE NOT NULL, row_type VARCHAR(8) NOT NULL, row_key VARCHAR(120) NOT NULL,
  store_id VARCHAR(6), row_order INT NOT NULL DEFAULT 0,
  metric_key VARCHAR(60) NOT NULL, num NUMERIC, txt TEXT, source VARCHAR(10) NOT NULL,
  PRIMARY KEY (week_start, row_key, metric_key)
);
CREATE INDEX IF NOT EXISTS idx_frs_values_cell ON frs_values (store_id, metric_key, week_start DESC);
CREATE TABLE IF NOT EXISTS frs_metrics (
  metric_key VARCHAR(60) PRIMARY KEY, label VARCHAR(80) NOT NULL, block VARCHAR(8) NOT NULL,
  sort INT NOT NULL DEFAULT 0, dir VARCHAR(8), threshold NUMERIC, active BOOLEAN NOT NULL DEFAULT TRUE,
  input_type VARCHAR(8),               -- null = loaded; text | number | yesno = typed in
  fiscal_year INT, period INT,          -- set only for period columns
  created_by VARCHAR(50)
);
CREATE TABLE IF NOT EXISTS frs_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  week_start DATE NOT NULL, store_id VARCHAR(6) NOT NULL, metric_key VARCHAR(60) NOT NULL,
  origin VARCHAR(6) NOT NULL, status VARCHAR(8) NOT NULL,
  created_by VARCHAR(50), status_by VARCHAR(50),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (week_start, store_id, metric_key)
);
CREATE TABLE IF NOT EXISTS frs_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  flag_id UUID NOT NULL REFERENCES frs_flags(id),
  author VARCHAR(50), author_name VARCHAR(100) NOT NULL, body TEXT NOT NULL,
  written_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), imported BOOLEAN NOT NULL DEFAULT FALSE
);
```

`initFrsDB` also seeds `frs_metrics` from `METRICS` with `INSERT … ON CONFLICT (metric_key) DO NOTHING`, so a threshold an admin changed is never reset by a deploy.

- [ ] **Step 1: Write the failing tests.** Follow the `jest.mock` pattern in `tests/user-access.test.js`: mock `services/db` so `getPool()` returns `{ query: jest.fn() }`. Assert:
  - `initFrsDB` issues a `CREATE TABLE IF NOT EXISTS` for each of the five table names and seeds with `ON CONFLICT (metric_key) DO NOTHING`.
  - `deleteFlags(['a'])` SQL contains `NOT EXISTS` and `frs_comments`.
  - `insertFlag` SQL contains `ON CONFLICT (week_start, store_id, metric_key)`.
  - With `getPool()` returning `null`, `getValues('2026-12-15')` resolves to `[]` and `initFrsDB()` resolves without throwing.
  - `getAssignments` keys a row whose `store_id` is `'S039382'` under `'039382'`.
- [ ] **Step 2: Run** `npx jest tests/frs-db.test.js` — FAIL.
- [ ] **Step 3: Implement.** `upsertValues` batches rows (500 per statement) with `ON CONFLICT (week_start, row_key, metric_key) DO UPDATE`.
- [ ] **Step 4: Run** — PASS. Then `npx jest` — whole suite still passes.
- [ ] **Step 5: Commit** `git add services/frs-db.js tests/frs-db.test.js server.js && git commit -m "FRS: tables and queries"`

---

### Task 4: Parsers

**Files:**
- Create: `services/parsers/frs-parser.js`, `services/parsers/frs-extras-parser.js`
- Test: `tests/frs-parser.test.js`, `tests/frs-extras-parser.test.js`

**Interfaces:**
- Consumes: `normStoreId` (Task 1), `metricKeyForHeader` (Task 2).
- Produces:
  - `parseFrsRows(rows: any[][]): { values: Value[], unknownHeaders: [{ block, header, key }], storeCount: number }` — `source: 'frs'`.
  - `parseFrsFile(filePath): same` — reads the first sheet named `PH_FRSReport` if present, else the first sheet, with `XLSX.utils.sheet_to_json(ws, { header: 1, defval: null })`.
  - `parseSpeedRows(rows): { values: Value[] }` — `source: 'speed'`, store rows only, keys `avg_delivery`, `pct_lt30`, `pct_gt45`, `prod_lt15`, `otd`, `avg_make_time`.
  - `parseRoutinesRows(rows): { values: Value[] }` — `source: 'hutbot'`, key `hutbot_on_time_pct`.
  - `parseSpeedFile(path)`, `parseRoutinesFile(path)`.

Rules for `parseFrsRows`:
- A row whose cells include the exact text `Net Sales` starts the top block; one whose cells include `Count` and `LY Count` starts the bottom block. That row is the header row for every data row until the next header row. Data rows before any header row are ignored.
- The label is the first non-empty cell of the row. `normStoreId(label)` non-null → `rowType: 'store'`, `rowKey` = the store id. Otherwise, if any metric cell is non-empty → `rowType: 'total'`, `rowKey` = the trimmed label. A label-only row (a section heading) emits nothing.
- The same store appears once per block; both blocks share the `rowKey`. `rowOrder` is the sheet row index of its first appearance.
- A numeric cell → `num`. A non-empty non-numeric cell → `text` with `num: null`. Empty → no value emitted.
- Columns with no header text are skipped.

Rules for the extras:
- Speed header names: `Restaurant` (store), `Avg Delivery Time`, `% Deliveries <30 Min`, `% Deliveries >45 Min`, `Prod < 15 Min %`, `Average OTD`, `Avg Make Time`. The three percentage columns arrive as fractions (0.4646); multiply by 100 so they match the FRS scale. Rows whose `Restaurant` does not normalise to a store id are skipped.
- Routines header names: store from `Rest. Number` or `Store #`; `On Time %` arrives as a fraction; multiply by 100.
- Missing a required header → throw `Error('Not a speed export: missing "<name>"')` (and the routines equivalent). The route turns that into a 400.

- [ ] **Step 1: Write the failing tests.** Build the rows inline as arrays; no fixture files.

```js
const { parseFrsRows } = require('../services/parsers/frs-parser');

const SHEET = [
  [null, null, null, null, 'Sales Performance'],
  [null, null, null, null, 'Net Sales', 'RGM Hours', 'Ttl Labor Var %', 'Mystery Col'],
  ['Region X', null, null, null, 5000, 90, 1.2, 7],
  ['Coach A'],
  ['S000001 - First St', null, null, null, 2000, 36, -1.2, 1],
  ['S000002 - Second St', null, null, null, 3000, '*****', 0.4, null],
  ['Coach A Total', null, null, null, 5000, 90, 1.2, 7],
  [],
  [null, null, null, null, 'Count', 'LY Count', 'Disc %'],
  ['Coach A'],
  ['S000001 - First St', null, null, null, 700, 650, 1.5],
];

const pick = (vals, rowKey, metricKey) => vals.find(v => v.rowKey === rowKey && v.metricKey === metricKey);

test('a store row carries values from both blocks under one key', () => {
  const { values, storeCount } = parseFrsRows(SHEET);
  expect(storeCount).toBe(2);
  expect(pick(values, '000001', 'rgm_hours')).toMatchObject({ rowType: 'store', storeId: '000001', num: 36, source: 'frs' });
  expect(pick(values, '000001', 'disc_pct').num).toBe(1.5);
  expect(pick(values, '000001', 'total_labor_var_pct').num).toBe(-1.2);
});
test('totals are kept as totals', () =>
  expect(pick(parseFrsRows(SHEET).values, 'Coach A Total', 'net_sales')).toMatchObject({ rowType: 'total', storeId: null, num: 5000 }));
test('a heading row emits nothing', () =>
  expect(parseFrsRows(SHEET).values.some(v => v.rowKey === 'Coach A')).toBe(false));
test('a non-number is text, not zero', () =>
  expect(pick(parseFrsRows(SHEET).values, '000002', 'rgm_hours')).toMatchObject({ num: null, text: '*****' }));
test('an empty cell emits nothing', () =>
  expect(pick(parseFrsRows(SHEET).values, '000002', 'x_top_mystery_col')).toBeUndefined());
test('an unknown header is kept and reported', () => {
  const r = parseFrsRows(SHEET);
  expect(r.unknownHeaders).toEqual([{ block: 'top', header: 'Mystery Col', key: 'x_top_mystery_col' }]);
  expect(pick(r.values, '000001', 'x_top_mystery_col').num).toBe(1);
});
test('a sheet with no header row gives nothing', () =>
  expect(parseFrsRows([['S000001 - First St', 1, 2]])).toMatchObject({ values: [], storeCount: 0 }));
```

Extras tests: a speed sheet with `0.4646` in `% Deliveries <30 Min` yields `pct_lt30` ≈ `46.46`; a `Report Total` row is skipped; a sheet without `Average OTD` throws `/Not a speed export/`; a routines row with `Rest. Number` `39382` and `On Time %` `0.928` yields `{ storeId: '039382', metricKey: 'hutbot_on_time_pct', num: 92.8 }` (use `toBeCloseTo`).

- [ ] **Step 2: Run** both test files — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Check against the real thing.** The spec asks Harold for one untouched FRS export. When it exists, run `node -e "console.log(require('./services/parsers/frs-parser').parseFrsFile(process.argv[1]).unknownHeaders, require('./services/parsers/frs-parser').parseFrsFile(process.argv[1]).storeCount)" <path>` from outside the repo folder for the file. Expected: about 100 stores and an empty or short unknown list. Add any real header it reports to the catalogue aliases. Do not copy the file into the repo. If the export has not arrived, leave this box unticked and say so in the hand-back.
- [ ] **Step 6: Commit** `git add services/parsers/frs-parser.js services/parsers/frs-extras-parser.js tests/frs-parser.test.js tests/frs-extras-parser.test.js && git commit -m "FRS: read the export, the speed report and the routines summary"`

---

### Task 5: Flag rules

**Files:**
- Create: `services/frs-flags.js`
- Test: `tests/frs-flags.test.js`

**Interfaces:**
- Produces:
  - `breaches(metric: { dir, threshold, active }, num: number|null): boolean`
  - `reconcile(existing: Flag[], values: Value[], metrics: Metric[]): { insert: [{ storeId, metricKey }], removeIds: string[] }`
  - `nextStatus(current: string, action: 'comment'|'close'|'reopen'|'clear'): string` — throws `Error('Cannot <action> a <status> flag')` on a move not listed below.

Rules:
- `breaches`: `below` → `num < threshold`; `above` → `num > threshold`; `outside` → `Math.abs(num) > threshold`. False when `num` is null or not finite, when `threshold` is null, or when `active` is false. Exactly on the threshold is not a breach.
- `reconcile` looks only at `rowType === 'store'` values. Insert when a value breaches and no flag exists for that store + metric (a `cleared` flag counts as existing). Remove only when the flag is `origin: 'auto'`, `status: 'waiting'`, `commentCount === 0`, and its value no longer breaches or is absent. Everything else is left alone.
- `nextStatus`: `comment`: waiting→answered, answered→answered, closed→closed. `close`: answered→closed, waiting→closed. `reopen`: closed→waiting, cleared→waiting. `clear`: waiting→cleared. Anything else throws.

- [ ] **Step 1: Write the failing tests**

```js
const { breaches, reconcile, nextStatus } = require('../services/frs-flags');
const M = [
  { metricKey: 'rgm_hours', dir: 'below', threshold: 47, active: true },
  { metricKey: 'disc_pct', dir: 'above', threshold: 1.2, active: true },
  { metricKey: 'cash_over_short', dir: 'outside', threshold: 25, active: true },
];
const v = (storeId, metricKey, num, text = null) => ({ rowType: 'store', rowKey: storeId, storeId, metricKey, num, text });
const f = (id, storeId, metricKey, over = {}) => ({ id, storeId, metricKey, origin: 'auto', status: 'waiting', commentCount: 0, ...over });

test.each([
  [M[0], 46.9, true], [M[0], 47, false], [M[1], 1.21, true], [M[1], 1.2, false],
  [M[2], -54, true], [M[2], 30, true], [M[2], -25, false],
  [M[0], null, false], [M[0], NaN, false],
  [{ ...M[0], active: false }, 1, false], [{ ...M[0], threshold: null }, 1, false],
])('breaches %#', (m, n, out) => expect(breaches(m, n)).toBe(out));

test('a new breach is flagged; a text cell and a total never are', () => {
  const values = [v('000001', 'rgm_hours', 36), v('000002', 'rgm_hours', null, '*****'),
    { rowType: 'total', rowKey: 'Coach A Total', storeId: null, metricKey: 'rgm_hours', num: 1 }];
  expect(reconcile([], values, M)).toEqual({ insert: [{ storeId: '000001', metricKey: 'rgm_hours' }], removeIds: [] });
});
test('an untouched auto flag that no longer breaches goes away', () =>
  expect(reconcile([f('a', '000001', 'rgm_hours')], [v('000001', 'rgm_hours', 50)], M).removeIds).toEqual(['a']));
test.each([
  ['has a comment', { commentCount: 1, status: 'answered' }],
  ['is manual', { origin: 'manual' }],
  ['is closed', { status: 'closed' }],
  ['was cleared', { status: 'cleared' }],
])('a flag that %s survives a re-load, even with no value at all', (_n, over) =>
  expect(reconcile([f('a', '000001', 'rgm_hours', over)], [], M)).toEqual({ insert: [], removeIds: [] }));
test('a cleared flag is not raised again', () =>
  expect(reconcile([f('a', '000001', 'rgm_hours', { status: 'cleared' })], [v('000001', 'rgm_hours', 10)], M).insert).toEqual([]));

test('statuses', () => {
  expect(nextStatus('waiting', 'comment')).toBe('answered');
  expect(nextStatus('closed', 'comment')).toBe('closed');
  expect(nextStatus('answered', 'close')).toBe('closed');
  expect(nextStatus('closed', 'reopen')).toBe('waiting');
  expect(nextStatus('waiting', 'clear')).toBe('cleared');
  expect(() => nextStatus('answered', 'clear')).toThrow('Cannot clear a answered flag');
});
```

- [ ] **Step 2: Run** `npx jest tests/frs-flags.test.js` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `git add services/frs-flags.js tests/frs-flags.test.js && git commit -m "FRS: when a number is flagged and what a re-load may touch"`

---

### Task 6: Access rules

**Files:**
- Create: `services/frs-access.js`
- Test: `tests/frs-access.test.js`

**Interfaces:**
- Consumes: `visiblePeople`, `visibleStores` from `services/rc-scope.js`.
- Produces:
  - `storesFor(user, assignments): Set<string>`
  - `canComment(user, storeId, assignments): boolean` — store is in `storesFor`.
  - `canReview(user, storeId, assignments): boolean` — role is `rdo` or `vp` and the store is in `storesFor`.
  - `canUpload(user): boolean` — role is `rdo` or `vp`.
  - `canEditThresholds(user): boolean` — `user.admin === true`.
  - `visibleRows(user, values: Value[], assignments): Value[]` — store rows in `storesFor`; a total row when its `rowKey` minus a trailing `" Total"` is in `visiblePeople(user)`; `Report Total` only for `vp`.
  - `unassigned(values: Value[], assignments): string[]` — store ids in the values with no assignment.

- [ ] **Step 1: Write the failing tests.** Build users and assignments in the test:

```js
const A = { ac: 'Coach A', rc: 'Region X', vp: 'VP One' };
const assignments = {
  '000001': { store_id: '000001', area_coach: 'Coach A', region_coach: 'Region X', vp: 'VP One' },
  '000002': { store_id: '000002', area_coach: 'Coach B', region_coach: 'Region X', vp: 'VP One' },
  '000003': { store_id: '000003', area_coach: 'Coach C', region_coach: 'Region Y', vp: 'VP One' },
};
const coachA  = { role: 'area_coach', name: 'Coach A', scope: { type: 'area_coach', ac_name: 'Coach A' } };
const regionX = { role: 'rdo', name: 'Region X', scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } };
const vpOne   = { role: 'vp', name: 'VP One', scope: { type: 'vp', vp_name: 'VP One', region_coaches: ['Region X', 'Region Y'] } };
```

Assert: coach A may comment on `000001`, not `000002`; coach A may not review `000001`; region X may review `000001` and `000002`, not `000003`; the VP may review all three; `canUpload` is false for coach A, true for region X; `canEditThresholds` is true only with `admin: true`, including for an rdo without it; `visibleRows` for coach A returns `000001` rows and `Coach A Total`, not `Coach B Total`, `Region X` or `Report Total`; for a user with no scope it returns `[]`; `unassigned` for values containing store `000009` returns `['000009']`, and that store is in nobody's `visibleRows`.

If `visiblePeople` for the VP shape above does not include the area coaches, read `vpPeople` in `services/rc-scope.js` and shape the test user the way the roster's VP entries are shaped. Do not change `rc-scope.js`.

- [ ] **Step 2: Run** `npx jest tests/frs-access.test.js` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `git add services/frs-access.js tests/frs-access.test.js && git commit -m "FRS: who may see, answer and review a store"`

---

### Task 7: API

**Files:**
- Create: `routes/frs.js`
- Modify: `server.js` — `app.use('/api/frs', require('./routes/frs'));` beside the other mounts.
- Test: `tests/frs-routes.test.js`

**Interfaces:**
- Consumes: everything from Tasks 1–6.
- Produces (all behind `router.use(requireAuth)`; errors are `{ error: string }`):

| Method, path | Who | Body / query | Returns |
|---|---|---|---|
| `GET /weeks` | any | | `{ weeks: [{ weekStart, label, loads }] }` |
| `GET /week/:weekStart` | any | | `{ week, metrics, rows: [{ rowType, rowKey, storeId, label, rowOrder, cells: { [metricKey]: { num, text } } }], flags: Flag[], can: { upload, review, thresholds } }` — rows and flags already scoped |
| `GET /open` | any | `?weekStart` optional | `{ items: [{ flag, storeId, storeName, metricKey, label, num, weekStart, weekLabel }] }` — `waiting` flags in scope, newest week first |
| `GET /cell` | can comment on store | `?storeId&metricKey` | `{ history: [...] }` from `getCellHistory(storeId, metricKey, 26)` |
| `POST /comment` | can comment on store | `{ weekStart, storeId, metricKey, body }` | `{ flag, comment }` |
| `POST /flag` | can review store | `{ weekStart, storeId, metricKey }` | `{ flag }` |
| `POST /flag/:id/:action` | can review the flag's store | action ∈ `close`, `reopen`, `clear` | `{ flag }` |
| `POST /upload` | `canUpload` | multipart: `file`, `kind` ∈ `frs`,`speed`,`hutbot`, `weekStart` | `{ storeCount, flagged, removed, unknownHeaders, unassigned }` |
| `GET /metrics` | any | `?year&period` | `{ metrics }` |
| `PUT /metrics/:key` | `canEditThresholds` | `{ dir, threshold, active }` | `{ metric }` |
| `POST /metrics` | `canUpload` | `{ year, period, label, inputType }` | `{ metric }` |
| `PUT /value` | can comment on store | `{ weekStart, storeId, metricKey, value }` | `{ ok: true }` — only for a metric whose `input_type` is set |

Decisions:
- `POST /comment`: trim `body`; empty → 400 `Comment is empty`; over 4000 characters → 400 `Comment is too long`. Find or create the flag with `insertFlag` (`origin: 'manual'`, `status: 'answered'` when created here), add the comment, then set status to `nextStatus(flag.status, 'comment')`. The store must have a value row for that week and metric, else 404; this stops comments on cells that do not exist.
- `POST /upload`: `weekStart` must equal `weekFromDate(weekStart).weekStart`, else 400 `Not the start of a fiscal week`. Multer to `/tmp/uploads`, 25 MB cap, as `routes/alignment.js` does; delete the temp file in a `finally`. For `frs`: if a speed load exists for the week, drop the six speed keys from the FRS values before upserting, so the speed report is not overwritten. After any upload run `reconcile` over the week's full values and apply it. A parser error → 400 with its message.
- Out-of-scope store on any endpoint → 403 `Not your store`. Never 404, never an empty 200.
- `POST /flag/:id/:action`: load the flag, check `canReview` on its store, then `nextStatus`; a thrown transition error → 409 with its message.
- `PUT /value`: a `yesno` column accepts `Yes`/`No`/empty; `number` must parse; `text` is capped at 200 characters.

- [ ] **Step 1: Write the failing tests.** Follow `tests/recap-analyze-job.test.js`: `supertest` against a small Express app that mounts the router, with `jest.mock('../services/frs-db')` and `jest.mock('../middleware/auth')` replaced by a `requireAuth` that sets `req.session = { user }` from a variable the test controls. Cover:
  - coach A posting a comment on store `000002` → 403 and `addComment` not called;
  - coach A posting on `000001` with an existing `waiting` flag → `addComment` called once, `setFlagStatus` called with `'answered'`;
  - two comment posts for the same cell both call `insertFlag` and both `addComment` calls carry the id `insertFlag` returned (Review Focus 5);
  - empty body → 400; 4001 characters → 400;
  - coach A calling `POST /flag` → 403; region X on store `000003` → 403;
  - `clear` on an `answered` flag → 409;
  - upload by coach A → 403; upload with `weekStart: '2026-12-16'` → 400;
  - upload where the parsed values include store `000009` → response `unassigned` is `['000009']` (Review Focus 3);
  - `PUT /metrics/:key` by an rdo without `admin` → 403;
  - `GET /week/:weekStart` for coach A returns no row with `storeId: '000002'` and no flag for it.
- [ ] **Step 2: Run** `npx jest tests/frs-routes.test.js` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS, then `npx jest` — whole suite passes.
- [ ] **Step 5: Commit** `git add routes/frs.js tests/frs-routes.test.js server.js && git commit -m "FRS: the API, scoped from the session"`

---

### Task 8: The page

**Files:**
- Create: `public/frs.html`
- Modify: `server.js` — `app.get('/frs', …)` copying the `/weekly-recap` route (redirect to `/` when logged out).
- Modify: `public/dashboard.html` — a `module-card` linking to `/frs`, title `FRS Review`, text `The weekly FRS with outliers flagged. Answer what is waiting on you and see what was said in past weeks.`

**Interfaces:**
- Consumes: the Task 7 endpoints only.

What the page does, using `/css/styles.css` and the header markup of `public/weekly-recap.html`:
- **Header bar:** week picker (previous / next, the label `P13 W3`, the date range), a `Sheet | Open items (n)` toggle, and under it the load notes: for each load, kind, file name, who, when.
- **Default view:** `Sheet` for everyone, with every number the FRS has, both blocks, all columns. The last week with a load is selected on arrival.
- **Sheet:** two tables, top block then bottom block, columns in catalogue order followed by unknown and period columns; rows in `rowOrder`; total rows bold. The first column is sticky. Flagged cells get a class per status: waiting yellow `#FFF59D`, answered green `#C8E6C9`, closed grey `#E0E0E0`, each with dark text. Cleared flags are not coloured. Status is also in the cell's `title` and `aria-label` (`RGM Hours 36 — waiting for a comment`), since colour alone is not enough. Every store cell is a `<button>` so it is reachable by keyboard.
- **Open items:** one card per waiting flag: store name, metric label, value, a `<textarea>` and a `Save` button. On save the card leaves the list and the count drops.
- **Cell panel** (opens beside the sheet; full width under 700px): store, metric, value, status; the thread with author and date; a comment box; then history rows, newest first, each with week label, value, status and comments. Reviewers also see `Flag this`, `Clear flag`, `Close`, `Reopen`, showing only the actions `nextStatus` allows for the current status. Period-column cells show an input instead of a number.
- **Upload** (only when `can.upload`): three file inputs labelled `FRS report`, `Speed report`, `Hut Bot routines summary`, and after each upload a line such as `102 stores loaded, 148 flagged, 3 removed`, plus a list of unknown headers and unassigned stores when there are any.
- **Thresholds** (only when `can.thresholds`): a table of metrics with direction, value and an on/off box, saved per row.
- **Add column** (only when `can.upload`): label and type for the selected period.
- All text from the server is inserted with `textContent`, never `innerHTML`. Comments are user input.
- Failed requests show the server's `error` text in a visible line at the top of the view, not `alert`.

- [ ] **Step 1: Build the page.**
- [ ] **Step 2: See it working.** With a local `DATABASE_URL`, `npm start`, sign in, upload a synthetic FRS sheet built from the Task 4 test rows saved as an xlsx outside the repo. Check in the browser at desktop width and at 375px: the sheet renders both blocks; store `000001` RGM hours is yellow; commenting turns it green and removes it from Open items; reopening the page keeps the comment; the history panel shows it; no console errors. If there is no local database, say so in the hand-back; do not claim the page was verified.
- [ ] **Step 3: Sign in as an area coach** and confirm only their stores and their total row show, and that there is no upload, threshold or flag control.
- [ ] **Step 4: Commit** `git add public/frs.html public/dashboard.html server.js && git commit -m "FRS: the page — sheet, open items, history"`

---

### Task 9: Import P11–P13

**Files:**
- Create: `scripts/import-frs-workbooks.js`
- Test: `tests/frs-import.test.js`

**Interfaces:**
- Consumes: `parseFrsRows` (Task 4), `weekFromParts` (Task 1), `frs-db` (Task 3), `nextStatus` is not used (statuses come from the file).
- Produces, exported for the test:
  - `statusFromFill(argb: string|null): 'waiting'|'answered'|null`
  - `weekFromSheetName(name: string, year: number): week | null` — `P13W3`, `p13w2` → `weekFromParts(year, 13, 3)`; `PTD`, `Focus Stores`, `P13W3 Speed Data` → `null`.
  - `parseThreaded(xml: string, personsXml: string): [{ ref, id, parentId|null, authorName, writtenAt, body }]`
  - `matchAuthor(displayName: string, roster: [{ username, name }]): string|null`

Rules:
- Usage: `node scripts/import-frs-workbooks.js --year 2026 [--write] <file.xlsx>…`. Without `--write` it prints, per sheet, the week, store count, comment count and a status tally, and touches nothing.
- Fill colours: `FFFFFF00` → waiting. `FF92D050`, `FF00B050`, `FFADD8E6`, `FF83CCEB` → answered. Anything else or no fill → `null`.
- A cell with comments gets a flag with `origin: 'manual'`, status `answered`, unless its fill says `waiting` and it has no comments at all (then `origin: 'auto'`, `waiting`). A yellow cell that does have comments is `answered`.
- Only store rows. A comment on a total row or a header row is counted in the dry run as `skipped` and not imported.
- Metric for a comment's cell comes from the header row above it, through `metricKeyForHeader`, exactly as the parser does it. Not from the column letter.
- Threaded comments live in `xl/threadedComments/threadedComment*.xml`, authors in `xl/persons/person.xml`; each sheet's link to its threaded-comment file is in `xl/worksheets/_rels/sheet*.xml.rels`. Read those parts with `XLSX.read(buf, { bookFiles: true })`. Read values and fills with `exceljs`.
- Replies (`parentId` set) are comments on the same flag, ordered by `dT`.
- Old-style comments with no threaded entry are imported with the comment's own author text and the week's end date.
- `matchAuthor` compares case-insensitively on the full name, then on "Last, First" reversed. No match → `null`, and the display name is still stored in `author_name`.
- Every imported comment has `imported: true`. Each week gets a `frs_week_loads` row with `kind: 'import'`. Re-running with `--write` must not duplicate: skip a week that already has an `import` load and say so.

- [ ] **Step 1: Write the failing tests** with XML strings written in the test:

```js
const { statusFromFill, weekFromSheetName, parseThreaded, matchAuthor } = require('../scripts/import-frs-workbooks');

test.each([['FFFFFF00', 'waiting'], ['FF92D050', 'answered'], ['FF00B050', 'answered'],
  ['FFADD8E6', 'answered'], ['FFFFFFFF', null], [null, null]])(
  'fill %p is %p', (argb, s) => expect(statusFromFill(argb)).toBe(s));

test('sheet names', () => {
  expect(weekFromSheetName('p13w2', 2026)).toMatchObject({ period: 13, week: 2, weekStart: '2026-12-08' });
  expect(weekFromSheetName('P13W3 Speed Data', 2026)).toBeNull();
  expect(weekFromSheetName('PTD', 2026)).toBeNull();
});

test('threaded comments carry author, time and reply order', () => {
  const persons = '<personList><person displayName="Coach A" id="{P1}"/><person displayName="Region X" id="{P2}"/></personList>';
  const xml = '<ThreadedComments>' +
    '<threadedComment ref="V61" dT="2026-12-22T15:00:00.00" personId="{P1}" id="{C1}"><text>Holiday schedule &amp; approved</text></threadedComment>' +
    '<threadedComment ref="V61" dT="2026-12-23T09:00:00.00" personId="{P2}" id="{C2}" parentId="{C1}"><text>Thanks</text></threadedComment>' +
    '</ThreadedComments>';
  expect(parseThreaded(xml, persons)).toEqual([
    { ref: 'V61', id: '{C1}', parentId: null, authorName: 'Coach A', writtenAt: '2026-12-22T15:00:00.00', body: 'Holiday schedule & approved' },
    { ref: 'V61', id: '{C2}', parentId: '{C1}', authorName: 'Region X', writtenAt: '2026-12-23T09:00:00.00', body: 'Thanks' },
  ]);
});

test('authors', () => {
  const roster = [{ username: 'acoach', name: 'Alex Coach' }];
  expect(matchAuthor('alex coach', roster)).toBe('acoach');
  expect(matchAuthor('Coach, Alex', roster)).toBe('acoach');
  expect(matchAuthor('Somebody Else', roster)).toBeNull();
});
```

- [ ] **Step 2: Run** `npx jest tests/frs-import.test.js` — FAIL.
- [ ] **Step 3: Implement.** Guard the CLI with `if (require.main === module)` so requiring the file in a test runs nothing.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Dry run on the real workbooks**, read from where they are, never copied into the repo. Expected: 11 week sheets across the three files, roughly 2,400 comments, and a status tally where waiting is the small minority. Paste the counts, not the comments, into the hand-back. Do not run `--write`: that changes the live database and is Harold's call.
- [ ] **Step 6: Commit** `git add scripts/import-frs-workbooks.js tests/frs-import.test.js && git commit -m "FRS: import the old workbooks' comments, dry run first"`

---

### Task 10: Tracker follow-ups

**Files:**
- Create: `services/frs-followups.js`
- Modify: `services/frs-db.js`, `routes/frs.js`, `public/frs.html`
- Test: `tests/frs-followups.test.js`, additions to `tests/frs-routes.test.js`

**Interfaces:**
- Consumes: `rcDb.getServiceClient() || rcDb.getClient()` from `services/rc-db.js` (the Supabase client `routes/tracker.js` uses); `frs-db`, `frs-access`, `frs-week`.
- Produces:
  - `followUpText({ weekLabel, storeId, storeName, label, num }): string` — `FRS P13W3: 000001 First St, RGM Hours 36. Needs your comment in P.AI.`
  - `summaryText({ weekLabel, count }): string` — `FRS P13W3: 4 items are waiting for your comment in P.AI.`
  - `createFollowUp(client, { text, assignedTo, dueDate }): Promise<string>` — inserts `{ text, assigned_to, status: 'open', source: 'frs', due_date, due_time: null, notes: [] }` into `follow_ups`, returns the new id; throws on a Supabase error.
  - `completeFollowUp(client, id): Promise<void>` — sets `status: 'done'`, `updated_at` now.
  - In `frs-db`: `ALTER TABLE frs_flags ADD COLUMN IF NOT EXISTS follow_up_id TEXT` in `initFrsDB`; table `frs_reminders (week_start DATE, coach VARCHAR(100), follow_up_id TEXT NOT NULL, created_by VARCHAR(50), created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (week_start, coach))`; `setFlagFollowUp(flagId, followUpId)`, `getReminder(weekStart, coach)`, `saveReminder({ weekStart, coach, followUpId, by })`, `deleteReminder(weekStart, coach)`. `Flag` gains `followUpId`.
  - Routes:
    - `POST /api/frs/flag/:id/follow-up` `{ dueDate }` — `canReview` on the flag's store, else 403. Assignee is the store's `area_coach` from assignments; none → 400 `No area coach on this store`. Flag already has a follow-up → 409 `Already has a follow-up`. Flag not `waiting` → 409 `Nothing is waiting on this item`. Returns `{ flag }`.
    - `POST /api/frs/week/:weekStart/remind` `{ dueDate }` — `canUpload`. For each area coach with waiting flags in the caller's scope for that week and no `frs_reminders` row: one follow-up with `summaryText`. Returns `{ sent: [{ coach, count }], skipped: [{ coach, reason }] }`.
  - `dueDate` must be `YYYY-MM-DD`, else 400; missing → tomorrow.
  - No Supabase client → 503 `Tracker is not configured`, and nothing is written to `frs_flags`.

Rules:
- Nothing here sends a text. RC Tracker's engine reads `follow_ups` and texts; P.AI only writes the row. Never call the `/messages/send` or `/schedule-sms` proxies.
- A follow-up is only ever created by a reviewer's click. Uploads and reconciles never create one.
- After `POST /comment` moves a flag out of `waiting`: if the flag has a `followUpId`, `completeFollowUp` it; then if that store's area coach has no waiting flags left for the week and has a reminder row, `completeFollowUp` that one and `deleteReminder`. A tracker failure here is logged and does not fail the comment: the comment is already saved.
- Order on create: insert the follow-up first, then store its id. If storing fails, complete the follow-up so nobody is reminded about a thing P.AI has lost track of.
- Page: in the cell panel, reviewers see `Send to tracker` with a date input on a waiting flag, or `In tracker` when it has one. Beside the week picker, uploaders see `Remind coaches`, which shows the result line `3 coaches reminded, 1 already had one`.

- [ ] **Step 1: Write the failing tests.** Fake Supabase client as a plain object recording calls (`from().insert().select().single()`, `from().update().eq()`). Cover: both text builders; `createFollowUp` row shape and thrown error; follow-up on a flag by coach A → 403 and nothing inserted; on an `answered` flag → 409; twice → 409; no client → 503 and `setFlagFollowUp` not called; storing the id fails → the follow-up is completed; `remind` makes one follow-up per coach, skips a coach who has a reminder row, and ignores stores outside the caller's scope; a comment that answers a flag with `followUpId` calls `completeFollowUp`, and a tracker error there still returns 200 with the comment.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS, then `npx jest`.
- [ ] **Step 5: Commit** `git add services/frs-followups.js services/frs-db.js routes/frs.js public/frs.html tests/frs-followups.test.js tests/frs-routes.test.js && git commit -m "FRS: send a waiting item to the tracker as a follow-up"`

---

### Task 11: Pull the FRS automatically

Added 2026-12-29 at Harold's request: the FRS lives in One Data Source beside the DBS report P.AI already pulls; pull the previous week's on Tuesday at about 9 a.m. Eastern.

**Files:**
- Create: `services/frs-load.js`, `services/frs-pull.js`
- Modify: `services/intel-ods.js`, `services/frs-db.js`, `routes/frs.js`, `server.js`, `public/frs.html`
- Test: `tests/frs-load.test.js`, `tests/frs-pull.test.js`, additions to `tests/frs-routes.test.js`

**Interfaces:**
- `services/frs-load.js` — `loadParsed({ weekStart, kind, parsed, fileName, loadedBy }): { storeCount, flagged, removed, unknownHeaders, unassigned }`. This is the body of `POST /upload` after parsing, moved here unchanged so an upload and a pull load a week the same way. `POST /upload` calls it.
- `services/intel-ods.js` — add `FRS: process.env.ODS_FRS_REPORT || '/Reports/Pizza_Hut/Operations/PH_DGIFRS'` to `REPORTS` and `'FRS'` to `ORG_SCOPED_REPORTS`. Nothing else in that file changes.
- `services/frs-pull.js`:
  - `weekToPull(now: Date): week` — the fiscal week that ended on the most recent Monday, in `America/New_York`.
  - `isDue(now: Date): boolean` — true on any day from 09:00 to 09:59 `America/New_York`. Tuesday is the normal day; the other days are the catch-up for a Tuesday that failed or was missed (Harold wants the first pull on Wednesday 2026-12-30), and `tick` does nothing once the week has an `frs` load.
  - `pullWeek(weekStart, by): { ok: true, ...loadParsed result } | { ok: false, error }` — `pullReport('FRS', week.weekEnd)`, then `parseFrsFile`, then `loadParsed` with `kind: 'frs'`, `fileName: 'pulled from One Data Source'`, `loadedBy: by`. Refuses to load, with an error, when the parse finds fewer than 20 stores (a wrong report or an empty week must not look like a load). Deletes the downloaded file in a `finally`. Records every attempt.
  - `tick(now)` — when `isDue(now)` and the week to pull has no `frs` load and no attempt in the last hour, `pullWeek(weekStart, 'auto')`.
- `services/frs-db.js` — table `frs_pull_attempts (id SERIAL PRIMARY KEY, week_start DATE NOT NULL, ok BOOLEAN NOT NULL, message TEXT, by VARCHAR(50), at TIMESTAMPTZ NOT NULL DEFAULT NOW())`; `savePullAttempt({ weekStart, ok, message, by })`, `lastPullAttempt(weekStart)`.
- Routes: `POST /api/frs/pull` `{ weekStart }`, `canUpload` → `pullWeek(weekStart, username)`; a failed pull is 502 with the error. `GET /week/:weekStart` adds `lastPull: { ok, message, at } | null` for those who can upload.
- `server.js` — call `tick(new Date())` every 10 minutes beside the existing interval, only when a database is configured.
- Page (uploaders only): a `Pull from One Data Source` button beside the FRS file input, and under the load notes a line when the last pull failed: `Automatic pull failed <date>: <message>. Upload the file instead.`

Rules:
- A pull never replaces an upload: if the week already has an `frs` load, the scheduled pull does nothing. The button pulls anyway and goes through the same reconcile, so comments and hand-made flags are safe either way.
- A failed pull writes nothing but its attempt row.
- The date sent to the report is the week's last day. If One Data Source wants something else the pull will fail visibly on the page, and the upload still works.

- [ ] **Step 1: Write the failing tests.** `weekToPull` on Tuesday 2026-12-29 14:00 UTC is the week starting `2026-12-22`; `isDue` is true at 14:30 UTC that day (09:30 Eastern, winter), false at 13:30 and 15:30 UTC, true at 14:30 UTC on Wednesday 2026-12-30 (and `weekToPull` then is still the week starting `2026-12-22`), and true at 13:30 UTC on a Tuesday in July (daylight time); `pullWeek` with `pullReport` mocked to fail returns `{ ok: false }`, saves a failed attempt and never calls `loadParsed`; with a parse of 3 stores it refuses and loads nothing; with 25 stores it calls `loadParsed` once and saves an ok attempt; the downloaded file is removed in both cases; `tick` does nothing when the week has an `frs` load, or an attempt 30 minutes ago; `POST /pull` by coach A → 403; a failed pull → 502; `POST /upload` still passes every existing test through `loadParsed`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS, then `npx jest`.
- [ ] **Step 5: Commit** the files above by name: `git commit -m "FRS: pull last week's report on Tuesday morning"`

Not checkable here: the report's address and the name of its date input. Both are a best guess from the DBS report beside it; `ODS_FRS_REPORT` overrides the address without a deploy. The first real pull is Harold pressing the button on the live site.

---

### Task 12: Comment history button

Added 2026-12-29 at Harold's request: one button that shows every comment with its date.

**Files:**
- Modify: `services/frs-db.js`, `routes/frs.js`, `public/frs.html`
- Test: additions to `tests/frs-db.test.js`, `tests/frs-routes.test.js`

**Interfaces:**
- `services/frs-db.js` — `getCommentHistory({ storeIds, before, limit }): [{ id, flagId, weekStart, storeId, metricKey, status, authorName, body, writtenAt, imported }]`, newest first by `written_at`; `storeIds: null` means every store; `before` is an ISO timestamp for the next page; `limit` capped at 200.
- `GET /api/frs/comments?storeId=&before=` — scoped with `storesFor(user)`; a `storeId` outside it → 403 `Not your store`; returns `{ comments, more }`.
- Page: a `Comment history` button in the bar beside the views. It opens a list grouped by week (week label and dates as the heading), each row: date written, store, metric label, author, the comment, and `imported` where true. A store filter (the stores on screen) and a `Show older` button when `more`. A row opens that cell's panel in its week.

- [ ] **Step 1: Write the failing tests.** Newest first; `before` pages; limit capped at 200; coach A sees only their stores' comments; coach A asking for another store → 403; a vp sees all.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS, then `npx jest`.
- [ ] **Step 5: Commit** the files above by name: `git commit -m "FRS: a button for the whole comment history"`

---

### Task 13: Ready check

- [ ] **Step 1:** `npm test` — every suite passes.
- [ ] **Step 2:** `npm run preflight` — passes. If preflight keeps a list of pages it expects to answer, add `/frs` to it.
- [ ] **Step 3:** `git status --short` — nothing staged or committed that is not in this plan; `routes/auth.js` still shows as modified and unstaged; no xlsx anywhere in the diff (`git diff --stat origin/main...HEAD`).
- [ ] **Step 4:** Report what was verified in a browser, what was not, whether Task 4 Step 5 ran against a real export, and the import dry-run counts.

## Not in this plan

Automatic FRS pull, the workbook's side tabs, reminders on a schedule, export to Excel, and running the import with `--write`.
