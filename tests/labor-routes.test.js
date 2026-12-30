// The labor planner API against mocks only: no database, no workbook. These pin
// down scope, the "week has started" lock, the no-target cases and the upload rules.
const express = require('express');
const request = require('supertest');

let mockUser;
jest.mock('../middleware/auth', () => ({
  requireAuth: (req, res, next) => { req.session = { user: mockUser }; next(); },
}));
jest.mock('../routes/auth', () => ({
  USER_ROSTER: [{ role: 'rdo', name: 'Region X', scope: { rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } }],
}));
jest.mock('../services/labor-db');
jest.mock('../services/frs-db');
jest.mock('../services/intel-ods', () => ({ pullReport: jest.fn() }));
jest.mock('../services/parsers/labor-plan-parser', () => ({ parsePlanFile: jest.fn() }));
// The wording and the number checks are real; nothing is ever actually sent.
jest.mock('../services/labor-send', () => ({
  ...jest.requireActual('../services/labor-send'), configured: jest.fn(), sendSms: jest.fn(), sendEmail: jest.fn(),
}));

const db = require('../services/labor-db');
const frsDb = require('../services/frs-db');
const { parsePlanFile } = require('../services/parsers/labor-plan-parser');
const math = require('../services/labor-math');
const sender = require('../services/labor-send');

const app = express();
app.use(express.json());
app.use('/api/labor', require('../routes/labor'));

const WEEK = '2027-01-05'; // P1 W2 of fiscal 2027
const assignments = {
  '010001': { store_id: '010001', store_name: 'Store One', area_coach: 'Coach A', region_coach: 'Region X', vp: 'VP One' },
  '010002': { store_id: '010002', store_name: 'Store Two', area_coach: 'Coach B', region_coach: 'Region X', vp: 'VP One' },
};
const coachA = { username: 'coacha', name: 'Coach A', role: 'area_coach', scope: { type: 'area_coach', ac_name: 'Coach A' } };
const rdo = { username: 'rdox', name: 'Region X', role: 'rdo', scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } };
const plan = { planWpra: 10500, crewPct: 0.12, hamDollars: 700, offsetDollars: 50, shiftHoursAdj: 10, shiftRate: 15 };
const settings = { base: 100, threshold: 6000, step: 500, subtract: 70 };
const hist = (id, n) => ['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22'].slice(0, n)
  .map(weekStart => ({ storeId: id, weekStart, netSales: 10000, of1Pct: 2, crewPct: 17 }));

let now;
beforeEach(() => {
  jest.resetAllMocks();
  process.env.LABOR_REGIONS = ''; // everyone, unless a test narrows it
  mockUser = coachA;
  now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31T17:00:00Z'));
  frsDb.getAssignments.mockResolvedValue(assignments);
  db.getPlan.mockResolvedValue({ '010001': plan, '010002': plan });
  db.getSettings.mockResolvedValue(settings);
  db.getWeekRows.mockResolvedValue({});
  db.getSalesHistory.mockResolvedValue([...hist('010001', 4), ...hist('010002', 4)]);
  db.latestSettings.mockResolvedValue(settings);
  db.getContacts.mockResolvedValue([]);
  db.getLastSends.mockResolvedValue({});
  db.reachedBefore.mockResolvedValue([]);
  sender.configured.mockReturnValue({ sms: true, email: true });
});
afterEach(() => now.mockRestore());

const get = () => request(app).get(`/api/labor/week/${WEEK}`);
const put = (id, body) => request(app).put(`/api/labor/week/${WEEK}/store/${id}`).send(body);

test('a coach sees only their own stores, with the target the maths gives', async () => {
  const r = await get();
  expect(r.status).toBe(200);
  expect(r.body.stores.map(s => s.storeId)).toEqual(['010001']);
  const s = r.body.stores[0];
  expect(s.forecast).toBe(10000);
  expect(s.daasPct).toBe(2);
  expect(s.weeksUsed).toBe(4);
  expect(s.target.total).toBeCloseTo(math.target(plan, settings, 10000, 2).total);
  expect(s.status).toBe('needs_schedule');
  expect(r.body.editable).toBe(true);
  expect(r.body.notDone).toBeUndefined();
  expect(db.getSalesHistory).toHaveBeenCalledWith(['010001'], '2026-12-01', '2026-12-22');
});

test('with no week named it opens the week that starts next', async () => {
  const r = await request(app).get('/api/labor/week');
  expect(r.body.week.weekStart).toBe(WEEK);
});

test('a store with no plan row has no target and says why', async () => {
  db.getPlan.mockResolvedValue({});
  const s = (await get()).body.stores[0];
  expect(s.target).toBeNull();
  expect(s.why).toBe('no_plan');
  expect(s.status).toBe('no_plan');
});

test('no shift constants means no target, never one worked out with zeros', async () => {
  db.getSettings.mockResolvedValue(null);
  const r = await get();
  expect(r.body.stores[0].target).toBeNull();
  expect(r.body.stores[0].why).toBe('no_settings');
  expect(r.body.planLoaded).toBe(false);
});

test('fewer than four weeks: uses what there is and says how many', async () => {
  db.getSalesHistory.mockResolvedValue(hist('010001', 2));
  expect((await get()).body.stores[0].weeksUsed).toBe(2);
});

test('no history: forecast falls back to plan weekly sales, and DaaS has to be typed', async () => {
  db.getSalesHistory.mockResolvedValue([]);
  let s = (await get()).body.stores[0];
  expect(s.forecast).toBe(10500);
  expect(s.target).toBeNull();
  expect(s.why).toBe('needs_daas');
  db.getWeekRows.mockResolvedValue({ '010001': { daasPct: 2 } });
  s = (await get()).body.stores[0];
  expect(s.target.total).toBeCloseTo(math.target(plan, settings, 10500, 2).total);
});

test('history from another period is scaled by plan weekly sales', async () => {
  db.getPlan.mockImplementation(async (y, p) => ({ '010001': { ...plan, planWpra: y === 2026 && p === 13 ? 10000 : 11000 } }));
  expect((await get()).body.stores[0].forecast).toBeCloseTo(11000);
});

test('a typed number wins over the suggestion and is marked as edited', async () => {
  db.getWeekRows.mockResolvedValue({ '010001': { forecast: 12000, schedDollars: 5000 } });
  const s = (await get()).body.stores[0];
  expect(s.forecast).toBe(12000);
  expect(s.forecastSuggested).toBe(10000);
  expect(s.forecastEdited).toBe(true);
  expect(s.daasEdited).toBe(false);
  expect(s.status).toBe('over');
});

test('saving an edit: in scope and before the week starts', async () => {
  const r = await put('010001', { forecast: 12000, scheduled: null });
  expect(r.status).toBe(200);
  expect(db.saveWeekRow).toHaveBeenCalledWith(WEEK, '010001', { forecast: 12000, schedDollars: null }, 'coacha');
});

test('a store outside the coach scope is refused and nothing is written', async () => {
  expect((await put('010002', { forecast: 12000 })).status).toBe(403);
  expect((await request(app).post(`/api/labor/week/${WEEK}/store/010002/approve`).send({ approved: true })).status).toBe(403);
  expect(db.saveWeekRow).not.toHaveBeenCalled();
  expect(db.setApproved).not.toHaveBeenCalled();
});

test('a week that has started is locked', async () => {
  now.mockReturnValue(Date.parse('2027-01-05T15:00:00Z'));
  expect((await put('010001', { forecast: 12000 })).status).toBe(409);
  expect((await get()).body.editable).toBe(false);
  expect(db.saveWeekRow).not.toHaveBeenCalled();
});

test('bad numbers are refused', async () => {
  for (const body of [{ forecast: -1 }, { forecast: '12000' }, { daasPct: 101 }, { scheduled: [1] }, {}, { other: 1 }]) {
    expect((await put('010001', body)).status).toBe(400);
  }
  expect(db.saveWeekRow).not.toHaveBeenCalled();
});

test('approving needs a schedule; un-approving does not', async () => {
  const approve = approved => request(app).post(`/api/labor/week/${WEEK}/store/010001/approve`).send({ approved });
  expect((await approve(true)).status).toBe(409);
  expect(db.setApproved).not.toHaveBeenCalled();
  db.getWeekRows.mockResolvedValue({ '010001': { schedDollars: 2000 } });
  expect((await approve(true)).status).toBe(200);
  expect(db.setApproved).toHaveBeenCalledWith(WEEK, '010001', 'coacha');
  expect((await approve(false)).status).toBe(200);
  expect(db.setApproved).toHaveBeenLastCalledWith(WEEK, '010001', null);
  expect((await approve('yes')).status).toBe(400);
});

test('a reviewer sees every store and who is not done', async () => {
  mockUser = rdo;
  db.getWeekRows.mockResolvedValue({ '010001': { schedDollars: 2000, approvedAt: '2026-12-31T00:00:00Z', approvedBy: 'coacha' } });
  const r = await get();
  expect(r.body.stores).toHaveLength(2);
  expect(r.body.canUpload).toBe(true);
  expect(r.body.notDone).toEqual([
    { coach: 'Coach A', stores: 1, needsSchedule: 0, notApproved: 0, notSent: 1 },
    { coach: 'Coach B', stores: 1, needsSchedule: 1, notApproved: 1, notSent: 1 },
  ]);
});

test('while Labor is being tried in one region, other regions see no stores and cannot write', async () => {
  process.env.LABOR_REGIONS = 'Region Z';
  expect((await get()).body.stores).toEqual([]);
  expect((await put('010001', { forecast: 12000 })).status).toBe(403);
  expect(db.saveWeekRow).not.toHaveBeenCalled();
  process.env.LABOR_REGIONS = ' region x ';
  expect((await get()).body.stores).toHaveLength(1);
});

test('RGM pay appears nowhere in what the page is sent', async () => {
  mockUser = rdo;
  expect(JSON.stringify((await get()).body)).not.toMatch(/rgm/i);
});

describe('contacts', () => {
  const add = body => request(app).post('/api/labor/contact').send(body);

  test('a phone number is saved in one form, however it was typed', async () => {
    expect((await add({ storeId: '10001', kind: 'sms', address: '(555) 201-0101', label: ' RGM ' })).status).toBe(200);
    expect(db.addContact).toHaveBeenCalledWith({ storeId: '010001', kind: 'sms', address: '+15552010101', label: 'RGM', by: 'coacha' });
  });

  test('bad numbers, bad emails and other kinds are refused', async () => {
    for (const body of [
      { storeId: '010001', kind: 'sms', address: '555-0101' }, { storeId: '010001', kind: 'sms', address: '+44 20 7946 0958' },
      { storeId: '010001', kind: 'email', address: 'not an email' }, { storeId: '010001', kind: 'fax', address: '5552010101' },
      { storeId: '010001', kind: 'email', address: 'a@b.co', label: 'x'.repeat(61) },
    ]) expect((await add(body)).status).toBe(400);
    expect(db.addContact).not.toHaveBeenCalled();
  });

  test('a coach cannot add to, or remove from, a store that is not theirs', async () => {
    expect((await add({ storeId: '010002', kind: 'email', address: 'a@b.co' })).status).toBe(403);
    db.getContact.mockResolvedValue({ id: 7, storeId: '010002' });
    expect((await request(app).delete('/api/labor/contact/7')).status).toBe(403);
    db.getContact.mockResolvedValue(null);
    expect((await request(app).delete('/api/labor/contact/8')).status).toBe(403);
    expect((await request(app).delete('/api/labor/contact/abc')).status).toBe(403);
    expect(db.addContact).not.toHaveBeenCalled();
    expect(db.removeContact).not.toHaveBeenCalled();
  });

  test('removing their own', async () => {
    db.getContact.mockResolvedValue({ id: 7, storeId: '010001' });
    expect((await request(app).delete('/api/labor/contact/7')).status).toBe(200);
    expect(db.removeContact).toHaveBeenCalledWith(7);
  });
});

describe('sending targets', () => {
  const approved = { '010001': { schedDollars: 2000, approvedAt: '2026-12-31T00:00:00Z', approvedBy: 'coacha' } };
  const phone = { id: 1, storeId: '010001', kind: 'sms', address: '+15552010101', label: 'RGM', optedOut: false };
  const mail = { id: 2, storeId: '010001', kind: 'email', address: 'store@example.com', label: null, optedOut: false };
  const preview = () => request(app).get(`/api/labor/week/${WEEK}/send`);
  const sendTo = storeIds => request(app).post(`/api/labor/week/${WEEK}/send`).send({ storeIds });
  beforeEach(() => {
    db.getWeekRows.mockResolvedValue(approved);
    db.getContacts.mockResolvedValue([phone, mail]);
  });

  test('the preview is the exact message, with the target and both what-ifs', async () => {
    const s = (await preview()).body.stores[0];
    const t = x => '$' + Math.round(math.target(plan, settings, x, 2).total).toLocaleString('en-US');
    expect(s.held).toBeNull();
    expect(s.body).toBe(`Store One P1 W2 labor (Jan 5-Jan 11): forecast $10,000, hourly labor target ${t(10000)} (${(math.target(plan, settings, 10000, 2).total / 100).toFixed(1)}%). If sales hit $11,000 the target is ${t(11000)}; at $9,000 it is ${t(9000)}. - Coach`);
    expect(s.to.map(c => c.address)).toEqual(['+15552010101', 'store@example.com']);
    expect(sender.sendSms).not.toHaveBeenCalled();
  });

  test('a store is held back until it is approved and has someone to send to', async () => {
    db.getWeekRows.mockResolvedValue({ '010001': { schedDollars: 2000 } });
    expect((await preview()).body.stores[0].held).toBe('Not approved yet');
    db.getWeekRows.mockResolvedValue(approved);
    db.getContacts.mockResolvedValue([]);
    expect((await preview()).body.stores[0].held).toBe('No contact saved');
    db.getContacts.mockResolvedValue([{ ...phone, optedOut: true }]);
    expect((await preview()).body.stores[0].held).toBe('No contact can be reached');
    expect((await sendTo(['010001'])).body.results).toEqual([]);
    expect(sender.sendSms).not.toHaveBeenCalled();
  });

  test('sending goes to every contact, logs each one, and the first text carries the STOP line', async () => {
    const r = await sendTo(['010001']);
    expect(r.status).toBe(200);
    expect(sender.sendSms).toHaveBeenCalledWith('+15552010101', expect.stringMatching(/- Coach Reply STOP to opt out\.$/));
    expect(sender.sendEmail).toHaveBeenCalledWith('store@example.com', 'Store One labor target, P1 W2', expect.not.stringContaining('STOP'));
    expect(db.logSend).toHaveBeenCalledTimes(2);
    expect(db.logSend).toHaveBeenCalledWith(expect.objectContaining({ weekStart: WEEK, storeId: '010001', kind: 'sms', ok: true, by: 'coacha' }));
    expect(r.body.results.every(x => x.ok)).toBe(true);
  });

  test('a number already texted gets no STOP line again', async () => {
    db.reachedBefore.mockResolvedValue(['+15552010101']);
    await sendTo(['010001']);
    expect(sender.sendSms.mock.calls[0][1]).not.toContain('STOP');
  });

  test('a failed text is logged as failed, and an opted-out number is marked', async () => {
    sender.sendSms.mockRejectedValue(Object.assign(new Error('This number opted out of texts'), { optedOut: true }));
    const r = await sendTo(['010001']);
    expect(r.body.results[0]).toMatchObject({ kind: 'sms', ok: false, error: 'This number opted out of texts' });
    expect(r.body.results[1].ok).toBe(true);
    expect(db.markOptedOut).toHaveBeenCalledWith(1);
    expect(db.logSend).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sms', ok: false }));
  });

  test('a store outside the sender scope is never sent, even if asked for', async () => {
    db.getWeekRows.mockResolvedValue({ ...approved, '010002': approved['010001'] });
    db.getContacts.mockResolvedValue([{ ...phone, storeId: '010002' }]);
    expect((await sendTo(['010002'])).body.results).toEqual([]);
    expect(sender.sendSms).not.toHaveBeenCalled();
  });

  test('a channel the server is not set up for is skipped, not attempted', async () => {
    sender.configured.mockReturnValue({ sms: false, email: true });
    await sendTo(['010001']);
    expect(sender.sendSms).not.toHaveBeenCalled();
    expect(sender.sendEmail).toHaveBeenCalledTimes(1);
  });

  test('nothing sends for a week that is over, or with no stores named', async () => {
    expect((await sendTo([])).status).toBe(400);
    now.mockReturnValue(Date.parse('2027-01-13T15:00:00Z'));
    expect((await sendTo(['010001'])).status).toBe(409);
    expect(sender.sendSms).not.toHaveBeenCalled();
  });

  test('a store shows as sent only while what was sent is still what is approved', async () => {
    db.getLastSends.mockResolvedValue({ '010001': { at: '2026-12-31T01:00:00Z', by: 'coacha' } });
    expect((await get()).body.stores[0].status).toBe('sent');
    db.getLastSends.mockResolvedValue({ '010001': { at: '2026-12-30T01:00:00Z', by: 'coacha' } });
    expect((await get()).body.stores[0].status).toBe('approved');
  });
});

describe('plan upload', () => {
  const parsed = {
    rows: [{ year: 2027, period: 1, storeId: '010001' }, { year: 2027, period: 1, storeId: '019999' }],
    periods: [{ year: 2027, period: 1, stores: 2 }], storeCount: 2, warnings: [],
  };
  const post = (url, fields = {}, name = 'plan.xlsx') => {
    const r = request(app).post(url).attach('file', Buffer.from('x'), name);
    for (const [k, v] of Object.entries(fields)) r.field(k, v);
    return r;
  };
  const nums = { base: '100', threshold: '6000', step: '500', subtract: '70' };

  test('a coach cannot upload, and the file is never parsed', async () => {
    expect((await post('/api/labor/plan', nums)).status).toBe(403);
    expect((await post('/api/labor/plan/preview')).status).toBe(403);
    expect(parsePlanFile).not.toHaveBeenCalled();
  });

  test('preview writes nothing and counts the stores that do not line up', async () => {
    mockUser = rdo;
    parsePlanFile.mockReturnValue(parsed);
    const r = await post('/api/labor/plan/preview');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ storeCount: 2, notInAlignment: 1, missingFromPlan: 1, settings });
    expect(db.savePlan).not.toHaveBeenCalled();
  });

  test('saving stores the plan and the constants for every period in the file', async () => {
    mockUser = rdo;
    parsePlanFile.mockReturnValue(parsed);
    expect((await post('/api/labor/plan', nums)).status).toBe(200);
    expect(db.savePlan).toHaveBeenCalledWith(parsed.rows, 'rdox');
    expect(db.saveSettings).toHaveBeenCalledWith(2027, 1, settings);
  });

  test('a missing or zero constant saves nothing', async () => {
    mockUser = rdo;
    parsePlanFile.mockReturnValue(parsed);
    expect((await post('/api/labor/plan', { ...nums, step: '0' })).status).toBe(400);
    expect((await post('/api/labor/plan', { base: '100' })).status).toBe(400);
    expect(db.savePlan).not.toHaveBeenCalled();
  });

  test('the wrong kind of file, or a workbook the parser rejects, is a 400', async () => {
    mockUser = rdo;
    expect((await post('/api/labor/plan', nums, 'plan.csv')).status).toBe(400);
    parsePlanFile.mockImplementation(() => { throw new Error('No labor plan sheet found'); });
    const r = await post('/api/labor/plan', nums);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('No labor plan sheet found');
  });
});
