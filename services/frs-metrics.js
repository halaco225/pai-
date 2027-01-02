// The FRS metric catalogue: header text -> stable key. The same header can mean
// different metrics in the top and bottom blocks, so lookups are per block.
// Order here is the display order; the first alias is the label.
const crypto = require('crypto');

const T = 'top', B = 'bottom', X = 'extra';
const ROWS = [
  [T, 'net_sales', ['Net Sales']],
  [T, 'ly_sales', ['LY Sales']],
  [T, 'growth_pct', ['Growth %']],
  [T, 'carryout_pct', ['Carryout %']],
  [T, 'delivery_pct', ['Delivery %']],
  [T, 'crew_pct', ['Crew %']],
  [T, 'of1_labor_pct', ['OF1 Labor %']],
  [T, 'total_crew_pct', ['Total Crew %']],
  [T, 'plan_crew_pct', ['Plan Crew %']],
  [T, 'crew_var_to_plan', ['Variance to Plan']],
  [T, 'shift_am_hours', ['Shift + AM Hours']],
  [T, 'rgm_hours', ['RGM Hours'], 'below', 47],
  [T, 'total_mgmt_hours', ['Total Manageme', 'Total Management']],
  [T, 'mgt_hours_plan', ['MGT Hours Plan']],
  [T, 'mgt_hours_var', ['MGT Hours Variance']],
  [T, 'total_labor_pct', ['Total Labor %']],
  [T, 'total_labor_plan_pct', ['Ttl Labor Plan %']],
  [T, 'total_labor_var_pct', ['Ttl Labor Var %'], 'below', -0.5],
  [T, 'forgot_clock_out', ['Forgot to Clock Out']],
  [T, 'atmg', ['ATMG $']],
  [T, 'crew_ot', ['Crew/Shift OT $']],
  [T, 'ham_ot', ['HAM OT $']],
  [T, 'cos_pct', ['COS %']],
  [T, 'pca_pct', ['PCA %']],
  [T, 'cos_var_pct', ['COS Var %', 'COS Var w/ .7% Waste', 'COS Var % w/ .7% Waste'], 'below', -1.0],
  [T, 'days_in_inv', ['Days in Inv']],
  [B, 'guest_count', ['Count']],
  [B, 'ly_count', ['LY Count']],
  [B, 'count_var_pct', ['Count Var %']],
  [B, 'gca', ['GCA']],
  [B, 'bw_gca', ['B/W GCA']],
  [B, 'gc_pct_change', ['GC % +/-']],
  [B, 'avg_delivery', ['Average Delivery']],
  [B, 'pct_lt30', ['% <30']],
  [B, 'pct_gt45', ['% > 45']],
  [B, 'prod_lt15', ['Prod % < 15']],
  [B, 'otd', ['OTD', 'PTD OTD', 'OTD PTD']],
  [B, 'avg_make_time', ['Avg Make Time']],
  [B, 'avg_prod_time', ['Avg Prod Time', 'Prod Time PTD']],
  [B, 'turn_lt1', ['Turn % < 1']],
  [B, 'rack_time', ['Rack Time']],
  [B, 'of_deliveries', ['OF Deliveries']],
  [B, 'miles_changed', ['Miles Changed'], 'above', 1],
  [B, 'driver_reim_avg', ['Driver Reim Avg']],
  [B, 'promo_pct', ['Promo %']],
  [B, 'cancel_made_pct', ['Cancel Made %'], 'above', 1.8],
  [B, 'disc_pct', ['Disc %'], 'above', 1.2],
  [B, 'allowances_pct', ['Allowances %'], 'above', 1.85],
  [B, 'surp_promo', ['Surp Promo $']],
  [B, 'cancel_unmade_pct', ['Cancel Unmade %'], 'above', 1.4],
  [B, 'change_down', ['Change Down $']],
  [B, 'cash_over_short', ['Cash +/-'], 'outside', 25],
  [B, 'cust_refund', ['Cust Refund'], 'above', 30],
  [B, 'paid_outs', ['Paid Outs']],
  [X, 'win_score', ['Win Score']],
  [X, 'hutbot_on_time_pct', ['Hut Bot']],
];

const METRICS = ROWS.map(([block, key, aliases, dir = null, threshold = null]) =>
  ({ key, label: aliases[0], block, aliases, dir, threshold }));

const norm = s => String(s).trim().replace(/\s+/g, ' ').toLowerCase();

const BY_HEADER = {};
for (const m of METRICS) {
  if (m.block === X) continue;
  for (const a of m.aliases) BY_HEADER[m.block + '|' + norm(a)] = m.key;
}
// The shared workbook keeps these two in its bottom block, as fractions of 1. P.AI's own columns are whole percents.
BY_HEADER[B + '|' + norm('WIN PTD')] = 'win_score';
BY_HEADER[B + '|' + norm('HutBot PTD')] = 'hutbot_on_time_pct';
const PERCENT_KEYS = ['win_score', 'hutbot_on_time_pct'];
const asPercent = n => (typeof n === 'number' && Math.abs(n) <= 1.5 ? Math.round(n * 1e6) / 1e4 : n);

// metric_key is VARCHAR(60). A longer key is cut and ends in a hash of the whole
// header, so two long headers sharing a start stay two columns, and the same
// header gets the same key every week and in every reader of the sheet.
function metricKeyForHeader(block, header) {
  const key = BY_HEADER[block + '|' + norm(header)];
  if (key) return { key, known: true };
  const slug = norm(header).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const full = 'x_' + block + '_' + slug;
  if (full.length <= 60) return { key: full, known: false };
  return { key: full.slice(0, 51) + '_' + crypto.createHash('sha1').update(full).digest('hex').slice(0, 8), known: false };
}

module.exports = { METRICS, metricKeyForHeader, PERCENT_KEYS, asPercent };
