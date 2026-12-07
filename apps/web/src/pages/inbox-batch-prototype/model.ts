import type { InboxItem, InboxItemKind } from '@simple-agent-manager/shared';

import type { InboxView } from '../../components/inbox/inbox-model';

/**
 * PROTOTYPE ONLY. Pure filter / grouping / bulk-outcome model for batch inbox triage.
 * Everything here is what a production version would push to the list query as filter params;
 * the prototype runs it client side over mock data.
 */

/** Type filter: the 10 item kinds folded into the groups a person thinks in. */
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

export function typeGroupOf(kind: InboxItemKind): TypeGroupId {
  return (
    TYPE_GROUPS.find((group) => (group.kinds as readonly InboxItemKind[]).includes(kind))?.id ??
    'questions'
  );
}

export const STATE_OPTIONS = [
  { id: 'waiting', label: 'Agent paused on it' },
  { id: 'working', label: 'Agent still working' },
  { id: 'finished', label: 'Agent finished' },
  { id: 'other', label: 'No agent / never started' },
] as const;
export type StateId = (typeof STATE_OPTIONS)[number]['id'];

export function stateOf(item: InboxItem): StateId {
  if (
    item.agentState === 'waiting' ||
    item.agentState === 'working' ||
    item.agentState === 'finished'
  )
    return item.agentState;
  return 'other';
}

const DAY = 24 * 60 * 60_000;
export const AGE_OPTIONS = [
  { id: 'any', label: 'Any age', minMs: 0 },
  { id: '1d', label: 'Older than 1 day', minMs: DAY },
  { id: '3d', label: 'Older than 3 days', minMs: 3 * DAY },
  { id: '7d', label: 'Older than a week', minMs: 7 * DAY },
] as const;
export type AgeId = (typeof AGE_OPTIONS)[number]['id'];

export interface BatchFilters {
  query: string;
  projects: ReadonlySet<string>;
  types: ReadonlySet<TypeGroupId>;
  states: ReadonlySet<StateId>;
  age: AgeId;
}

export const EMPTY_FILTERS: BatchFilters = {
  query: '',
  projects: new Set(),
  types: new Set(),
  states: new Set(),
  age: 'any',
};

export function activeFilterCount(filters: BatchFilters): number {
  return (
    filters.projects.size +
    filters.types.size +
    filters.states.size +
    (filters.age === 'any' ? 0 : 1)
  );
}

/** The existing view chips, applied before the batch filters. */
export function matchesView(item: InboxItem, view: InboxView): boolean {
  switch (view) {
    case 'blocking':
      return item.blocking && item.agentState === 'waiting';
    case 'tasks':
      return item.kind === 'task';
    case 'reviews':
      return item.kind === 'review';
    default:
      return true;
  }
}

export function matchesFilters(
  item: InboxItem,
  filters: BatchFilters,
  now: number,
  skip?: 'projects' | 'types' | 'states'
): boolean {
  if (skip !== 'projects' && filters.projects.size && !filters.projects.has(item.projectId))
    return false;
  if (skip !== 'types' && filters.types.size && !filters.types.has(typeGroupOf(item.kind)))
    return false;
  if (skip !== 'states' && filters.states.size && !filters.states.has(stateOf(item))) return false;
  const age = AGE_OPTIONS.find((option) => option.id === filters.age);
  if (age && now - Date.parse(item.createdAt) < age.minMs) return false;
  const q = filters.query.trim().toLowerCase();
  if (q) {
    const haystack = `${item.title} ${item.topic ?? ''} ${item.projectName ?? ''}`.toLowerCase();
    if (!haystack.includes(q)) return false;
  }
  return true;
}

/** Facet counts: how many items each option would show with the other filters held. */
export function facetCounts<K extends string>(
  items: InboxItem[],
  filters: BatchFilters,
  now: number,
  facet: 'projects' | 'types' | 'states',
  keyOf: (item: InboxItem) => K
): Map<K, number> {
  const counts = new Map<K, number>();
  for (const item of items) {
    if (!matchesFilters(item, filters, now, facet)) continue;
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export type GroupBy = 'none' | 'project' | 'type' | 'chat';

export interface ItemGroup {
  key: string;
  label: string;
  items: InboxItem[];
}

export function groupItems(items: InboxItem[], by: GroupBy): ItemGroup[] {
  if (by === 'none') return [{ key: 'all', label: '', items }];
  const groups = new Map<string, ItemGroup>();
  for (const item of items) {
    const key =
      by === 'project' ? item.projectId : by === 'type' ? typeGroupOf(item.kind) : item.stackKey;
    const label =
      by === 'project'
        ? (item.projectName ?? 'Unknown project')
        : by === 'type'
          ? (TYPE_GROUPS.find((group) => group.id === key)?.label ?? key)
          : (item.topic ?? 'Untitled chat');
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { key, label, items: [item] });
  }
  // Biggest groups first: they are where bulk archiving pays off most.
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length);
}

/**
 * What a bulk archive does to each selected item. Only `asks` rows can be archived; live
 * requests (permissions, secrets) and Operations approvals close in their own store, so the
 * batch declines them, and only when the person opts in. Items this person cannot act on are
 * skipped.
 */
export interface BulkPlan {
  archive: InboxItem[];
  decline: InboxItem[];
  skipped: InboxItem[];
  /** Of archive + decline: agents stopped and waiting on these. */
  pausedAgents: number;
}

export function planBulkArchive(items: InboxItem[], includeLive: boolean): BulkPlan {
  const plan: BulkPlan = { archive: [], decline: [], skipped: [], pausedAgents: 0 };
  for (const item of items) {
    if (!item.canAct) plan.skipped.push(item);
    else if (item.store === 'ask') plan.archive.push(item);
    else if (includeLive) plan.decline.push(item);
    else plan.skipped.push(item);
  }
  plan.pausedAgents = [...plan.archive, ...plan.decline].filter(
    (item) => item.agentState === 'waiting'
  ).length;
  return plan;
}

export function liveRequestCount(items: InboxItem[]): number {
  return items.filter((item) => item.canAct && item.store !== 'ask').length;
}

/** One-tap cleanups computed from what is in the inbox right now. */
export interface Suggestion {
  id: string;
  label: string;
  detail: string;
  items: InboxItem[];
}

export function buildSuggestions(items: InboxItem[], now: number): Suggestion[] {
  const old = (item: InboxItem, days: number) => now - Date.parse(item.createdAt) >= days * DAY;
  const candidates: Suggestion[] = [
    {
      id: 'finished-results',
      label: 'Results from finished agents',
      detail: 'Nothing left to do; reading them is optional',
      items: items.filter((i) => i.kind === 'result' && i.agentState === 'finished' && i.canAct),
    },
    {
      id: 'stale-problems',
      label: 'Problems older than 3 days',
      detail: 'Retry from the chat if they still matter',
      items: items.filter((i) => i.kind === 'error' && old(i, 3) && i.canAct),
    },
    {
      id: 'old-everything',
      label: 'Anything older than a week',
      detail: 'Agents are not paused on these',
      items: items.filter(
        (i) => old(i, 7) && i.agentState !== 'waiting' && i.canAct && i.store === 'ask'
      ),
    },
  ];
  return candidates.filter((s) => s.items.length >= 3);
}
