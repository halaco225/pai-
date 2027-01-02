// The labor planner API against mocks only: no database, no workbook. These pin
// down scope, the "week has started" lock, and the no-target cases.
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
// The wording and the number checks are real; nothing is ever actually sent.
jest.mock('../services/labor-fourth', () => ({ pullWeek: jest.fn(), configured: jest.fn() }));
jest.mock('../services/labor-send', () => ({
  ...jest.requireActual('../services/labor-send'), configured: jest.fn(), sendSms: jest.fn(), sendEmail: jest.fn(),
}));

const db = require('../services/labor-db');
const frsDb = require('../services/frs-db');
const math = require('../services/labor-math');
const sender = require('../services/labor-send');
const fourth = require('../services/labor-fourth');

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
  db.getDailyLabor.mockResolvedValue([]);
  db.getPeriodRows.mockResolvedValue({});
  db.getHs.mockResolvedValue({});
  require('../routes/labor').forgetPulls();
  fourth.configured.mockReturnValue(false);
  frsDb.getMetrics.mockResolvedValue([]);
  frsDb.getValues.mockResolvedValue([]);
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
  expect(db.getSalesHistory).toHaveBeenCalledWith(['010001'], '2026-10-06', '2026-12-29');
});

test('with no week named it opens the week we are in', async () => {
  const r = await request(app).get('/api/labor/week');
  expect(r.body.week.weekStart).toBe('2026-12-29');
  expect(r.body.next).toBe(WEEK);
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

test('no history: forecast falls back to plan weekly sales, and DaaS is assumed 0% until typed', async () => {
  db.getSalesHistory.mockResolvedValue([]);
  let s = (await get()).body.stores[0];
  expect(s.forecast).toBe(10500);
  expect(s).toMatchObject({ daasPct: 0, daasFrom: 'assumed', why: null });
  expect(s.target.total).toBeCloseTo(math.target(plan, settings, 10500, 0).total);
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
    expect(s.body).toBe(`Store One P1 W2 (Jan 5-Jan 11): forecast sales $10,000. Your HotSchedules labor target is ${t(10000)} (${(math.target(plan, settings, 10000, 2).total / 100).toFixed(1)}%). If you think the forecast needs to be adjusted, let me know. Text me once your schedule is finalized so I can review it. - Coach`);
    expect(s.to.map(c => c.address)).toEqual(['+15552010101', 'store@example.com']);
    expect(sender.sendSms).not.toHaveBeenCalled();
  });

  test('a target goes out before there is a schedule or a tick; a store is held only with no target or no one to send to', async () => {
    db.getWeekRows.mockResolvedValue({});
    expect((await preview()).body.stores[0]).toMatchObject({ held: null, alreadySent: false });
    db.getPlan.mockResolvedValueOnce({});
    expect((await preview()).body.stores[0].held).toBe('No target yet');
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

describe('post check', () => {
  // WEEK is 2027-01-05, P1 W2; from the 13th it is over and P1 W1 (Dec 29) is behind it too.
  const days = (start, sales, pct, n = 7, id = 'S010001') => Array.from({ length: n }, (_, i) => ({
    storeId: id, day: new Date(Date.parse(start) + i * 86400000).toISOString().slice(0, 10), sales, pct }));
  const frs = (weekStart, netSales) => ({ storeId: '010001', weekStart, netSales, of1Pct: 2, crewPct: 20 });
  const actual = v => request(app).put(`/api/labor/week/${WEEK}/store/010001/actual`).send({ actualLabor: v });
  beforeEach(() => { now.mockReturnValue(Date.parse('2027-01-13T15:00:00Z')); });

  test('the target is re-worked at actual sales and compared with actual labor', async () => {
    db.getSalesHistory.mockResolvedValue([frs(WEEK, 12000)]);
    db.getDailyLabor.mockResolvedValue(days(WEEK, 1500, 20));
    const s = (await get()).body.stores[0];
    const t = math.target(plan, settings, 12000, 2).total;
    expect(s.post).toMatchObject({ sales: 12000, target: t, labor: 2100, laborSource: 'hotschedules', hit: 2100 <= t });
    expect(s.post.diff).toBeCloseTo(t - 2100, 6);
  });

  test('a labor % stored as a share reads the same as one stored as a percent', async () => {
    db.getSalesHistory.mockResolvedValue([frs(WEEK, 12000)]);
    db.getDailyLabor.mockResolvedValue(days(WEEK, 1500, 0.2));
    expect((await get()).body.stores[0].post.labor).toBeCloseTo(2100, 6);
  });

  test('six days of HotSchedules is not a week: no actual, and it says how many days there are', async () => {
    db.getSalesHistory.mockResolvedValue([frs(WEEK, 12000)]);
    db.getDailyLabor.mockResolvedValue(days(WEEK, 1500, 20, 6));
    expect((await get()).body.stores[0].post).toMatchObject({ labor: null, hit: null, diff: null, daysLoaded: 6, laborSource: null });
  });

  test('before FRS has the week there is no result, never one worked out with zeros', async () => {
    db.getSalesHistory.mockResolvedValue([]);
    db.getDailyLabor.mockResolvedValue(days(WEEK, 1500, 20));
    const s = (await get()).body.stores[0];
    expect(s.post).toMatchObject({ sales: null, target: null, hit: null, labor: 2100 });
    expect(s.ptd).toBeNull();
  });

  test('a typed actual wins over HotSchedules', async () => {
    db.getSalesHistory.mockResolvedValue([frs(WEEK, 12000)]);
    db.getDailyLabor.mockResolvedValue(days(WEEK, 1500, 20));
    db.getPeriodRows.mockResolvedValue({ [`010001|${WEEK}`]: { actualLabor: 2500, forecast: null } });
    expect((await get()).body.stores[0].post).toMatchObject({ labor: 2500, laborSource: 'typed', hsLabor: 2100 });
  });

  test('typing an actual: only after the week starts, only in scope, only a number', async () => {
    expect((await actual(2500)).status).toBe(200);
    expect(db.saveActual).toHaveBeenCalledWith(WEEK, '010001', 2500, 'coacha');
    expect((await actual(null)).status).toBe(200);
    expect((await actual('lots')).status).toBe(400);
    expect((await request(app).put(`/api/labor/week/${WEEK}/store/010002/actual`).send({ actualLabor: 1 })).status).toBe(403);
    now.mockReturnValue(Date.parse('2026-12-30T15:00:00Z'));
    expect((await actual(2500)).status).toBe(409);
    expect(db.saveActual).toHaveBeenCalledTimes(2);
  });

  test('the period tally adds up every finished week', async () => {
    db.getSalesHistory.mockResolvedValue([frs('2026-12-29', 10000), frs(WEEK, 12000)]);
    db.getDailyLabor.mockResolvedValue([...days('2026-12-29', 1000, 20), ...days(WEEK, 1500, 20)]);
    const s = (await get()).body.stores[0];
    expect(s.tally.map(w => w.label)).toEqual(['W1', 'W2']);
    const t = x => math.target(plan, settings, x, 2).total;
    expect(s.ptd.weeks).toBe(2);
    expect(s.ptd.labor).toBeCloseTo(1400 + 2100, 6);
    expect(s.ptd.diff).toBeCloseTo(t(10000) + t(12000) - 3500, 6);
  });

  test('forecast accuracy covers every week with a forecast and a result', async () => {
    db.getSalesHistory.mockResolvedValue([frs('2026-12-29', 10000), frs(WEEK, 12000)]);
    db.getPeriodRows.mockResolvedValue({ '010001|2026-12-29': { actualLabor: null, forecast: 12500 } });
    const s = (await get()).body.stores[0];
    // This week's forecast is whatever the page shows; last week's is the one it went out with.
    expect(s.accuracy).toMatchObject({ weeks: 2, forecast: 12500 + s.forecast, sales: 22000 });
    expect(s.accuracy.pct).toBeCloseTo(((12500 + s.forecast) / 22000 - 1) * 100, 6);
  });

  test('a running week is paced from the days in hand; a finished one is not', async () => {
    now.mockReturnValue(Date.parse('2027-01-08T15:00:00Z'));
    db.getDailyLabor.mockResolvedValue(days(WEEK, 1500, 30, 3));
    const r = (await get()).body;
    const share = math.target(plan, settings, 10500, 2).total / 10500;
    expect(r.running).toBe(true);
    expect(r.stores[0].pace).toMatchObject({ days: 3, sales: 4500, labor: 1350 });
    expect(r.stores[0].pace.diff).toBeCloseTo(share * 4500 - 1350, 6);
    now.mockReturnValue(Date.parse('2027-01-13T15:00:00Z'));
    expect((await get()).body.stores[0].pace).toBeNull();
  });

  test('weeks left in the period come back, for finishing on target', async () => {
    expect((await get()).body.weeksLeft).toBe(2);
  });

  describe('the FRS Labor Checker column', () => {
    const col = inputType => ({ metricKey: 'p_2027_1_labor_checker', label: 'Labor Checker', inputType });
    const rowCell = { rowType: 'store', rowKey: '010001 Store One', storeId: '010001', rowOrder: 3, metricKey: 'net_sales', num: 12000, source: 'frs' };
    beforeEach(() => {
      db.getSalesHistory.mockResolvedValue([frs(WEEK, 12000)]);
      db.getDailyLabor.mockResolvedValue(days(WEEK, 1500, 20));
      frsDb.getValues.mockResolvedValue([rowCell]);
    });
    const diff = () => Math.round(math.target(plan, settings, 12000, 2).total - 2100);

    test('is filled from the post result, in the form the column takes', async () => {
      for (const [type, want] of [['yesno', { num: null, text: diff() >= 0 ? 'Yes' : 'No' }], ['number', { num: diff(), text: null }]]) {
        frsDb.upsertValues.mockClear();
        frsDb.getMetrics.mockResolvedValue([col(type)]);
        await get();
        expect(frsDb.upsertValues).toHaveBeenCalledWith(WEEK, [{ rowType: 'store', rowKey: '010001 Store One', storeId: '010001', rowOrder: 3, metricKey: 'p_2027_1_labor_checker', ...want, source: 'labor' }]);
      }
    });

    test('is left alone when a person typed it, when nothing changed, and when there is no such column', async () => {
      frsDb.getMetrics.mockResolvedValue([col('number')]);
      frsDb.getValues.mockResolvedValue([rowCell, { ...rowCell, metricKey: 'p_2027_1_labor_checker', num: 5, text: null, source: 'manual' }]);
      await get();
      frsDb.getValues.mockResolvedValue([rowCell, { ...rowCell, metricKey: 'p_2027_1_labor_checker', num: diff(), text: null, source: 'labor' }]);
      await get();
      frsDb.getMetrics.mockResolvedValue([{ metricKey: 'net_sales', label: 'Labor Checker', inputType: null }]);
      await get();
      expect(frsDb.upsertValues).not.toHaveBeenCalled();
    });

    test('a failure there never breaks the Labor page', async () => {
      frsDb.getMetrics.mockRejectedValue(new Error('down'));
      expect((await get()).status).toBe(200);
    });
  });

  test('the plan freezes the first time a started week is opened, and a frozen plan is what shows', async () => {
    db.getWeekRows.mockResolvedValue({ '010001': { schedDollars: 2000 } });
    await get();
    expect(db.freeze).toHaveBeenCalledWith(WEEK, [expect.objectContaining({ storeId: '010001', forecast: 10000, scheduled: 2000, target: math.target(plan, settings, 10000, 2).total })]);
    db.getWeekRows.mockResolvedValue({ '010001': { forecast: 99999, frozenAt: 'x', frozen: { forecast: 11000, daasPct: 3, scheduled: 1800, target: 2222 } } });
    const s = (await get()).body.stores[0];
    expect(s).toMatchObject({ forecast: 11000, daasPct: 3, scheduled: 1800 });
    expect(s.target.total).toBe(2222);
    expect(db.freeze).toHaveBeenLastCalledWith(WEEK, []);
  });

  test('a week that has not started is not frozen by looking at it, but is by sending it', async () => {
    now.mockReturnValue(Date.parse('2026-12-30T15:00:00Z'));
    db.getWeekRows.mockResolvedValue({ '010001': { schedDollars: 2000, approvedAt: '2026-12-29T00:00:00Z', approvedBy: 'coacha' } });
    db.getContacts.mockResolvedValue([{ id: 2, storeId: '010001', kind: 'email', address: 'store@example.com', label: null, optedOut: false }]);
    expect((await get()).body.stores[0].post).toBeNull();
    expect(db.freeze).toHaveBeenLastCalledWith(WEEK, []);
    await request(app).post(`/api/labor/week/${WEEK}/send`).send({ storeIds: ['010001'] });
    expect(db.freeze).toHaveBeenCalledWith(WEEK, [expect.objectContaining({ storeId: '010001', forecast: 10000, scheduled: 2000 })]);
    sender.sendEmail.mockRejectedValue(new Error('down'));
    db.freeze.mockClear();
    await request(app).post(`/api/labor/week/${WEEK}/send`).send({ storeIds: ['010001'] });
    expect(db.freeze.mock.calls.every(c => c[1].length === 0)).toBe(true);
  });
});

describe('HotSchedules', () => {
  const pulled = (o = {}) => ({ [`010001|${WEEK}`]: { sales: 12345, sched: 2100, actual: null, pulledAt: '2026-12-31T16:30:00Z', ...o } });

  test('the forecast and the schedule a store put in HotSchedules fill themselves in', async () => {
    db.getHs.mockResolvedValue(pulled());
    const s = (await get()).body.stores[0];
    expect(s).toMatchObject({ forecast: 12345, forecastFrom: 'hotschedules', historyForecast: 10000, scheduled: 2100, scheduledFrom: 'hotschedules' });
    expect(s.target.total).toBeCloseTo(math.target(plan, settings, 12345, 2).total, 6);
    expect(['ready', 'over']).toContain(s.status);
  });

  test('a typed number still wins, and no schedule built yet reads as needs schedule', async () => {
    db.getHs.mockResolvedValue(pulled());
    db.getWeekRows.mockResolvedValue({ '010001': { forecast: 9000, schedDollars: 1900 } });
    expect((await get()).body.stores[0]).toMatchObject({ forecast: 9000, scheduled: 1900, scheduledFrom: 'typed', hsScheduled: 2100 });
    db.getWeekRows.mockResolvedValue({});
    db.getHs.mockResolvedValue(pulled({ sched: 0 }));
    expect((await get()).body.stores[0]).toMatchObject({ scheduled: null, status: 'needs_schedule', hsSeen: true });
    db.getHs.mockResolvedValue({});
    expect((await get()).body.stores[0].hsSeen).toBe(false);
  });

  test('pull now: saves what came back and answers with the week', async () => {
    fourth.configured.mockReturnValue(true);
    fourth.pullWeek.mockResolvedValue({ stores: [{ storeId: '010001', sales: 1, sched: 2, actual: 3 }], weekLabel: 'Wk 2' });
    const r = await request(app).post(`/api/labor/week/${WEEK}/pull`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ pulled: 1, reportWeek: 'Wk 2' });
    expect(db.saveHs).toHaveBeenCalledWith(WEEK, [{ storeId: '010001', sales: 1, sched: 2, actual: 3 }]);
  });

  test('mid-week: sales and labor through yesterday are a running total, paced against the planned target %', async () => {
    now.mockReturnValue(Date.parse('2027-01-08T15:00:00Z'));
    db.getHs.mockResolvedValue(pulled({ wtdSales: 5000, wtdActual: 1100, wtdThrough: '2027-01-07' }));
    const s = (await get()).body.stores[0];
    expect(s.soFar).toEqual({ sales: 5000, labor: 1100, through: '2027-01-07', days: 3 });
    const share = s.target.total / s.forecast;
    expect(s.pace).toMatchObject({ days: 3, sales: 5000, labor: 1100 });
    expect(s.pace.diff).toBeCloseTo(share * 5000 - 1100, 6);
    expect(s.pace.laborPct).toBeCloseTo(22, 6);
    db.getDailyLabor.mockResolvedValue([
      { storeId: '010001', day: '2027-01-06', sales: 2000, pct: 0.2 }, { storeId: '010001', day: '2027-01-05', sales: 1000, pct: 25 },
      { storeId: '010001', day: '2027-01-07', sales: 0, pct: 0 },
    ]);
    expect((await get()).body.stores[0].days).toEqual([
      { day: '2027-01-05', sales: 1000, pct: 25, labor: 250 }, { day: '2027-01-06', sales: 2000, pct: 20, labor: 400 },
    ]);
  });

  test('mid-week with the schedule split at yesterday: pacing is labor used plus labor left scheduled, against the target', async () => {
    now.mockReturnValue(Date.parse('2027-01-08T15:00:00Z'));
    db.getHs.mockResolvedValue(pulled({ wtdSales: 5000, wtdActual: 1100, wtdSched: 900, wtdThrough: '2027-01-07' }));
    const s = (await get()).body.stores[0];
    // 2100 scheduled for the week, 900 of it already behind us: 1200 left, on top of 1100 used.
    expect(s.pace).toMatchObject({ labor: 1100, left: 1200, projected: 2300, target: s.target.total });
    expect(s.pace.diff).toBeCloseTo(s.target.total - 2300, 6);
  });

  test('pacing goes out by text in those words, and is logged as pacing, not as the target', async () => {
    now.mockReturnValue(Date.parse('2027-01-08T15:00:00Z'));
    db.getHs.mockResolvedValue(pulled({ wtdSales: 5000, wtdActual: 1100, wtdSched: 900, wtdThrough: '2027-01-07' }));
    db.getContacts.mockResolvedValue([{ id: 1, storeId: '010001', kind: 'sms', address: '+15552010101', label: 'RGM', optedOut: false }]);
    sender.configured.mockReturnValue({ sms: true, email: true });
    db.reachedBefore.mockResolvedValue(['+15552010101']);
    const s = (await get()).body.stores[0], diff = s.target.total - 2300;
    const money = n => '$' + Math.round(n).toLocaleString('en-US');
    const want = `Store One P1 W2 pacing: based on the labor you have already used and what you have left scheduled this week, ${diff < 0
      ? `you will overuse labor by ${money(-diff)}. Text me what adjustments you are making to ensure you hit labor.`
      : `you are on pace to finish ${money(diff)} under your labor target. Keep it there.`} - Coach`;
    const pv = (await request(app).get(`/api/labor/week/${WEEK}/send?what=pace`)).body.stores[0];
    expect(pv).toMatchObject({ held: null, body: want });
    const r = await request(app).post(`/api/labor/week/${WEEK}/send`).send({ storeIds: ['010001'], what: 'pace' });
    expect(sender.sendSms).toHaveBeenCalledWith('+15552010101', want);
    expect(db.logSend).toHaveBeenCalledWith(expect.objectContaining({ what: 'pace', ok: true }));
    expect(r.body.results).toHaveLength(1);
  });

  test('pacing is held when there is nothing to pace: a week not running, or no schedule split yet', async () => {
    db.getContacts.mockResolvedValue([{ id: 1, storeId: '010001', kind: 'sms', address: '+15552010101', label: 'RGM', optedOut: false }]);
    sender.configured.mockReturnValue({ sms: true, email: true });
    const held = async () => (await request(app).get(`/api/labor/week/${WEEK}/send?what=pace`)).body.stores[0].held;
    expect(await held()).toBe('Pacing is for the week in progress');
    now.mockReturnValue(Date.parse('2027-01-08T15:00:00Z'));
    db.getHs.mockResolvedValue(pulled({ wtdSales: 5000, wtdActual: 1100, wtdThrough: '2027-01-07' }));
    expect(await held()).toBe('No pacing yet');
  });

  test('the day after the week ends, HotSchedules sales stand in until FRS loads, and FRS wins when it does', async () => {
    now.mockReturnValue(Date.parse('2027-01-12T15:00:00Z'));
    db.getHs.mockResolvedValue(pulled({ sales: 12500, actual: 2300, pulledAt: '2027-01-12T14:00:00Z' }));
    db.getSalesHistory.mockResolvedValue([]);
    expect((await get()).body.stores[0].post).toMatchObject({ sales: 12500, labor: 2300, salesSource: 'hotschedules' });
    db.getSalesHistory.mockResolvedValue([{ storeId: '010001', weekStart: WEEK, netSales: 12000, of1Pct: 2, crewPct: 20 }]);
    expect((await get()).body.stores[0].post).toMatchObject({ sales: 12000, salesSource: 'frs' });
  });

  test('DaaS % is last week\'s, not an average, and last week stays out of the sales forecast', async () => {
    db.getSalesHistory.mockResolvedValue([
      { storeId: '010001', weekStart: '2026-12-15', netSales: 10000, of1Pct: 2, crewPct: 20 },
      { storeId: '010001', weekStart: '2026-12-22', netSales: 12000, of1Pct: 3, crewPct: 20 },
      { storeId: '010001', weekStart: '2026-12-29', netSales: 30000, of1Pct: 5, crewPct: 20 },
    ]);
    db.getHs.mockResolvedValue({});
    const s = (await get()).body.stores[0];
    expect(s).toMatchObject({ daasPct: 5, daasSuggested: 5, daasFrom: 'P1W1', forecast: 11000, weeksUsed: 2 });
    expect(s.target.shiftRate).toBeGreaterThan(0);
  });

  test('a store with no DaaS in FRS takes the average of the others, or 0% flagged, and still gets a target', async () => {
    const wk = (id, of1Pct) => ({ storeId: id, weekStart: '2026-12-15', netSales: 10000, of1Pct, crewPct: 20 });
    db.getHs.mockResolvedValue({});
    db.getSalesHistory.mockResolvedValue([wk('010001', null), wk('010002', 4)]);
    mockUser = rdo;
    let s = (await get()).body.stores[0];
    expect(s).toMatchObject({ storeId: '010001', daasPct: 4, daasFrom: 'average', why: null });
    db.getSalesHistory.mockResolvedValue([wk('010001', null)]);
    s = (await get()).body.stores[0];
    expect(s).toMatchObject({ daasPct: 0, daasFrom: 'assumed' });
    expect(s.target.total).toBeGreaterThan(0);
  });

  test('a week frozen before DaaS was known still gets a target from today\'s DaaS', async () => {
    now.mockReturnValue(Date.parse('2027-01-07T15:00:00Z'));
    db.getHs.mockResolvedValue({});
    db.getWeekRows.mockResolvedValue({ '010001': { frozen: { forecast: 10000, daasPct: null, scheduled: null, target: null } } });
    expect((await get()).body.stores[0]).toMatchObject({ daasPct: 2, why: null });
  });

  test('labor by role comes from the newest FRS week, as percents whichever way FRS stored them', async () => {
    db.getRoleActuals.mockResolvedValue({ '010001': { weekStart: '2026-12-22', crewPct: 0.14, daasPct: 0.02, totalCrewPct: 0.16, totalLaborPct: 0.25, rgmHours: 48, shiftAmHours: 90 } });
    const r = (await get()).body.stores[0].roles;
    expect(r).toMatchObject({ label: 'P13W4', rgmHours: 48, shiftAmHours: 90, planCrewPct: null });
    expect(r.crewPct).toBeCloseTo(14); expect(r.daasPct).toBeCloseTo(2); expect(r.totalLaborPct).toBeCloseTo(25);
    expect(db.getRoleActuals).toHaveBeenCalledWith(['010001'], '2026-10-06', '2026-12-29');
    db.getRoleActuals.mockResolvedValue({});
    expect((await get()).body.stores[0].roles).toBeNull();
  });

  test('approving holds the numbers as ticked; un-approving lets them follow again', async () => {
    db.getHs.mockResolvedValue(pulled());
    const ok = v => request(app).post(`/api/labor/week/${WEEK}/store/010001/approve`).send({ approved: v });
    expect((await ok(true)).status).toBe(200);
    expect(db.freeze).toHaveBeenCalledWith(WEEK, [expect.objectContaining({ storeId: '010001', forecast: 12345, scheduled: 2100 })]);
    expect((await ok(false)).status).toBe(200);
    expect(db.thaw).toHaveBeenCalledWith(WEEK, '010001');
  });

  test('a locked store says why, and still carries what HotSchedules says now', async () => {
    db.getHs.mockResolvedValue(pulled());
    expect((await get()).body.stores[0].locked).toBeNull();
    db.getWeekRows.mockResolvedValue({ '010001': { approvedAt: '2026-12-31T00:00:00Z', approvedBy: 'coacha', frozen: { forecast: 11000, daasPct: 2, scheduled: 1900, target: 3000 } } });
    expect((await get()).body.stores[0]).toMatchObject({ locked: 'approved', forecast: 11000, scheduled: 1900, hsForecast: 12345, hsScheduled: 2100 });
    db.getLastSends.mockResolvedValue({ '010001': { at: '2027-01-01T00:00:00Z' } });
    expect((await get()).body.stores[0].locked).toBe('sent');
    now.mockReturnValue(Date.parse('2027-01-07T15:00:00Z'));
    expect((await get()).body.stores[0].locked).toBe('week');
  });

  test('a pull that fails is not retried behind the page, and the page says why', async () => {
    const week = '2027-01-12';
    fourth.configured.mockReturnValue(true);
    fourth.pullWeek.mockRejectedValue(new Error('login refused'));
    const look = () => request(app).get(`/api/labor/week/${week}`);
    expect((await look()).body.hs.pulling).toBe(true);
    await new Promise(r => setImmediate(r));
    const again = (await look()).body.hs;
    expect(again).toMatchObject({ pulling: false, error: 'login refused' });
    expect(fourth.pullWeek).toHaveBeenCalledTimes(1);
  });

  test('pull now is refused for someone with no stores, and for a week too far off', async () => {
    fourth.configured.mockReturnValue(true);
    expect((await request(app).post('/api/labor/week/2027-03-02/pull')).status).toBe(409);
    process.env.LABOR_REGIONS = 'Region Z';
    expect((await request(app).post(`/api/labor/week/${WEEK}/pull`)).status).toBe(403);
    expect(fourth.pullWeek).not.toHaveBeenCalled();
  });

  test('a failed pull says why and saves nothing; with no login for it, it is not tried', async () => {
    fourth.configured.mockReturnValue(true);
    fourth.pullWeek.mockRejectedValue(new Error('more than one row per store'));
    const r = await request(app).post(`/api/labor/week/${WEEK}/pull`);
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/more than one row per store/);
    fourth.configured.mockReturnValue(false);
    expect((await request(app).post(`/api/labor/week/${WEEK}/pull`)).status).toBe(409);
    expect(db.saveHs).not.toHaveBeenCalled();
  });

  test('opening a week with nothing pulled starts one behind the page; a fresh pull does not', async () => {
    fourth.configured.mockReturnValue(true);
    fourth.pullWeek.mockResolvedValue({ stores: [], weekLabel: null });
    expect((await get()).body.hs).toMatchObject({ pulling: true, stale: true });
    expect(fourth.pullWeek).toHaveBeenCalledTimes(1);
    await new Promise(r => setImmediate(r));
    db.getHs.mockResolvedValue(pulled());
    expect((await get()).body.hs).toMatchObject({ pulling: false, stale: false });
    expect(fourth.pullWeek).toHaveBeenCalledTimes(1);
  });

  test('after the week, its own actual labor dollars are used once pulled after it ended', async () => {
    now.mockReturnValue(Date.parse('2027-01-13T15:00:00Z'));
    db.getSalesHistory.mockResolvedValue([{ storeId: '010001', weekStart: WEEK, netSales: 12000, of1Pct: 2, crewPct: 20 }]);
    db.getHs.mockResolvedValue(pulled({ actual: 2222, pulledAt: '2027-01-10T15:00:00Z' }));
    expect((await get()).body.stores[0].post.labor).toBeNull();
    db.getHs.mockResolvedValue(pulled({ actual: 2222, pulledAt: '2027-01-12T15:00:00Z' }));
    expect((await get()).body.stores[0].post).toMatchObject({ labor: 2222, laborSource: 'hotschedules' });
  });
});
