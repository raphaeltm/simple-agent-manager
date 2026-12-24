import type { InboxItem } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import {
  buildBatchFacets,
  buildCleanupSuggestions,
  capInboxItems,
  EMPTY_BATCH_FILTERS,
  groupInboxItems,
  INBOX_CLEANUP_MIN_ITEMS,
  INBOX_CLEANUP_OLD_DAYS,
  INBOX_CLEANUP_PROBLEM_DAYS,
  isLiveRequest,
  matchesBatchFilters,
  planBulkArchive,
  stateOf,
  typeGroupOf,
} from '../../../../src/components/inbox/inbox-batch-model';
import { canArchiveItem, isDeclinedPermission } from '../../../../src/components/inbox/inbox-model';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const DAY = 24 * 3_600_000;

function item(overrides: Partial<InboxItem> & { ref: string }): InboxItem {
  return {
    store: 'ask',
    kind: 'result',
    projectId: 'p1',
    projectName: 'Acme',
    sessionId: `s-${overrides.ref}`,
    topic: 'Chat',
    taskId: null,
    stackKey: overrides.ref,
    title: `Title ${overrides.ref}`,
    body: null,
    blocking: false,
    agentState: 'finished',
    status: 'open',
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    updatedAt: new Date(NOW - 3_600_000).toISOString(),
    failureCount: null,
    expiresAt: null,
    dueAt: null,
    answerSpec: { type: 'acknowledge' },
    links: [],
    canAct: true,
    untrustedContent: true,
    ...overrides,
  };
}

describe('inbox batch model', () => {
  it('folds every kind into a type group', () => {
    expect(typeGroupOf('permission')).toBe('requests');
    expect(typeGroupOf('secret')).toBe('requests');
    expect(typeGroupOf('url')).toBe('requests');
    expect(typeGroupOf('error')).toBe('problems');
    expect(typeGroupOf('approval')).toBe('approvals');
  });

  it('an item whose reply is with the agent is not "paused on it"', () => {
    expect(stateOf(item({ ref: 'a', agentState: 'waiting' }))).toBe('waiting');
    expect(stateOf(item({ ref: 'b', agentState: 'waiting', withAgent: true }))).toBe('working');
    expect(stateOf(item({ ref: 'c', agentState: 'not_started' }))).toBe('other');
  });

  it('facet counts hold the other filters but not their own', () => {
    const items = [
      item({ ref: 'a', projectId: 'p1', kind: 'result' }),
      item({ ref: 'b', projectId: 'p1', kind: 'review' }),
      item({ ref: 'c', projectId: 'p2', projectName: 'Beta', kind: 'result' }),
    ];
    const facets = buildBatchFacets(
      items,
      { ...EMPTY_BATCH_FILTERS, projects: new Set(['p1']) },
      NOW
    );
    // Project counts ignore the project filter itself.
    expect(facets.projects).toEqual([
      { id: 'p1', label: 'Acme', count: 2 },
      { id: 'p2', label: 'Beta', count: 1 },
    ]);
    // Type counts apply it: within Acme, one result and one review.
    expect(facets.types.map((option) => [option.id, option.count])).toEqual([
      ['reviews', 1],
      ['results', 1],
    ]);
  });

  it('an unreadable date never passes an age filter', () => {
    const bad = item({ ref: 'x', createdAt: 'not a date' });
    expect(matchesBatchFilters(bad, { ...EMPTY_BATCH_FILTERS, age: '1d' }, NOW)).toBe(false);
    expect(matchesBatchFilters(bad, EMPTY_BATCH_FILTERS, NOW)).toBe(true);
  });

  it('groups biggest first and keeps list order inside', () => {
    const groups = groupInboxItems(
      [
        item({ ref: 'a', projectId: 'p2', projectName: 'Beta' }),
        item({ ref: 'b' }),
        item({ ref: 'c' }),
      ],
      'project'
    );
    expect(groups.map((group) => [group.label, group.items.map((i) => i.ref)])).toEqual([
      ['Acme', ['b', 'c']],
      ['Beta', ['a']],
    ]);
  });

  it('counts paused agents once per chat', () => {
    const plan = planBulkArchive(
      [
        item({ ref: 'a', agentState: 'waiting', sessionId: 's1' }),
        item({ ref: 'b', agentState: 'waiting', sessionId: 's1' }),
        item({ ref: 'c', agentState: 'waiting', sessionId: 's2' }),
      ],
      false
    );
    expect(plan.send).toHaveLength(3);
    expect(plan.pausedAgents).toBe(2);
  });

  it('cleanups offer only archivable clutter, never a paused agent or a live request', () => {
    const old = new Date(NOW - (INBOX_CLEANUP_OLD_DAYS + 1) * DAY).toISOString();
    const stale = new Date(NOW - (INBOX_CLEANUP_PROBLEM_DAYS + 1) * DAY).toISOString();
    const items = [
      ...['r1', 'r2', 'r3'].map((ref) => item({ ref })),
      item({ ref: 'mine-not', canAct: false }),
      ...['e1', 'e2', 'e3'].map((ref) =>
        item({ ref, kind: 'error', agentState: 'unknown', createdAt: stale })
      ),
      ...['o1', 'o2'].map((ref) => item({ ref, kind: 'review', createdAt: old })),
      item({ ref: 'o-paused', kind: 'question', agentState: 'waiting', createdAt: old }),
      item({
        ref: 'o-secret',
        store: 'secret',
        kind: 'secret',
        agentState: 'working',
        createdAt: old,
      }),
    ];
    const byId = Object.fromEntries(
      buildCleanupSuggestions(items, NOW).map((s) => [s.id, s.items.map((i) => i.ref)])
    );
    expect(byId['finished-results']).toEqual(['r1', 'r2', 'r3']);
    expect(byId['stale-problems']).toEqual(['e1', 'e2', 'e3']);
    // Too few old items besides the paused question and the secret: not offered.
    expect(byId['old-items']).toBeUndefined();
  });

  it('a question held in the attention store is not a live request', () => {
    const old = item({ ref: 'attention:s1:m1', store: 'attention', kind: 'question' });
    const permission = item({ ref: 'attention:s2:m2', store: 'attention', kind: 'permission' });
    expect(isLiveRequest(old)).toBe(false);
    expect(isLiveRequest(permission)).toBe(true);
    const plan = planBulkArchive([old, permission], false);
    expect(plan.send.map((i) => i.ref)).toEqual(['attention:s1:m1']);
    expect(plan.liveLeftOut.map((i) => i.ref)).toEqual(['attention:s2:m2']);
  });

  it('a permission declined by a reply is archivable and is not a live request', () => {
    const declined = item({
      ref: 'attention:s3:m3',
      store: 'attention',
      kind: 'permission',
      status: 'done',
      canAct: false,
      canReply: true,
    });
    // Done but not declined by a reply (approved in its chat): nothing to archive.
    const approved = item({
      ref: 'attention:s4:m4',
      store: 'attention',
      kind: 'permission',
      status: 'done',
      canAct: false,
      canReply: false,
    });
    // Still open: answerable by reply too, so canReply alone does not make it "declined".
    const live = item({
      ref: 'attention:s5:m5',
      store: 'attention',
      kind: 'permission',
      canReply: true,
    });
    expect(isDeclinedPermission(declined)).toBe(true);
    expect(isDeclinedPermission(approved)).toBe(false);
    expect(isDeclinedPermission(live)).toBe(false);
    expect(canArchiveItem(declined)).toBe(true);
    expect(canArchiveItem(approved)).toBe(false);
    expect(canArchiveItem(live)).toBe(true);
    expect(isLiveRequest(declined)).toBe(false);
    expect(isLiveRequest(live)).toBe(true);

    const plan = planBulkArchive([declined, approved, live], false);
    expect(plan.send.map((i) => i.ref)).toEqual(['attention:s3:m3']);
    expect(plan.liveLeftOut.map((i) => i.ref)).toEqual(['attention:s5:m5']);
    expect(plan.notYours.map((i) => i.ref)).toEqual(['attention:s4:m4']);
  });

  it('offers old declined permissions under "anything older", never old live ones', () => {
    const old = new Date(NOW - (INBOX_CLEANUP_OLD_DAYS + 1) * DAY).toISOString();
    const declined = Array.from({ length: INBOX_CLEANUP_MIN_ITEMS }, (_, i) =>
      item({
        ref: `attention:d${i}:m${i}`,
        store: 'attention',
        kind: 'permission',
        agentState: 'unknown',
        status: 'done',
        canAct: false,
        canReply: true,
        createdAt: old,
      })
    );
    const live = item({
      ref: 'attention:live:m',
      store: 'attention',
      kind: 'permission',
      agentState: 'unknown',
      canReply: true,
      createdAt: old,
    });
    const byId = Object.fromEntries(
      buildCleanupSuggestions([...declined, live], NOW).map((s) => [
        s.id,
        s.items.map((i) => i.ref),
      ])
    );
    expect(byId['old-items']).toEqual(declined.map((i) => i.ref));
  });

  it('caps the list exactly, even when a page overshoots the limit', () => {
    const items = Array.from({ length: 200 }, (_, i) => i);
    // A 150 cap with 100-item pages: the second page overshoots, and is trimmed.
    expect(capInboxItems(items, 150, true)).toEqual({ items: items.slice(0, 150), capped: true });
    expect(capInboxItems(items, 150, false).items).toHaveLength(150);
    expect(capInboxItems(items.slice(0, 150), 150, true).capped).toBe(true);
    expect(capInboxItems(items.slice(0, 150), 150, false).capped).toBe(false);
    expect(capInboxItems(items.slice(0, 100), 150, true)).toEqual({
      items: items.slice(0, 100),
      capped: false,
    });
  });
});
