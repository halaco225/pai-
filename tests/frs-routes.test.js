// The FRS Review API against mocks only: no database, no spreadsheets. These pin
// down who may do what, that scope comes from the session, and the upload flow.
const express = require('express');
const request = require('supertest');
const fs = require('fs');

let mockUser;
jest.mock('../middleware/auth', () => ({
  requireAuth: (req, res, next) => { req.session = { user: mockUser }; next(); },
}));
jest.mock('../routes/auth', () => ({
  USER_ROSTER: [
    { role: 'rdo', name: 'Region X', scope: { rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } },
    { role: 'rdo', name: 'Region Y', scope: { rc_name: 'Region Y', area_coaches: ['Coach C'] } },
  ],
}));
jest.mock('../services/frs-db');
jest.mock('../services/parsers/frs-parser', () => ({ ...jest.requireActual('../services/parsers/frs-parser'), parseFrsFile: jest.fn() }));
// Only the file read is mocked: propose and apply run for real on the rows a test gives.
jest.mock('../services/parsers/frs-other-parser', () => ({ ...jest.requireActual('../services/parsers/frs-other-parser'), readRows: jest.fn() }));
jest.mock('../services/frs-other-ai', () => ({ suggest: jest.fn() }));
jest.mock('../services/parsers/frs-extras-parser', () => ({
  parseSpeedFile: jest.fn(), parseRoutinesFile: jest.fn(),
  SPEED_KEYS: jest.requireActual('../services/parsers/frs-extras-parser').SPEED_KEYS,
}));
jest.mock('../services/rc-db');
jest.mock('../services/intel-ods', () => ({ pullReport: jest.fn() }));

const db = require('../services/frs-db');
const rcDb = require('../services/rc-db');
const { parseFrsFile } = require('../services/parsers/frs-parser');
const { parseSpeedFile } = require('../services/parsers/frs-extras-parser');

const app = express();
app.use(express.json());
app.use('/api/frs', require('../routes/frs'));

const WEEK = '2026-12-15';
const FLAG_ID = '11111111-1111-4111-8111-111111111111';
const assignments = {
  '000001': { store_id: '000001', store_name: 'Store One', area_coach: 'Coach A', region_coach: 'Region X', vp: 'VP One' },
  '000002': { store_id: '000002', store_name: 'Store Two', area_coach: 'Coach B', region_coach: 'Region X', vp: 'VP One' },
  '000003': { store_id: '000003', store_name: 'Store Three', area_coach: 'Coach C', region_coach: 'Region Y', vp: 'VP One' },
};
const coachA  = { username: 'coacha', name: 'Coach A', role: 'area_coach', scope: { type: 'area_coach', ac_name: 'Coach A' } };
const regionX = { username: 'regionx', name: 'Region X', role: 'rdo', scope: { type: 'rdo', rc_name: 'Region X', area_coaches: ['Coach A', 'Coach B'] } };
const sv = (storeId, metricKey, num) => ({ rowType: 'store', rowKey: storeId, storeId, rowOrder: 1, metricKey, num, text: null, source: 'frs' });
const flag = (over = {}) => ({ id: FLAG_ID, weekStart: WEEK, storeId: '000001', metricKey: 'rgm_hours', origin: 'auto', status: 'waiting', commentCount: 0, ...over });

// The routes remove their temp file in a finally, after the reply: checking the unlink
// call (which still really removes it) does not race the disk.
const realUnlink = fs.unlink;
const removed = p => expect(fs.unlink).toHaveBeenCalledWith(p, expect.any(Function));

let errSpy;
beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(fs, 'unlink').mockImplementation(realUnlink);
  mockUser = coachA;
  db.getAssignments.mockResolvedValue(assignments);
  db.getValues.mockResolvedValue([sv('000001', 'rgm_hours', 40), sv('000002', 'rgm_hours', 40), sv('000003', 'rgm_hours', 40)]);
  db.getMetrics.mockResolvedValue([{ metricKey: 'rgm_hours', label: 'RGM Hours', dir: 'below', threshold: 47, active: true, inputType: null }]);
  db.getFlags.mockResolvedValue([]);
  db.getWeeks.mockResolvedValue([]);
  db.getWinScores.mockResolvedValue({});
  db.insertFlag.mockResolvedValue(flag());
  db.setFlagStatus.mockImplementation(async (id, status) => flag({ status }));
  db.addComment.mockImplementation(async c => ({ id: 'c1', ...c }));
  db.deleteFlags.mockResolvedValue(0);
  db.getRemindedCoaches.mockResolvedValue([]);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
// Only the 500 test may log; anywhere else a console.error is an unexpected failure.
afterEach(() => { const calls = errSpy.mock.calls; errSpy.mockRestore(); expect(calls).toEqual([]); });

const comment = (body = {}) => request(app).post('/api/frs/comment')
  .send({ weekStart: WEEK, storeId: '000001', metricKey: 'rgm_hours', body: 'Short a manager', ...body });
const upload = fields => {
  let r = request(app).post('/api/frs/upload');
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  return r.attach('file', Buffer.from('a report'), fields.name || 'week.xlsx');
};

describe('POST /comment', () => {
  test('coach A on store 000002 -> 403 and no comment written', async () => {
    const res = await comment({ storeId: '000002' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Not your store');
    expect(db.addComment).not.toHaveBeenCalled();
  });

  test('coach A on 000001 with a waiting flag -> one comment, status answered', async () => {
    const res = await comment();
    expect(res.status).toBe(200);
    expect(db.addComment).toHaveBeenCalledTimes(1);
    expect(db.setFlagStatus).toHaveBeenCalledWith(FLAG_ID, 'answered', 'coacha');
    expect(res.body.flag.status).toBe('answered');
  });

  test('two posts for one cell both go through insertFlag and carry its id', async () => {
    await comment();
    db.insertFlag.mockResolvedValue(flag({ status: 'answered', commentCount: 1 }));
    await comment({ body: 'And again' });
    expect(db.insertFlag).toHaveBeenCalledTimes(2);
    expect(db.addComment.mock.calls.map(c => c[0].flagId)).toEqual([FLAG_ID, FLAG_ID]);
  });

  test('empty body -> 400', async () => {
    const res = await comment({ body: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Comment is empty');
  });

  test('4001 characters -> 400', async () => {
    const res = await comment({ body: 'x'.repeat(4001) });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Comment is too long');
  });

  test('a cell with no value that week -> 404 and no flag made', async () => {
    const res = await comment({ metricKey: 'nothing_here' });
    expect(res.status).toBe(404);
    expect(db.insertFlag).not.toHaveBeenCalled();
  });

  test('a cleared flag -> 409 and no comment written', async () => {
    db.insertFlag.mockResolvedValue(flag({ status: 'cleared' }));
    const res = await comment();
    expect(res.status).toBe(409);
    expect(db.addComment).not.toHaveBeenCalled();
  });
});

describe('POST /flag', () => {
  test('coach A -> 403', async () => {
    const res = await request(app).post('/api/frs/flag').send({ weekStart: WEEK, storeId: '000001', metricKey: 'rgm_hours' });
    expect(res.status).toBe(403);
    expect(db.insertFlag).not.toHaveBeenCalled();
  });

  test('region X on store 000003 -> 403', async () => {
    mockUser = regionX;
    const res = await request(app).post('/api/frs/flag').send({ weekStart: WEEK, storeId: '000003', metricKey: 'rgm_hours' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Not your store');
    expect(db.insertFlag).not.toHaveBeenCalled();
  });

  test('region X on 000001 adds a manual waiting flag; a cleared one reopens', async () => {
    mockUser = regionX;
    db.insertFlag.mockResolvedValue(flag({ status: 'cleared' }));
    const res = await request(app).post('/api/frs/flag').send({ weekStart: WEEK, storeId: '000001', metricKey: 'rgm_hours' });
    expect(res.status).toBe(200);
    expect(db.insertFlag).toHaveBeenCalledWith(expect.objectContaining({ origin: 'manual', status: 'waiting', storeId: '000001' }));
    expect(db.setFlagStatus).toHaveBeenCalledWith(FLAG_ID, 'waiting', 'regionx');
  });
});

describe('POST /flag/:id/:action', () => {
  test('clear on an answered flag -> 409', async () => {
    mockUser = regionX;
    db.getFlag.mockResolvedValue(flag({ status: 'answered' }));
    const res = await request(app).post(`/api/frs/flag/${FLAG_ID}/clear`);
    expect(res.status).toBe(409);
    expect(db.setFlagStatus).not.toHaveBeenCalled();
  });

  test('a malformed flag id -> 404 before any query', async () => {
    mockUser = regionX;
    const res = await request(app).post('/api/frs/flag/not-a-uuid/close');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('No such item');
    expect(db.getFlag).not.toHaveBeenCalled();
  });

  test('an action outside close/reopen/clear -> 400', async () => {
    mockUser = regionX;
    const res = await request(app).post(`/api/frs/flag/${FLAG_ID}/comment`);
    expect(res.status).toBe(400);
    expect(db.setFlagStatus).not.toHaveBeenCalled();
  });

  test('region X closing a flag on 000003 -> 403', async () => {
    mockUser = regionX;
    db.getFlag.mockResolvedValue(flag({ storeId: '000003' }));
    const res = await request(app).post(`/api/frs/flag/${FLAG_ID}/close`);
    expect(res.status).toBe(403);
    expect(db.setFlagStatus).not.toHaveBeenCalled();
  });
});

describe('POST /upload', () => {
  test('coach A -> 403 and nothing parsed', async () => {
    const res = await upload({ kind: 'frs', weekStart: WEEK });
    expect(res.status).toBe(403);
    expect(parseFrsFile).not.toHaveBeenCalled();
  });

  test('weekStart 2026-12-16 -> 400', async () => {
    mockUser = regionX;
    const res = await upload({ kind: 'frs', weekStart: '2026-12-16' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Not the start of a fiscal week');
  });

  test('a store with no assignment comes back as unassigned', async () => {
    mockUser = regionX;
    parseFrsFile.mockReturnValue({ values: [sv('000001', 'rgm_hours', 50), sv('000009', 'rgm_hours', 50)], unknownHeaders: [], storeCount: 2 });
    const res = await upload({ kind: 'frs', weekStart: WEEK });
    expect(res.status).toBe(200);
    expect(res.body.unassigned).toEqual(['000009']);
    expect(res.body.storeCount).toBe(2);
  });

  test('a parser error -> 400 with its message and the temp file is gone', async () => {
    mockUser = regionX;
    parseFrsFile.mockImplementation(() => { throw new Error('Not an FRS export'); });
    const res = await upload({ kind: 'frs', weekStart: WEEK });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Not an FRS export');
    removed(parseFrsFile.mock.calls[0][0]);
  });

  test('a file that is not a spreadsheet -> 400', async () => {
    mockUser = regionX;
    const res = await upload({ kind: 'frs', weekStart: WEEK, name: 'week.pdf' });
    expect(res.status).toBe(400);
    expect(parseFrsFile).not.toHaveBeenCalled();
  });

  test('reconcile results are applied and speed keys survive an FRS re-load', async () => {
    mockUser = regionX;
    db.getWeeks.mockResolvedValue([{ weekStart: WEEK, loads: [{ kind: 'speed' }] }]);
    parseFrsFile.mockReturnValue({ values: [sv('000001', 'rgm_hours', 40), sv('000001', 'otd', 20)], unknownHeaders: [{ block: 'top', header: 'New Thing', key: 'x_top_new_thing' }], storeCount: 1 });
    db.getFlags.mockResolvedValue([flag({ id: 'old', storeId: '000002' }), flag({ id: 'keep', storeId: '000003', metricKey: 'rgm_hours', status: 'answered' })]);
    db.getValues.mockResolvedValue([sv('000001', 'rgm_hours', 40), sv('000002', 'rgm_hours', 50)]);
    db.deleteFlags.mockResolvedValue(1);
    const res = await upload({ kind: 'frs', weekStart: WEEK });
    expect(res.status).toBe(200);
    expect(db.ensureMetric).toHaveBeenCalledWith('x_top_new_thing', 'New Thing', 'top');
    expect(db.upsertValues.mock.calls[0][1].map(v => v.metricKey)).toEqual(['rgm_hours']);
    expect(db.insertFlag).toHaveBeenCalledWith(expect.objectContaining({ storeId: '000001', metricKey: 'rgm_hours', origin: 'auto', status: 'waiting' }));
    expect(db.deleteFlags).toHaveBeenCalledWith(['old']);
    expect(res.body).toMatchObject({ flagged: 1, removed: 1 });
  });

  test('an FRS file with no stores -> 400 and nothing saved', async () => {
    mockUser = regionX;
    parseFrsFile.mockReturnValue({ values: [{ rowType: 'total', rowKey: 'Total', storeId: null, rowOrder: 1, metricKey: 'net_sales', num: 5, text: null, source: 'frs' }], unknownHeaders: [], storeCount: 0 });
    const res = await upload({ kind: 'frs', weekStart: WEEK });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'No stores found in that file' });
    expect(db.upsertValues).not.toHaveBeenCalled();
    expect(db.saveWeekLoad).not.toHaveBeenCalled();
    expect(db.ensureMetric).not.toHaveBeenCalled();
    removed(parseFrsFile.mock.calls[0][0]);
  });

  test('speed upload uses the speed parser', async () => {
    mockUser = regionX;
    parseSpeedFile.mockReturnValue({ values: [sv('000001', 'otd', 20)] });
    const res = await upload({ kind: 'speed', weekStart: WEEK });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ storeCount: 1, unknownHeaders: [] });
    expect(db.saveWeekLoad).toHaveBeenCalledWith(expect.objectContaining({ kind: 'speed', weekStart: WEEK, loadedBy: 'regionx' }));
  });
});

describe('other file', () => {
  const { readRows } = require('../services/parsers/frs-other-parser');
  const { suggest } = require('../services/frs-other-ai');
  const admin = { ...regionX, admin: true };
  const ROWS = [
    ['Store #', 'Cheese Variance', 'Net Sales'],
    ['000001', 1.5, 900],
    ['000002', 2.5, 800],
    ['Coach A Total', 2, 1700],
  ];
  const post = (path, fields) => {
    let r = request(app).post('/api/frs/upload/other' + path);
    for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
    return r.attach('file', Buffer.from('a sheet'), 'cheese.xlsx');
  };
  const preview = (fields = {}) => post('/preview', { weekStart: WEEK, ...fields });
  const confirm = (mapping, fields = {}) =>
    post('', { weekStart: WEEK, mapping: typeof mapping === 'string' ? mapping : JSON.stringify(mapping), ...fields });
  const cheese = (over = {}) => ({ headerRow: 0, storeCol: 0, columns: [{ index: 1, label: 'Cheese', dir: null, threshold: null, ...over }] });
  const nothingWritten = () => {
    for (const f of ['ensureMetric', 'upsertValues', 'saveWeekLoad', 'updateThreshold', 'insertFlag']) expect(db[f]).not.toHaveBeenCalled();
  };
  beforeEach(() => readRows.mockReturnValue(ROWS));

  describe('preview', () => {
    test('an area coach -> 403 and nothing read', async () => {
      const res = await preview();
      expect(res.status).toBe(403);
      expect(readRows).not.toHaveBeenCalled();
    });

    test('lines the rows up by store, writes nothing, and removes the temp file', async () => {
      mockUser = regionX;
      const res = await preview();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        fileName: 'cheese.xlsx', storeHeader: 'Store #', headerRow: 0, storeCol: 0,
        matched: 2, unmatched: 1, unmatchedSamples: ['Coach A Total'], note: null,
        columns: [
          { index: 1, header: 'Cheese Variance', label: 'Cheese Variance', include: true, dir: null, threshold: null, samples: ['1.5', '2.5', '2'] },
          { index: 2, header: 'Net Sales', label: 'Net Sales', include: true, dir: null, threshold: null, samples: ['900', '800', '1700'] },
        ],
      });
      nothingWritten();
      removed(readRows.mock.calls[0][0]);
    });

    test('no instructions: suggest is never called', async () => {
      mockUser = regionX;
      await preview({ instructions: '   ' });
      expect(suggest).not.toHaveBeenCalled();
    });

    test('instructions: the choices are merged into the columns', async () => {
      mockUser = regionX;
      suggest.mockResolvedValue({ columns: [{ index: 1, label: 'Cheese', include: true, dir: 'above', threshold: 2 }, { index: 2, label: 'Net Sales', include: false, dir: null, threshold: null }], note: 'Kept cheese.' });
      const res = await preview({ instructions: 'only cheese, flag over 2' });
      expect(suggest).toHaveBeenCalledWith({
        headers: [{ index: 1, header: 'Cheese Variance' }, { index: 2, header: 'Net Sales' }],
        sampleRows: ROWS.slice(1),
        instructions: 'only cheese, flag over 2',
      });
      expect(res.body.note).toBe('Kept cheese.');
      expect(res.body.columns.map(c => [c.label, c.include, c.dir, c.threshold])).toEqual([['Cheese', true, 'above', 2], ['Net Sales', false, null, null]]);
      nothingWritten();
    });

    test('instructions that cannot be read: the plain proposal with a note', async () => {
      mockUser = regionX;
      suggest.mockRejectedValue(new Error('Could not read the instructions'));
      const res = await preview({ instructions: 'only cheese' });
      expect(res.status).toBe(200);
      expect(res.body.note).toBe('Could not read the instructions; showing every column.');
      expect(res.body.columns.every(c => c.include && c.label === c.header)).toBe(true);
    });

    test('instructions over 1000 characters -> 400', async () => {
      mockUser = regionX;
      const res = await preview({ instructions: 'x'.repeat(1001) });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Instructions are too long');
      expect(suggest).not.toHaveBeenCalled();
    });

    test('a file with no store numbers -> 400 with the reason', async () => {
      mockUser = regionX;
      readRows.mockReturnValue([['A', 'B'], ['x', 1]]);
      const res = await preview();
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('No store numbers found in that file');
    });

    test('a bad week -> 400', async () => {
      mockUser = regionX;
      expect((await preview({ weekStart: '2026-12-16' })).body.error).toBe('Not the start of a fiscal week');
    });
  });

  describe('confirm', () => {
    test('an area coach -> 403', async () => {
      expect((await confirm(cheese())).status).toBe(403);
      nothingWritten();
    });

    test.each([
      ['not json', 'nope', 'Bad mapping'],
      ['null', 'null', 'Bad mapping'],
      ['an array', '[]', 'Bad mapping'],
      ['no columns', { headerRow: 0, storeCol: 0, columns: [] }, 'Pick at least one column'],
      ['41 columns', { headerRow: 0, storeCol: 0, columns: Array.from({ length: 41 }, (_, i) => ({ index: 1, label: 'C' + i })) }, 'Too many columns'],
      ['the store column', { headerRow: 0, storeCol: 0, columns: [{ index: 0, label: 'A' }] }, 'Bad column choice'],
      ['a header row past the sheet', { headerRow: 50, storeCol: 0, columns: [{ index: 1, label: 'A' }] }, 'Bad column choice'],
    ])('%s -> 400 and nothing written', async (_, mapping, error) => {
      mockUser = regionX;
      const res = await confirm(mapping);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
      nothingWritten();
    });

    test('no store in the file is assigned -> 400 No stores matched', async () => {
      mockUser = regionX;
      readRows.mockReturnValue([['Store #', 'Cheese'], ['999999', 1]]);
      const res = await confirm(cheese());
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('No stores matched');
      nothingWritten();
    });

    test('loads each column scoped to the week\'s period, then the values as an "other" load', async () => {
      mockUser = regionX;
      const res = await confirm(cheese());
      expect(res.status).toBe(200);
      expect(db.ensureMetric).toHaveBeenCalledWith('x_extra_cheese', 'Cheese', 'extra', { year: 2026, period: 13 });
      expect(db.upsertValues.mock.calls[0][1].map(v => [v.storeId, v.metricKey, v.num, v.source])).toEqual([['000001', 'x_extra_cheese', 1.5, 'other'], ['000002', 'x_extra_cheese', 2.5, 'other']]);
      expect(db.saveWeekLoad).toHaveBeenCalledWith(expect.objectContaining({ kind: 'other', weekStart: WEEK, fileName: 'cheese.xlsx', loadedBy: 'regionx' }));
      expect(db.ensureMetric.mock.invocationCallOrder[0]).toBeLessThan(db.upsertValues.mock.invocationCallOrder[0]);
      expect(res.body).toMatchObject({ storeCount: 2, columns: [{ key: 'x_extra_cheese', label: 'Cheese' }], rulesSkipped: [], unassigned: [] });
      removed(readRows.mock.calls[0][0]);
    });

    test('a key sent in the mapping is ignored', async () => {
      mockUser = regionX;
      await confirm(cheese({ key: 'net_sales' }));
      expect(db.ensureMetric.mock.calls[0][0]).toBe('x_extra_cheese');
      expect(db.upsertValues.mock.calls[0][1].every(v => v.metricKey === 'x_extra_cheese')).toBe(true);
    });

    test('an admin\'s rule on a new column is set before the load', async () => {
      mockUser = admin;
      db.getMetric.mockResolvedValue(null);
      const res = await confirm(cheese({ dir: 'above', threshold: 2 }));
      expect(db.updateThreshold).toHaveBeenCalledWith('x_extra_cheese', { dir: 'above', threshold: 2, active: true });
      expect(db.updateThreshold.mock.invocationCallOrder[0]).toBeLessThan(db.upsertValues.mock.invocationCallOrder[0]);
      expect(res.body.rulesSkipped).toEqual([]);
    });

    test('an existing column with no rule takes the admin\'s rule', async () => {
      mockUser = admin;
      db.getMetric.mockResolvedValue({ metricKey: 'x_extra_cheese', dir: null, threshold: null, active: true });
      await confirm(cheese({ dir: 'below', threshold: -1 }));
      expect(db.updateThreshold).toHaveBeenCalledWith('x_extra_cheese', { dir: 'below', threshold: -1, active: true });
    });

    test('an existing rule is never overwritten, and is listed', async () => {
      mockUser = admin;
      db.getMetric.mockResolvedValue({ metricKey: 'x_extra_cheese', dir: 'below', threshold: 1, active: true });
      const res = await confirm(cheese({ dir: 'above', threshold: 2 }));
      expect(db.updateThreshold).not.toHaveBeenCalled();
      expect(res.body.rulesSkipped).toEqual(['Cheese']);
    });

    test('a reviewer who cannot edit thresholds sets no rule, and it is listed', async () => {
      mockUser = regionX;
      const res = await confirm(cheese({ dir: 'above', threshold: 2 }));
      expect(db.updateThreshold).not.toHaveBeenCalled();
      expect(res.body.rulesSkipped).toEqual(['Cheese']);
    });

    test('half a rule (a dir with no number, or a number with no dir) is not applied, and is listed', async () => {
      mockUser = admin;
      for (const half of [{ dir: 'above', threshold: null }, { dir: 'above', threshold: 'lots' }, { dir: null, threshold: 2 }, { dir: 'sideways', threshold: 2 }]) {
        const res = await confirm(cheese(half));
        expect(res.body.rulesSkipped).toEqual(['Cheese']);
      }
      expect(db.updateThreshold).not.toHaveBeenCalled();
    });

    test('no rule at all is not listed', async () => {
      mockUser = admin;
      expect((await confirm(cheese())).body.rulesSkipped).toEqual([]);
    });

    test('the same name loaded again in another period: scoped to the new period, its rule kept and listed', async () => {
      mockUser = admin;
      const P12 = '2026-11-03';
      db.getMetric.mockResolvedValue({ metricKey: 'x_extra_cheese', dir: 'below', threshold: 1, active: true, fiscalYear: 2026, period: 13 });
      const res = await confirm(cheese({ dir: 'above', threshold: 2 }), { weekStart: P12 });
      expect(res.status).toBe(200);
      expect(db.ensureMetric).toHaveBeenCalledWith('x_extra_cheese', 'Cheese', 'extra', { year: 2026, period: 12 });
      expect(db.saveWeekLoad).toHaveBeenCalledWith(expect.objectContaining({ weekStart: P12, period: 12, kind: 'other' }));
      expect(db.updateThreshold).not.toHaveBeenCalled();
      expect(res.body.rulesSkipped).toEqual(['Cheese']);
    });
  });
});

describe('metrics', () => {
  test('PUT /metrics/:key by an rdo without admin -> 403', async () => {
    mockUser = regionX;
    const res = await request(app).put('/api/frs/metrics/rgm_hours').send({ dir: 'below', threshold: 45, active: true });
    expect(res.status).toBe(403);
    expect(db.updateThreshold).not.toHaveBeenCalled();
  });

  test('PUT /metrics/:key by an admin with a bad body -> 400, unknown key -> 404', async () => {
    mockUser = { ...regionX, admin: true };
    expect((await request(app).put('/api/frs/metrics/rgm_hours').send({ dir: 'below', threshold: 45 })).status).toBe(400);
    expect((await request(app).put('/api/frs/metrics/rgm_hours').send({ dir: null, threshold: 4, active: true })).status).toBe(400);
    db.getMetric.mockResolvedValue(null);
    expect((await request(app).put('/api/frs/metrics/nope').send({ dir: 'below', threshold: 45, active: true })).status).toBe(404);
    expect(db.updateThreshold).not.toHaveBeenCalled();
  });

  test('POST /metrics validates the label', async () => {
    mockUser = regionX;
    const res = await request(app).post('/api/frs/metrics').send({ year: 2026, period: 13, label: '  --  ', inputType: 'text' });
    expect(res.status).toBe(400);
    expect(db.addPeriodColumn).not.toHaveBeenCalled();
  });
});

describe('reading', () => {
  test('GET /week for coach A has no row or flag for 000002', async () => {
    db.getFlags.mockResolvedValue([flag(), flag({ id: 'f2', storeId: '000002' })]);
    const res = await request(app).get(`/api/frs/week/${WEEK}`);
    expect(res.status).toBe(200);
    expect(res.body.rows.map(r => r.storeId)).toEqual(['000001']);
    expect(res.body.flags.map(f => f.storeId)).toEqual(['000001']);
    expect(res.body.rows[0].label).toBe('000001 Store One');
    expect(res.body.can).toEqual({ upload: false, review: false, remind: false, thresholds: false });
  });

  test('GET /week adds a win_score cell from getWinScores', async () => {
    db.getWinScores.mockResolvedValue({ '000001': 82.5 });
    const res = await request(app).get(`/api/frs/week/${WEEK}`);
    expect(db.getWinScores).toHaveBeenCalledWith('2026-12-21');
    expect(res.body.rows[0].cells.win_score).toEqual({ num: 82.5, text: null, fromSmg: true });
  });

  test('GET /week for a day that is not a week start -> 400', async () => {
    const res = await request(app).get('/api/frs/week/2026-12-16');
    expect(res.status).toBe(400);
  });

  test('GET /cell for an out-of-scope store -> 403 and no history read', async () => {
    const res = await request(app).get('/api/frs/cell').query({ storeId: '000002', metricKey: 'rgm_hours' });
    expect(res.status).toBe(403);
    expect(db.getCellHistory).not.toHaveBeenCalled();
  });

  test('GET /open lists only waiting flags in scope', async () => {
    db.getOpenFlags.mockResolvedValue([{ ...flag(), num: 40, text: null }, { ...flag({ id: 'f2', storeId: '000002' }), num: 40, text: null }]);
    const res = await request(app).get('/api/frs/open');
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ storeId: '000001', storeName: 'Store One', areaCoach: 'Coach A', label: 'RGM Hours', weekLabel: 'P13W3' });
  });

  test('GET /weeks names the last week that has ended in Eastern time, for the upload box', async () => {
    // 00:30 Eastern on Tuesday Dec 29: P13W4 has just ended, though it is still Monday in some zones.
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-29T05:30:00Z'));
    try {
      const res = await request(app).get('/api/frs/weeks');
      expect(res.body.lastEnded).toMatchObject({ weekStart: '2026-12-22', weekEnd: '2026-12-28', period: 13, week: 4 });
    } finally { now.mockRestore(); }
  });

  test('a thrown error -> 500 with no detail', async () => {
    db.getWeeks.mockRejectedValue(new Error('secret detail'));
    const res = await request(app).get('/api/frs/weeks');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong' });
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockClear();
  });
});

describe('PUT /value', () => {
  beforeEach(() => {
    db.getMetrics.mockResolvedValue([
      { metricKey: 'rgm_hours', label: 'RGM Hours', inputType: null },
      { metricKey: 'p_2026_13_ok', label: 'OK?', inputType: 'yesno' },
    ]);
  });
  const put = body => request(app).put('/api/frs/value').send({ weekStart: WEEK, storeId: '000001', metricKey: 'p_2026_13_ok', ...body });

  test('yesno accepts Yes and refuses anything else', async () => {
    expect((await put({ value: 'Yes' })).status).toBe(200);
    expect(db.upsertValues).toHaveBeenCalledWith(WEEK, [expect.objectContaining({ storeId: '000001', metricKey: 'p_2026_13_ok', text: 'Yes', num: null })]);
    expect((await put({ value: 'Maybe' })).status).toBe(400);
  });

  test('a column without an input type -> 400; another store -> 403', async () => {
    expect((await put({ metricKey: 'rgm_hours', value: '3' })).status).toBe(400);
    expect((await put({ storeId: '000002', value: 'Yes' })).status).toBe(403);
  });
});

describe('tracker follow-ups', () => {
  // A fake Supabase client: records every insert and update, hands out ids 101, 102, ...
  let tracker;
  function fakeClient({ insertError, updateError } = {}) {
    let next = 100;
    const calls = [];
    return {
      calls,
      inserts: () => calls.filter(c => c.op === 'insert'),
      updates: () => calls.filter(c => c.op === 'update'),
      from(table) {
        return {
          insert(row) {
            calls.push({ table, op: 'insert', row });
            return { select: () => ({ single: async () => (insertError ? { data: null, error: insertError } : { data: { id: ++next, ...row }, error: null }) }) };
          },
          update(row) {
            const call = { table, op: 'update', row };
            calls.push(call);
            return { eq: async (col, val) => { call.eq = [col, val]; return { error: updateError || null }; } };
          },
        };
      },
    };
  }
  const easternDay = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const tomorrow = () => new Date(Date.parse(easternDay(Date.now())) + 86400000).toISOString().slice(0, 10);
  const followUp = body => request(app).post(`/api/frs/flag/${FLAG_ID}/follow-up`).send(body || {});
  const remind = body => request(app).post(`/api/frs/week/${WEEK}/remind`).send(body || {});
  const withStore4 = { ...assignments, '000004': { store_id: '000004', store_name: 'Store Four', area_coach: null, region_coach: 'Region X', vp: 'VP One' } };

  beforeEach(() => {
    tracker = fakeClient();
    rcDb.getServiceClient.mockReturnValue(tracker);
    db.getFlag.mockResolvedValue(flag());
    db.setFlagFollowUp.mockImplementation(async (id, fuId) => { db.getFlag.mockResolvedValue(flag({ followUpId: fuId })); return true; });
    db.claimReminder.mockResolvedValue(true);
  });

  test('coach A -> 403 and nothing inserted', async () => {
    const res = await followUp();
    expect(res.status).toBe(403);
    expect(tracker.calls).toEqual([]);
  });

  test('region X on a waiting flag: one row for the area coach, due tomorrow, id stored as text', async () => {
    mockUser = regionX;
    const res = await followUp();
    expect(res.status).toBe(200);
    expect(tracker.inserts()).toEqual([{ table: 'follow_ups', op: 'insert', row: {
      text: 'FRS P13W3: 000001 Store One, RGM Hours 40. Needs your comment in P.AI.',
      assigned_to: 'Coach A', status: 'open', source: 'frs', due_date: tomorrow(), due_time: null, notes: [],
    } }]);
    expect(db.setFlagFollowUp).toHaveBeenCalledWith(FLAG_ID, '101');
    expect(res.body.flag.followUpId).toBe('101');
  });

  test('an answered flag -> 409', async () => {
    mockUser = regionX;
    db.getFlag.mockResolvedValue(flag({ status: 'answered' }));
    const res = await followUp();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Nothing is waiting on this item');
    expect(tracker.calls).toEqual([]);
  });

  test('twice -> 409 and only one row', async () => {
    mockUser = regionX;
    expect((await followUp()).status).toBe(200);
    db.getFlag.mockResolvedValue(flag({ followUpId: '101' }));
    const res = await followUp();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Already has a follow-up');
    expect(tracker.inserts()).toHaveLength(1);
  });

  test('a past or malformed due date -> 400', async () => {
    mockUser = regionX;
    const past = await followUp({ dueDate: '2020-01-01' });
    expect(past.status).toBe(400);
    expect(past.body.error).toBe('Due date is in the past');
    expect((await followUp({ dueDate: '2026-02-30' })).status).toBe(400);
    expect((await followUp({ dueDate: 'tomorrow' })).status).toBe(400);
    expect(tracker.calls).toEqual([]);
  });

  test('a store with no area coach -> 400', async () => {
    mockUser = regionX;
    db.getAssignments.mockResolvedValue(withStore4);
    db.getFlag.mockResolvedValue(flag({ storeId: '000004' }));
    const res = await followUp();
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('No area coach on this store');
  });

  test('no tracker client -> 503 and setFlagFollowUp not called', async () => {
    mockUser = regionX;
    rcDb.getServiceClient.mockReturnValue(null);
    const res = await followUp();
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('Tracker is not configured');
    expect(db.setFlagFollowUp).not.toHaveBeenCalled();
  });

  test('storing the id fails -> the new follow-up is completed', async () => {
    mockUser = regionX;
    db.setFlagFollowUp.mockRejectedValue(new Error('db down'));
    const res = await followUp();
    expect(res.status).toBe(500);
    expect(tracker.updates()).toEqual([expect.objectContaining({ table: 'follow_ups', row: expect.objectContaining({ status: 'done' }), eq: ['id', '101'] })]);
    errSpy.mockClear();
  });

  test('remind: one row per coach in scope, skips a coach already reminded, ignores other regions', async () => {
    mockUser = regionX;
    db.getFlags.mockResolvedValue([
      flag({ id: 'a1' }), flag({ id: 'a2', metricKey: 'otd' }), flag({ id: 'a3', metricKey: 'x', status: 'answered' }),
      flag({ id: 'b1', storeId: '000002' }), flag({ id: 'c1', storeId: '000003' }),
    ]);
    db.claimReminder.mockImplementation(async ({ coach }) => coach !== 'Coach B');
    const res = await remind();
    expect(res.status).toBe(200);
    expect(tracker.inserts().map(c => [c.row.assigned_to, c.row.text])).toEqual([
      ['Coach A', 'FRS P13W3: 2 items are waiting for your comment in P.AI.'],
    ]);
    expect(db.claimReminder).toHaveBeenCalledWith({ weekStart: WEEK, coach: 'Coach A', by: 'regionx' });
    expect(db.setReminderFollowUp).toHaveBeenCalledWith(WEEK, 'Coach A', '101');
    expect(res.body).toEqual({ sent: [{ coach: 'Coach A', count: 2 }], skipped: [{ coach: 'Coach B', reason: 'already reminded' }] });
  });

  test('remind reports a store with no area coach under skipped', async () => {
    mockUser = regionX;
    db.getAssignments.mockResolvedValue(withStore4);
    db.getFlags.mockResolvedValue([flag({ id: 'd1', storeId: '000004' })]);
    const res = await remind();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: [], skipped: [{ coach: null, storeId: '000004', reason: 'no area coach' }] });
    expect(tracker.calls).toEqual([]);
  });

  test('a text cell is sent with its text, not "blank"', async () => {
    mockUser = regionX;
    db.getFlag.mockResolvedValue(flag({ metricKey: 'p_ok' }));
    db.getValues.mockResolvedValue([{ ...sv('000001', 'p_ok', null), text: 'No' }]);
    db.getMetrics.mockResolvedValue([{ metricKey: 'p_ok', label: 'OK?', inputType: 'yesno' }]);
    expect((await followUp()).status).toBe(200);
    expect(tracker.inserts()[0].row.text).toBe('FRS P13W3: 000001 Store One, OK? No. Needs your comment in P.AI.');
  });

  test('remind by coach A -> 403', async () => {
    const res = await remind();
    expect(res.status).toBe(403);
    expect(tracker.calls).toEqual([]);
  });

  test('a comment that answers a flag with a follow-up completes it', async () => {
    db.insertFlag.mockResolvedValue(flag({ followUpId: '55' }));
    const res = await comment();
    expect(res.status).toBe(200);
    expect(tracker.updates()).toEqual([expect.objectContaining({ eq: ['id', '55'], row: expect.objectContaining({ status: 'done' }) })]);
    expect(db.clearFlagFollowUp).toHaveBeenCalledWith(FLAG_ID, '55');
  });

  test('the last waiting item answered also completes the coach reminder and drops its row', async () => {
    db.insertFlag.mockResolvedValue(flag());
    db.getReminder.mockResolvedValue({ followUpId: '77' });
    db.getFlags.mockResolvedValue([flag({ status: 'answered' }), flag({ id: 'b1', storeId: '000002' })]);
    expect((await comment()).status).toBe(200);
    expect(tracker.updates().map(c => c.eq)).toEqual([['id', '77']]);
    expect(db.deleteReminder).toHaveBeenCalledWith(WEEK, 'Coach A');
  });

  test('a waiting item left for that coach keeps the reminder', async () => {
    db.insertFlag.mockResolvedValue(flag());
    db.getReminder.mockResolvedValue({ followUpId: '77' });
    db.getFlags.mockResolvedValue([flag({ status: 'answered' }), flag({ id: 'a2', metricKey: 'otd' })]);
    expect((await comment()).status).toBe(200);
    expect(tracker.calls).toEqual([]);
    expect(db.deleteReminder).not.toHaveBeenCalled();
  });

  test('a tracker error while completing still returns 200 with the comment, and logs ids only', async () => {
    tracker = fakeClient({ updateError: { message: 'down' } });
    rcDb.getServiceClient.mockReturnValue(tracker);
    db.insertFlag.mockResolvedValue(flag({ followUpId: '55' }));
    const res = await comment();
    expect(res.status).toBe(200);
    expect(res.body.comment.body).toBe('Short a manager');
    expect(errSpy.mock.calls).toEqual([['[FRS] tracker follow-up not completed for flag', FLAG_ID]]);
    expect(db.clearFlagFollowUp).not.toHaveBeenCalled();
    errSpy.mockClear();
  });

  test('close on a waiting flag with a follow-up completes it', async () => {
    mockUser = regionX;
    db.getFlag.mockResolvedValue(flag({ followUpId: '55' }));
    const res = await request(app).post(`/api/frs/flag/${FLAG_ID}/close`);
    expect(res.status).toBe(200);
    expect(tracker.updates().map(c => c.eq)).toEqual([['id', '55']]);
    expect(db.clearFlagFollowUp).toHaveBeenCalledWith(FLAG_ID, '55');
  });

  test('clear on a waiting flag with a follow-up completes it', async () => {
    mockUser = regionX;
    db.getFlag.mockResolvedValue(flag({ followUpId: '55' }));
    const res = await request(app).post(`/api/frs/flag/${FLAG_ID}/clear`);
    expect(res.status).toBe(200);
    expect(tracker.updates().map(c => c.eq)).toEqual([['id', '55']]);
    expect(db.clearFlagFollowUp).toHaveBeenCalledWith(FLAG_ID, '55');
  });

  test('reopening a flag whose follow-up is still open completes it, then clears the id', async () => {
    mockUser = regionX;
    db.getFlag.mockResolvedValue(flag({ status: 'closed', followUpId: '55' }));
    const res = await request(app).post(`/api/frs/flag/${FLAG_ID}/reopen`);
    expect(res.status).toBe(200);
    expect(tracker.updates().map(c => c.eq)).toEqual([['id', '55']]);
    expect(db.clearFlagFollowUp).toHaveBeenCalledWith(FLAG_ID, '55');
    expect(db.setFlagStatus).toHaveBeenCalledWith(FLAG_ID, 'waiting', 'regionx');
  });

  test('reopening when the tracker refuses: the flag reopens and keeps its id', async () => {
    mockUser = regionX;
    tracker = fakeClient({ updateError: { message: 'down' } });
    rcDb.getServiceClient.mockReturnValue(tracker);
    db.getFlag.mockResolvedValue(flag({ status: 'closed', followUpId: '55' }));
    const res = await request(app).post(`/api/frs/flag/${FLAG_ID}/reopen`);
    expect(res.status).toBe(200);
    expect(db.setFlagStatus).toHaveBeenCalledWith(FLAG_ID, 'waiting', 'regionx');
    expect(db.clearFlagFollowUp).not.toHaveBeenCalled();
    expect(errSpy.mock.calls).toEqual([['[FRS] tracker follow-up not completed for flag', FLAG_ID]]);
    errSpy.mockClear();
  });

  test('a re-upload that removes a flag with a follow-up completes it and creates none', async () => {
    mockUser = regionX;
    parseFrsFile.mockReturnValue({ values: [sv('000001', 'rgm_hours', 50)], unknownHeaders: [], storeCount: 1 });
    db.getValues.mockResolvedValue([sv('000001', 'rgm_hours', 50)]);
    db.getFlags.mockResolvedValue([flag({ followUpId: '55' })]);
    db.deleteFlags.mockResolvedValue(1);
    const res = await upload({ kind: 'frs', weekStart: WEEK });
    expect(res.status).toBe(200);
    expect(tracker.inserts()).toEqual([]);
    expect(tracker.updates().map(c => c.eq)).toEqual([['id', '55']]);
  });

  test('a send that loses the race: the new follow-up is completed and the answer is 409', async () => {
    mockUser = regionX;
    db.setFlagFollowUp.mockResolvedValue(false);
    const res = await followUp();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Already has a follow-up');
    expect(tracker.inserts()).toHaveLength(1);
    expect(tracker.updates().map(c => c.eq)).toEqual([['id', '101']]);
  });

  test('due dates are Eastern: at 01:00 UTC the default is the Eastern tomorrow and Eastern today is not past', async () => {
    mockUser = regionX;
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-30T01:00:00Z'));
    try {
      expect((await followUp()).status).toBe(200);
      expect(tracker.inserts()[0].row.due_date).toBe('2026-12-30');
      db.getFlag.mockResolvedValue(flag());
      expect((await followUp({ dueDate: '2026-12-29' })).status).toBe(200);
      db.getFlag.mockResolvedValue(flag());
      const past = await followUp({ dueDate: '2026-12-28' });
      expect(past.body.error).toBe('Due date is in the past');
    } finally { now.mockRestore(); }
  });

  describe('POST /flag/:id/follow-up/close', () => {
    const close = () => request(app).post(`/api/frs/flag/${FLAG_ID}/follow-up/close`);

    test('coach A -> 403', async () => {
      db.getFlag.mockResolvedValue(flag({ status: 'answered', followUpId: '55' }));
      expect((await close()).status).toBe(403);
      expect(tracker.calls).toEqual([]);
    });

    test('no follow-up -> 409', async () => {
      mockUser = regionX;
      db.getFlag.mockResolvedValue(flag({ status: 'answered' }));
      const res = await close();
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('No follow-up on this item');
    });

    test('the tracker fails -> 502 and the id is kept', async () => {
      mockUser = regionX;
      tracker = fakeClient({ updateError: { message: 'down' } });
      rcDb.getServiceClient.mockReturnValue(tracker);
      db.getFlag.mockResolvedValue(flag({ status: 'answered', followUpId: '55' }));
      const res = await close();
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('Tracker did not respond');
      expect(db.clearFlagFollowUp).not.toHaveBeenCalled();
      errSpy.mockClear();
    });

    test('success completes it and clears the id', async () => {
      mockUser = regionX;
      db.getFlag.mockResolvedValue(flag({ status: 'answered', followUpId: '55' }));
      const res = await close();
      expect(res.status).toBe(200);
      expect(tracker.updates().map(c => c.eq)).toEqual([['id', '55']]);
      expect(db.clearFlagFollowUp).toHaveBeenCalledWith(FLAG_ID, '55');
    });
  });

  test('remind: the tracker refusing drops the claim and reports the coach', async () => {
    mockUser = regionX;
    tracker = fakeClient({ insertError: { message: 'down' } });
    rcDb.getServiceClient.mockReturnValue(tracker);
    db.getFlags.mockResolvedValue([flag()]);
    const res = await remind();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: [], skipped: [{ coach: 'Coach A', reason: 'tracker error' }] });
    expect(db.deleteReminder).toHaveBeenCalledWith(WEEK, 'Coach A');
    expect(db.setReminderFollowUp).not.toHaveBeenCalled();
    expect(errSpy.mock.calls).toEqual([['[FRS] tracker refused a reminder for week', WEEK]]);
    errSpy.mockClear();
  });

  test('remind twice: the second finds the claim and creates nothing', async () => {
    mockUser = regionX;
    db.getFlags.mockResolvedValue([flag()]);
    expect((await remind()).body.sent).toEqual([{ coach: 'Coach A', count: 1 }]);
    db.claimReminder.mockResolvedValue(false);
    const res = await remind();
    expect(res.body).toEqual({ sent: [], skipped: [{ coach: 'Coach A', reason: 'already reminded' }] });
    expect(tracker.inserts()).toHaveLength(1);
  });

  test('remind with no tracker client -> 503, with a past date -> 400', async () => {
    mockUser = regionX;
    expect((await remind({ dueDate: '2020-01-01' })).body.error).toBe('Due date is in the past');
    rcDb.getServiceClient.mockReturnValue(null);
    const res = await remind();
    expect(res.status).toBe(503);
    expect(db.claimReminder).not.toHaveBeenCalled();
  });

  test('a reminder row still being created (no id yet) is left alone when an item is answered', async () => {
    db.getReminder.mockResolvedValue({ followUpId: null });
    expect((await comment()).status).toBe(200);
    expect(tracker.calls).toEqual([]);
    expect(db.deleteReminder).not.toHaveBeenCalled();
  });

  test('GET /week carries followUpId on flags, can.remind and the waiting coach count', async () => {
    mockUser = regionX;
    db.getFlags.mockResolvedValue([flag({ followUpId: '55' }), flag({ id: 'b1', storeId: '000002' }), flag({ id: 'c1', storeId: '000003' })]);
    const res = await request(app).get(`/api/frs/week/${WEEK}`);
    expect(res.body.flags[0].followUpId).toBe('55');
    expect(res.body.can.remind).toBe(true);
    expect(res.body.coachesToRemind).toBe(2);
    db.getRemindedCoaches.mockResolvedValue(['Coach B']);
    expect((await request(app).get(`/api/frs/week/${WEEK}`)).body.coachesToRemind).toBe(1);
  });
});

describe('POST /pull', () => {
  const { pullReport } = require('../services/intel-ods');
  const pull = weekStart => request(app).post('/api/frs/pull').send({ weekStart });

  test('coach A -> 403 and nothing pulled', async () => {
    const res = await pull(WEEK);
    expect(res.status).toBe(403);
    expect(pullReport).not.toHaveBeenCalled();
    expect(db.savePullAttempt).not.toHaveBeenCalled();
  });

  test('a failed pull -> 502 with its error, and only the attempt is written', async () => {
    mockUser = regionX;
    pullReport.mockResolvedValue({ success: false, error: 'Exec failed 400' });
    const res = await pull(WEEK);
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('Exec failed 400');
    expect(db.savePullAttempt).toHaveBeenCalledWith({ weekStart: WEEK, ok: false, message: 'Exec failed 400', by: 'regionx' });
    expect(db.upsertValues).not.toHaveBeenCalled();
    expect(db.saveWeekLoad).not.toHaveBeenCalled();
  });

  test('a week that has not ended -> 400 and nothing pulled', async () => {
    mockUser = regionX;
    const res = await pull('2030-12-17');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('That week has not ended');
    expect(pullReport).not.toHaveBeenCalled();
  });

  test('GET /week carries lastPull for a reviewer only', async () => {
    db.lastPullAttempt.mockResolvedValue({ ok: false, message: 'Exec failed 400', at: '2026-12-29T14:00:00.000Z' });
    expect((await request(app).get(`/api/frs/week/${WEEK}`)).body.lastPull).toBeUndefined();
    mockUser = regionX;
    expect((await request(app).get(`/api/frs/week/${WEEK}`)).body.lastPull).toEqual({ ok: false, message: 'Exec failed 400', at: '2026-12-29T14:00:00.000Z' });
  });
});

describe('GET /comments', () => {
  const page = { comments: [{ id: 'c1', storeId: '000001', body: 'Short a manager' }], more: true };
  const vp = { username: 'vpone', name: 'VP One', role: 'vp', scope: { type: 'vp', vp_name: 'VP One', region_coaches: ['Region X', 'Region Y'] } };
  beforeEach(() => db.getCommentHistory.mockResolvedValue(page));
  const ids = () => [...db.getCommentHistory.mock.calls[0][0].storeIds].sort();

  test('coach A is read with only their own stores, and gets the page back', async () => {
    const res = await request(app).get('/api/frs/comments');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(page);
    expect(ids()).toEqual(['000001']);
  });

  test('a vp is read across every store', async () => {
    mockUser = vp;
    await request(app).get('/api/frs/comments');
    expect(ids()).toEqual(['000001', '000002', '000003']);
  });

  test('coach A asking for another store -> 403 and nothing read', async () => {
    const res = await request(app).get('/api/frs/comments').query({ storeId: '000002' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Not your store' });
    expect(db.getCommentHistory).not.toHaveBeenCalled();
  });

  test('a store in scope narrows the read to it; an unreadable id -> 400', async () => {
    mockUser = regionX;
    await request(app).get('/api/frs/comments').query({ storeId: '00001' });
    expect(ids()).toEqual(['000001']);
    db.getCommentHistory.mockClear();
    expect((await request(app).get('/api/frs/comments').query({ storeId: 'abc' })).status).toBe(400);
    expect(db.getCommentHistory).not.toHaveBeenCalled();
  });

  test('a user with no scope reads no stores', async () => {
    mockUser = { username: 'x', name: 'X', role: 'area_coach', scope: null };
    db.getCommentHistory.mockResolvedValue({ comments: [], more: false });
    const res = await request(app).get('/api/frs/comments');
    expect(res.body).toEqual({ comments: [], more: false });
    expect(ids()).toEqual([]);
  });

  test('before and limit are passed on; a bad date -> 400; a non-number limit uses the default', async () => {
    await request(app).get('/api/frs/comments').query({ before: '2026-12-20T10:00:00.123456Z', limit: '500' });
    expect(db.getCommentHistory.mock.calls[0][0]).toMatchObject({ before: '2026-12-20T10:00:00.123456Z', limit: 500 });
    await request(app).get('/api/frs/comments').query({ limit: 'lots' });
    expect(db.getCommentHistory.mock.calls[1][0].limit).toBeUndefined();
    db.getCommentHistory.mockClear();
    const bad = await request(app).get('/api/frs/comments').query({ before: 'yesterday' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'Bad date' });
    expect(db.getCommentHistory).not.toHaveBeenCalled();
  });

  test('before and beforeId page together; a beforeId that is not a uuid -> 400', async () => {
    await request(app).get('/api/frs/comments').query({ before: '2026-12-20T10:00:00.123456Z', beforeId: FLAG_ID });
    expect(db.getCommentHistory.mock.calls[0][0]).toMatchObject({ before: '2026-12-20T10:00:00.123456Z', beforeId: FLAG_ID });
    db.getCommentHistory.mockClear();
    const bad = await request(app).get('/api/frs/comments').query({ before: '2026-12-20T10:00:00.123456Z', beforeId: 'c1' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'Bad id' });
    expect(db.getCommentHistory).not.toHaveBeenCalled();
  });
});
