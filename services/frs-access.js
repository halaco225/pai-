// services/frs-access.js
//
// Who may see, comment on, review and upload FRS numbers. Pure, built on
// rc-scope. Every function denies by default: a missing user, a missing role
// or an empty scope sees nothing and does nothing.

const { visiblePeople, visibleStores } = require('./rc-scope');

// The role counts only when the scope agrees with it (rc-scope picks people by
// scope.type || role); a vp also needs region coaches. Otherwise: no role.
function roleOf(user) {
  const sc = user && user.scope;
  if (!sc || !user.role || (sc.type || user.role) !== user.role) return null;
  if (user.role === 'vp' && !(Array.isArray(sc.region_coaches) && sc.region_coaches.length)) return null;
  return user.role;
}
const isReviewer = u => ['rdo', 'vp'].includes(roleOf(u));
const norm = s => String(s).trim().replace(/\s+/g, ' ').toLowerCase();

function storesFor(user, assignments = {}) {
  const out = new Set();
  if (!roleOf(user)) return out;
  for (const id of visibleStores(user, assignments)) if (assignments[id]) out.add(id);
  return out;
}

const canComment = (user, storeId, assignments) => storesFor(user, assignments).has(String(storeId));
const canReview  = (user, storeId, assignments) => isReviewer(user) && canComment(user, storeId, assignments);
const canUpload  = user => isReviewer(user);
const canEditThresholds = user => !!user && user.admin === true;

// "Coach A Total (2)" -> "coach a". A label with no " Total" is taken as a bare name.
const totalOwner = key => norm(key).replace(/ \(\d+\)$/, '').replace(/ total$/, '');

function visibleRows(user, values = [], assignments = {}) {
  const stores = storesFor(user, assignments);
  const people = new Set(roleOf(user) ? visiblePeople(user).map(norm) : []);
  const isVp = roleOf(user) === 'vp';
  // Names that belong to somebody; a total matching none of them is only for a VP.
  const known = new Set();
  for (const s of Object.values(assignments)) [s.area_coach, s.region_coach, s.vp].forEach(n => n && known.add(norm(n)));

  return values.filter(v => {
    if (v.rowType === 'store') return v.storeId != null && stores.has(String(v.storeId));
    if (v.rowType !== 'total') return false;
    const owner = totalOwner(v.rowKey);
    if (owner === 'report') return isVp;
    if (people.has(owner)) return true;
    return isVp && !known.has(owner);
  });
}

function unassigned(values = [], assignments = {}) {
  const ids = new Set();
  for (const v of values) if (v.storeId != null && !assignments[v.storeId]) ids.add(String(v.storeId));
  return [...ids];
}

module.exports = { storesFor, canComment, canReview, canUpload, canEditThresholds, visibleRows, unassigned };
