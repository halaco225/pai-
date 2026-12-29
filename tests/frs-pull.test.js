// The scheduled FRS pull against mocks only: the report server, the parser and
// the loader are never real here, and no password is read.
const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../services/frs-db');
jest.mock('../services/intel-ods', () => ({ pullReport: jest.fn() }));
jest.mock('../services/parsers/frs-parser', () => ({ parseFrsFile: jest.fn() }));
jest.mock('../services/frs-load', () => ({ loadParsed: jest.fn() }));

const db = require('../services/frs-db');
const { pullReport } = require('../services/intel-ods');
const { parseFrsFile } = require('../services/parsers/frs-parser');
const { loadParsed } = require('../services/frs-load');
const { weekToPull, isDue, pullWeek, tick } = require('../services/frs-pull');

const WEEK = '2026-12-22';
const TUE = new Date('2026-12-29T14:30:00Z'); // 09:30 Eastern, winter
const stores = n => ({ values: Array.from({ length: n }, (_, i) => ({ rowType: 'store', storeId: String(i + 1).padStart(6, '0') })), unknownHeaders: [] });

let file, logSpy;
beforeEach(() => {
  jest.resetAllMocks();
  file = path.join(os.tmpdir(), `frs-pull-test-${process.pid}-${Date.now()}.xlsx`);
  fs.writeFileSync(file, 'a report');
  pullReport.mockResolvedValue({ success: true, filePath: file });
  loadParsed.mockResolvedValue({ storeCount: 25, flagged: 2, removed: 0, unknownHeaders: [], unassigned: [] });
  db.getWeeks.mockResolvedValue([]);
  db.lastPullAttempt.mockResolvedValue(null);
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { logSpy.mockRestore(); fs.rmSync(file, { force: true }); });

describe('when', () => {
  test('weekToPull on Tuesday 2026-12-29 is the week starting 2026-12-22', () => {
    expect(weekToPull(new Date('2026-12-29T14:00:00Z')).weekStart).toBe(WEEK);
  });

  test('isDue at 14:30 UTC on Tuesday (09:30 Eastern, winter)', () => {
    expect(isDue(TUE)).toBe(true);
  });

  test('not due at 13:30 UTC (08:30 Eastern)', () => {
    expect(isDue(new Date('2026-12-29T13:30:00Z'))).toBe(false);
  });

  test('not due at 15:30 UTC (10:30 Eastern)', () => {
    expect(isDue(new Date('2026-12-29T15:30:00Z'))).toBe(false);
  });

  test('Wednesday 2026-12-30 at 09:30 Eastern is due', () => {
    expect(isDue(new Date('2026-12-30T14:30:00Z'))).toBe(true);
  });

  test('weekToPull on Wednesday 2026-12-30 is still the week starting 2026-12-22', () => {
    expect(weekToPull(new Date('2026-12-30T14:30:00Z')).weekStart).toBe(WEEK);
  });

  test('a Tuesday in July is due at 13:30 UTC (09:30 daylight time)', () => {
    expect(isDue(new Date('2026-07-07T13:30:00Z'))).toBe(true);
  });
});

describe('pullWeek', () => {
  test('a failed download saves a failed attempt and loads nothing', async () => {
    pullReport.mockResolvedValue({ success: false, error: 'Exec failed 400' });
    const r = await pullWeek(WEEK, 'auto');
    expect(r).toEqual({ ok: false, error: 'Exec failed 400' });
    expect(pullReport).toHaveBeenCalledWith('FRS', '2026-12-28');
    expect(loadParsed).not.toHaveBeenCalled();
    expect(db.savePullAttempt).toHaveBeenCalledWith({ weekStart: WEEK, ok: false, message: 'Exec failed 400', by: 'auto' });
  });

  test('3 stores is refused, loads nothing and the file is removed', async () => {
    parseFrsFile.mockReturnValue(stores(3));
    const r = await pullWeek(WEEK, 'auto');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/3 stores/);
    expect(loadParsed).not.toHaveBeenCalled();
    expect(db.savePullAttempt).toHaveBeenCalledWith(expect.objectContaining({ weekStart: WEEK, ok: false }));
    expect(fs.existsSync(file)).toBe(false);
  });

  test('25 stores loads once as an frs load, saves an ok attempt and removes the file', async () => {
    const parsed = stores(25);
    parseFrsFile.mockReturnValue(parsed);
    const r = await pullWeek(WEEK, 'regionx');
    expect(r).toEqual({ ok: true, storeCount: 25, flagged: 2, removed: 0, unknownHeaders: [], unassigned: [] });
    expect(parseFrsFile).toHaveBeenCalledWith(file);
    expect(loadParsed).toHaveBeenCalledTimes(1);
    expect(loadParsed).toHaveBeenCalledWith({ weekStart: WEEK, kind: 'frs', parsed, fileName: 'pulled from One Data Source', loadedBy: 'regionx' });
    expect(db.savePullAttempt).toHaveBeenCalledWith({ weekStart: WEEK, ok: true, message: null, by: 'regionx' });
    expect(fs.existsSync(file)).toBe(false);
  });
});

test('a one-region report is a failed pull: nothing loaded, failed attempt saved, file removed', async () => {
  pullReport.mockResolvedValue({ success: true, filePath: file, scope: 'region' });
  parseFrsFile.mockReturnValue(stores(25));
  const r = await pullWeek(WEEK, 'auto');
  expect(r).toEqual({ ok: false, error: 'Report came back for one region only' });
  expect(loadParsed).not.toHaveBeenCalled();
  expect(db.savePullAttempt).toHaveBeenCalledWith({ weekStart: WEEK, ok: false, message: 'Report came back for one region only', by: 'auto' });
  expect(fs.existsSync(file)).toBe(false);
});

test('a loaded week stays ok when its attempt row fails to save, with one log line', async () => {
  parseFrsFile.mockReturnValue(stores(25));
  db.savePullAttempt.mockRejectedValue(new Error('db down'));
  const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const r = await pullWeek(WEEK, 'auto');
  expect(r.ok).toBe(true);
  expect(loadParsed).toHaveBeenCalledTimes(1);
  expect(errSpy.mock.calls).toEqual([[`[FRS] pull ${WEEK}: attempt not saved: db down`]]);
  errSpy.mockRestore();
});

test('pullWeek while another pull runs is refused without a download or an attempt row', async () => {
  let release;
  pullReport.mockReturnValueOnce(new Promise(r => { release = r; }));
  const first = pullWeek(WEEK, 'regionx');
  expect(await pullWeek(WEEK, 'regiony')).toEqual({ ok: false, error: 'A pull is already running' });
  expect(pullReport).toHaveBeenCalledTimes(1);
  release({ success: false, error: 'down' });
  await first;
  expect(db.savePullAttempt).toHaveBeenCalledTimes(1);
});

describe('tick', () => {
  test('due and nothing loaded: pulls last week as auto and logs one line', async () => {
    parseFrsFile.mockReturnValue(stores(25));
    await tick(TUE);
    expect(pullReport).toHaveBeenCalledTimes(1);
    expect(loadParsed).toHaveBeenCalledWith(expect.objectContaining({ weekStart: WEEK, loadedBy: 'auto' }));
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  test('does nothing when the week already has an frs load', async () => {
    db.getWeeks.mockResolvedValue([{ weekStart: WEEK, loads: [{ kind: 'frs' }] }]);
    await tick(TUE);
    expect(pullReport).not.toHaveBeenCalled();
  });

  test('does nothing when the last attempt was 30 minutes ago', async () => {
    db.lastPullAttempt.mockResolvedValue({ ok: false, message: 'x', at: new Date(TUE.getTime() - 30 * 60000) });
    await tick(TUE);
    expect(pullReport).not.toHaveBeenCalled();
  });

  test('FRS_AUTO_PULL=off: the schedule does nothing, a manual pull still runs', async () => {
    process.env.FRS_AUTO_PULL = 'off';
    try {
      await tick(TUE);
      expect(db.getWeeks).not.toHaveBeenCalled();
      expect(pullReport).not.toHaveBeenCalled();
      parseFrsFile.mockReturnValue(stores(25));
      expect((await pullWeek(WEEK, 'regionx')).ok).toBe(true);
    } finally { delete process.env.FRS_AUTO_PULL; }
  });

  test('does nothing outside 09:00 Eastern', async () => {
    await tick(new Date('2026-12-29T15:30:00Z'));
    expect(db.getWeeks).not.toHaveBeenCalled();
    expect(pullReport).not.toHaveBeenCalled();
  });

  test('never throws, and never runs two pulls at once', async () => {
    let release;
    pullReport.mockReturnValue(new Promise(r => { release = r; }));
    const first = tick(TUE);
    await new Promise(r => setImmediate(r));
    await tick(TUE);
    expect(pullReport).toHaveBeenCalledTimes(1);
    release({ success: false, error: 'down' });
    await first;
    db.getWeeks.mockRejectedValue(new Error('db down'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(tick(TUE)).resolves.toBeUndefined();
    errSpy.mockRestore();
  });
});
