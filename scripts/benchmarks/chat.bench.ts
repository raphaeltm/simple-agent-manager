import { expect, test } from 'vitest';

import type { ChatMessageResponse } from '../../apps/web/src/lib/api/session-transcript-types';
import { applyMessageAppend, mergeMessages } from '../../apps/web/src/lib/merge-messages';

function message(sequence: number): ChatMessageResponse {
  return {
    id: `row-${sequence}`,
    sessionId: 'chat',
    role: sequence % 20 === 0 ? 'user' : 'assistant',
    content: `message ${sequence}`,
    toolMetadata: null,
    createdAt: Math.floor(sequence / 10),
    sequence,
  };
}

test('chat reconnect', async ({ bench }) => {
  const loaded = Array.from({ length: 5_000 }, (_, i) => message(i));
  // The socket delivered the last 100 rows while the catch-up request was in flight.
  const incoming = Array.from({ length: 5_000 }, (_, i) => message(4_900 + i));
  const reconnect = () => mergeMessages(loaded, incoming, 'append');
  const merged = reconnect();
  expect(merged).toHaveLength(9_900);
  expect(merged.every((row, i) => row.sequence === i)).toBe(true);

  await bench('merge 5k loaded and 5k overlapping rows', () => {
    reconnect();
  }).run();

  const last = loaded.at(-1);
  if (!last) throw new Error('Empty transcript fixture');
  const deltas = Array.from({ length: 100 }, (_, i) => ({
    id: last.id,
    sessionId: last.sessionId,
    content: 'abc',
    offset: last.content.length + i * 3,
    revision: last.content.length + (i + 1) * 3,
  }));
  const stream = () => {
    let rows = loaded;
    for (const delta of deltas) rows = applyMessageAppend(rows, delta).messages;
    return rows;
  };
  expect(stream().at(-1)?.content).toBe(last.content + 'abc'.repeat(deltas.length));
  await bench('apply 100 deltas to a 5k-row transcript', () => {
    stream();
  }).run();
});
