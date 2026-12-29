// rc-scope walks USER_ROSTER for a VP's area coaches; give it a fake roster
// so no real names are involved.
jest.mock('../routes/auth', () => ({
  USER_ROSTER: [
    { role: 'rdo', name: 'Region X', scope: { rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } },
    { role: 'rdo', name: 'Region Y', scope: { rc_name: 'Region Y', area_coaches: ['Coach C'] } },
  ],
}));

const {
  storesFor, canComment, canReview, canUpload, canEditThresholds, visibleRows, unassigned,
} = require('../services/frs-access');

const assignments = {
  '000001': { store_id: '000001', area_coach: 'Coach A', region_coach: 'Region X', vp: 'VP One' },
  '000002': { store_id: '000002', area_coach: 'Coach B', region_coach: 'Region X', vp: 'VP One' },
  '000003': { store_id: '000003', area_coach: 'Coach C', region_coach: 'Region Y', vp: 'VP One' },
};
const coachA  = { role: 'area_coach', name: 'Coach A', scope: { type: 'area_coach', ac_name: 'Coach A' } };
const regionX = { role: 'rdo', name: 'Region X', scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } };
const vpOne   = { role: 'vp', name: 'VP One', scope: { type: 'vp', vp_name: 'VP One', region_coaches: ['Region X', 'Region Y'] } };
const nobody  = { role: 'area_coach', name: 'Nobody' };

const store = id => ({ rowType: 'store', rowKey: id, storeId: id });
const total = key => ({ rowType: 'total', rowKey: key, storeId: null });
const keys = rows => rows.map(r => r.rowKey);

describe('frs-access', () => {
  test('coach A may comment on 000001, not 000002', () => {
    expect(canComment(coachA, '000001', assignments)).toBe(true);
    expect(canComment(coachA, '000002', assignments)).toBe(false);
  });

  test('coach A may not review 000001', () => {
    expect(canReview(coachA, '000001', assignments)).toBe(false);
  });

  test('region X may review 000001 and 000002, not 000003', () => {
    expect(canReview(regionX, '000001', assignments)).toBe(true);
    expect(canReview(regionX, '000002', assignments)).toBe(true);
    expect(canReview(regionX, '000003', assignments)).toBe(false);
  });

  test('the VP may review all three', () => {
    for (const id of ['000001', '000002', '000003']) expect(canReview(vpOne, id, assignments)).toBe(true);
  });

  test('canUpload: false for coach A, true for region X', () => {
    expect(canUpload(coachA)).toBe(false);
    expect(canUpload(regionX)).toBe(true);
  });

  test('canEditThresholds only with admin: true, not for a plain rdo', () => {
    expect(canEditThresholds({ ...regionX, admin: true })).toBe(true);
    expect(canEditThresholds(regionX)).toBe(false);
    expect(canEditThresholds({ ...regionX, admin: 'yes' })).toBe(false);
  });

  test('visibleRows for coach A: own store and own total only', () => {
    const rows = [store('000001'), store('000002'), total('Coach A Total'), total('Coach B Total'),
      total('Region X'), total('Region X Total'), total('Report Total')];
    expect(keys(visibleRows(coachA, rows, assignments))).toEqual(['000001', 'Coach A Total']);
  });

  test('visibleRows for a user with no scope is empty', () => {
    expect(visibleRows(nobody, [store('000001'), total('Report Total')], assignments)).toEqual([]);
  });

  test('unassigned lists store 000009, and it is in nobody\'s visibleRows', () => {
    const rows = [store('000001'), store('000009')];
    expect(unassigned(rows, assignments)).toEqual(['000009']);
    for (const u of [coachA, regionX, vpOne, nobody]) {
      expect(keys(visibleRows(u, rows, assignments))).not.toContain('000009');
    }
  });

  test('a null user sees and does nothing, without throwing', () => {
    expect(storesFor(null, assignments).size).toBe(0);
    expect(canComment(null, '000001', assignments)).toBe(false);
    expect(canReview(undefined, '000001', assignments)).toBe(false);
    expect(canUpload(null)).toBe(false);
    expect(canEditThresholds(null)).toBe(false);
    expect(visibleRows(null, [store('000001')], assignments)).toEqual([]);
  });

  test('storesFor returns only stores that are in assignments', () => {
    expect([...storesFor(vpOne, assignments)].sort()).toEqual(['000001', '000002', '000003']);
  });

  test('total labels: (n) suffix, Report Total and unmatched labels', () => {
    const rows = [total('Coach A Total (2)'), total('Report Total (2)'), total('Mystery Total'), total('Region X')];
    expect(keys(visibleRows(coachA, rows, assignments))).toEqual(['Coach A Total (2)']);
    expect(keys(visibleRows(regionX, rows, assignments))).toEqual(['Coach A Total (2)', 'Region X']);
    expect(keys(visibleRows(vpOne, rows, assignments))).toEqual(rows.map(r => r.rowKey));
  });

  test('a VP does not see another VP\'s coach total', () => {
    const other = { ...assignments, '000004': { store_id: '000004', area_coach: 'Coach Z', region_coach: 'Region Z', vp: 'VP Two' } };
    expect(visibleRows(vpOne, [total('Coach Z Total')], other)).toEqual([]);
  });

  test('total labels match names case- and spacing-insensitively', () => {
    const other = { ...assignments, '000004': { store_id: '000004', area_coach: 'Coach Z', region_coach: 'Region Z', vp: 'VP Two' } };
    expect(visibleRows(vpOne, [total('COACH Z Total'), total('coach  z total')], other)).toEqual([]);
    expect(keys(visibleRows(coachA, [total('COACH A TOTAL')], other))).toEqual(['COACH A TOTAL']);
  });

  test('a role that disagrees with its scope gets nothing', () => {
    const rows = [store('000001'), total('Report Total'), total('Mystery Total')];
    const vpAsCoach = { ...coachA, role: 'vp' };
    expect(visibleRows(vpAsCoach, rows, assignments)).toEqual([]);
    expect(canUpload(vpAsCoach)).toBe(false);
    expect(canReview(vpAsCoach, '000001', assignments)).toBe(false);
    const vpNoScope = { role: 'vp', name: 'VP One', scope: {} };
    expect(visibleRows(vpNoScope, rows, assignments)).toEqual([]);
    expect(canUpload(vpNoScope)).toBe(false);
    const rdoAsVp = { ...vpOne, role: 'rdo' };
    expect(canReview(rdoAsVp, '000001', assignments)).toBe(false);
  });
});
