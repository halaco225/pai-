// The shared Excel workbook merged into a loaded week. Mocks only: no database, no real workbook.
const express = require('express');
const request = require('supertest');

let mockUser;
jest.mock('../middleware/auth', () => ({ requireAuth: (req, res, next) => { req.session = { user: mockUser }; next(); } }));
jest.mock('../routes/auth', () => ({ USER_ROSTER: [{ username: 'coacha', name: 'Coach A', role: 'area_coach' }] }));
jest.mock('../services/frs-db');
jest.mock('../services/rc-db');
jest.mock('../services/intel-ods', () => ({ pullReport: jest.fn() }));

const db = require('../services/frs-db');
const workbook = require('../services/frs-workbook');

const WEEK = { weekStart: '2026-12-22', weekEnd: '2026-12-28', year: 2026, period: 13, week: 4 };
const sv = (storeId, metricKey, num, over = {}) => ({ rowType: 'store', rowKey: storeId, storeId, rowOrder: 7, metricKey, num, text: null, source: 'frs', ...over });
const note = (body, authorName = null) => ({ body, authorName, writtenAt: '2026-12-29T15:00:00.00' });
const sheetOf = (values, flags, unknownHeaders = []) => ({ parsed: { values, unknownHeaders, storeCount: 1 }, flags, skipped: 3 });
const run = (sheet, write = true) => workbook.mergeWorkbook({ week: WEEK, sheet, roster: require('../routes/auth').USER_ROSTER, fileName: 'wb.xlsx', by: 'boss', write });

beforeEach(() => {
  jest.resetAllMocks();
  db.getValues.mockResolvedValue([sv('000001', 'cos_var_pct', 1.5), sv('000001', 'rgm_hours', 40)]);
  db.getFlags.mockResolvedValue([]);
  db.getWeekComments.mockResolvedValue([]);
  db.getAssignments.mockResolvedValue({});
  db.insertFlag.mockImplementation(async f => ({ id: 'new-' + f.metricKey, ...f }));
});

test('a count-only run saves nothing', async () => {
  const r = await run(sheetOf([sv('000001', 'x_top_i9', null, { text: '2' })], [
    { storeId: '000001', metricKey: 'cos_var_pct', comments: [note('Over ordered')] },
  ], [{ key: 'x_top_i9', header: 'I-9 Pending', block: 'top' }]), false);
  expect(r).toMatchObject({ written: false, commentsAdded: 1, cellsNew: 1, valuesFilled: 1, newColumns: ['I-9 Pending'], notOnStoreRows: 3 });
  for (const fn of [db.insertFlag, db.addComment, db.upsertValues, db.ensureMetric, db.saveWeekLoad, db.setFlagStatus]) expect(fn).not.toHaveBeenCalled();
});

test('comments land on the cell with their author and time, and a nameless one is labelled', async () => {
  const r = await run(sheetOf([], [{ storeId: '000001', metricKey: 'cos_var_pct', comments: [note('Over ordered'), note('Fixed', 'Coach A')] }]));
  expect(db.insertFlag).toHaveBeenCalledWith({ weekStart: '2026-12-22', storeId: '000001', metricKey: 'cos_var_pct', origin: 'manual', status: 'waiting', by: 'boss' });
  expect(db.setFlagStatus).toHaveBeenCalledWith('new-cos_var_pct', 'answered', 'boss');
  expect(db.addComment).toHaveBeenCalledWith({ flagId: 'new-cos_var_pct', author: null, authorName: 'FRS workbook', body: 'Over ordered', writtenAt: '2026-12-29T15:00:00.00', imported: true });
  expect(db.addComment).toHaveBeenCalledWith(expect.objectContaining({ author: 'coacha', authorName: 'Coach A', body: 'Fixed' }));
  expect(r).toMatchObject({ written: true, commentsAdded: 2, noName: 1 });
  expect(db.saveWeekLoad).toHaveBeenCalledWith(expect.objectContaining({ kind: 'workbook', fileName: 'wb.xlsx', loadedBy: 'boss' }));
});

test('a flag P.AI already raised is answered, not duplicated; a closed one stays closed', async () => {
  db.getFlags.mockResolvedValue([
    { id: 'f1', storeId: '000001', metricKey: 'cos_var_pct', status: 'waiting', origin: 'auto' },
    { id: 'f2', storeId: '000001', metricKey: 'rgm_hours', status: 'closed', origin: 'auto' },
  ]);
  db.insertFlag.mockImplementation(async f => ({ id: f.metricKey === 'rgm_hours' ? 'f2' : 'f1', status: f.metricKey === 'rgm_hours' ? 'closed' : 'waiting', storeId: f.storeId }));
  const r = await run(sheetOf([], [
    { storeId: '000001', metricKey: 'cos_var_pct', comments: [note('Why')] },
    { storeId: '000001', metricKey: 'rgm_hours', comments: [note('Vacation')] },
  ]));
  expect(r).toMatchObject({ cellsMatched: 2, cellsNew: 0, piOnly: 0 });
  expect(db.setFlagStatus).toHaveBeenCalledTimes(1);
  expect(db.setFlagStatus).toHaveBeenCalledWith('f1', 'answered', 'boss');
});

test('a second run adds nothing, and a repeated body is counted, not collapsed', async () => {
  db.getFlags.mockResolvedValue([{ id: 'f1', storeId: '000001', metricKey: 'cos_var_pct', status: 'answered', origin: 'manual' }]);
  db.getWeekComments.mockResolvedValue([{ flagId: 'f1', body: 'Termed\n' }]); // as the one-off import stored it
  const r = await run(sheetOf([], [{ storeId: '000001', metricKey: 'cos_var_pct', comments: [note('Termed'), note(' Termed ')] }]));
  expect(r).toMatchObject({ commentsAdded: 1, commentsAlready: 1 });
  expect(db.addComment).toHaveBeenCalledTimes(1);
});

test('a run that stopped after the comments but before the status is finished by the next one', async () => {
  db.getFlags.mockResolvedValue([{ id: 'f1', storeId: '000001', metricKey: 'cos_var_pct', status: 'waiting', origin: 'manual' }]);
  db.getWeekComments.mockResolvedValue([{ flagId: 'f1', body: 'Why' }]);
  db.insertFlag.mockResolvedValue({ id: 'f1', status: 'waiting', storeId: '000001' });
  const r = await run(sheetOf([], [{ storeId: '000001', metricKey: 'cos_var_pct', comments: [note('Why')] }]));
  expect(r).toMatchObject({ commentsAdded: 0, commentsAlready: 1 });
  expect(db.addComment).not.toHaveBeenCalled();
  expect(db.setFlagStatus).toHaveBeenCalledWith('f1', 'answered', 'boss');
});

test('a yellow cell with no comment becomes a hand-made waiting flag; one already flagged is left alone', async () => {
  db.getFlags.mockResolvedValue([{ id: 'f2', storeId: '000001', metricKey: 'rgm_hours', status: 'waiting', origin: 'auto' }]);
  const r = await run(sheetOf([], [
    { storeId: '000001', metricKey: 'cos_var_pct', comments: [] },
    { storeId: '000001', metricKey: 'rgm_hours', comments: [] },
  ]));
  expect(r).toMatchObject({ highlightsNew: 1, highlightsMatched: 1, commentsAdded: 0 });
  expect(db.insertFlag).toHaveBeenCalledTimes(1);
  expect(db.insertFlag).toHaveBeenCalledWith(expect.objectContaining({ metricKey: 'cos_var_pct', origin: 'manual', status: 'waiting' }));
  expect(db.addComment).not.toHaveBeenCalled();
});

test('no loaded number is changed: only blanks are filled, differences are counted, stray headers and other stores dropped', async () => {
  const r = await run(sheetOf([
    sv('000001', 'cos_var_pct', 1.5), sv('000001', 'rgm_hours', 44),
    sv('000001', 'x_top_i9', 2, { rowOrder: 99 }), sv('000001', 'x_top_454', 5), sv('000009', 'x_top_i9', 1),
    { rowType: 'total', rowKey: 'Area', storeId: null, rowOrder: 1, metricKey: 'x_top_i9', num: 3, text: null, source: 'frs' },
  ], [{ storeId: '000009', metricKey: 'x_top_i9', comments: [note('x')] }],
  [{ key: 'x_top_i9', header: 'I-9 Pending', block: 'top' }, { key: 'x_top_454', header: '454', block: 'top' }]));
  expect(r).toMatchObject({ numbersSame: 1, numbersDiffer: 1, differBy: { rgm_hours: 1 }, valuesFilled: 1, notInWeek: 1 });
  expect(db.upsertValues).toHaveBeenCalledWith('2026-12-22', [expect.objectContaining({ storeId: '000001', metricKey: 'x_top_i9', num: 2, rowOrder: 7, source: 'workbook' })]);
  expect(db.ensureMetric).toHaveBeenCalledTimes(1);
  expect(db.ensureMetric).toHaveBeenCalledWith('x_top_i9', 'I-9 Pending', 'top');
  expect(db.insertFlag).not.toHaveBeenCalled();
});

test('a week with no stores loaded is refused', async () => {
  db.getValues.mockResolvedValue([]);
  await expect(run(sheetOf([], []))).rejects.toThrow('Load the FRS for that week first');
});

describe('POST /api/frs/upload/workbook', () => {
  const app = express();
  app.use('/api/frs', require('../routes/frs'));
  const admin = { username: 'boss', name: 'Region X', role: 'rdo', scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A'] } };
  const post = fields => {
    const r = request(app).post('/api/frs/upload/workbook');
    for (const [k, v] of Object.entries(fields)) r.field(k, v);
    return r.attach('file', Buffer.from('x'), 'wb.xlsx');
  };

  beforeEach(() => db.getWeeks.mockResolvedValue([{ weekStart: '2026-12-22', loads: [{ kind: 'frs' }] }]));

  test('a week with no FRS loaded is refused, even if speed is there', async () => {
    mockUser = admin;
    db.getWeeks.mockResolvedValue([{ weekStart: '2026-12-22', loads: [{ kind: 'speed' }] }]);
    const spy = jest.spyOn(workbook, 'readWeek').mockResolvedValue(sheetOf([], []));
    const res = await post({ weekStart: '2026-12-22', confirm: 'yes' });
    expect(res.body.error).toBe('Load the FRS for that week first');
    expect(db.saveWeekLoad).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('a coach is refused', async () => {
    mockUser = { username: 'coacha', name: 'Coach A', role: 'area_coach', scope: { type: 'area_coach', ac_name: 'Coach A' } };
    expect((await post({ weekStart: '2026-12-22' })).status).toBe(403);
  });

  test('a file that is not a workbook, or a workbook without the week, is refused and nothing is saved', async () => {
    mockUser = admin;
    const bad = await request(app).post('/api/frs/upload/workbook').field('weekStart', '2026-12-22').attach('file', Buffer.from('a,b'), 'wb.csv');
    expect(bad.body.error).toBe('Not an Excel workbook');
    const spy = jest.spyOn(workbook, 'readWeek').mockRejectedValue(new Error('No p13w4 tab in that workbook'));
    const res = await post({ weekStart: '2026-12-22', confirm: 'yes' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('No p13w4 tab in that workbook');
    expect(db.saveWeekLoad).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('without confirm it only counts; with confirm=yes it writes', async () => {
    mockUser = admin;
    const spy = jest.spyOn(workbook, 'readWeek').mockResolvedValue(sheetOf([], [{ storeId: '000001', metricKey: 'cos_var_pct', comments: [note('Why')] }]));
    const dry = await post({ weekStart: '2026-12-22' });
    expect(dry.body).toMatchObject({ written: false, commentsAdded: 1 });
    expect(db.addComment).not.toHaveBeenCalled();
    const wet = await post({ weekStart: '2026-12-22', confirm: 'yes' });
    expect(wet.body).toMatchObject({ written: true, commentsAdded: 1 });
    expect(db.addComment).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe('green means closed', () => {
  const { isGreen } = require('../scripts/import-frs-workbooks');

  test.each([
    [{ argb: 'FF00B050' }, true], [{ argb: 'FF92D050' }, true], [{ theme: 6, tint: 0.4 }, true],
    [{ theme: 6, tint: 0.8 }, false], [{ argb: 'FFFFFF00' }, false], [{ argb: 'FFFFE699' }, false], [{ theme: 4, tint: 0.4 }, false], [undefined, false],
  ])('fill %p green: %p', (fg, want) => expect(isGreen(fg)).toBe(want));

  test('a green commented cell ends closed: new, waiting or answered here; a cleared or closed one is left', async () => {
    db.getFlags.mockResolvedValue([
      { id: 'f1', storeId: '000001', metricKey: 'cos_var_pct', status: 'answered', origin: 'manual' },
      { id: 'f2', storeId: '000001', metricKey: 'rgm_hours', status: 'cleared', origin: 'auto' },
    ]);
    db.getWeekComments.mockResolvedValue([{ flagId: 'f1', body: 'Why' }]);
    db.getValues.mockResolvedValue([sv('000001', 'cos_var_pct', 1.5), sv('000001', 'rgm_hours', 40), sv('000001', 'disc_pct', 2)]);
    db.insertFlag.mockImplementation(async f => (f.metricKey === 'cos_var_pct' ? { id: 'f1', status: 'answered' } : { id: 'new', status: 'waiting' }));
    const r = await run(sheetOf([], [
      { storeId: '000001', metricKey: 'cos_var_pct', status: 'answered', closed: true, comments: [note('Why')] }, // loaded before green was known
      { storeId: '000001', metricKey: 'rgm_hours', status: 'closed', closed: true, comments: [] },
      { storeId: '000001', metricKey: 'disc_pct', status: 'answered', closed: true, comments: [note('Fixed')] },
    ]));
    expect(r).toMatchObject({ closed: 2, commentsAdded: 1, commentsAlready: 1 });
    expect(db.setFlagStatus.mock.calls).toEqual([['f1', 'closed', 'boss'], ['new', 'closed', 'boss']]);
    expect(db.addComment).toHaveBeenCalledTimes(1);
  });

  test('green with no comment closes what P.AI is waiting on, and makes nothing where there is no flag', async () => {
    db.getFlags.mockResolvedValue([{ id: 'f1', storeId: '000001', metricKey: 'cos_var_pct', status: 'waiting', origin: 'auto' }]);
    db.insertFlag.mockResolvedValue({ id: 'f1', status: 'waiting', storeId: '000001' });
    const r = await run(sheetOf([], [
      { storeId: '000001', metricKey: 'cos_var_pct', status: 'closed', closed: true, comments: [] },
      { storeId: '000001', metricKey: 'rgm_hours', status: 'closed', closed: true, comments: [] },
    ]));
    expect(r).toMatchObject({ closed: 1, highlightsNew: 0, highlightsMatched: 0, piOnly: 0 });
    expect(db.insertFlag).toHaveBeenCalledTimes(1);
    expect(db.setFlagStatus).toHaveBeenCalledWith('f1', 'closed', 'boss');
  });
});

test('WIN and HutBot fractions are stored as whole percents, and Schedule Checker is left out', async () => {
  const r = await run(sheetOf([
    sv('000001', 'win_score', 0.52), sv('000001', 'hutbot_on_time_pct', 1), sv('000001', 'x_top_schedule_checker', 300),
  ], [], [{ key: 'x_top_schedule_checker', header: 'Schedule Checker', block: 'top' }]));
  expect(r).toMatchObject({ valuesFilled: 2, newColumns: [] });
  expect(db.upsertValues.mock.calls[0][1].map(v => [v.metricKey, v.num])).toEqual([['win_score', 52], ['hutbot_on_time_pct', 100]]);
});

describe('POST /api/frs/tidy-columns and the stored Win Score', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/frs', require('../routes/frs'));
  const rdo = { username: 'boss', name: 'Region X', role: 'rdo', scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A'] } };

  test('only an admin may tidy; without confirm it only counts', async () => {
    mockUser = rdo;
    expect((await request(app).post('/api/frs/tidy-columns').send({ confirm: 'yes' })).status).toBe(403);
    expect(db.tidyColumns).not.toHaveBeenCalled();
    mockUser = { ...rdo, admin: true };
    db.tidyColumns.mockResolvedValue({ written: false, merged: [] });
    await request(app).post('/api/frs/tidy-columns').send({});
    expect(db.tidyColumns).toHaveBeenLastCalledWith(false);
    await request(app).post('/api/frs/tidy-columns').send({ confirm: 'yes' });
    expect(db.tidyColumns).toHaveBeenLastCalledWith(true);
  });

  test('a Win Score saved for the week is shown; the SMG pull only fills a gap', async () => {
    mockUser = { ...rdo, admin: true };
    db.getAssignments.mockResolvedValue({
      '000001': { store_id: '000001', store_name: 'One', area_coach: 'Coach A', region_coach: 'Region X' },
      '000002': { store_id: '000002', store_name: 'Two', area_coach: 'Coach A', region_coach: 'Region X' },
    });
    db.getValues.mockResolvedValue([sv('000001', 'win_score', 52), sv('000002', 'rgm_hours', 40)]);
    db.getMetrics.mockResolvedValue([]);
    db.getWinScores.mockResolvedValue({ '000001': 80, '000002': 61 });
    const res = await request(app).get('/api/frs/week/2026-12-22');
    expect(res.body.rows.map(r => r.cells.win_score.num)).toEqual([52, 61]);
  });
});
