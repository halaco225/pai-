# Labor Planner in P.AI — design

Date: 2026-12-30. Status: awaiting Harold's approval.

## Intent

Each week every area coach fills in a copy of the "DM Sales & Labor Plan"
workbook. Before the week (the pre check) they type, per store, a sales
forecast, a DaaS %, and the labor % they scheduled; the workbook looks up the
quarterly labor plan and shows a HotSchedules target and how far the schedule
is over or under it. After the week (the post check) they retype the same grid
with actual sales, actual DaaS % and actual labor %, then paste the result by
hand into a week-by-week tally.

Almost everything they type is something P.AI already has or can work out.
This moves the checker into P.AI so a coach opens one page, sees each store's
target already worked out, adjusts what they disagree with, sends the targets
to their stores, and after the week sees whether each store hit it without
typing anything.

## Goals

- A coach sees every one of their stores' labor target for the coming week
  with no typing: forecast and DaaS % are suggested, the target is computed.
- Forecast, DaaS % and scheduled labor can each be overridden per store, and
  an override is visibly different from a suggestion.
- The page is simple first: one row per store, one number that matters
  (the HotSchedules target), one colour (over or under). Detail is a click away.
- A coach can text or email a store its target. Store phone numbers and email
  addresses are added once and remembered.
- After the week, the post check fills itself from FRS and HotSchedules, and
  the week-by-week and period-to-date tally fills itself.
- The numbers match the workbook to the dollar for the same inputs.

## Non-goals (first version)

- Building or editing the labor model itself (wage rates, crew-hour model,
  min-wage impact). P.AI reads the model's per-store output; finance still
  owns the workbook that produces it.
- Writing schedules, or pushing anything into HotSchedules.
- Day-by-day or daypart targets. The unit is store × fiscal week, as in the
  workbook.
- Automatic sends on a schedule. A person presses send.
- The offset tracker tabs, min-staff grid and management grid.

## Anti-goals

- A suggested number is never mistaken for a typed one, and a typed number is
  never overwritten by a later suggestion or pull.
- A coach never sees, edits or texts a store outside their scope.
- A text never goes to a number nobody in scope entered, and never goes
  without the sender seeing the exact words first.
- **This repo is public.** The plan workbooks hold wage rates, salaries and
  names. Nothing from them goes into code, fixtures, tests or this spec.
  Plan numbers live in the database only; fixtures are synthetic.

## Constraints

- Builds on FRS Review (`services/frs-*.js`), which is on branch
  `frs-other-file` and not yet on `main`. The planner branches from there.
- Node/Express, Postgres, no build step, plain HTML page like `public/frs.html`.
- Scope comes from `services/frs-access.js` (`storesFor`) — no new permission
  model.
- Fiscal weeks come from `services/frs-week.js`; store ids are six digits.
- The morning brief texts *people* through RC Tracker, which looks the person
  up and checks consent. A store's saved number is not a person RC Tracker
  knows, so store texts go straight from P.AI to Twilio (the unused
  `sendText` in `services/brief-sms.js` is the starting point). Outbound
  only; RC Tracker keeps the inbound webhook. See Sending targets for the
  opt-out rule.
- Email goes through the nodemailer Gmail transport in
  `services/velocity-email.js` (`createTransporter` needs exporting). Mail
  comes from the existing reports address, with the sender's name in the
  body.
- `intel_dbs_metrics.store_id` is raw text; joins go through `normStoreId`.

## How the workbook computes a target

For one store, one week, with forecast sales `S`:

```
Team $      = plan crew % for the period × S          (includes DaaS)
DaaS $      = DaaS % × S
Shift $     = (base hours(S) + store shift-hour adjustment) × store shift rate
                base hours(S) = B                      when S < T
                              = B + (S − T) / K        otherwise
HAM $       = fixed per store per period
RGM $       = fixed per store per period
Offset $    = fixed per store per period
Total target         = Team + Shift + HAM + RGM + Offset
HotSchedules target  = Total − RGM − DaaS
B/(W)                = HotSchedules target − scheduled (pre) or actual (post) hourly labor $
```

RGM cancels out of the HotSchedules target, so P.AI neither reads nor stores
it. HAM and Offset are already weekly dollars in the plan. The workbook does
no rounding; P.AI computes in full precision and rounds only for display.

`store shift-hour adjustment` = Open Hours + Add if RBD + Subt Loomis
− RGM Hrs − HAM Hrs − `C`, all per-store columns in the plan sheet's
"labor model assumptions" block; `store shift rate` is that block's SHIFT
wage column. `B`, `T`, `K`, `C` are four model constants that live inside
the workbook's formula text; they are kept as planner settings in the
database, not in code.
The post check is the same sum at actual sales, so the target re-flexes.
The workbook's lower section — the target at each $500 sales step — is the
same formula run over a range of `S`.

## Approaches

**A. Upload the plan each quarter, compute in P.AI (chosen).** A reviewer
uploads the quarterly plan workbook; P.AI lifts the handful of per-store,
per-period numbers above into a table and does the arithmetic itself.
Costs a small parser and a formula that must be kept equal to the workbook's.
Gives instant recalculation when a coach edits a forecast, and no Excel at
run time.

**B. Keep the workbook as the calculator.** Store the workbook, write inputs
into it and read results out. Rejected: there is no Excel engine on the
server, the files are 40+ sheets with external links, and it would put the
wage tabs on the server for no benefit.

**C. Rebuild the whole labor model in P.AI** from wage rates and transaction
counts. Rejected: that is finance's model, it changes every quarter, and it
needs exactly the confidential inputs this repo must not hold.

Harold handed over the how; A is the builder's pick, for the reasons given.

## The page

`/labor`, one nav item, "Labor". Opens on the coming week for the signed-in
person's stores.

```
Labor · P1 W2 · Jan 5 – Jan 11            [‹ week ›]   [Pre | Post]   [Send targets]

Your area         Forecast $128,400   Target $21,560 (16.8%)   Scheduled $21,900   $340 over

Store        Forecast    DaaS %   Target          Scheduled     vs target
Store A      $17,700     1.4%     $3,094  17.5%   $2,957        $137 under   ›
Store B      $14,600 ✎   2.3%     $2,480  17.0%   $2,610        $130 over    ›
Store C      $29,000     1.3%     $4,410  15.2%   —             needs schedule ›
```

- A suggested value is plain; an edited one carries a pencil mark and can be
  reset to the suggestion.
- Green under, red over, grey when something is missing. Nothing else is
  coloured.
- **Open a store (›)** — the deeper view, in a side panel:
  - the full workbook breakdown (Team, DaaS, Crew, Shift, HAM, Offset, total,
    HotSchedules target), in dollars and %;
  - why the forecast is what it is: the last four weeks' sales and the plan's
    weekly sales for the period;
  - the sales ladder: target at each $500 step around the forecast;
  - the store's week-by-week result this period and period to date;
  - the store's saved contacts.
- **Post** shows the same table at actual sales with actual labor, plus Week
  1–4 and period-to-date columns.
- RDO and VP see the same page grouped by coach, with a total row per coach
  and for the territory; they open a coach to see stores.
- Works on a phone: the store rows stack; the side panel becomes a full page.

## Where each number comes from

| Number | Suggested from | Editable |
|---|---|---|
| Forecast sales | average FRS net sales over the four weeks ending two weeks before the planned week; when the planned week is in a different period from those weeks and both periods have a plan loaded, scaled by plan weekly sales (new ÷ old) | yes |
| DaaS % | average FRS `of1_labor_pct`, same four weeks | yes |
| Plan numbers | uploaded quarterly plan | no (re-upload) |
| Scheduled labor $ (pre) | typed as % or $ in phase 1; pulled from HotSchedules in phase 3 if the report returns future weeks | yes |
| Actual sales (post) | FRS `net_sales` for the week | no |
| Actual DaaS (post) | FRS `of1_labor_pct` × actual sales | no |
| Actual hourly labor (post) | HotSchedules daily actual labor % × daily sales, summed over the week (`intel_dbs_metrics`) | yes, flagged |

With fewer than four weeks loaded, the average uses what there is and says
how many; with none, the plan's weekly sales is the suggestion.

The four weeks stop two weeks back on purpose: the week before the planned
one is still running while coaches plan, and its FRS lands on the Tuesday the
planned week starts. Fixing the window means a suggestion does not change
under a coach after they have sent it.

The pre plan for a store-week freezes when its target is sent, or at the
first request after the week starts, whichever comes first. The post check
compares against that frozen plan, so "what we planned" cannot be edited
after the fact.

## Sending targets

- Each store has saved contacts: any number of phone numbers and email
  addresses, each with an optional label ("RGM", "store inbox"). Anyone with
  the store in scope can add or remove one. Phone numbers are stored in E.164.
- "Send targets" opens a preview: one message per store, the exact text,
  who it goes to, and a tick box per store. Nothing sends until confirmed.
- Message, one text segment where possible:
  `Store A · P1 W2 labor: forecast $17,700 · hourly labor target $3,094 (17.5%).
  If sales hit $18,700 target is $3,230; at $16,700 it is $2,958. — <sender first name>`
- Every send is logged (who, when, store, channel, address, text, provider
  result) and the store row shows "sent Mon 4:12 pm". A failed send says so.
- Stores with no contact are listed in the preview with an "add contact" link
  rather than silently skipped.
- Opt-out: the first text to a newly saved number ends "Reply STOP to opt
  out". Twilio blocks an opted-out number itself; P.AI records the refusal
  on the contact and shows it as "opted out" instead of retrying.
- If Twilio or the mail password is not configured on the server, the send
  button says so rather than failing per store.

## Data

New tables, created in a `services/labor-db.js` alongside `frs-db.js`:

- `labor_plan` — `(fiscal_year, period, store_id)` → `plan_wpra, crew_pct,
  ham_dollars, offset_dollars, shift_hours_adj, shift_rate`,
  plus `loaded_by, loaded_at`.
- `labor_settings` — the four shift constants, per fiscal year and period.
- `labor_week` — `(week_start, store_id)` → `forecast, daas_pct,
  sched_dollars`, each nullable (null = use the suggestion), `updated_by,
  updated_at`, `approved_by, approved_at`, and the frozen snapshot (`frozen_at`, the inputs and target as
  they stood), plus `actual_labor_override`.
- `labor_contact` — `id, store_id, kind ('sms'|'email'), address, label,
  added_by, added_at`.
- `labor_send` — the send log.

## Plan upload

- Reviewers (RDO, VP) upload the quarterly plan `.xlsx` — the same people
  `canUpload` already allows for FRS.
- The parser reads the seasonalized plan sheet and finds everything by header
  text, never by column position — positions differ between versions of the
  workbook. It reads cached cell values, not formulas. Per period block
  ("Period N … Labor Plan"): `crew_pct` ← "CREW %", `ham_dollars` ← "HAM $",
  `offset_dollars` ← "Add Mgt $ (Weekly)", `plan_wpra` ← the "WPRA" column
  of the sales-growth block just before it. Per store, once:
  `shift_hours_adj` and `shift_rate` from the assumptions block as described
  under the formula.
- Every block is loaded under the fiscal year its header names, so a
  workbook that still carries last year's later periods loads those too.
  That is what lets the first weeks of a new year scale from the old
  year's last period.
- Before saving, a preview shows periods found, store count, stores in the
  file but not in P.AI's alignment, stores in alignment but not in the file,
  and five sample rows. Saving replaces that year/period's rows.
- The shift constants are four fields on the same screen, remembered from
  the last upload.
- The uploaded file is parsed in memory and not kept.

**Parity test.** The committed test is a synthetic store with made-up plan
numbers and constants, with expected dollars worked out by hand from the
formula above. Separately, a local-only script (gitignored inputs) runs a
real filled checker tab through the same code and must match every store to
within $1; it is run before each phase ships and its result reported, never
committed.

## Phases

1. **Plan and pre check** — plan upload, target maths with a workbook-parity
   test, the page with suggestions, edits, the store panel and sales ladder.
2. **Send targets** — contacts, preview, text and email, send log.
3. **Post check** — actuals, frozen-plan comparison, week and period tally;
   then try pulling next week's scheduled labor from HotSchedules.
4. **Pacing and follow-through** — see "Additions" below.

Each phase is usable on its own and ships separately.

## Builder's calls (not Harold's decisions)

- The nav item is called "Labor" and the page is `/labor`.
- Area-coach view first; the single-store four-week tool from the workbook is
  covered by the store panel rather than a separate page.
- Suggestions use a four-week average rather than anything cleverer, because
  it can be explained in one line next to the number.
- Shift constants are settings in the database rather than code, because the
  repo is public and they change with the plan.
- Store texts go direct from P.AI to Twilio with a STOP line on first
  contact, rather than through RC Tracker.
- Scheduled labor is typed in phase 1. It is the one input left for the
  coach until the HotSchedules pull is proven to return future weeks.

## Open, to settle during the build

- Whether HotSchedules "actual labor" covers exactly what the workbook's
  hourly-labor line covers (crew, shift and hourly HAM; no RGM salary, no
  DaaS), and what its stored daily % is a percent of. Only the daily % is
  stored today, not dollars. Phase 3 starts by reproducing one store-week
  from a filled post tab. FRS has no hourly-labor dollar line to fall back
  on, so if HotSchedules does not match, actual labor stays a typed number
  until the pull is fixed.
- Whether the Fourth report returns scheduled labor for a week that has not
  happened yet.

## Additions Harold asked for on 2026-12-30

**Approved tick and the "who hasn't" list (phase 1).** With forecast, DaaS
and target filled in for them, the coach's whole job is: build the schedule
in HotSchedules, enter (later: have pulled) the scheduled labor, and tick
**Approved** on the store. The tick records who and when, and clears itself
if the forecast, DaaS % or scheduled labor changes afterwards. Each store
row shows one status: *needs schedule* → *over target* / *ready* →
*approved* → *sent*. Reviewers get a "Not done" view for the coming week:
per coach, how many stores have no schedule, are not approved, or have not
been sent. Reading "approved" as the coach's sign-off on their own store is
the builder's interpretation; a reviewer approving the coach would be a
second tick on the coach's total row.

**Phase 4, after the post check works:**

- **Mid-week pacing.** HotSchedules actuals are stored daily, so the page
  shows week-to-date labor against the target at week-to-date sales — by
  Thursday a store running over is red while there is a weekend left.
  Depends on the same HotSchedules check as the post.
- **Finish the period on target.** Period-to-date over/under turned into
  "$X under needed across the remaining N weeks".
- **Forecast accuracy.** Forecast vs actual per store and per coach over the
  period, so chronic over-forecasting (which inflates the target) is visible.
- **Fill the FRS "Labor Checker" column** from the post result, where FRS
  Review has that column added for the period, instead of typing it.
