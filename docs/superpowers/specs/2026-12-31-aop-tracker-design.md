# AOP Tracker: design

Date: 2026-12-31. Stage 1 of 3.

## Why

Area coaches set AOP goals for each store in a workbook, then find out how the
store graded only when the period or quarter closes. Harold wants them to see it
while there is still time to change the result: each store's goals, its
scorecard grade week by week, and the quarterly bonus it is on pace for.

RGMs do not log in to P.AI. Whatever a coach sees has to be easy to carry to the
RGM.

## Confidentiality (a hard constraint)

This repo is public. The 2027 scorecard and bonus policy is marked not for
circulation. So:

- Tier thresholds, weights, bonus amounts, AOP goals and GM names live in the
  database only. None of them appear in committed code, tests, fixtures, docs,
  or this spec.
- The grading code takes the scorecard table as an argument. Tests use invented
  tiers.
- The first load of the scorecard table and the AOP workbooks is a one-off
  script that reads from a path outside the repo (or the gitignored
  `reference/` folder) and writes to the database.
- Stage files one by one. Never `git add -A`.

## Goals

1. A new module, "AOP Tracker", at `/aop`, in the shared nav list.
2. For every store in the viewer's scope: the six scorecard metrics, each with
   its actual, its 1 to 5 grade, the weighted GPA, and the bonus that GPA earns.
   Shown for each week of the current period, period to date, and quarter to
   date. The quarter-to-date grade is the one that pays.
3. AOP goals per store per period, with actual against goal: ahead, on pace or
   behind the glide path the coach set.
4. A "what it takes" line per store: the smallest move on one metric that lifts
   the grade into the next bonus band, and what that is worth.
5. Rankings: stores inside an area, areas inside a region, by GPA and by metric.
6. A one-page store sheet that prints cleanly, for the coach to hand to the RGM.
7. Freshness: each number shows when it was pulled. A metric with no data shows
   "waiting", is left out of the GPA, and the GPA and bonus are marked
   provisional with the share of weight that is actually graded.
8. An entry screen where a coach types or corrects AOP goals, and (until the
   feeds exist) retention.

## Non-goals for stage 1

- The Wednesday Hutlink CSR pull (stage 2, after Harold shows the steps).
  Until then OTD shows the velocity/FRS figure marked "preview, not official".
- Retention feed and the tenure-based partner bonus (stage 3, on upload).
- A weekly email to coaches.
- RGM logins.
- Store types with different weights. Every store uses the one 2027 table.

## Anti-goals

- A bonus figure that looks final when a metric is missing.
- A blank counted as zero.
- A second place where a number is computed differently from FRS Review.

## What exists today

- Stores and who coaches them: `store_assignments`. Scope rules:
  `services/frs-access.js` (deny by default).
- FRS, weekly, per store: `frs_values`, keys in `services/frs-metrics.js`.
  Sales growth, COS variance, labor variance to plan and an OTD figure are all
  there.
- Win Score: `smg_win_scores`, one row per store per period end, overwritten
  through the period. No week-by-week trail. Read helper:
  `frs-db.getWinScores`.
- Velocity: `velocity_daily_records`, daily.
- Fiscal periods: `services/fiscal-calendar.js`. No quarter helper.
- An unrelated `services/scorecard.js` already exists (the morning brief
  rollup). The new module is named `aop` everywhere to stay clear of it.

## Approaches considered

1. **Compute on read (chosen).** Store only what P.AI does not already hold;
   work the grades out from stored actuals each time the page loads. One
   grading function, nothing to drift out of sync, and a policy change is a
   config edit that re-grades history at once.
2. **Nightly job writes grades to a table.** Faster page, but a second copy of
   the truth that goes stale when a late FRS load or a threshold change lands.
   Not needed at this size (a few hundred stores, six metrics).
3. **Extend FRS Review with grade columns.** Least new surface, but FRS Review
   is one week at a time and has no home for goals, quarter totals, bonus or
   the print sheet.

## Design

### Metric mapping (builder's calls unless marked)

| Scorecard line | Stage 1 source | Rollup across weeks |
|---|---|---|
| Sales growth | FRS net sales and LY sales | sum sales / sum LY sales |
| COS variance | FRS `cos_var_pct` | weighted by net sales |
| COL variance | FRS `total_labor_var_pct` | weighted by net sales |
| OTD | preview: FRS `otd`; official: CSR (stage 2) | weighted by orders |
| WIN | `smg_win_scores` | weighted by survey count |
| Retention | manual entry (stage 3 feed) | latest value |

Never average weekly percentages; rebuild from the sums, as
`services/scorecard.js` already does.

Sign convention follows FRS: unfavourable variance is negative. Hitting a
threshold exactly earns that grade. For OTD lower is better.

Before writing the grader the builder must look at one real FRS week load and
confirm: whether `frs_values` rows are weekly or period to date, the sign of
both variance columns, and that the stored Win Score is the figure the policy
grades. If any of these does not match, stop and report.

### Storage (new)

- `aop_config`: one JSON row per fiscal year: metrics, weights, tiers,
  direction, bonus bands, and which periods make each quarter. Quarter map
  defaults to P1-3, P4-6, P7-9, P10-13, matching the labor plan files; it is a
  setting, not code.
- `aop_goals`: store, year, period, metric, goal, focus flag, tactics text,
  updated by, updated at.
- `aop_actuals`: store, week start, metric, value, weight (surveys, orders),
  source, pulled at. Holds what has no weekly home today: retention, and later
  CSR OTD.

Tables are created with `CREATE TABLE IF NOT EXISTS` in an `initAopDB`, called
from `server.js` beside the others.

### Code

- `services/aop-grade.js`: pure. `grade(value, metricConfig)`,
  `gpa(grades, config)` (skips missing metrics, returns coverage),
  `bonus(gpa, config)`, `nextStep(actuals, config)` for the "what it takes"
  line, `pace(actual, goal, direction)`.
- `services/aop-data.js`: reads FRS, Win Score, actuals and goals for a set of
  stores and a date range; returns week, period and quarter figures.
- `routes/aop.js`: all behind `requireAuth`; store lists go through
  `frs-access`. Goal edits: area coach for own stores, and above.
- `public/aop.html`: area view (table of stores, GPA, bonus, rank), store view
  (six metric cards with weekly trend and goal line, what-it-takes, tactics),
  print stylesheet for the store sheet, goal entry form. Follows the look of
  `labor.html`.
- `scripts/aop-seed.js`: loads the scorecard table and the AOP workbooks from a
  path given on the command line. Loads only goals already in scorecard units;
  dollar-denominated or malformed goals are reported and left for the entry
  screen. Stores come from `store_assignments`; store ids are normalised to
  six digits.

### Tests

Jest, invented tiers: grade boundaries in both directions, GPA with a missing
metric and its coverage, bonus bands at their edges, next-step picks the
cheapest move, weighted rollups, scope (a coach cannot read or edit another
coach's stores).

## Calls made after review (builder's, not Harold's)

- **Weeks** come from `services/frs-week.js`; periods from
  `fiscal-calendar.js`.
- **Sales growth** uses FRS `net_sales` and `ly_sales` directly. The "never
  average an average" rule is borrowed from `services/scorecard.js`; its
  velocity-based method is not.
- **Win Score week trail (corrected during the build).** Win Score is not
  stored per week anywhere: `smg_win_scores` keeps one period-to-date row per
  store per period and overwrites it, and FRS Review overlays it at read time.
  So a period's Win is that period's row; quarter to date weights the period
  rows by survey count (a zero or missing count weighs 1). After each
  successful Win Score pull, that week's reading is saved to `aop_actuals`
  (`snapshotWin`), so the weekly trend builds from the first pull onward and
  cannot be rebuilt for earlier weeks. A week with no snapshot shows
  "waiting".
- **OTD preview** uses FRS `otd`, which is period to date. It is shown as
  such and not blended across weeks: a period's figure is its latest week,
  and the quarter weights periods by guest count (equally when any count is
  missing). The CSR figure in stage 2 is a true weekly number and replaces it.
- **FRS weeks.** The top-block FRS rows are taken to be one fiscal week each,
  per the FRS Review design. Confirm against the first real load.
- **Units.** Whole percents everywhere (62 means 62%).
- **Weekly grade** is labelled "this week alone" and is for direction only.
  Period to date and quarter to date are graded on rolled-up figures; only
  quarter to date carries a bonus figure.
- **Glide path.** The goal for a period is the number the coach entered for
  that period. Pace compares period-to-date actual with it and shows the gap
  in the metric's own unit: at or better is "on pace", otherwise "behind by
  x". No interpolation inside a period.
- **What it takes** works on quarter-to-date figures: for each metric, the
  quarter-to-date value needed for the next grade; pick the one whose GPA gain
  crosses a bonus band with the smallest relative move. It states the target
  and the gap, not a forecast of remaining weeks.
- **Bonus** in stage 1 is the performance bonus from GPA alone, with the
  policy's floor. No tenure or other gate.
- **Goal units.** The entry screen accepts scorecard units only (percent
  variance, minutes, percent). Dollar goals from the workbooks are not
  converted.

## Left to the builder

Layout details, chart style (reuse what `labor.html` does), exact JSON shapes.

## Open, not blocking

- None. Harold confirmed Q1 = P1-P3 on 2026-12-31.
