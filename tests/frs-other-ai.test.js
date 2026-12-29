// The Anthropic SDK is mocked: nothing here reaches the real API.
const mockCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockCreate } })));

const { suggest } = require('../services/frs-other-ai');

const HEADERS = [{ index: 1, header: 'Cheese Variance' }, { index: 2, header: 'Net Sales' }];
const answer = input => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'choose_columns', input }] });
const ask = (over = {}) => suggest({ headers: HEADERS, sampleRows: [['000001', 1.5, 900]], instructions: 'only cheese, flag over 2', ...over });

beforeEach(() => mockCreate.mockReset());

test('asks through one forced tool call and returns the checked choices', async () => {
  mockCreate.mockResolvedValue(answer({ columns: [{ index: 1, label: 'Cheese', include: true, dir: 'above', threshold: 2 }], note: 'Kept cheese.' }));
  expect(await ask()).toEqual({ columns: [{ index: 1, label: 'Cheese', include: true, dir: 'above', threshold: 2 }], note: 'Kept cheese.' });
  const req = mockCreate.mock.calls[0][0];
  expect(req.tool_choice).toEqual({ type: 'tool', name: 'choose_columns' });
  expect(req.tools.map(t => t.name)).toEqual(['choose_columns']);
});

test('an index that is not a header is dropped', async () => {
  mockCreate.mockResolvedValue(answer({ columns: [{ index: 7, label: 'Made up', include: true }, { index: 2, label: 'Sales', include: false }] }));
  expect((await ask()).columns.map(c => c.index)).toEqual([2]);
});

test('a bad dir and a non-finite threshold become null; long text is cut', async () => {
  mockCreate.mockResolvedValue(answer({
    columns: [{ index: 1, label: 'L'.repeat(200), include: true, dir: 'sideways', threshold: 'lots' }, { index: 2, label: 'S', include: true, dir: 'below', threshold: Infinity }],
    note: 'n'.repeat(500),
  }));
  const r = await ask();
  expect(r.columns[0]).toMatchObject({ dir: null, threshold: null });
  expect(r.columns[0].label).toHaveLength(80);
  expect(r.columns[1]).toMatchObject({ dir: 'below', threshold: null });
  expect(r.note).toHaveLength(300);
});

test('an SDK error is "Could not read the instructions"', async () => {
  mockCreate.mockRejectedValue(new Error('overloaded'));
  await expect(ask()).rejects.toThrow('Could not read the instructions');
});

test('an answer with no tool call is "Could not read the instructions"', async () => {
  mockCreate.mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sure!' }] });
  await expect(ask()).rejects.toThrow('Could not read the instructions');
  mockCreate.mockResolvedValue(answer({ columns: 'all of them' }));
  await expect(ask()).rejects.toThrow('Could not read the instructions');
});

test('the prompt carries at most 8 sample rows and the instructions inside their tags', async () => {
  mockCreate.mockResolvedValue(answer({ columns: [] }));
  const rows = Array.from({ length: 20 }, (_, i) => [`R${String(i).padStart(2, '0')}`, i]);
  await ask({ sampleRows: rows });
  const text = JSON.stringify(mockCreate.mock.calls[0][0].messages);
  expect(text).toContain('R07');
  expect(text).not.toContain('R08');
  expect(text).toMatch(/<instructions>[^<]*only cheese, flag over 2[^<]*<\/instructions>/);
});
