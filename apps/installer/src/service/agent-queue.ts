// The deploy queue for SAM agents: who may deploy to this installation now.
//
// It replaced the retired GitHub Actions staging lease (GitHub Deployments records), with the same rules:
//   - one holder, who may deploy (again) until the hold expires;
//   - an ordered queue; when the slot is free its head has a turn of `grace` minutes to deploy,
//     then the next entry gets its own turn and the missed one is dropped;
//   - after an early release the head's turn lasts until the holder's announced expiry plus grace,
//     so a waiter that scheduled a wake for that time cannot miss it;
//   - an end already reported for a turn is never moved earlier (`promisedEnd`), so another
//     waiter leaving the queue cannot make one miss its turn;
//   - a reservation expires unless renewed by reserving again (which keeps the place); a hold
//     expires; so no entry is immortal, and the queue is bounded in length.
//
// Identity is the verified principal (issuer, project, user, and the token's task or workspace).
// The `taskId` and `label` an agent supplies are for display only and never grant anything.
//
// State is one value in the coordinator's storage. The coordinator handles one request at a time
// (coordinator.ts, `queue`), so read-modify-write here cannot interleave.
import { positive } from './html';
import type { ServiceContext, ServiceEnv } from './types';

const KEY = 'agentQueue';
const MINUTE = 60000;
export const DEFAULT_QUEUE_GRACE_MINUTES = 10;
export const DEFAULT_QUEUE_RESERVATION_MINUTES = 480;
export const DEFAULT_QUEUE_HOLD_MINUTES = 30;
export const DEFAULT_QUEUE_MAX_HOLD_MINUTES = 120;
export const DEFAULT_QUEUE_EXPECTED_DEPLOY_MINUTES = 30;
export const DEFAULT_QUEUE_MAX_ENTRIES = 50;
/**
 * Ceiling for the configurable length. An entry is at most ~1.6 KiB (64-character key, project
 * and user IDs of up to 256 characters each, a 256-character task ID, a 120-character label of up
 * to 4 bytes per character, times), so 60 stay under 100 KiB, below the 128 KiB value limit.
 */
const QUEUE_ENTRIES_CEILING = 60;
/** Places one user (project and user) may hold at once, so one user cannot fill the queue. */
export const DEFAULT_QUEUE_MAX_ENTRIES_PER_USER = 3;
const TASK_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const LABEL_MAX = 120;

export interface QueueIdentity {
  /** A hash of the verified principal; never caller-chosen. */
  key: string;
  projectId: string;
  userId: string;
  taskId?: string;
  label?: string;
}
interface Holder extends QueueIdentity {
  acquiredAt: number;
  expiresAt: number;
}
interface Entry extends QueueIdentity {
  reservedAt: number;
  expiresAt: number;
  /** Set once the entry is the head of a free slot: its turn window. */
  turnStartsAt?: number;
  turnEndsAt?: number;
  /** The latest turn end reported to anyone; a turn never ends before it. */
  promisedEnd?: number;
}
export interface QueueState {
  holder: Holder | null;
  /** When the slot last became free. */
  freeSince: number;
  /** The released or expired holder's announced expiry: the head's turn lasts until it + grace. */
  promisedUntil: number;
  queue: Entry[];
}

export interface QueueTiming {
  graceMs: number;
  reservationMs: number;
  defaultHoldMinutes: number;
  maxHoldMinutes: number;
  expectedDeployMs: number;
  maxEntries: number;
  maxEntriesPerUser: number;
}

export function queueTiming(env: ServiceEnv): QueueTiming {
  const maxHoldMinutes = positive(
    env.AGENT_QUEUE_MAX_HOLD_MINUTES,
    DEFAULT_QUEUE_MAX_HOLD_MINUTES,
    1440
  );
  // Digits only: Number() would also accept ' ', '0x10' or '1e1'.
  const expected = /^\d{1,4}$/.test(env.AGENT_QUEUE_EXPECTED_DEPLOY_MINUTES ?? '')
    ? Number(env.AGENT_QUEUE_EXPECTED_DEPLOY_MINUTES)
    : -1;
  return {
    graceMs: positive(env.AGENT_QUEUE_GRACE_MINUTES, DEFAULT_QUEUE_GRACE_MINUTES, 1440) * MINUTE,
    reservationMs:
      positive(env.AGENT_QUEUE_RESERVATION_MINUTES, DEFAULT_QUEUE_RESERVATION_MINUTES, 10080) *
      MINUTE,
    defaultHoldMinutes: Math.min(
      positive(env.AGENT_QUEUE_DEFAULT_HOLD_MINUTES, DEFAULT_QUEUE_HOLD_MINUTES, 1440),
      maxHoldMinutes
    ),
    maxHoldMinutes,
    // Zero is allowed: the hold then covers live checks only.
    expectedDeployMs:
      (expected >= 0 && expected <= 1440 ? expected : DEFAULT_QUEUE_EXPECTED_DEPLOY_MINUTES) *
      MINUTE,
    maxEntries: positive(
      env.AGENT_QUEUE_MAX_ENTRIES,
      DEFAULT_QUEUE_MAX_ENTRIES,
      QUEUE_ENTRIES_CEILING
    ),
    maxEntriesPerUser: positive(
      env.AGENT_QUEUE_MAX_ENTRIES_PER_USER,
      DEFAULT_QUEUE_MAX_ENTRIES_PER_USER,
      QUEUE_ENTRIES_CEILING
    ),
  };
}

const empty = (): QueueState => ({ holder: null, freeSince: 0, promisedUntil: 0, queue: [] });

/**
 * Advances the state to `now`: expires the holder, drops expired reservations and missed turns,
 * and opens the head's turn when the slot is free. Pure apart from mutating `state`.
 */
export function advance(state: QueueState, now: number, timing: QueueTiming): QueueState {
  if (state.holder && state.holder.expiresAt <= now) {
    state.freeSince = state.promisedUntil = state.holder.expiresAt;
    state.holder = null;
  }
  for (;;) {
    state.queue = state.queue.filter((entry) => entry.expiresAt > now);
    const head = state.queue[0];
    if (state.holder || !head) break;
    if (head.turnEndsAt === undefined) {
      const start = Math.max(state.freeSince, head.reservedAt);
      head.turnStartsAt = start;
      head.turnEndsAt = Math.max(
        Math.max(start, state.promisedUntil) + timing.graceMs,
        head.promisedEnd ?? 0
      );
    }
    if (head.turnEndsAt > now) break;
    // Missed: the next entry's turn starts where this one ended.
    state.freeSince = state.promisedUntil = head.turnEndsAt;
    state.queue.shift();
  }
  return state;
}

export type Turn = 'holds' | 'turn' | 'free' | 'waiting';
/** What `key` may do now: hold, take its turn, take a free slot nobody waits for, or wait. */
export function turnOf(state: QueueState, key: string, now: number): Turn {
  if (state.holder) return state.holder.key === key ? 'holds' : 'waiting';
  const head = state.queue[0];
  if (!head) return 'free';
  return head.key === key && (head.turnStartsAt ?? Infinity) <= now ? 'turn' : 'waiting';
}

export async function readQueue(service: ServiceContext, now = Date.now()): Promise<QueueState> {
  const stored = await service.state.storage.get<QueueState>(KEY);
  const state =
    stored && Array.isArray(stored.queue) && typeof stored.freeSince === 'number'
      ? stored
      : empty();
  return advance(state, now, queueTiming(service.env));
}
export async function writeQueue(service: ServiceContext, state: QueueState): Promise<void> {
  await service.state.storage.put(KEY, state);
}

/** Validates the display fields an agent may supply; returns an error message or the fields. */
export function displayFields(
  body: Record<string, unknown>,
  allowed: string[]
): { taskId?: string; label?: string } | string {
  if (Object.keys(body).some((key) => !allowed.includes(key)))
    return `Send only ${allowed.map((key) => '"' + key + '"').join(', ')}`;
  const { taskId, label } = body;
  if (taskId !== undefined && (typeof taskId !== 'string' || !TASK_ID.test(taskId)))
    return 'taskId must be 1-128 letters, digits or ._:-';
  if (
    label !== undefined &&
    (typeof label !== 'string' ||
      !label.trim() ||
      label.length > LABEL_MAX ||
      // Printable text only: the label is shown to other agents and on the owner page. Control
      // and format characters (C0, C1, bidirectional overrides) could disguise it.
      /[\p{Cc}\p{Cf}]/u.test(label))
  )
    return `label must be 1-${LABEL_MAX} printable characters`;
  return {
    ...(typeof taskId === 'string' ? { taskId } : {}),
    ...(typeof label === 'string' ? { label: label.trim() } : {}),
  };
}

const iso = (time: number) => new Date(time).toISOString();
const who = (identity: QueueIdentity, key: string) => ({
  projectId: identity.projectId,
  userId: identity.userId,
  ...(identity.taskId ? { taskId: identity.taskId } : {}),
  ...(identity.label ? { label: identity.label } : {}),
  you: identity.key === key,
});

/**
 * The answer every queue call returns: holder, queue with estimated turns, and the caller's
 * place. Records each reported turn end as promised, so `state` must be written afterwards.
 */
export function queueView(state: QueueState, key: string, now: number, timing: QueueTiming) {
  let previousEnd = state.holder ? state.holder.expiresAt : null;
  const queue = state.queue.map((entry, index) => {
    let start: number, end: number;
    if (index === 0 && !state.holder && entry.turnStartsAt !== undefined) {
      start = entry.turnStartsAt;
      end = entry.turnEndsAt ?? start + timing.graceMs;
    } else {
      start = Math.max(previousEnd ?? now, entry.reservedAt);
      end = Math.max(start + timing.graceMs, entry.promisedEnd ?? 0);
    }
    entry.promisedEnd = Math.max(entry.promisedEnd ?? 0, end);
    previousEnd = end;
    return {
      position: index + 1,
      ...who(entry, key),
      status: !state.holder && index === 0 && start <= now ? 'turn' : 'waiting',
      reservedAt: iso(entry.reservedAt),
      reservationExpiresAt: iso(entry.expiresAt),
      turnStarts: iso(start),
      turnEnds: iso(end),
    };
  });
  const mine = queue.find((entry) => entry.you);
  const turn = turnOf(state, key, now);
  return {
    now: iso(now),
    graceMinutes: timing.graceMs / MINUTE,
    free: !state.holder && state.queue.length === 0,
    holder: state.holder
      ? {
          ...who(state.holder, key),
          acquiredAt: iso(state.holder.acquiredAt),
          expiresAt: iso(state.holder.expiresAt),
        }
      : null,
    queue,
    you: {
      holds: turn === 'holds',
      // True when a deploy from the caller would be accepted now.
      mayDeploy: turn !== 'waiting',
      position: mine?.position ?? null,
      ...(mine ? { turnStarts: mine.turnStarts, turnEnds: mine.turnEnds } : {}),
    },
  };
}

export type ReserveResult = 'holds' | 'renewed' | 'reserved' | 'full' | 'user-full';
/** Reserves (or renews) a place for `identity`; the holder keeps its hold instead. */
export function reserve(
  state: QueueState,
  identity: QueueIdentity,
  now: number,
  timing: QueueTiming
): ReserveResult {
  if (state.holder?.key === identity.key) return 'holds';
  const expiresAt = now + timing.reservationMs;
  const existing = state.queue.find((entry) => entry.key === identity.key);
  if (existing) {
    existing.expiresAt = expiresAt;
    if (identity.taskId) existing.taskId = identity.taskId;
    if (identity.label) existing.label = identity.label;
    return 'renewed';
  }
  if (state.queue.length >= timing.maxEntries) return 'full';
  const sameUser = (item: QueueIdentity) =>
    item.projectId === identity.projectId && item.userId === identity.userId;
  if (
    state.queue.filter(sameUser).length + (state.holder && sameUser(state.holder) ? 1 : 0) >=
    timing.maxEntriesPerUser
  )
    return 'user-full';
  state.queue.push({ ...identity, reservedAt: now, expiresAt });
  advance(state, now, timing);
  return 'reserved';
}

/** Makes `identity` the holder for `holdMinutes` after a deploy started (or renews the hold). */
export function take(
  state: QueueState,
  identity: QueueIdentity,
  now: number,
  holdMs: number
): void {
  const entry = state.queue.find((item) => item.key === identity.key);
  const previous = state.holder?.key === identity.key ? state.holder : null;
  state.holder = {
    key: identity.key,
    projectId: identity.projectId,
    userId: identity.userId,
    ...((identity.taskId ?? entry?.taskId ?? previous?.taskId)
      ? { taskId: identity.taskId ?? entry?.taskId ?? previous?.taskId }
      : {}),
    ...((identity.label ?? entry?.label ?? previous?.label)
      ? { label: identity.label ?? entry?.label ?? previous?.label }
      : {}),
    acquiredAt: previous?.acquiredAt ?? now,
    expiresAt: now + holdMs,
  };
  state.queue = state.queue.filter((item) => item.key !== identity.key);
}

/** The owner's reset (coordinator.ts, `/agent-queue-clear`): no holder, an empty queue. */
export async function clearQueue(service: ServiceContext): Promise<void> {
  await writeQueue(service, { ...empty(), freeSince: Date.now() });
}

export type ReleaseResult = 'holder' | 'queue' | 'nothing';
/** Gives up the hold or the queue place of `key`. */
export function release(
  state: QueueState,
  key: string,
  now: number,
  timing: QueueTiming
): ReleaseResult {
  if (state.holder?.key === key) {
    state.promisedUntil = Math.max(now, state.holder.expiresAt);
    state.freeSince = now;
    state.holder = null;
    advance(state, now, timing);
    return 'holder';
  }
  const index = state.queue.findIndex((entry) => entry.key === key);
  if (index === -1) return 'nothing';
  const [left] = state.queue.splice(index, 1);
  if (index === 0 && !state.holder && left?.turnEndsAt !== undefined) {
    // The head left during its turn: the next entry's turn covers at least the end reported.
    state.freeSince = now;
    state.promisedUntil = Math.max(now, left.turnEndsAt);
  }
  advance(state, now, timing);
  return 'queue';
}
