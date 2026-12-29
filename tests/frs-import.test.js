const { statusFromFill, weekFromSheetName, parseThreaded, matchAuthor } = require('../scripts/import-frs-workbooks');

test.each([['FFFFFF00', 'waiting'], ['FF92D050', 'answered'], ['FF00B050', 'answered'],
  ['FFADD8E6', 'answered'], ['FFFFFFFF', null], [null, null]])(
  'fill %p is %p', (argb, s) => expect(statusFromFill(argb)).toBe(s));

test('sheet names', () => {
  expect(weekFromSheetName('p13w2', 2026)).toMatchObject({ period: 13, week: 2, weekStart: '2026-12-08' });
  expect(weekFromSheetName('P13W3 Speed Data', 2026)).toBeNull();
  expect(weekFromSheetName('PTD', 2026)).toBeNull();
});

test('threaded comments carry author, time and reply order', () => {
  const persons = '<personList><person displayName="Coach A" id="{P1}"/><person displayName="Region X" id="{P2}"/></personList>';
  const xml = '<ThreadedComments>' +
    '<threadedComment ref="V61" dT="2026-12-22T15:00:00.00" personId="{P1}" id="{C1}"><text>Holiday schedule &amp; approved</text></threadedComment>' +
    '<threadedComment ref="V61" dT="2026-12-23T09:00:00.00" personId="{P2}" id="{C2}" parentId="{C1}"><text>Thanks</text></threadedComment>' +
    '</ThreadedComments>';
  expect(parseThreaded(xml, persons)).toEqual([
    { ref: 'V61', id: '{C1}', parentId: null, authorName: 'Coach A', writtenAt: '2026-12-22T15:00:00.00', body: 'Holiday schedule & approved' },
    { ref: 'V61', id: '{C2}', parentId: '{C1}', authorName: 'Region X', writtenAt: '2026-12-23T09:00:00.00', body: 'Thanks' },
  ]);
});

test('authors', () => {
  const roster = [{ username: 'acoach', name: 'Alex Coach' }];
  expect(matchAuthor('alex coach', roster)).toBe('acoach');
  expect(matchAuthor('Coach, Alex', roster)).toBe('acoach');
  expect(matchAuthor('Somebody Else', roster)).toBeNull();
});

test('weekAction: one decision per week', () => {
  const { weekAction } = require('../scripts/import-frs-workbooks');
  const base = { hasImportLoad: false, importedCommentCount: 0, seenThisRun: false };
  expect(weekAction(base)).toBe('import');
  expect(weekAction({ ...base, hasImportLoad: true })).toBe('skip-done');
  expect(weekAction({ ...base, importedCommentCount: 3 })).toBe('skip-partial');
  expect(weekAction({ ...base, seenThisRun: true, hasImportLoad: true })).toBe('skip-duplicate');
});

test('weekAction: a week with a live load is never imported over', () => {
  const { weekAction } = require('../scripts/import-frs-workbooks');
  const base = { hasImportLoad: false, importedCommentCount: 0, seenThisRun: false, hasLiveLoad: true };
  expect(weekAction(base)).toBe('skip-live');
  expect(weekAction({ ...base, importedCommentCount: 3 })).toBe('skip-live');
  expect(weekAction({ ...base, hasImportLoad: true })).toBe('skip-done');
  expect(weekAction({ ...base, seenThisRun: true })).toBe('skip-duplicate');
});
