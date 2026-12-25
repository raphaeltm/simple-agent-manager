import type { InboxItem } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import {
  buildRows,
  linkTarget,
  nextAfter,
  parseInboxView,
  rowAge,
  stackHandledAge,
  stackPosition,
  walkOrder,
} from '../../../src/components/inbox/inbox-model';

const item = (ref: string, stackKey = ref) => ({ ref, stackKey, topic: 'T' }) as InboxItem;

describe('inbox model', () => {
  const items = [item('a', 'x'), item('b'), item('c', 'x'), item('d', 'y'), item('e', 'y')];

  it('groups one chat into a stack at its first position, keeping server order inside', () => {
    const rows = buildRows(items);
    expect(rows.map((row) => row.key)).toEqual(['stack:x', 'b', 'stack:y']);
    expect(walkOrder(items).map((i) => i.ref)).toEqual(['a', 'c', 'b', 'd', 'e']);
  });

  it('moves to the next item, the next stack after a stack, the first remaining when last, or nothing', () => {
    const order = walkOrder(items);
    expect(nextAfter(order, 'a')?.ref).toBe('c');
    expect(nextAfter(order, 'c')?.ref).toBe('b');
    expect(nextAfter(order, 'e')?.ref).toBe('a');
    expect(nextAfter([item('only')], 'only')).toBeNull();
    expect(nextAfter(order, 'missing')?.ref).toBe('a');
  });

  it('counts position inside a stack only', () => {
    const order = walkOrder(items);
    expect(stackPosition(order, item('c', 'x'))).toEqual({ index: 2, total: 2, topic: 'T' });
    expect(stackPosition(order, item('b'))).toBeNull();
  });

  describe('row age', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
    const row = (fields: Partial<InboxItem>) =>
      ({ createdAt: at(3 * 24 * 60), updatedAt: at(3 * 24 * 60), ...fields }) as InboxItem;

    it('an open item shows how long it has waited', () => {
      expect(rowAge(row({ status: 'open', updatedAt: at(5) }), now)).toBe('3d');
    });

    it('a closed item shows when it was closed, so Archived reads newest first', () => {
      expect(rowAge(row({ status: 'archived', updatedAt: at(120) }), now)).toBe('Archived 2h ago');
      expect(rowAge(row({ status: 'answered', updatedAt: at(4) }), now)).toBe('Answered 4m ago');
    });

    it('a reply before archiving does not rename an archived row', () => {
      // Replies are accepted only on open items, so on an archived row the reply came first.
      const replied = row({
        status: 'archived',
        activityAt: at(120),
        latestReply: { userId: 'u', name: 'U', messageId: 'm', repliedAt: at(200) },
      });
      expect(rowAge(replied, now)).toBe('Archived 2h ago');
    });

    it('prefers the server activity time over the row change time', () => {
      // A recovery sweep can bump updatedAt on an archived row; activityAt is the archive time.
      const swept = row({ status: 'archived', updatedAt: at(1), activityAt: at(180) });
      expect(rowAge(swept, now)).toBe('Archived 3h ago');
    });

    it('an item waiting on the agent shows when you replied, not when it was filed', () => {
      const waiting = row({
        status: 'open',
        withAgent: true,
        latestReply: { userId: 'u', name: 'U', messageId: 'm', repliedAt: at(7) },
      });
      expect(rowAge(waiting, now)).toBe('Replied 7m ago');
      // Control: an open item with no reply still shows how long it has waited.
      expect(rowAge(row({ status: 'open', withAgent: true }), now)).toBe('3d');
    });

    it('a stack shows when its most recently handled member was handled', () => {
      const older = row({ ref: 'a', status: 'archived', activityAt: at(300) });
      const replied = row({
        ref: 'b',
        status: 'archived',
        activityAt: at(600),
        latestReply: { userId: 'u', name: 'U', messageId: 'm', repliedAt: at(600) },
      });
      const newest = row({ ref: 'c', status: 'answered', activityAt: at(45) });
      expect(stackHandledAge([older, newest, replied], now)).toBe('Answered 45m ago');
      // Reply time counts too: a member waiting on the agent after a recent reply wins.
      const waiting = row({
        ref: 'd',
        status: 'open',
        withAgent: true,
        latestReply: { userId: 'u', name: 'U', messageId: 'm', repliedAt: at(5) },
      });
      expect(stackHandledAge([older, newest, waiting], now)).toBe('Replied 5m ago');
      // Control: a stack of open items has no handled time.
      expect(stackHandledAge([row({ status: 'open' })], now)).toBeNull();
    });

    it('says just now under a minute instead of 0m ago', () => {
      const fresh = row({ status: 'archived', activityAt: new Date(now - 20_000).toISOString() });
      expect(rowAge(fresh, now)).toBe('Archived just now');
    });

    it('falls back to the creation time when the change time is missing', () => {
      const missing = row({ status: 'archived', createdAt: at(30), updatedAt: '' });
      expect(rowAge(missing, now)).toBe('Archived 30m ago');
    });
  });

  it('reads unknown views as Needs you', () => {
    expect(parseInboxView('updates')).toBe('updates');
    expect(parseInboxView('nope')).toBe('needs_you');
    expect(parseInboxView(null)).toBe('needs_you');
  });

  it('resolves links with encoded segments and refuses non-https external ids', () => {
    expect(linkTarget('p 1', { kind: 'idea', id: 'i/1', label: null })?.href).toBe(
      '/projects/p%201/ideas/i%2F1'
    );
    expect(
      linkTarget('p', { kind: 'pr', id: 'https://github.com/a/b/pull/1', label: null })
    ).toEqual({
      href: 'https://github.com/a/b/pull/1',
      external: true,
      host: 'github.com',
    });
    expect(linkTarget('p', { kind: 'url', id: 'javascript:alert(1)', label: null })).toBeNull();
    expect(linkTarget('p', { kind: 'mystery', id: 'x', label: null })).toBeNull();
    expect(linkTarget('p', { kind: 'idea', id: '..', label: null })).toBeNull();
    expect(
      linkTarget('p', { kind: 'url', id: 'https://user:pw@github.com/x', label: null })
    ).toBeNull();
    expect(
      linkTarget('p', { kind: 'url', id: 'https://github.com.evil.example/login', label: 'PR' })
    ).toMatchObject({ host: 'github.com.evil.example' });
  });
});
