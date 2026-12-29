# FRS Review in P.AI — design

Date: 2026-12-28. Status: awaiting Harold's approval.

## Intent

Each week the territory reviews the FRS report in a shared Excel workbook: one
tab per fiscal week, outlier cells coloured by hand, and the responsible coach
explains each one in a cell comment. About 20 people write 500 to 1,000
comments a period this way.

It works, but the history is trapped. Last week's explanation for a store's COS
variance is in another tab, last period's is in another file, and nobody can
see that the same store gave the same reason four weeks running.

This moves that review into P.AI: the week's numbers load, P.AI marks the
outliers, coaches answer them, and every comment is kept against the store and
metric so the history reads week over week and period over period.

## Goals

- A week of FRS numbers is loaded once and everyone sees it, scoped to their
  own stores.
- P.AI flags outliers by threshold when the week loads. Reviewers add or clear
  flags by hand.
- A coach can see exactly what is waiting on them and answer it, on a phone.
- For any store and metric, the value, flag and comments for previous weeks
  and periods are one click away.
- Win Score, Hut Bot, OTD and speed sit next to the FRS numbers, as they do in
  the workbook.
- Reviewers can add columns for a period (Labor Checker, Safety Culture, HR
  Workshop and the like) and people fill them in.
- The comments already in the P11, P12 and P13 workbooks become the starting
  history.

## Non-goals (first version)

- ~~Pulling the FRS report automatically.~~ Brought in on 2026-12-29 at Harold's
  request: the previous week's FRS is pulled from One Data Source on Tuesday at
  about 9 a.m. Eastern, through the puller that already fetches the DBS report.
  Upload stays as the fallback. Speed (HutLink) and the Hut Bot on-time % are
  still uploads.
- The workbook's side tabs: bank deposits, I-9s, HR workshop lists, focus
  stores, PTD and QTD rollups.
- Reminders sent automatically on a schedule, reminders by email, AI-written
  comments or summaries, export back to Excel. (Reminders a reviewer sends by
  hand go through the tracker; see Tracker follow-ups.)
- Flags or comments on total rows (area, region, territory). Totals are shown,
  not discussed.

## Anti-goals

- A comment is never lost: not on re-upload, not when a threshold changes, not
  when a flag is cleared.
- A coach never sees or comments on stores outside their scope.
- **This repo is public.** No real person's name, store comment, I-9 row or
  export file goes into the spec, code, fixtures or tests. Fixtures are
  synthetic. Imported history goes to the database only.

## Constraints

- Node/Express, Postgres through `services/db.js` (tables created with
  `CREATE TABLE IF NOT EXISTS` in the init function), static HTML pages in
  `public/` with no build step, Jest in `tests/`. `xlsx` is already installed
  and used by every parser.
- Auth and scope already exist: `middleware/auth.js` (`requireAuth`,
  `requireRole`), roles `vp`, `rdo`, `area_coach`, scopes on the roster in
  `routes/auth.js`, store ownership in the `store_assignments` table.
- The fiscal week runs Tuesday to Monday (`fiscalWeekBounds` in
  `services/intel-fourth.js`); periods come from `services/fiscal-calendar.js`.
- Before telling Harold it is ready: `npm test && npm run preflight`.

## Approaches considered

1. **P.AI flags by threshold, reviewers adjust. Chosen by Harold.** Flagging
   in the workbooks is described as a weekly judgment, but in P13W3 flagged and
   unflagged values separate cleanly on seven of ten metrics, so a rule does
   most of the work and a person handles the rest.
2. **Hand-flagging only.** Matches today's habit but keeps about 150 clicks a
   week that the numbers can do.
3. **No flags, comment on anything.** Simplest, but nothing shows what is
   still unanswered, which is the point of the yellow cells.

## What gets built

### Pages

One new page, `/frs`, with a card on the dashboard. Three views of the same
week:

- **Week sheet.** The workbook layout: a week picker, the top block (sales,
  labor, COS) and the bottom block (guest checks, delivery, promo, cash),
  stores grouped under their area coach with the file's total rows. Flagged
  cells are coloured by status. Clicking any store cell opens the cell panel.
- **Open items.** A plain list of the flags waiting in the viewer's scope:
  store, metric, value, a comment box. The one that must work on a phone.
  Everyone lands on the Sheet with every number, as the FRS is laid out
  (Harold, 2026-12-28); Open items is one tap away.
- **Tracker follow-ups** (added 2026-12-28 at Harold's request). A reviewer can
  turn a flag into a tracker follow-up for that store's area coach, or send one
  follow-up per coach listing how many items are waiting for the week. The
  follow-up is a row in RC Tracker's `follow_ups` table, the same one
  `routes/tracker.js` writes, with `source: 'frs'` and a due date. The reminder
  texts are sent by RC Tracker's existing engine; P.AI sends no text itself.
  When the coach answers the flag (or has nothing left waiting for the week),
  the follow-up is marked done. Nothing is created without a reviewer pressing
  the button.
- **Cell panel.** For one store and metric: this week's value, flag status,
  the comment thread, and below it the same store and metric for earlier
  weeks, newest first, across period boundaries, each with its value, status
  and comments.

```
P13 W3   [< week >]   View: Sheet | Open items (12)        Scope: my region
--------------------------------------------------------------------------
Area coach A        Net Sales  ...  RGM Hrs  Labor Var  COS Var  ...
  S0xxxxx - Store 1    20,377  ...   [36.0]     1.66    [-1.38]
  S0xxxxx - Store 2    17,874  ...    53.7     [-1.20]   -0.22
  Area total          153,264  ...

[36.0] yellow = waiting   green = answered   grey = closed
```

### Flag lifecycle

A flag is one store, one metric, one week. It has an origin (`auto` or
`manual`) and a status:

- **waiting** — flagged, no comment yet (the workbook's yellow).
- **answered** — at least one comment (the workbook's greens and blue).
- **closed** — a reviewer accepted the answer. A reviewer can reopen it.
- **cleared** — a reviewer removed an auto flag. Kept as a row so re-loading
  the week does not flag it again.

Commenting on an unflagged number is allowed (the workbooks have 5 to 40 of
these a week); it creates a manual flag that starts at answered. Replies are
further comments on the same flag, in time order.

### Who can do what

| | Area coach | Region coach (rdo) | VP | Admin |
|---|---|---|---|---|
| See | own stores | own region | territory | as role |
| Comment, fill manual columns | own stores | own region | territory | |
| Add, clear, close, reopen flags | | own region | territory | |
| Upload a week, add period columns | | yes | yes | |
| Edit thresholds | | | | yes |

Scope is enforced on the server from the session user, never from the request.
"Admin" is the `admin` flag on the roster user, not a role, so thresholds are
gated on that flag rather than with `requireRole`.

### Thresholds

A settings screen, backed by a table, one row per metric: direction, value,
on or off. Seeded from what P13W3 shows (builder's call to round these):

| Metric | Flag when |
|---|---|
| RGM hours | below 47 |
| Total labor variance % | below -0.5 |
| COS variance % | below -1.0 |
| Discount % | above 1.2 |
| Cancel unmade % | above 1.4 |
| Cancel made % | above 1.8 |
| Allowances % | above 1.85 |
| Miles changed | above 1 |
| Customer refund $ | above 30 |
| Cash over/short $ | beyond ±25 |

Changing a threshold affects weeks loaded afterwards. It does not rewrite
flags on weeks already loaded.

### Loading a week, and loading it again

Uploading the FRS export for a week stores every value and then applies the
thresholds. Loading the same week again replaces the values and reconciles:

- a new breach gets a waiting flag;
- an auto flag that is still waiting with no comments, and no longer breaches,
  is removed;
- anything with a comment, anything manual, anything closed or cleared is left
  exactly as it is.

### Sources

| Data | First version | Notes |
|---|---|---|
| FRS report | Upload of the weekly export | P.AI signs in to the same system for other reports, but `services/intel-ods.js` has no FRS report and the pull is untested. Automatic pull is a follow-up, not a guess in this build. |
| Win Score | Read from `smg_win_scores` | Latest score on or before the week's end, the rule `routes/intel.js` already uses. The table is keyed on period end, so the same score repeats across a period's weeks. |
| Hut Bot | Upload of the routines summary | Checked: the nightly run keeps only late and missed items as `intel_flags`; on-time % is parsed on the manual CSV path and dropped. The upload stores on-time % per store as an FRS value. |
| OTD and speed | Upload of the speed export | `velocity_daily_records` already holds make time, production time and % under 15 per store, but not average delivery time, % under 30 or % over 45, so it cannot stand in for this report. Columns seen: average delivery time, % under 30, % over 45, production under 15, average OTD, average make time, keyed by store number. |
| Period columns | Typed in | A reviewer adds a column for a period (label; text, number or yes/no). |

Every upload records who loaded it, when, and the file name, and the sheet
shows that under the week, as the workbook's source notes do today.

### Reading the files

Metrics are identified by **header text, not column letter**. The same letter
means different things in the two blocks (V is labor variance on top and
discount % below) and labels move between weeks (one column is "Forgot to
Clock Out" some weeks and "ATMG $" others; another is "Avg Make Time" or
"Turn % < 1"). The parser finds each block by its header row ("Net Sales"
starts the top block, "Count" the bottom), maps header text to a metric key
through an alias list, and keeps any header it does not recognise as its own
metric rather than dropping it. Store rows are the ones whose first cell
starts with `S0` and five digits; stores match on the six-digit number.

Store ids arrive in three shapes (`S039xxx` from FRS, `1P039xxx` from Win
Score, bare digits elsewhere) and there is no shared normaliser. Every FRS
source goes through one function that reduces an id to the form
`store_assignments.store_id` holds. This matters more than it looks:
`visibleStores` in `services/rc-scope.js` denies on a mismatch, so a wrong key
hides a store silently. A test covers each shape.

Fiscal year, period and week come from `getCurrentFiscalPeriod` in
`services/fiscal-calendar.js` (it takes a `Date`; the table runs through
FY2030). The import needs the inverse, period and week to a start date, which
is a few lines over `FISCAL_PERIODS`.

### Data

Five tables, names the builder's call:

- **week loads** — fiscal year, period, week, week start date, source, file
  name, loaded by, loaded at.
- **values** — week, row type (store, area, region, territory), row key,
  metric key, number or text. One row per cell.
- **metrics** — metric key, label, block, sort order, source, threshold
  direction and value, on/off, and for period columns the period they belong
  to and their input type.
- **flags** — week, store, metric, origin, status, who and when for each
  change. Unique on week + store + metric.
- **comments** — flag, author, body, written at, and whether it was imported.

### Importing P11 to P13

A one-off script run from Harold's machine against the database, reading the
three workbooks from a local path that is never committed. It has a dry run
that prints counts by week and status and writes nothing.

- Values for each week tab are imported so the history shows numbers.
- Comment text, author and timestamp come from the threaded-comment parts
  inside the xlsx (`xl/threadedComments`, `xl/persons`); the plain comment
  objects only carry an id. Replies keep their order.
- Status comes from the cell fill: yellow is waiting, light green, dark green
  and light blue are answered. A comment on an uncoloured cell is a manual,
  answered flag.
- Author display names are matched to roster usernames; a name that does not
  match is kept as text.
- Expected size: about 2,400 comments across 11 week tabs.

## Decided by Harold

- It lives in P.AI as its own FRS section.
- P.AI flags, people adjust.
- Comments are tracked week over week and period over period.
- Win Score and the other outside measures sit alongside the FRS numbers.

## Claude's calls (not yet confirmed by Harold)

- Whole territory, each person scoped to their own stores.
- Upload first for FRS, speed and Hut Bot; automatic pull later. That is three
  files a week, the same three pasted into the workbook today.
- Three working statuses; dark green and light blue both import as answered.
- Region coaches and the VP are the reviewers; area coaches comment.
- Thresholds are one set for everyone and admin-only to edit.
- Side tabs, scheduled reminders and Excel export are out of the first version.
- Follow-ups are made by hand by a reviewer, never automatically, so nobody is
  texted by an upload.
- Period columns can be filled by anyone who can comment on that store.

## Left to the builder

- Table and route names, the alias list, exact seed thresholds.
- Page layout within the existing P.AI look (`public/styles.css`).
- A synthetic FRS fixture. Harold needs to supply one untouched weekly export
  so the parser is written against the real shape; it stays off the repo.

## Tests

Jest, synthetic fixtures only: the parser on a two-block sheet with a moved
label; the threshold rule in each direction; re-load reconciliation (each of
the three cases above); status transitions; scope (an area coach cannot read
or comment on another area's store; a region coach cannot close a flag in
another region); the import's status-from-colour mapping.
