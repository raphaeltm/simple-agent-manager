import type { InboxItem, InboxItemKind } from '@simple-agent-manager/shared';

import { inboxEnvInt } from './inbox-env';
import { canArchiveItem, isDeclinedPermission } from './inbox-model';

/**
 * Batch triage over the loaded inbox list (task 2026-12-07-inbox-batch-triage): filters with
 * counts, grouping, what a bulk archive does to each selected item, and one-tap cleanups. Pure, so
 * the Inbox page, its tests and any later server-side filter share one definition.
 */

const DAY_MS = 24 * 60 * 60_000;

/** Quick cleanup thresholds. Override with VITE_INBOX_CLEANUP_PROBLEM_DAYS / _OLD_DAYS. */
const DEFAULT_CLEANUP_PROBLEM_DAYS = 3;
const DEFAULT_CLEANUP_OLD_DAYS = 7;
/** A cleanup is offered only when it would take at least this many items. */
const DEFAULT_CLEANUP_MIN_ITEMS = 3;
export const INBOX_CLEANUP_PROBLEM_DAYS = inboxEnvInt(
  import.meta.env.VITE_INBOX_CLEANUP_PROBLEM_DAYS,
  DEFAULT_CLEANUP_PROBLEM_DAYS
);
export const INBOX_CLEANUP_OLD_DAYS = inboxEnvInt(
  import.meta.env.VITE_INBOX_CLEANUP_OLD_DAYS,
  DEFAULT_CLEANUP_OLD_DAYS
);
export const INBOX_CLEANUP_MIN_ITEMS = inboxEnvInt(
  import.meta.env.VITE_INBOX_CLEANUP_MIN_ITEMS,
  DEFAULT_CLEANUP_MIN_ITEMS
);

/** The ten item kinds folded into the groups a person thinks in. */
export const TYPE_GROUPS = [
  { id: 'questions', label: 'Questions', kinds: ['question'] },
  { id: 'reviews', label: 'Reviews', kinds: ['review'] },
  { id: 'results', label: 'Results', kinds: ['result'] },
  { id: 'tasks', label: 'Tasks', kinds: ['task'] },
  { id: 'problems', label: 'Problems', kinds: ['error'] },
  {
    id: 'requests',
    label: 'Permissions & secrets',
    kinds: ['permission', 'form', 'url', 'secret'],
  },
  { id: 'approvals', label: 'Approvals', kinds: ['approval'] },
] as const satisfies readonly { id: string; label: string; kinds: readonly InboxItemKind[] }[];
export type TypeGroupId = (typeof TYPE_GROUPS)[number]['id'];

const TYPE_OF_KIND = new Map<InboxItemKind, TypeGroupId>(
  TYPE_GROUPS.flatMap((group) => group.kinds.map((kind) => [kind, group.id] as const))
);

export function typeGroupOf(kind: InboxItemKind): TypeGroupId {
  return TYPE_OF_KIND.get(kind) ?? 'questions';
}

export const STATE_OPTIONS = [
  { id: 'waiting', label: 'Agent paused on it' },
  { id: 'working', label: 'Agent still working' },
  { id: 'finished', label: 'Agent finished' },
  { id: 'other', label: 'No agent running' },
] as const;
export type StateId = (typeof STATE_OPTIONS)[number]['id'];

/** The agent-state facet. An item whose reply is with the agent is not waiting on anyone. */
export function stateOf(item: InboxItem): StateId {
  if (item.agentState === 'waiting') return item.withAgent ? 'working' : 'waiting';
  if (item.agentState === 'working' || item.agentState === 'finished') return item.agentState;
  return 'other';
}

export const AGE_OPTIONS = [
  { id: 'any', label: 'Any age', minMs: 0 },
  { id: '1d', label: 'Older than a day', minMs: DAY_MS },
  { id: '3d', label: 'Older than 3 days', minMs: 3 * DAY_MS },
  { id: '7d', label: 'Older than a week', minMs: 7 * DAY_MS },
] as const;
export type AgeId = (typeof AGE_OPTIONS)[number]['id'];

export interface BatchFilters {
  query: string;
  projects: ReadonlySet<string>;
  types: ReadonlySet<TypeGroupId>;
  states: ReadonlySet<StateId>;
  age: AgeId;
}

export const EMPTY_BATCH_FILTERS: BatchFilters = {
  query: '',
  projects: new Set(),
  types: new Set(),
  states: new Set(),
  age: 'any',
};

/** Filters other than search that are narrowing the list. */
export function activeFilterCount(filters: BatchFilters): number {
  return (
    filters.projects.size +
    filters.types.size +
    filters.states.size +
    (filters.age === 'any' ? 0 : 1)
  );
}

export function isFiltering(filters: BatchFilters): boolean {
  return activeFilterCount(filters) > 0 || filters.query.trim() !== '';
}

type Facet = 'projects' | 'types' | 'states';

/** Whether `item` passes `filters`; `skip` leaves one facet out (for that facet's own counts). */
export function matchesBatchFilters(
  item: InboxItem,
  filters: BatchFilters,
  now: number,
  skip?: Facet
): boolean {
  if (skip !== 'projects' && filters.projects.size > 0 && !filters.projects.has(item.projectId))
    return false;
  if (skip !== 'types' && filters.types.size > 0 && !filters.types.has(typeGroupOf(item.kind)))
    return false;
  if (skip !== 'states' && filters.states.size > 0 && !filters.states.has(stateOf(item)))
    return false;
  const age = AGE_OPTIONS.find((option) => option.id === filters.age);
  if (age && age.minMs > 0) {
    const created = Date.parse(item.createdAt);
    if (!Number.isFinite(created) || now - created < age.minMs) return false;
  }
  const query = filters.query.trim().toLowerCase();
  if (query) {
    const haystack = [item.title, item.topic, item.projectName].join(' ').toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  return true;
}

export interface FacetOption {
  id: string;
  label: string;
  count: number;
}

export interface BatchFacets {
  projects: FacetOption[];
  types: FacetOption[];
  states: FacetOption[];
}

function countBy(
  items: readonly InboxItem[],
  filters: BatchFilters,
  now: number,
  facet: Facet,
  keyOf: (item: InboxItem) => string
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!matchesBatchFilters(item, filters, now, facet)) continue;
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Each option with how many items it would show, holding the other filters. An option with no
 * items is left out unless it is selected, so a filter can always be turned off where it shows.
 */
export function buildBatchFacets(
  items: readonly InboxItem[],
  filters: BatchFilters,
  now: number
): BatchFacets {
  const names = new Map<string, string>();
  for (const item of items)
    if (!names.has(item.projectId))
      names.set(item.projectId, item.projectName ?? 'Unnamed project');
  const projectCounts = countBy(items, filters, now, 'projects', (item) => item.projectId);
  const typeCounts = countBy(items, filters, now, 'types', (item) => typeGroupOf(item.kind));
  const stateCounts = countBy(items, filters, now, 'states', stateOf);
  return {
    projects: [...names.entries()]
      .map(([id, label]) => ({ id, label, count: projectCounts.get(id) ?? 0 }))
      .filter((option) => option.count > 0 || filters.projects.has(option.id))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    types: TYPE_GROUPS.map((group) => ({
      id: group.id,
      label: group.label,
      count: typeCounts.get(group.id) ?? 0,
    })).filter((option) => option.count > 0 || filters.types.has(option.id as TypeGroupId)),
    states: STATE_OPTIONS.map((state) => ({
      id: state.id,
      label: state.label,
      count: stateCounts.get(state.id) ?? 0,
    })).filter((option) => option.count > 0 || filters.states.has(option.id as StateId)),
  };
}

export const GROUP_BY_OPTIONS = [
  { id: 'none', label: 'No grouping' },
  { id: 'project', label: 'Project' },
  { id: 'type', label: 'Type' },
  { id: 'chat', label: 'Chat' },
] as const;
export type GroupBy = (typeof GROUP_BY_OPTIONS)[number]['id'];

export interface ItemGroup {
  key: string;
  label: string;
  items: InboxItem[];
}

/** Groups, biggest first (where a bulk archive pays off most), items in list order inside. */
export function groupInboxItems(
  items: readonly InboxItem[],
  by: Exclude<GroupBy, 'none'>
): ItemGroup[] {
  const groups = new Map<string, ItemGroup>();
  for (const item of items) {
    const key =
      by === 'project' ? item.projectId : by === 'type' ? typeGroupOf(item.kind) : item.stackKey;
    let group = groups.get(key);
    if (!group) {
      const label =
        by === 'project'
          ? (item.projectName ?? 'Unnamed project')
          : by === 'type'
            ? (TYPE_GROUPS.find((type) => type.id === key)?.label ?? key)
            : (item.topic ?? 'Untitled chat');
      group = { key, label, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length);
}

/**
 * A live request closes in its own store when archived: a secret request as declined, an
 * Operations approval as denied, and a permission leaves the inbox but stays answerable in its
 * chat (`archiveInboxItem`, packages/operations). They expire by themselves, so a bulk archive
 * leaves them out unless the person opts in (Raphaël, 2026-12-07).
 */
const LIVE_REQUEST_KINDS: ReadonlySet<InboxItemKind> = new Set([
  'permission',
  'form',
  'url',
  'secret',
  'approval',
]);

/**
 * Keyed on the kind, not the store: a question asked before inbox slice G is still held in the
 * `attention` store, and it archives like any other question.
 */
export function isLiveRequest(item: InboxItem): boolean {
  return LIVE_REQUEST_KINDS.has(item.kind) && !isDeclinedPermission(item);
}

/** Bring at most `limit` items, and say whether the list holds more than that. */
export function capInboxItems<T>(
  items: readonly T[],
  limit: number,
  hasMoreOnServer: boolean
): { items: readonly T[]; capped: boolean } {
  if (items.length > limit) return { items: items.slice(0, limit), capped: true };
  return { items, capped: items.length === limit && hasMoreOnServer };
}

export interface BulkArchivePlan {
  /** Sent to the archive route, in list order. */
  send: InboxItem[];
  /** Live requests left out because the person did not opt in. */
  liveLeftOut: InboxItem[];
  /** Items this person may not act on (a team task someone else took). */
  notYours: InboxItem[];
  /** Of `send`: agents stopped and waiting on these. Archiving does not tell them. */
  pausedAgents: number;
}

export function planBulkArchive(
  items: readonly InboxItem[],
  includeLive: boolean
): BulkArchivePlan {
  const plan: BulkArchivePlan = { send: [], liveLeftOut: [], notYours: [], pausedAgents: 0 };
  for (const item of items) {
    if (!canArchiveItem(item)) plan.notYours.push(item);
    else if (isLiveRequest(item) && !includeLive) plan.liveLeftOut.push(item);
    else plan.send.push(item);
  }
  plan.pausedAgents = new Set(
    plan.send
      .filter((item) => stateOf(item) === 'waiting')
      .map((item) => item.sessionId ?? item.ref)
  ).size;
  return plan;
}

export interface CleanupSuggestion {
  id: string;
  label: string;
  detail: string;
  items: InboxItem[];
}

/** One-tap cleanups over what the list holds now. Only clutter; never a paused agent's ask. */
export function buildCleanupSuggestions(
  items: readonly InboxItem[],
  now: number
): CleanupSuggestion[] {
  const olderThan = (item: InboxItem, days: number) => {
    const created = Date.parse(item.createdAt);
    return Number.isFinite(created) && now - created >= days * DAY_MS;
  };
  const archivable = (item: InboxItem) => canArchiveItem(item) && !isLiveRequest(item);
  const span = (days: number) => (days === 1 ? 'a day' : days === 7 ? 'a week' : `${days} days`);
  const candidates: CleanupSuggestion[] = [
    {
      id: 'finished-results',
      label: 'Results from finished agents',
      detail: 'Nothing is waiting on these',
      items: items.filter(
        (item) => archivable(item) && item.kind === 'result' && stateOf(item) === 'finished'
      ),
    },
    {
      id: 'stale-problems',
      label: `Problems older than ${span(INBOX_CLEANUP_PROBLEM_DAYS)}`,
      detail: 'Retry from the chat if one still matters',
      items: items.filter(
        (item) =>
          archivable(item) && item.kind === 'error' && olderThan(item, INBOX_CLEANUP_PROBLEM_DAYS)
      ),
    },
    {
      id: 'old-items',
      label: `Anything older than ${span(INBOX_CLEANUP_OLD_DAYS)}`,
      detail: 'No agent is paused on these',
      items: items.filter(
        (item) =>
          archivable(item) && stateOf(item) !== 'waiting' && olderThan(item, INBOX_CLEANUP_OLD_DAYS)
      ),
    },
  ];
  return candidates.filter((suggestion) => suggestion.items.length >= INBOX_CLEANUP_MIN_ITEMS);
}
