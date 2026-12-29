// FRS items as rows in the tracker's follow_ups table. This only writes rows:
// RC Tracker's engine reads follow_ups and sends the reminder texts.
const fmt = n => String(Math.round(n * 100) / 100);

const followUpText = ({ weekLabel, storeId, storeName, label, num }) =>
  `FRS ${weekLabel}: ${[storeId, storeName].filter(Boolean).join(' ')}, ${label} ${num == null ? 'blank' : typeof num === 'number' ? fmt(num) : num}. Needs your comment in P.AI.`;

const summaryText = ({ weekLabel, count }) =>
  `FRS ${weekLabel}: ${count} ${count === 1 ? 'item is' : 'items are'} waiting for your comment in P.AI.`;

// Supabase resolves errors rather than throwing. Its details can quote the row
// (names, text), so only a short message of our own goes on.
async function createFollowUp(client, { text, assignedTo, dueDate }) {
  const { data, error } = await client.from('follow_ups')
    .insert({ text, assigned_to: assignedTo, status: 'open', source: 'frs', due_date: dueDate, due_time: null, notes: [] })
    .select().single();
  if (error) throw new Error('Tracker refused the follow-up');
  return String(data.id);
}

async function completeFollowUp(client, id) {
  const { error } = await client.from('follow_ups')
    .update({ status: 'done', updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw new Error('Tracker refused to complete the follow-up');
}

module.exports = { followUpText, summaryText, createFollowUp, completeFollowUp };
