# AOP Tracker (stage 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new `/aop` module where area coaches and above see each store's AOP goals, weekly/period/quarter scorecard grade, and projected quarterly performance bonus.

**Architecture:** Grades are computed on read from data P.AI already stores (FRS weekly values, Win Score), plus three small new tables for config, goals and the actuals that have no home yet. One pure grading module takes the scorecard table as an argument; routes scope every store through `frs-access`.

**Tech Stack:** Node/Express, Postgres (`pg`), plain HTML/JS in `public/`, Jest.

**Spec:** `docs/superpowers/specs/2026-12-31-aop-tracker-design.md`

## Global Constraints

- **The repo is public and the policy is confidential.** No real tier threshold, weight, bonus amount, AOP goal or GM name may appear in any committed file: code, tests, fixtures, docs, commit messages. Tests use the invented config in Task 1. Real values go to the database only.
- Stage files one by one. Never `git add -A` or `git add .`.
- Module name is `aop` everywhere. Do not touch or reuse the name of `services/scorecard.js`.
- Store ids are six digits; normalise with `normStoreId` from `services/frs-week.js`.
- Unfavourable variance is negative. Meeting a threshold exactly earns that grade.
- A missing value is `null`, never 0, and is left out of the GPA.
- Never average weekly percentages: roll up as a weighted mean (or summed sales for growth).
- All `/api/aop` routes sit behind `requireAuth`; every store id is checked with `access.storesFor`.
- Metric keys, fixed: `sales_growth`, `cos_var`, `col_var`, `otd`, `win`, `retention`.
- Before finishing: `npm test && npm run preflight`.

## Review Focus

1. A store with no FRS load yet this period: page shows "waiting" for every metric and no bonus figure, not a crash or $0. (Task 3 test)
2. A quarter with retention blank: GPA is shown with "provisional, 80% of weight graded", and the bonus is labelled provisional. (Task 1 test on coverage; Task 5 check)
3. An area coach requesting or editing a store outside their area by typing its id: 403. (Task 4 test)
4. No config row for the year: API returns a clear "scorecard not set up for FY" message; page shows it. (Task 4 test)
5. A goal typed as "62%" or with a dollar sign, or OTD goal of 0: rejected with a message, nothing saved. (Task 4 test)

---

## File map

| File | Responsibility |
|---|---|
| `services/aop-grade.js` (new) | Pure: grade, GPA, bonus, next step, pace, rollups |
| `services/aop-db.js` (new) | Tables and reads/writes for config, goals, actuals |
| `services/aop-data.js` (new) | Assemble week / period / quarter figures per store |
| `routes/aop.js` (new) | HTTP API |
| `public/aop.html` (new) | The page, entry form, print sheet |
| `scripts/aop-seed.js` (new) | Workbooks -> goals JSON outside the repo |
| `server.js`, `public/js/nav.js`, `.gitignore` (modify) | Wiring |

---

### Task 1: Grading module

**Files:** Create `services/aop-grade.js`; Test `tests/aop-grade.test.js`

**Interfaces — Produces:**

```js
// config shape (also what aop_config stores)
{ year: 2027,
  quarters: { 1:[1,2,3], 2:[4,5,6], 3:[7,8,9], 4:[10,11,12,13] },
  metrics: [{ key, label, unit, weight, dir: 'high'|'low', tiers: [t5,t4,t3,t2] }],
  bonus: [{ min, amount }] }            // any order
grade(value, metric)            // 5..1, or null when value is null/NaN
gpa(values, config)             // { gpa:number|null, coverage:0..1, grades:{key:n|null} }
bonus(gpaValue, config)         // amount; 0 when gpa is null or below every band
nextStep(values, config)        // { key, target, gap, gpa, bonus } | null
pace(actual, goal, dir)         // { status:'on'|'behind', gap } | null if either is null
weighted(rows)                  // rows [{value, weight}] -> weighted mean | null
growth(rows)                    // rows [{sales, ly}] -> sum(sales)/sum(ly) - 1 | null
quarterOf(period, config)       // 1..4
```

`gpa` = sum(weight x grade) / sum(weight of graded metrics), rounded to 2 dp; `coverage` = graded weight / total weight. `nextStep`: for each graded metric below 5, set it to the threshold of its next grade, recompute GPA; among those that reach a higher bonus band choose the smallest `|gap| / |threshold|`; if none crosses a band, choose the largest GPA gain. Null when every metric is 5 or nothing is graded. `weighted` ignores rows with null value; a row with null weight counts weight 1.

- [ ] **Step 1: Write failing tests** with this invented config (not the real policy):

```js
const cfg = { year: 2099, quarters: { 1:[1,2,3], 2:[4,5,6], 3:[7,8,9], 4:[10,11,12,13] },
  metrics: [
    { key:'win', label:'Win', unit:'%', weight:50, dir:'high', tiers:[80,60,40,20] },
    { key:'otd', label:'OTD', unit:'min', weight:30, dir:'low', tiers:[10,12,14,16] },
    { key:'retention', label:'Ret', unit:'%', weight:20, dir:'high', tiers:[90,70,50,30] } ],
  bonus: [{ min:4, amount:400 }, { min:3, amount:100 }] };
```

Assertions: `grade(80,win)===5`, `grade(79.99,win)===4`, `grade(19,win)===1`, `grade(10,otd)===5`, `grade(10.01,otd)===4`, `grade(16.01,otd)===1`, `grade(null,win)===null`, `grade(0,win)===1` (zero is a value). `gpa({win:60,otd:12,retention:null},cfg)` -> `{gpa:4, coverage:0.8, grades:{win:4,otd:4,retention:null}}`. `gpa({},cfg).gpa===null`. `bonus(4,cfg)===400`, `bonus(3.99,cfg)===100`, `bonus(2.99,cfg)===0`, `bonus(null,cfg)===0`. `nextStep({win:59,otd:14,retention:50},cfg)` -> key `'win'`, target 60, gap 1. `nextStep({win:90,otd:9,retention:95},cfg)===null`. `pace(18,17,'low')` -> `{status:'behind',gap:1}`; `pace(62,60,'high').status==='on'`; `pace(null,60,'high')===null`. `weighted([{value:10,weight:1},{value:20,weight:3}])===17.5`; `weighted([])===null`. `growth([{sales:110,ly:100},{sales:90,ly:100}])===0`. `quarterOf(13,cfg)===4`.

- [ ] **Step 2:** `npx jest tests/aop-grade.test.js` — fails, module not found.
- [ ] **Step 3:** Implement the functions above.
- [ ] **Step 4:** Same command — passes.
- [ ] **Step 5:** `git add services/aop-grade.js tests/aop-grade.test.js && git commit -m "AOP: grading, GPA, bonus and next-step maths"`

### Task 2: Storage

**Files:** Create `services/aop-db.js`; Modify `server.js` (after the Labor DB init block, same try/log pattern); Test `tests/aop-db.test.js` (follow `tests/labor-db.test.js` for how the pool is mocked)

**Interfaces — Produces:**

```js
initAopDB()
getConfig(year)                         // config object | null
saveConfig(year, config, by)
getGoals(storeIds, year)                // [{storeId, period, metric, goal, focus, tactics}]
saveGoal({storeId, year, period, metric, goal, focus, tactics, by})   // upsert
getActuals(storeIds, fromWeek, toWeek)  // [{storeId, weekStart, metric, value, weight, source, pulledAt}]
saveActual({storeId, weekStart, metric, value, weight, source, by})   // upsert
```

Tables: `aop_config (fiscal_year INT PRIMARY KEY, config JSONB NOT NULL, updated_by, updated_at)`; `aop_goals (store_id VARCHAR(6), fiscal_year INT, period INT, metric VARCHAR(20), goal NUMERIC, focus BOOLEAN DEFAULT FALSE, tactics TEXT, updated_by, updated_at, PRIMARY KEY (store_id, fiscal_year, period, metric))`; `aop_actuals (store_id VARCHAR(6), week_start DATE, metric VARCHAR(20), value NUMERIC, weight NUMERIC, source VARCHAR(12), pulled_at TIMESTAMPTZ DEFAULT NOW(), updated_by, PRIMARY KEY (store_id, week_start, metric))`. Get the pool the way `services/labor-db.js` does; every function returns an empty result when there is no pool.

- [ ] **Step 1:** Tests: `initAopDB` issues three `CREATE TABLE IF NOT EXISTS`; `saveGoal` issues an `ON CONFLICT` upsert with the eight values in order; `getConfig` returns `rows[0].config` and `null` on no rows; `getGoals([], 2099)` returns `[]` without querying.
- [ ] **Step 2:** `npx jest tests/aop-db.test.js` — fails.
- [ ] **Step 3:** Implement; add the init call to `server.js`.
- [ ] **Step 4:** Passes.
- [ ] **Step 5:** Commit `services/aop-db.js tests/aop-db.test.js server.js` — "AOP: tables for config, goals and actuals".

### Task 3: Assemble the figures

**Files:** Create `services/aop-data.js`; Test `tests/aop-data.test.js`

**Before coding (stop and report if any fails):** read `services/frs-parser.js`/`frs-load.js` and one fixture in `tests/fixtures` to confirm (a) `frs_values` store rows are per-week figures, not period to date; (b) `total_labor_var_pct` and `cos_var_pct` are negative when unfavourable; (c) `win_score` is written into `frs_values` per week. Write what you found at the top of `aop-data.js` in three comment lines.

**Interfaces — Consumes:** Task 1 functions; `frsDb.getValues(weekStart)`; `aopDb.getActuals`, `getGoals`; `FISCAL_PERIODS` from `services/fiscal-calendar.js`; `weekFromParts(year, period, week)` from `services/frs-week.js`.

**Produces:**

```js
weeksOf(year, periods)   // [{period, week, weekStart}] for those periods, from the fiscal calendar
build({ storeIds, year, period, config, frsByWeek, actuals, goals })
// pure. frsByWeek: { [weekStart]: [frs value rows] }. Returns { [storeId]: {
//   weeks: [{ weekStart, period, week, values, grades, gpa, coverage }],   // this period
//   ptd:   { values, grades, gpa, coverage, pace: {key: pace()} },
//   qtd:   { values, grades, gpa, coverage, bonus, provisional, next },
//   goals: { [metric]: { [period]: {goal, focus, tactics} } },
//   fresh: { [metric]: lastWeekStartWithData | null } } }
load({ storeIds, year, period })   // async: reads config + data, calls build; throws Error('NO_CONFIG') if none
```

Metric sources per week: `sales_growth` from `net_sales` and `ly_sales` (rolled up with `growth`); `cos_var` = `cos_var_pct`, `col_var` = `total_labor_var_pct`, both weighted by `net_sales`; `otd` = an `aop_actuals` row with source `csr` if present, else FRS `otd` weighted by `guest_count` (set `values.otdPreview = true`); `win` = FRS `win_score` (weight = `aop_actuals` survey weight if any); `retention` = latest `aop_actuals` row in range. `provisional` is `coverage < 1`. `qtd` covers every week of `config.quarters[quarterOf(period)]` up to and including `period`.

- [ ] **Step 1:** Tests on `build` with the Task 1 config and hand-made rows: two weeks of win 50 and 70 with equal weight -> `ptd.values.win === 60`; a store with no rows -> every value `null`, `qtd.gpa === null`, `qtd.bonus === 0`, `qtd.next === null`; retention missing -> `qtd.provisional === true`, `coverage === 0.8`; a `csr` actual overrides FRS otd and `otdPreview` is falsy; goals come back keyed by metric and period; `weeksOf(2027,[1]).length === 4` and its first `weekStart` is `'2026-12-29'`.
- [ ] **Step 2:** `npx jest tests/aop-data.test.js` — fails.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Passes.
- [ ] **Step 5:** Commit — "AOP: week, period and quarter figures per store".

### Task 4: API

**Files:** Create `routes/aop.js`; Modify `server.js` (mount `app.use('/api/aop', require('./routes/aop'))` beside the labor line, and an `app.get('/aop', …)` page route copied from the `/labor` one); Test `tests/aop-routes.test.js` (follow `tests/frs-routes.test.js`)

**Interfaces — Produces:**

| Route | Who | Returns / does |
|---|---|---|
| `GET /api/aop/summary?year&period` | any signed-in role with stores | `{ year, period, quarter, config: {metrics, bonus}, stores:[{storeId, storeName, area, areaCoach, qtd, ptd, rank}], areas:[{areaCoach, gpa, rank}] }`. `rank` is by `qtd.gpa` desc inside the area; nulls last. Defaults to the current fiscal period. |
| `GET /api/aop/store/:id?year&period` | store in scope | the full `build` entry for that store plus name and coach |
| `PUT /api/aop/goals` | store in scope | body `{storeId, year, period, metric, goal, focus, tactics}`; `goal` must be a finite number, `metric` a known key, `period` 1-13, and `otd` goal > 0; else 400 with a message |
| `PUT /api/aop/actuals` | store in scope | body `{storeId, weekStart, metric:'retention', value}`; only `retention` is accepted in stage 1 |
| `PUT /api/aop/config` | `user.admin === true` | body `{year, config}`; validates weights sum to 100, four tiers per metric, known keys |
| `POST /api/aop/goals/import` | `user.admin === true` | body `{year, goals:[…]}`; saves each, returns `{saved, skipped:[{storeId, reason}]}`; skips stores not in `store_assignments` |

Area GPA = Task 1 `gpa` over area values rolled up with the same weights as stores (use `build` on the pooled rows; do not average store GPAs). `NO_CONFIG` -> 409 `{ error: 'The scorecard is not set up for FY<year> yet' }`. Use the `wrap`/`fail` helpers pattern from `routes/labor.js`. Assignments come from `frsDb.getAssignments()`.

- [ ] **Step 1:** Tests: unauthenticated -> 401; coach A `GET /store/<coach B store>` -> 403; coach A `PUT /goals` for coach B store -> 403 and `saveGoal` not called; goal `"62%"` -> 400; `otd` goal 0 -> 400; unknown metric -> 400; no config -> 409 with the message; non-admin `PUT /config` -> 403; config with weights summing to 90 -> 400; summary returns only in-scope stores, ranked, nulls last.
- [ ] **Step 2:** `npx jest tests/aop-routes.test.js` — fails.
- [ ] **Step 3:** Implement and mount.
- [ ] **Step 4:** Passes; then `npm test` — whole suite passes.
- [ ] **Step 5:** Commit `routes/aop.js tests/aop-routes.test.js server.js` — "AOP: API, scoped by store".

### Task 5: The page

**Files:** Create `public/aop.html`; Modify `public/js/nav.js` (add `['/aop', 'AOP Tracker', '<path d="M12 2l3 7h7l-5.5 4.5 2 7.5L12 16.5 5.5 21l2-7.5L2 9h7z"/>']` after the Labor row)

Copy the shell, fonts, colours and fetch helpers from `public/labor.html`. No new libraries; trend lines are inline SVG. All text set with `textContent` (tactics are user-typed).

Views, all in the one file, switched by hash:

1. **Area view (`#`)**: period picker; a table of stores: rank, store, GPA (QTD), bonus on pace, one cell per metric showing value and a 1-5 grade chip, and a "what it takes" sentence. Area rank strip above it. When `provisional`, the GPA and bonus carry the word "provisional" and "N% of weight graded".
2. **Store view (`#store/<id>`)**: six metric cards: QTD value and grade, PTD value against this period's goal with "on pace" / "behind by x", a small SVG trend of this period's weeks with the goal as a line, "this week alone" grade, last-pulled date, and "preview, not official" on OTD when `otdPreview`. Below: the what-it-takes sentence, and tactics for focus metrics. A missing value renders the word "waiting".
3. **Goals (`#goals/<id>`)**: a grid, metrics down, periods of the quarter across, plus focus checkbox and tactics per metric; a retention entry for the current week. Units printed beside each input. Save calls `PUT /goals`; server messages are shown inline.
4. **Print**: a "Print store sheet" button on the store view calls `window.print()`; `@media print` hides nav and buttons and fits the store view on one page.

What-it-takes sentence, from `qtd.next`: "<Label> is <value>. <gap> more gets a <grade>, GPA goes to <gpa> and the bonus to $<bonus>." For `dir: 'low'` say "<gap> less".

- [ ] **Step 1:** Build the page.
- [ ] **Step 2: Verify in the browser.** Start the dev server with the preview tool (name in `.claude/launch.json`). With no config row the page must show the "not set up" message. Then, if a local database is available, save the Task 1 invented config through `PUT /api/aop/config` and check: area table renders, a store with no data shows "waiting" in all six cells and no dollar figure, the goals form rejects "62%" with the server's message, print preview is one page. If there is no local database, say so in the report and verify the rendering functions against a hard-coded sample response in the browser console.
- [ ] **Step 3:** Check keyboard focus order and that grade chips do not rely on colour alone (the number is printed in the chip).
- [ ] **Step 4:** Commit `public/aop.html public/js/nav.js` — "AOP: tracker page, goal entry and print sheet".

### Task 6: First load of the real data (nothing committed but the script)

**Files:** Create `scripts/aop-seed.js`; Modify `.gitignore` (add `reference/aop-*`)

`node scripts/aop-seed.js <folder-with-workbooks> <out.json>` reads each `*AOP*.xlsx` with the workbook library `scripts/labor-plan-seed.js` already uses. Per sheet (skip `Calculator` and `SAMPLE*`): store id = the first five- or six-digit number in the sheet name or cell `F2`, normalised; period goals from `C..F` of rows 12 (win), 18 (otd), 24 (retention), 30 (col_var), 36 (cos_var); focus from `K` of rows 10, 16, 22, 28, 34; tactics = the non-empty `B` cells in the three rows after each. Only periods in Q1 (1-3) are written. A goal is kept only when plausible in scorecard units: win and retention 20..100, otd 8..40, variances -10..10. Everything else goes to a `skipped` list printed to the console with store, metric and the reason. Output: `{year: 2027, goals:[…]}`. The script contains no real numbers.

- [ ] **Step 1:** Test `tests/aop-seed.test.js` on the pure `rowsFromSheet(name, cells)` export with invented cells: keeps an in-range goal, skips a dollar-sized variance (e.g. 400) with a reason, finds the id in a name like `"12345 Anytown"` and in `F2` like `"Anytown 12345"`, returns nothing for a blank template sheet.
- [ ] **Step 2:** Fails, implement, passes.
- [ ] **Step 3:** Commit `scripts/aop-seed.js tests/aop-seed.test.js .gitignore` — "AOP: workbook to goals import file".
- [ ] **Step 4 (session owner, not a subagent):** write the real 2027 config to `reference/aop-2027-config.json` from the policy PDF, run the seed against Harold's Downloads folder into `reference/aop-2027-goals.json`, confirm `git status` shows neither file, and after deploy load both through `PUT /api/aop/config` and `POST /api/aop/goals/import` signed in as an admin. Report the skipped list to Harold.

### Task 7: Finish

- [ ] `npm test && npm run preflight`; paste the output in the report.
- [ ] Session owner reads the full diff against the policy PDF and confirms no real threshold, weight, bonus amount, goal or GM name is in it. `git grep -n -E "\$[0-9],?[0-9]{3}" -- services/aop-* routes/aop.js public/aop.html scripts/aop-seed.js tests/aop-*` returns nothing.
- [ ] Whole-branch review, then hand to Harold.
