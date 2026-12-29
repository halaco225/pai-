// services/frs-access.js
//
// Who may see, comment on, review and upload FRS numbers. Pure, built on
// rc-scope. Every function denies by default: a missing user, a missing role
// or an empty scope sees nothing and does nothing.

const { visiblePeople, visibleStores } = require('./rc-scope');

const isReviewer = u => !!u && (u.role === 'rdo' || u.role === 'vp');

function storesFor(user, assignments = {}) {
  const out = new Set();
  for (const id of visibleStores(user, assignments)) if (assignments[id]) out.add(id);
  return out;
}

const canComment = (user, storeId, assignments) => storesFor(user, assignments).has(String(storeId));
const canReview  = (user, storeId, assignments) => isReviewer(user) && canComment(user, storeId, assignments);
const canUpload  = user => isReviewer(user);
const canEditThresholds = user => !!user && user.admin === true;

// "Coach A Total (2)" -> "Coach A". A label with no " Total" is taken as a bare name.
const totalOwner = key => String(key).replace(/ \(\d+\)$/, '').replace(/ Total$/, '');

function visibleRows(user, values = [], assignments = {}) {
  const stores = storesFor(user, assignments);
  const people = new Set(visiblePeople(user));
  const isVp = !!user && user.role === 'vp' && people.size > 0;
  // Names that belong to somebody; a total matching none of them is only for a VP.
  const known = new Set();
  for (const s of Object.values(assignments)) [s.area_coach, s.region_coach, s.vp].forEach(n => n && known.add(n));

  return values.filter(v => {
    if (v.rowType === 'store') return v.storeId != null && stores.has(String(v.storeId));
    if (v.rowType !== 'total') return false;
    const owner = totalOwner(v.rowKey);
    if (owner === 'Report') return isVp;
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
