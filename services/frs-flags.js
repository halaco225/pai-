// When a number is flagged, what a re-load of a week may add or remove,
// and which status moves are allowed. Pure: no I/O, no app imports.

function breaches(metric, num) {
  if (!metric || !metric.active || metric.threshold == null) return false;
  if (typeof num !== 'number' || !Number.isFinite(num)) return false;
  if (metric.dir === 'below') return num < metric.threshold;
  if (metric.dir === 'above') return num > metric.threshold;
  if (metric.dir === 'outside') return Math.abs(num) > metric.threshold;
  return false;
}

const cell = (storeId, metricKey) => `${storeId}|${metricKey}`;

function reconcile(existing, values, metrics) {
  const byKey = new Map(metrics.map(m => [m.metricKey, m]));
  const breaching = new Set();
  for (const v of values) {
    if (v.rowType === 'store' && breaches(byKey.get(v.metricKey), v.num)) breaching.add(cell(v.storeId, v.metricKey));
  }
  const have = new Set(existing.map(fl => cell(fl.storeId, fl.metricKey)));
  const insert = [];
  for (const k of breaching) {
    if (!have.has(k)) { const [storeId, metricKey] = k.split('|'); insert.push({ storeId, metricKey }); }
  }
  const removeIds = existing
    .filter(fl => fl.origin === 'auto' && fl.status === 'waiting' && fl.commentCount === 0 && !breaching.has(cell(fl.storeId, fl.metricKey)))
    .map(fl => fl.id);
  return { insert, removeIds };
}

const MOVES = {
  comment: { waiting: 'answered', answered: 'answered', closed: 'closed' },
  close: { answered: 'closed', waiting: 'closed' },
  reopen: { closed: 'waiting', cleared: 'waiting' },
  clear: { waiting: 'cleared' },
};

function nextStatus(current, action) {
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const next = own(MOVES, action) && own(MOVES[action], current) ? MOVES[action][current] : null;
  if (!next) throw new Error(`Cannot ${action} a ${current} flag`);
  return next;
}

module.exports = { breaches, reconcile, nextStatus };
