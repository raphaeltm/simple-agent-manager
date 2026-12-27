import { describe, expect, it } from 'vitest';

import { hasActiveLoopbackGuidance } from '../../../src/components/project-message-view/SessionStatusBanners';
import type { ChatMessageResponse } from '../../../src/lib/api';
import {
  getLastMessageId,
  mergeMessages,
  recordOptimisticMessageStored,
} from '../../../src/lib/merge-messages';

function msg(overrides: Partial<ChatMessageResponse> & { id: string }): ChatMessageResponse {
  return {
    sessionId: 'session-1',
    role: 'assistant',
    content: 'Hello',
    toolMetadata: null,
    createdAt: Date.now(),
    sequence: null,
    ...overrides,
  };
}

describe('mergeMessages', () => {
  it('keeps delayed loopback guidance cleared after a retry despite timestamp ties and skew', () => {
    const prompt = msg({
      id: 'prompt-a',
      role: 'user',
      content: 'sign in',
      createdAt: 10,
      sequence: 1,
    });
    const retry = msg({
      id: 'prompt-b',
      role: 'user',
      content: 'retry',
      createdAt: 10,
      sequence: 2,
    });
    const diagnostic = msg({
      id: 'diagnostic-a',
      role: 'system',
      content: 'This sign-in flow requires a local callback that this session cannot complete.',
      toolMetadata: { promptMessageId: prompt.id },
      createdAt: 10,
      sequence: 3,
    });
    expect(hasActiveLoopbackGuidance(mergeMessages([prompt], [diagnostic], 'append'))).toBe(true);
    const sameMillisecond = mergeMessages([prompt, retry], [diagnostic], 'append');
    expect(sameMillisecond.map((row) => row.id)).toEqual(['prompt-a', 'prompt-b', 'diagnostic-a']);
    expect(hasActiveLoopbackGuidance(sameMillisecond)).toBe(false);
    const skewed = mergeMessages([prompt, retry], [{ ...diagnostic, createdAt: 20 }], 'append');
    expect(hasActiveLoopbackGuidance(skewed)).toBe(false);
    expect(hasActiveLoopbackGuidance(mergeMessages([], [diagnostic], 'append'))).toBe(false);
    expect(
      hasActiveLoopbackGuidance(
        mergeMessages(
          [prompt],
          [{ ...diagnostic, toolMetadata: { promptMessageId: 'foreign-prompt' } }],
          'append'
        )
      )
    ).toBe(false);
    expect(
      hasActiveLoopbackGuidance(
        mergeMessages(
          [msg({ id: 'spoof-prompt', role: 'assistant', createdAt: 10, sequence: 1 })],
          [{ ...diagnostic, toolMetadata: { promptMessageId: 'spoof-prompt' } }],
          'append'
        )
      )
    ).toBe(false);
  });

  describe('append strategy', () => {
    it('appends new messages', () => {
      const prev = [msg({ id: 'a', createdAt: 1 })];
      const incoming = [msg({ id: 'b', createdAt: 2 })];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result).toHaveLength(2);
      expect(result.map((m) => m.id)).toEqual(['a', 'b']);
    });

    it('skips messages with duplicate IDs', () => {
      const prev = [msg({ id: 'a', createdAt: 1 }), msg({ id: 'b', createdAt: 2 })];
      const incoming = [msg({ id: 'b', createdAt: 2 }), msg({ id: 'c', createdAt: 3 })];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result).toHaveLength(3);
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    });

    it('reconciles optimistic user messages with server-confirmed versions', () => {
      const prev = [
        msg({ id: 'optimistic-abc', role: 'user', content: 'Hello world', createdAt: 1 }),
      ];
      const incoming = [
        msg({ id: 'server-123', role: 'user', content: 'Hello world', createdAt: 1 }),
      ];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe('server-123');
    });

    it('does not reconcile optimistic messages with different content', () => {
      const prev = [msg({ id: 'optimistic-abc', role: 'user', content: 'Hello', createdAt: 1 })];
      const incoming = [msg({ id: 'server-123', role: 'user', content: 'Goodbye', createdAt: 2 })];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result).toHaveLength(2);
    });

    it('does not reconcile non-user optimistic messages', () => {
      const prev = [
        msg({ id: 'optimistic-abc', role: 'assistant', content: 'Hello', createdAt: 1 }),
      ];
      const incoming = [
        msg({ id: 'server-123', role: 'assistant', content: 'Hello', createdAt: 2 }),
      ];
      // Assistant messages from server are not matched to optimistic — only user messages are
      const result = mergeMessages(prev, incoming, 'append');
      expect(result).toHaveLength(2);
    });

    it('returns sorted result even when incoming is out of order', () => {
      const prev = [msg({ id: 'a', createdAt: 1 })];
      const incoming = [msg({ id: 'c', createdAt: 3 }), msg({ id: 'b', createdAt: 2 })];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    });

    it('keeps a confirmed user message whose text repeats an earlier one', () => {
      // The server never broadcasts the agent's echo of a prompt it already stored
      // (persistMessageBatch drops it), so a second confirmed row is a new message.
      const prev = [msg({ id: 'server-123', role: 'user', content: 'Hello world', createdAt: 1 })];
      const incoming = [
        msg({ id: 'server-456', role: 'user', content: 'Hello world', createdAt: 2 }),
      ];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result.map((m) => m.id)).toEqual(['server-123', 'server-456']);
    });

    it('does not deduplicate non-user messages with same content', () => {
      // Assistant messages with same content are NOT deduplicated (they could be
      // legitimately repeated responses)
      const prev = [
        msg({ id: 'a', role: 'assistant', content: 'I can help with that', createdAt: 1 }),
      ];
      const incoming = [
        msg({ id: 'b', role: 'assistant', content: 'I can help with that', createdAt: 2 }),
      ];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result).toHaveLength(2);
    });

    it('keeps a repeated user message between two replies, so the replies stay apart', () => {
      const prev = [
        msg({ id: 'msg-1', role: 'user', content: 'yes', createdAt: 1 }),
        msg({ id: 'msg-2', role: 'assistant', content: 'Done.', createdAt: 2 }),
      ];
      const incoming = [msg({ id: 'msg-3', role: 'user', content: 'yes', createdAt: 3 })];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'msg-3']);
    });

    it('a repeated message sent from this page: optimistic row → confirmed row', () => {
      const loaded = [
        msg({ id: 'msg-1', role: 'user', content: 'yes', createdAt: 1 }),
        msg({ id: 'msg-2', role: 'assistant', content: 'Done.', createdAt: 2 }),
      ];
      const afterOptimistic = mergeMessages(
        loaded,
        [msg({ id: 'optimistic-abc', role: 'user', content: 'yes', createdAt: 3 })],
        'append'
      );
      expect(afterOptimistic.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'optimistic-abc']);

      // The confirmed row replaces the optimistic one, not the earlier confirmed 'yes'.
      const afterConfirmed = mergeMessages(
        afterOptimistic,
        [msg({ id: 'ws-123', role: 'user', content: 'yes', createdAt: 3 })],
        'append'
      );
      expect(afterConfirmed.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'ws-123']);
    });

    it('one confirmed row claims the oldest optimistic row when the same text was sent twice', () => {
      const prev = [
        msg({ id: 'optimistic-a', role: 'user', content: 'go', createdAt: 1 }),
        msg({ id: 'optimistic-b', role: 'user', content: 'go', createdAt: 2 }),
      ];
      const result = mergeMessages(
        prev,
        [msg({ id: 'ws-1', role: 'user', content: 'go', createdAt: 1 })],
        'append'
      );
      expect(result.map((m) => m.id)).toEqual(['ws-1', 'optimistic-b']);
    });

    it('two confirmed rows in one batch claim both optimistic rows with their text', () => {
      const prev = [
        msg({ id: 'optimistic-a', role: 'user', content: 'go', createdAt: 1 }),
        msg({ id: 'optimistic-b', role: 'user', content: 'go', createdAt: 2 }),
      ];
      const incoming = [
        msg({ id: 'ws-1', role: 'user', content: 'go', createdAt: 1 }),
        msg({ id: 'ws-2', role: 'user', content: 'go', createdAt: 2 }),
      ];
      expect(mergeMessages(prev, incoming, 'append').map((m) => m.id)).toEqual(['ws-1', 'ws-2']);
    });

    it('a second optimistic row with the same text does not replace the first', () => {
      const first = mergeMessages(
        [],
        [msg({ id: 'optimistic-a', role: 'user', content: 'go', createdAt: 1 })],
        'append'
      );
      const second = mergeMessages(
        first,
        [msg({ id: 'optimistic-b', role: 'user', content: 'go', createdAt: 2 })],
        'append'
      );
      expect(second.map((m) => m.id)).toEqual(['optimistic-a', 'optimistic-b']);
    });

    it('a replaced optimistic row handed back from an older snapshot stays replaced', () => {
      // loadTranscript: the socket confirmed the message while a refresh that started from a
      // snapshot holding the optimistic row was in flight; the refresh result comes back last.
      const optimistic = msg({ id: 'optimistic-x', role: 'user', content: 'Hi', createdAt: 5 });
      const snapshot = [msg({ id: 'a0', createdAt: 1 }), optimistic];
      const latest = mergeMessages(
        snapshot,
        [msg({ id: 'u1', role: 'user', content: 'Hi', createdAt: 5 })],
        'append'
      );
      const refreshed = mergeMessages(snapshot, [msg({ id: 'a1', createdAt: 6 })], 'append');

      expect(mergeMessages(latest, refreshed, 'append').map((m) => m.id)).toEqual([
        'a0',
        'u1',
        'a1',
      ]);
    });

    it('control: an optimistic row nothing confirmed survives the same snapshot merge', () => {
      const optimistic = msg({ id: 'optimistic-x', role: 'user', content: 'Hi', createdAt: 5 });
      const snapshot = [msg({ id: 'a0', createdAt: 1 }), optimistic];
      const refreshed = mergeMessages(snapshot, [msg({ id: 'a1', createdAt: 6 })], 'append');

      expect(mergeMessages(snapshot, refreshed, 'append').map((m) => m.id)).toEqual([
        'a0',
        'optimistic-x',
        'a1',
      ]);
    });

    it('drops an optimistic row once its stored row, named by the send response, is present', () => {
      // A read finished during the send brought the stored row; the socket frame never claimed
      // the optimistic row, and the server's answer to the send names the stored row.
      const merged = mergeMessages(
        [
          msg({ id: 'u0', role: 'user', content: 'yes', createdAt: 1 }),
          msg({ id: 'u1', role: 'user', content: 'yes', createdAt: 3 }),
        ],
        [msg({ id: 'optimistic-x', role: 'user', content: 'yes', createdAt: 2 })],
        'append'
      );
      expect(merged.map((m) => m.id)).toEqual(['u0', 'optimistic-x', 'u1']);

      recordOptimisticMessageStored('optimistic-x', 'u1');
      expect(mergeMessages(merged, [], 'append').map((m) => m.id)).toEqual(['u0', 'u1']);
    });

    it('control: a stored id that is not on screen yet leaves the optimistic row in place', () => {
      const prev = [msg({ id: 'optimistic-x', role: 'user', content: 'yes', createdAt: 2 })];
      recordOptimisticMessageStored('optimistic-x', 'u1');
      expect(mergeMessages(prev, [], 'append').map((m) => m.id)).toEqual(['optimistic-x']);
    });

    it('an earlier message with the same text loading late does not hide a send the server named', () => {
      // Sent from another device or by another participant, `u0` loads while `optimistic-x`
      // waits for its own stored row `u5`.
      const prev = [msg({ id: 'optimistic-x', role: 'user', content: 'yes', createdAt: 4 })];
      recordOptimisticMessageStored('optimistic-x', 'u5');
      const late = mergeMessages(
        prev,
        [msg({ id: 'u0', role: 'user', content: 'yes', createdAt: 1 })],
        'append'
      );
      expect(late.map((m) => m.id)).toEqual(['u0', 'optimistic-x']);

      const own = mergeMessages(
        late,
        [msg({ id: 'u5', role: 'user', content: 'yes', createdAt: 5 })],
        'append'
      );
      expect(own.map((m) => m.id)).toEqual(['u0', 'u5']);
    });

    it('control: without a stored id, the same late row still confirms the optimistic row by text', () => {
      const prev = [msg({ id: 'optimistic-x', role: 'user', content: 'yes', createdAt: 4 })];
      const merged = mergeMessages(
        prev,
        [msg({ id: 'u0', role: 'user', content: 'yes', createdAt: 1 })],
        'append'
      );
      expect(merged.map((m) => m.id)).toEqual(['u0']);
    });

    it('a stored row named for one send does not also replace the next send with its text', () => {
      const prev = [
        msg({ id: 'optimistic-a', role: 'user', content: 'yes', createdAt: 4 }),
        msg({ id: 'optimistic-b', role: 'user', content: 'yes', createdAt: 6 }),
      ];
      recordOptimisticMessageStored('optimistic-a', 'u5');
      const merged = mergeMessages(
        prev,
        [msg({ id: 'u5', role: 'user', content: 'yes', createdAt: 5 })],
        'append'
      );
      expect(merged.map((m) => m.id)).toEqual(['u5', 'optimistic-b']);
    });

    it('reconciles optimistic AND appends new message in a single incoming batch', () => {
      const prev = [msg({ id: 'optimistic-abc', role: 'user', content: 'Hello', createdAt: 1 })];
      const incoming = [
        msg({ id: 'server-123', role: 'user', content: 'Hello', createdAt: 1 }),
        msg({ id: 'server-456', role: 'assistant', content: 'Response', createdAt: 2 }),
      ];
      const result = mergeMessages(prev, incoming, 'append');
      expect(result).toHaveLength(2);
      expect(result.map((m) => m.id)).toEqual(['server-123', 'server-456']);
    });
  });

  describe('replace strategy', () => {
    it('a window that brings the stored row for an optimistic row retires it for later merges', () => {
      // mergeRecentWindow: replace with the newest window, then append the live rows, which
      // still hold the optimistic row.
      const current = [
        msg({ id: 'a0', createdAt: 1 }),
        msg({ id: 'optimistic-x', role: 'user', content: 'Hi', createdAt: 5 }),
      ];
      const window = [
        msg({ id: 'a0', createdAt: 1 }),
        msg({ id: 'u1', role: 'user', content: 'Hi', createdAt: 5 }),
      ];
      const merged = mergeMessages(current, window, 'replace');
      expect(merged.map((m) => m.id)).toEqual(['a0', 'u1']);
      expect(mergeMessages(merged, current, 'append').map((m) => m.id)).toEqual(['a0', 'u1']);
    });

    it('keeps a repeated optimistic message when the window only holds the earlier one', () => {
      const prev = [
        msg({ id: 'u0', role: 'user', content: 'yes', createdAt: 1 }),
        msg({ id: 'a0', createdAt: 2 }),
        msg({ id: 'optimistic-x', role: 'user', content: 'yes', createdAt: 3 }),
      ];
      const window = [
        msg({ id: 'u0', role: 'user', content: 'yes', createdAt: 1 }),
        msg({ id: 'a0', createdAt: 2 }),
      ];
      expect(mergeMessages(prev, window, 'replace').map((m) => m.id)).toEqual([
        'u0',
        'a0',
        'optimistic-x',
      ]);
    });

    it('a repeated optimistic message is retired by its own row arriving in the window', () => {
      const prev = [
        msg({ id: 'u0', role: 'user', content: 'yes', createdAt: 1 }),
        msg({ id: 'a0', createdAt: 2 }),
        msg({ id: 'optimistic-x', role: 'user', content: 'yes', createdAt: 3 }),
      ];
      const window = [
        msg({ id: 'u0', role: 'user', content: 'yes', createdAt: 1 }),
        msg({ id: 'a0', createdAt: 2 }),
        msg({ id: 'u1', role: 'user', content: 'yes', createdAt: 3 }),
      ];
      expect(mergeMessages(prev, window, 'replace').map((m) => m.id)).toEqual(['u0', 'a0', 'u1']);
    });

    it('preserves earlier-loaded messages that predate the incoming window', () => {
      const prev = [msg({ id: 'a', createdAt: 1 }), msg({ id: 'b', createdAt: 2 })];
      const incoming = [msg({ id: 'c', createdAt: 3 }), msg({ id: 'd', createdAt: 4 })];
      const result = mergeMessages(prev, incoming, 'replace');
      // a and b are older than the oldest incoming (t=3), so they are preserved
      expect(result).toHaveLength(4);
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
    });

    it('preserves messages newer than the incoming window: they arrived after the server built it', () => {
      const prev = [
        msg({ id: 'a', createdAt: 1 }),
        msg({ id: 'b', createdAt: 2 }),
        msg({ id: 'live', createdAt: 9 }),
      ];
      const incoming = [msg({ id: 'b', createdAt: 2 }), msg({ id: 'c', createdAt: 3 })];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c', 'live']);
    });

    it('still drops a loaded message inside the window the server no longer returns', () => {
      const prev = [
        msg({ id: 'a', createdAt: 1 }),
        msg({ id: 'gone', createdAt: 3 }),
        msg({ id: 'd', createdAt: 5 }),
      ];
      const incoming = [msg({ id: 'b', createdAt: 2 }), msg({ id: 'd', createdAt: 5 })];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'd']);
    });

    it('replaces messages within the incoming time range (same IDs)', () => {
      // prev has messages at t=1,2,3; incoming has same messages at t=2,3 plus new at t=4
      // In real usage, IDs are stable — the server returns the same IDs
      const prev = [
        msg({ id: 'a', createdAt: 1 }),
        msg({ id: 'b', createdAt: 2, content: 'old-b' }),
        msg({ id: 'c', createdAt: 3, content: 'old-c' }),
      ];
      const incoming = [
        msg({ id: 'b', createdAt: 2, content: 'updated-b' }),
        msg({ id: 'c', createdAt: 3, content: 'updated-c' }),
        msg({ id: 'd', createdAt: 4 }),
      ];
      const result = mergeMessages(prev, incoming, 'replace');
      // a (t=1) preserved, b and c overwritten by incoming (same ID), d is new
      expect(result).toHaveLength(4);
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
      // Incoming versions are authoritative
      expect(result[1]!.content).toBe('updated-b');
      expect(result[2]!.content).toBe('updated-c');
    });

    it('preserves unconfirmed optimistic messages', () => {
      const prev = [
        msg({ id: 'a', createdAt: 1 }),
        msg({ id: 'optimistic-xyz', role: 'user', content: 'New message', createdAt: 5 }),
      ];
      const incoming = [msg({ id: 'a', createdAt: 1 }), msg({ id: 'b', createdAt: 2 })];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result).toHaveLength(3);
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'optimistic-xyz']);
    });

    it('drops optimistic messages when server has matching confirmed message', () => {
      const prev = [msg({ id: 'optimistic-xyz', role: 'user', content: 'Hello', createdAt: 1 })];
      const incoming = [msg({ id: 'server-456', role: 'user', content: 'Hello', createdAt: 1 })];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe('server-456');
    });

    it('preserves only unconfirmed optimistic when two optimistics exist and one is confirmed', () => {
      const prev = [
        msg({ id: 'optimistic-1', role: 'user', content: 'First', createdAt: 1 }),
        msg({ id: 'optimistic-2', role: 'user', content: 'Second', createdAt: 2 }),
      ];
      const incoming = [msg({ id: 'server-1', role: 'user', content: 'First', createdAt: 1 })];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result).toHaveLength(2);
      const ids = result.map((m) => m.id);
      expect(ids).toContain('server-1');
      expect(ids).toContain('optimistic-2');
      expect(ids).not.toContain('optimistic-1');
    });

    it('returns sorted result', () => {
      const prev: ChatMessageResponse[] = [];
      const incoming = [msg({ id: 'b', createdAt: 2 }), msg({ id: 'a', createdAt: 1 })];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result.map((m) => m.id)).toEqual(['a', 'b']);
    });

    it('does not content-deduplicate user messages (relies on server-side dedup)', () => {
      // Replace trusts the server's authoritative data. If the server returns
      // two user messages with the same content (a server-side bug), the client
      // renders both — it's the server's job to prevent this via content dedup
      // in persistMessageBatch.
      const prev: ChatMessageResponse[] = [];
      const incoming = [
        msg({ id: 'ws-123', role: 'user', content: 'Fix the bug', createdAt: 1 }),
        msg({ id: 'batch-456', role: 'user', content: 'Fix the bug', createdAt: 2 }),
      ];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result).toHaveLength(2);
    });

    it('preserves load-more messages through poll cycles (regression test)', () => {
      // Simulate: user loaded earlier messages (t=1..3), then poll returns latest (t=4..6)
      const afterLoadMore = [
        msg({ id: 'early-1', createdAt: 1 }),
        msg({ id: 'early-2', createdAt: 2 }),
        msg({ id: 'early-3', createdAt: 3 }),
        msg({ id: 'recent-4', createdAt: 4 }),
        msg({ id: 'recent-5', createdAt: 5 }),
      ];
      const pollResult = [
        msg({ id: 'recent-4', createdAt: 4 }),
        msg({ id: 'recent-5', createdAt: 5 }),
        msg({ id: 'recent-6', createdAt: 6 }),
      ];
      const result = mergeMessages(afterLoadMore, pollResult, 'replace');
      // Earlier messages (t=1..3) are preserved, recent range is updated
      expect(result).toHaveLength(6);
      expect(result.map((m) => m.id)).toEqual([
        'early-1',
        'early-2',
        'early-3',
        'recent-4',
        'recent-5',
        'recent-6',
      ]);
    });

    it('preserves a fully-loaded conversation when the poll returns only a small recent window', () => {
      // Scroll-up paging can load far more history than the 3s poll's small
      // recent window. mergeReplace must NOT discard the loaded history —
      // otherwise every poll would clobber the pages the reader already loaded.
      const fullyLoaded = Array.from({ length: 12 }, (_, i) =>
        msg({ id: `m-${i + 1}`, createdAt: i + 1 })
      );
      // Poll returns just the latest 3 messages (t=10..12).
      const pollWindow = [
        msg({ id: 'm-10', createdAt: 10 }),
        msg({ id: 'm-11', createdAt: 11 }),
        msg({ id: 'm-12', createdAt: 12 }),
      ];
      const result = mergeMessages(fullyLoaded, pollWindow, 'replace');
      expect(result).toHaveLength(12);
      expect(result.map((m) => m.id)).toEqual([
        'm-1',
        'm-2',
        'm-3',
        'm-4',
        'm-5',
        'm-6',
        'm-7',
        'm-8',
        'm-9',
        'm-10',
        'm-11',
        'm-12',
      ]);
    });

    it('a window with an earlier same-text row keeps a send the server named', () => {
      const prev = [msg({ id: 'optimistic-x', role: 'user', content: 'yes', createdAt: 4 })];
      recordOptimisticMessageStored('optimistic-x', 'u5');
      const merged = mergeMessages(
        prev,
        [msg({ id: 'u0', role: 'user', content: 'yes', createdAt: 1 })],
        'replace'
      );
      expect(merged.map((m) => m.id)).toEqual(['u0', 'optimistic-x']);
    });

    it('a replaced optimistic row handed back with a newer send leaves the newer send alone', () => {
      // `optimistic-old` was replaced by `u1`; a stale cache hands both optimistic rows back
      // with a window that brings `u1` again but not the newer send's row.
      const old = msg({ id: 'optimistic-old', role: 'user', content: 'yes', createdAt: 2 });
      expect(
        mergeMessages(
          [old],
          [msg({ id: 'u1', role: 'user', content: 'yes', createdAt: 3 })],
          'append'
        ).map((m) => m.id)
      ).toEqual(['u1']);

      const newer = msg({ id: 'optimistic-new', role: 'user', content: 'yes', createdAt: 8 });
      const merged = mergeMessages(
        [old, newer],
        [
          msg({ id: 'u1', role: 'user', content: 'yes', createdAt: 3 }),
          msg({ id: 'a1', createdAt: 4 }),
        ],
        'replace'
      );
      expect(merged.map((m) => m.id)).toEqual(['u1', 'a1', 'optimistic-new']);
    });

    it('a replaced optimistic row handed back does not take the claim of a newer send', () => {
      const old = msg({ id: 'optimistic-old', role: 'user', content: 'yes', createdAt: 2 });
      mergeMessages(
        [old],
        [msg({ id: 'u1', role: 'user', content: 'yes', createdAt: 3 })],
        'append'
      );

      const newer = msg({ id: 'optimistic-new', role: 'user', content: 'yes', createdAt: 8 });
      const merged = mergeMessages(
        [old, newer],
        [
          msg({ id: 'u1', role: 'user', content: 'yes', createdAt: 3 }),
          msg({ id: 'u9', role: 'user', content: 'yes', createdAt: 9 }),
        ],
        'replace'
      );
      expect(merged.map((m) => m.id)).toEqual(['u1', 'u9']);
    });

    it("control: a window bringing the newer send's own row replaces it", () => {
      const newer = msg({ id: 'optimistic-new', role: 'user', content: 'yes', createdAt: 8 });
      const merged = mergeMessages(
        [msg({ id: 'u1', role: 'user', content: 'yes', createdAt: 3 }), newer],
        [
          msg({ id: 'u1', role: 'user', content: 'yes', createdAt: 3 }),
          msg({ id: 'u9', role: 'user', content: 'yes', createdAt: 9 }),
        ],
        'replace'
      );
      expect(merged.map((m) => m.id)).toEqual(['u1', 'u9']);
    });

    it('does not duplicate messages at the boundary between earlier and incoming', () => {
      // Exact boundary: prev has msg at t=3, incoming starts at t=3
      const prev = [
        msg({ id: 'a', createdAt: 1 }),
        msg({ id: 'b', createdAt: 2 }),
        msg({ id: 'c', createdAt: 3 }),
      ];
      const incoming = [msg({ id: 'c', createdAt: 3 }), msg({ id: 'd', createdAt: 4 })];
      const result = mergeMessages(prev, incoming, 'replace');
      // a and b preserved (t < 3), c from incoming (same ID at boundary), d is new
      expect(result).toHaveLength(4);
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
    });

    it('preserves same-timestamp messages not returned by poll (silent-drop prevention)', () => {
      // Two messages at the same timestamp as oldestIncoming, but only one
      // is in the incoming set. The other must NOT be silently dropped.
      const prev = [
        msg({ id: 'a', createdAt: 1 }),
        msg({ id: 'b', createdAt: 3 }), // same timestamp as incoming boundary
        msg({ id: 'c', createdAt: 3 }), // same timestamp, NOT in incoming
      ];
      const incoming = [
        msg({ id: 'b', createdAt: 3 }), // server returns b but not c
        msg({ id: 'd', createdAt: 4 }),
      ];
      const result = mergeMessages(prev, incoming, 'replace');
      // a preserved (t=1 < 3), c preserved (t=3 at boundary but ID not in incoming), b from incoming, d new
      expect(result).toHaveLength(4);
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
    });
  });

  describe('prepend strategy', () => {
    it('adds older messages before existing ones', () => {
      const prev = [msg({ id: 'c', createdAt: 3 })];
      const incoming = [msg({ id: 'a', createdAt: 1 }), msg({ id: 'b', createdAt: 2 })];
      const result = mergeMessages(prev, incoming, 'prepend');
      expect(result).toHaveLength(3);
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    });

    it('skips messages that already exist', () => {
      const prev = [msg({ id: 'b', createdAt: 2 }), msg({ id: 'c', createdAt: 3 })];
      const incoming = [msg({ id: 'a', createdAt: 1 }), msg({ id: 'b', createdAt: 2 })];
      const result = mergeMessages(prev, incoming, 'prepend');
      expect(result).toHaveLength(3);
      expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    });

    it('does not duplicate when all incoming already exist', () => {
      const prev = [msg({ id: 'a', createdAt: 1 }), msg({ id: 'b', createdAt: 2 })];
      const incoming = [msg({ id: 'a', createdAt: 1 }), msg({ id: 'b', createdAt: 2 })];
      const result = mergeMessages(prev, incoming, 'prepend');
      expect(result).toHaveLength(2);
    });
  });

  describe('sort stability', () => {
    it('uses sequence as secondary sort when timestamps match', () => {
      const prev: ChatMessageResponse[] = [];
      const incoming = [
        msg({ id: 'b', createdAt: 1, sequence: 2 }),
        msg({ id: 'a', createdAt: 1, sequence: 1 }),
      ];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result.map((m) => m.id)).toEqual(['a', 'b']);
    });

    it('uses ID as tiebreaker when timestamps and sequences match', () => {
      const prev: ChatMessageResponse[] = [];
      const incoming = [
        msg({ id: 'z', createdAt: 1, sequence: 1 }),
        msg({ id: 'a', createdAt: 1, sequence: 1 }),
      ];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result.map((m) => m.id)).toEqual(['a', 'z']);
    });

    it('falls back to ID sort when one message has sequence and the other does not', () => {
      const prev: ChatMessageResponse[] = [];
      const incoming = [
        msg({ id: 'z', createdAt: 1, sequence: 5 }),
        msg({ id: 'a', createdAt: 1, sequence: null }),
      ];
      const result = mergeMessages(prev, incoming, 'replace');
      expect(result.map((m) => m.id)).toEqual(['a', 'z']);
    });

    it('handles null sequences gracefully', () => {
      const prev: ChatMessageResponse[] = [];
      const incoming = [
        msg({ id: 'b', createdAt: 1, sequence: null }),
        msg({ id: 'a', createdAt: 1, sequence: null }),
      ];
      const result = mergeMessages(prev, incoming, 'replace');
      // Falls through to ID-based sort
      expect(result.map((m) => m.id)).toEqual(['a', 'b']);
    });
  });

  describe('edge cases', () => {
    it('handles empty prev with append', () => {
      const result = mergeMessages([], [msg({ id: 'a', createdAt: 1 })], 'append');
      expect(result).toHaveLength(1);
    });

    it('preserves all prev messages when incoming is empty', () => {
      const result = mergeMessages([msg({ id: 'a', createdAt: 1 })], [], 'replace');
      // Empty incoming means nothing replaces — prev is preserved
      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe('a');
    });

    it('handles empty incoming with append', () => {
      const prev = [msg({ id: 'a', createdAt: 1 })];
      const result = mergeMessages(prev, [], 'append');
      expect(result).toHaveLength(1);
    });

    it('handles both empty', () => {
      const result = mergeMessages([], [], 'replace');
      expect(result).toHaveLength(0);
    });
  });
});

describe('getLastMessageId', () => {
  it('returns the last message ID', () => {
    const messages = [msg({ id: 'a', createdAt: 1 }), msg({ id: 'b', createdAt: 2 })];
    expect(getLastMessageId(messages)).toBe('b');
  });

  it('returns null for empty array', () => {
    expect(getLastMessageId([])).toBeNull();
  });
});

describe('canonical tool revisions', () => {
  it.each(['append', 'prepend', 'replace'] as const)(
    '%s replaces newer snapshots and rejects delayed older ones',
    (strategy) => {
      const old = msg({
        id: 'canonical-tool',
        role: 'tool',
        content: 'old',
        createdAt: 1,
        sequence: 1,
        toolMetadata: { toolCallId: 'a', _samToolRevision: 1, status: 'pending' },
      });
      const latest = {
        ...old,
        content: 'new',
        toolMetadata: { toolCallId: 'a', _samToolRevision: 2, status: 'completed' },
      };
      expect(mergeMessages([old], [latest], strategy)).toEqual([latest]);
      expect(mergeMessages([latest], [old], strategy)).toEqual([latest]);
    }
  );
});
