// The tracker follow-up helpers against a fake Supabase client: no network.
const fu = require('../services/frs-followups');

function fakeClient({ insertError, updateError } = {}) {
  const calls = [];
  return {
    calls,
    from(table) {
      return {
        insert(row) {
          calls.push({ table, op: 'insert', row });
          return { select: () => ({ single: async () => (insertError ? { data: null, error: insertError } : { data: { id: 101, ...row }, error: null }) }) };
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

test('followUpText names the week, store, column and value', () => {
  expect(fu.followUpText({ weekLabel: 'P13W3', storeId: '000001', storeName: 'First St', label: 'RGM Hours', num: 36 }))
    .toBe('FRS P13W3: 000001 First St, RGM Hours 36. Needs your comment in P.AI.');
});

test('summaryText counts the waiting items', () => {
  expect(fu.summaryText({ weekLabel: 'P13W3', count: 4 })).toBe('FRS P13W3: 4 items are waiting for your comment in P.AI.');
});

test('createFollowUp inserts the tracker row shape and returns the id as text', async () => {
  const c = fakeClient();
  const id = await fu.createFollowUp(c, { text: 'T', assignedTo: 'Coach A', dueDate: '2026-12-30' });
  expect(id).toBe('101');
  expect(c.calls).toEqual([{ table: 'follow_ups', op: 'insert', row: {
    text: 'T', assigned_to: 'Coach A', status: 'open', source: 'frs', due_date: '2026-12-30', due_time: null, notes: [],
  } }]);
});

test('createFollowUp throws on a Supabase error without passing its details on', async () => {
  const c = fakeClient({ insertError: { message: 'bad', details: 'Failing row contains (T, Coach A)' } });
  await expect(fu.createFollowUp(c, { text: 'T', assignedTo: 'Coach A', dueDate: '2026-12-30' })).rejects.toThrow('Tracker refused the follow-up');
});

test('completeFollowUp marks it done by id', async () => {
  const c = fakeClient();
  await fu.completeFollowUp(c, '101');
  expect(c.calls[0]).toMatchObject({ table: 'follow_ups', op: 'update', row: { status: 'done' }, eq: ['id', '101'] });
  expect(typeof c.calls[0].row.updated_at).toBe('string');
  await expect(fu.completeFollowUp(fakeClient({ updateError: { message: 'x' } }), '101')).rejects.toThrow();
});
