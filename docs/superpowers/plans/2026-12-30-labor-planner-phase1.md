# Labor Planner — Phase 1 (plan upload and pre check) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A coach opens `/labor`, sees each of their stores' HotSchedules target for a fiscal week already worked out, edits forecast / DaaS % / scheduled labor, and ticks Approved; a reviewer uploads the quarterly plan and sees who is not done.

**Architecture:** Pure maths in `services/labor-math.js`; a header-driven workbook parser; a small `labor-db.js` next to `frs-db.js`; one router `routes/labor.js` that composes them and scope-checks with `frs-access`; one static page. Nothing is computed in SQL and nothing from the workbook is stored except the per-store plan numbers.

**Tech Stack:** Node/Express, Postgres (`pg` via `services/db.js#getPool`), `xlsx` (already installed), Jest + supertest, plain HTML/JS.

**Spec:** `docs/superpowers/specs/2026-12-30-labor-planner-design.md`

## Global Constraints

- **Public repo.** No real store number, person, wage or plan value in code, tests, fixtures or docs. Test stores are `000001`…; constants in tests are made up.
- The four shift constants (`B`, `T`, `K`, `C`) live in `labor_settings`, never in code.
- RGM dollars are never read, stored or sent to the browser.
- The user is always `req.session.user`; store scope is `access.storesFor(user, assignments)`. Plan upload is `access.canUpload(user)`.
- Every db function is a no-op (`null` / `[]`) when there is no pool, like `frs-db.js`.
- Money is computed in full precision; rounding is display only.
- Not in this phase: contacts and sending (phase 2), post check and freeze (phase 3). The page shows no Post toggle and no Send button yet.
- Stage file by file; never `git add -A`. Do not touch `routes/auth.js` (someone else's uncommitted change).

## Review Focus

1. A store in scope with **no plan row** for the period: row shows "No plan loaded", no target, no crash, cannot be approved.
2. **No shift constants saved** for the period: same as no plan — never a target computed with zeros.
3. **Fewer than four FRS weeks** (or none): suggestion uses what exists and reports the count; with none it falls back to plan weekly sales.
4. **FRS percent units**: `of1_labor_pct` may arrive as `1.5` or `0.015`. The suggestion normalises to a percent using the same row's `crew_pct` (`> 1` means whole percents).
5. A coach `PUT`s a store **outside their scope**, or a week that has already started: 403 / 409, nothing written.

---

### Task 1: Target maths

**Files:** Create `services/labor-math.js`; Test `tests/labor-math.test.js`

**Interfaces — Produces:**
- `target(plan, settings, sales, daasPct) -> { team, daas, crew, shift, ham, offset, total } | null` — `plan = { crewPct (fraction), hamDollars, offsetDollars, shiftHoursAdj, shiftRate }`, `settings = { base, threshold, step, subtract }`, `daasPct` in percent (1.5 = 1.5%). `total` is the HotSchedules target = team + shift + ham + offset − daas. `shift = ((sales < threshold ? base : base + (sales − threshold)/step) + shiftHoursAdj − subtract) × shiftRate`. Returns `null` if plan or settings is missing or `sales < 1`.
- `ladder(plan, settings, sales, daasPct, stepDollars = 500, each = 2) -> [{ sales, target }]`
- `suggest(weeks, planRatio = 1) -> { forecast, daasPct, weeksUsed }` — `weeks = [{ netSales, of1Pct, crewPct }]`; averages only weeks with `netSales > 0`; `forecast = avg × planRatio`; `{ forecast: null, daasPct: null, weeksUsed: 0 }` when empty.
- `status(row) -> 'no_plan' | 'needs_schedule' | 'over' | 'ready' | 'approved'` — `row = { target, scheduled, approvedAt }`.

- [ ] Tests (made-up numbers): with `plan = { crewPct: 0.12, hamDollars: 700, offsetDollars: 50, shiftHoursAdj: 10, shiftRate: 15 }`, `settings = { base: 100, threshold: 6000, step: 500, subtract: 70 }`: `target(plan, settings, 10000, 2)` → team 1200, daas 200, crew 1000, shift (100+8+10−70)×15 = 720, total 2470; `sales 5000` uses base only → shift 600; missing settings → `null`; `sales 0` → `null`. `ladder(..., 10000, 2)` has 5 rows, middle row `{ sales: 10000, target: 2470 }`, first `sales: 9000`. `suggest` of `[{10000,1.5,17},{12000,2.5,18}]` → forecast 11000, daasPct 2, weeksUsed 2; fraction units `[{10000,0.015,0.17}]` → daasPct 1.5; `planRatio 1.1` scales forecast only; `[]` → nulls. `status`: null target → `no_plan`; scheduled null → `needs_schedule`; scheduled > target → `over`; approved only counts when scheduled is set.
- [ ] Run `npx jest tests/labor-math.test.js` — fails (module missing). Implement. Run — passes.

### Task 2: Plan workbook parser

**Files:** Create `services/parsers/labor-plan-parser.js`; Test `tests/labor-plan-parser.test.js`

**Interfaces — Produces:** `parsePlanFile(filePath) -> { rows, periods, storeCount, warnings }`; `rows = [{ year, period, storeId, planWpra, crewPct, hamDollars, offsetDollars, shiftHoursAdj, shiftRate }]`; `periods = [{ year, period, stores }]`. Throws `Error('No labor plan sheet found')` / `Error('No period blocks found')`.

Rules the parser must follow:
- Sheet: the one whose name matches `/seasonal/i`. Read with `XLSX.readFile(path, { sheets: [name] })` after a cheap `bookSheets: true` pass, so the 40 other sheets are never parsed. Cached values only (`cell.v`).
- Header row = first row (of the first 8) whose column A is exactly `STORE`; group titles are the rows above it. Data rows = below it where column A normalises with `normStoreId`.
- Per-store columns, first exact header match: `Open Hours`, `Add if RBD`, `Subt Loomis`, `RGM Hrs`, `HAM Hrs`, `SHIFT` (the wage; not `SHIFT $`/`SHIFT %`/`Shift Hrs`). `shiftHoursAdj = open + rbd + loomis − rgmHrs − hamHrs`; `shiftRate = SHIFT`. Blank cells count as 0 except `SHIFT`, which must be a positive number or the store is skipped with a warning.
- Period block: a column whose group title matches `/Period\s+(\d+).*Labor Plan/i` and whose header is `CREW %`. Within the following 12 columns (before the next block): `HAM $` → hamDollars, header starting `Add Mgt` → offsetDollars (blank = 0). Looking left up to 6 columns: header `WPRA` → planWpra; header `/^(\d{4}) Plan$/` → year. A block with no year found is skipped with a warning.
- `RGM $` is never read.

- [ ] Test builds a synthetic workbook in a temp dir with `XLSX.utils.aoa_to_sheet` (two stores, a `Period 13` block under `2026 Plan` and a `Period 1 2027 Labor Plan` block under `2027 Plan`, columns deliberately in a different order/position than any real file, plus a decoy sheet and decoy `SHIFT $` column) and asserts the exact rows, that `periods` is `[{2026,13,2},{2027,1,2}]`, that no key named like `rgm` exists on a row, that a store with blank `SHIFT` is skipped with a warning, and that a workbook without the sheet throws.
- [ ] Run — fails. Implement. Run — passes.

### Task 3: Tables and queries

**Files:** Create `services/labor-db.js`; Modify `server.js` (call `initLaborDB()` right after `initFrsDB()`); Test `tests/labor-db.test.js`

**Interfaces — Produces:**
- `initLaborDB()`
- `savePlan(rows, by)` — one transaction; deletes each `(year, period)` present, inserts rows.
- `getPlan(year, period) -> { [storeId]: planRow }`; `getPlanPeriods() -> [{ year, period, stores, loadedAt }]`
- `saveSettings(year, period, { base, threshold, step, subtract })`; `getSettings(year, period) -> settings | null`; `latestSettings() -> settings | null`
- `getWeekRows(weekStart) -> { [storeId]: { forecast, daasPct, schedDollars, approvedBy, approvedAt, updatedBy } }`
- `saveWeekRow(weekStart, storeId, { forecast, daasPct, schedDollars }, by)` — upsert; a key that is `undefined` is left alone, `null` clears it; always clears `approved_*`.
- `setApproved(weekStart, storeId, by | null)`
- `getSalesHistory(storeIds, fromWeek, toWeek) -> [{ storeId, weekStart, netSales, of1Pct, crewPct }]` from `frs_values` (`row_type = 'store'`, keys `net_sales`, `of1_labor_pct`, `crew_pct`).

Tables: `labor_plan (fiscal_year, period, store_id VARCHAR(6), plan_wpra, crew_pct, ham_dollars, offset_dollars, shift_hours_adj, shift_rate NUMERIC, loaded_by, loaded_at, PK(fiscal_year, period, store_id))`; `labor_settings (fiscal_year, period, base, threshold, step, subtract NUMERIC, PK(fiscal_year, period))`; `labor_week (week_start DATE, store_id VARCHAR(6), forecast, daas_pct, sched_dollars NUMERIC NULL, approved_by, approved_at, updated_by, updated_at, PK(week_start, store_id))`.

- [ ] Test (no pool, as `frs-db.test.js` does): every reader returns `{}` / `[]` / `null`, every writer resolves without throwing.
- [ ] Implement; `node -e "require('./services/labor-db')"` loads; test passes.

### Task 4: API

**Files:** Create `routes/labor.js`; Modify `server.js` (`app.use('/api/labor', …)`, `app.get('/labor', …)` like `/frs`); Test `tests/labor-routes.test.js`

**Interfaces — Consumes:** Tasks 1–3, `frs-db.getAssignments`, `frs-access`, `frs-week`.
**Produces:**
- `GET /api/labor/week/:weekStart` → `{ week, editable, canUpload, planLoaded, stores: [{ storeId, storeName, areaCoach, forecast, forecastSuggested, forecastEdited, daasPct, daasSuggested, daasEdited, weeksUsed, history: [{ weekStart, label, netSales }], scheduled, target: parts|null, ladder, status, approvedBy, approvedAt }], notDone: [{ coach, stores, needsSchedule, notApproved }] }`. `:weekStart` omitted via `GET /api/labor/week` → redirects logic to the week containing today + 7 days. `editable` = week has not started (Eastern today < weekStart). `notDone` only for reviewers.
- `PUT /api/labor/week/:weekStart/store/:storeId` body `{ forecast?, daasPct?, scheduled? }` — numbers ≥ 0 or `null` (reset to suggestion); 403 out of scope; 409 when not editable; 400 on anything else.
- `POST /api/labor/week/:weekStart/store/:storeId/approve` body `{ approved: boolean }` — 409 unless status is `ready`/`over`/`approved`.
- `POST /api/labor/plan/preview` (multipart `file`) → `{ periods, storeCount, notInAlignment: n, missingFromPlan: n, sample: rows.slice(0,5) without planWpra… }`, `warnings`, `settings: latestSettings()`.
- `POST /api/labor/plan` (multipart `file`, fields `base, threshold, step, subtract`) → saves plan and the settings for every `(year, period)` in the file. All four must be positive numbers.

Suggestion window: the four fiscal weeks ending two weeks before `weekStart` (`weekStart − 35d … weekStart − 14d`). `planRatio` = planWpra(planned period) ÷ planWpra(period of the newest history week) when the periods differ and both rows exist, else 1. With `weeksUsed = 0`, forecast suggestion = planWpra, DaaS suggestion = null (row is "needs DaaS %" — target computed with 0 is wrong, so no target).

- [ ] Tests (mocks like `frs-routes.test.js`): coach sees only own stores; target numbers equal `labor-math.target` for the fixture; store without plan → `status: 'no_plan'`, `target: null`; no settings → same; fewer than four weeks → `weeksUsed` reported; no weeks → forecast = planWpra and `target: null` until DaaS is typed; PUT out of scope → 403 and `saveWeekRow` not called; PUT on a started week → 409; PUT `{ forecast: -1 }` → 400; approve with no schedule → 409; upload by a coach → 403 and no file parsed; plan POST with a zero constant → 400; `rgm` appears nowhere in any response body.
- [ ] Run — fails. Implement. Run — passes. `npm test` all green.

### Task 5: The page

**Files:** Create `public/labor.html`; Modify the sidebar nav in `public/frs.html` and `public/dashboard.html` (add the Labor item under Modules, same markup).

Copy the shell, sidebar, `/api/auth/me` bootstrapping and logout from `frs.html`. Behaviour as approved in the mockup: week nav (‹ ›), four summary tiles, one row per store (forecast input, DaaS % input, target $ and %, scheduled input, vs-target pill, Approved tick), pencil on edited values with a reset control, click a store → panel with breakdown, sales ladder, and the weeks behind the forecast. Reviewers: stores grouped under a coach heading with a coach total, a "Not done" strip from `notDone`, and an "Upload plan" control that previews then confirms with the four constants. A started week renders read-only. All user-supplied text goes in with `textContent`.

- [ ] Start the dev server with preview tools, load `/labor`, check console and the rendered table.

### Task 6: Local parity check

**Files:** Create `scripts/labor-parity.js` (reads a plan workbook path, a sheet name and the four constants from argv; never writes; prints per-store `|P.AI target − workbook row 20|` and the max).

- [ ] Run against the real filled checker tab on this machine; max difference must be < $1. Report the result; commit only the script.

---

## Self-review notes

- Spec items deliberately left for later phases: contacts/sending, post, freeze, pacing. Store panel omits contacts until phase 2.
- The phone layout is CSS only (rows stack under 700px), checked in Task 5.
