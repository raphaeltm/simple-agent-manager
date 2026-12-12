import { useCallback, useEffect, useRef, useState } from 'react';

import type { RawSessionEvent } from '../../hooks/useProjectWebSocket';
import type { ChatSessionListItem } from '../../lib/api';

// ---------------------------------------------------------------------------
// Session event types matching ProjectData DO broadcasts
// ---------------------------------------------------------------------------

export interface SessionCreatedPayload {
  id: string;
  workspaceId?: string | null;
  taskId?: string | null;
  createdByUserId?: string | null;
  topic?: string | null;
  status: string;
  messageCount: number;
  createdAt: number;
}

export interface SessionUpdatedPayload {
  sessionId: string;
  topic?: string;
  taskId?: string;
  workspaceId?: string;
  /** Sleep (`'sleeping'`) and wake (`'active'`) broadcasts from ProjectData. */
  status?: string;
}

export interface SessionStoppedPayload {
  sessionId: string;
}

export interface SessionFailedPayload {
  sessionId: string;
}

export interface SessionAgentCompletedPayload {
  sessionId: string;
  agentCompletedAt: number;
}

export interface SessionActivityPayload {
  sessionId: string;
  activity?: string;
  promptStartedAt?: number | null;
}

export interface AttentionCreatedPayload {
  sessionId: string;
  markerId: string;
  kind: string;
  createdAt: number;
  expiresAt: number | null;
  reason: string | null;
  options: string[];
}

export interface AttentionResolvedPayload {
  sessionId: string;
  markerId?: string;
}

export type SessionEvent =
  | { type: 'session.created'; payload: SessionCreatedPayload }
  | { type: 'session.updated'; payload: SessionUpdatedPayload }
  | { type: 'session.stopped'; payload: SessionStoppedPayload }
  | { type: 'session.failed'; payload: SessionFailedPayload }
  | { type: 'session.agent_completed'; payload: SessionAgentCompletedPayload }
  | { type: 'session.activity'; payload: SessionActivityPayload }
  | { type: 'attention.created'; payload: AttentionCreatedPayload }
  | { type: 'attention.resolved'; payload: AttentionResolvedPayload };

// ---------------------------------------------------------------------------
// Convert raw WebSocket payload to typed event
// ---------------------------------------------------------------------------

/** Only the fields present on the frame are carried, so the reducer patches nothing else. */
function sessionUpdatedPayload(p: RawSessionEvent['payload']): SessionUpdatedPayload {
  return {
    sessionId: String(p.sessionId ?? ''),
    ...(p.topic != null ? { topic: String(p.topic) } : {}),
    ...(p.taskId != null ? { taskId: String(p.taskId) } : {}),
    ...(p.workspaceId != null ? { workspaceId: String(p.workspaceId) } : {}),
    ...(typeof p.status === 'string' ? { status: p.status } : {}),
  };
}

export function rawToSessionEvent(raw: RawSessionEvent): SessionEvent | null {
  const p = raw.payload;
  switch (raw.type) {
    case 'session.created':
      return {
        type: 'session.created',
        payload: {
          id: String(p.id ?? ''),
          workspaceId: p.workspaceId as string | null | undefined,
          taskId: p.taskId as string | null | undefined,
          createdByUserId: p.createdByUserId as string | null | undefined,
          topic: p.topic as string | null | undefined,
          status: String(p.status ?? 'active'),
          messageCount: Number(p.messageCount ?? 0),
          createdAt: Number(p.createdAt ?? Date.now()),
        },
      };
    case 'session.stopped':
    case 'session.failed':
      return { type: raw.type, payload: { sessionId: String(p.sessionId ?? '') } };
    case 'session.updated':
      return { type: 'session.updated', payload: sessionUpdatedPayload(p) };
    case 'session.agent_completed':
      return {
        type: 'session.agent_completed',
        payload: {
          sessionId: String(p.sessionId ?? ''),
          agentCompletedAt: Number(p.agentCompletedAt ?? Date.now()),
        },
      };
    case 'session.activity':
      return {
        type: 'session.activity',
        payload: {
          sessionId: String(p.sessionId ?? ''),
          activity: p.activity as string | undefined,
          promptStartedAt: p.promptStartedAt as number | null | undefined,
        },
      };
    case 'attention.created':
      return {
        type: 'attention.created',
        payload: {
          sessionId: String(p.sessionId ?? ''),
          markerId: String(p.markerId ?? ''),
          kind: String(p.kind ?? ''),
          createdAt: Number(p.createdAt ?? Date.now()),
          expiresAt: p.expiresAt == null ? null : Number(p.expiresAt),
          reason: p.reason == null ? null : String(p.reason),
          options: Array.isArray(p.options)
            ? p.options.filter((option): option is string => typeof option === 'string')
            : [],
        },
      };
    case 'attention.resolved':
      return {
        type: 'attention.resolved',
        payload: {
          sessionId: String(p.sessionId ?? ''),
          ...(p.markerId == null ? {} : { markerId: String(p.markerId) }),
        },
      };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Pure reducer — applies a single delta to a sessions array
// ---------------------------------------------------------------------------

export function applySessionEvent(
  sessions: ChatSessionListItem[],
  event: SessionEvent
): ChatSessionListItem[] {
  return reduceSessionEvent(sessions, event);
}

function reduceSessionEvent(
  sessions: ChatSessionListItem[],
  event: SessionEvent,
  onChange?: (
    row: ChatSessionListItem,
    previous?: ChatSessionListItem,
    patch?: Partial<ChatSessionListItem>
  ) => void
): ChatSessionListItem[] {
  // Activity may be synthesized or late. Only persisted messages change recency.
  if (event.type === 'session.activity') return sessions;
  if (event.type === 'session.created') {
    const p = event.payload;
    if (sessions.some((s) => s.id === p.id)) return sessions;
    const newSession: ChatSessionListItem = {
      id: p.id,
      workspaceId: p.workspaceId ?? null,
      taskId: p.taskId ?? null,
      createdByUserId: p.createdByUserId ?? null,
      topic: p.topic ?? null,
      status: p.status,
      messageCount: p.messageCount,
      startedAt: p.createdAt,
      endedAt: null,
      createdAt: p.createdAt,
    };
    // Creation defaults are not live patches and never override a server snapshot.
    onChange?.(newSession);
    return [newSession, ...sessions];
  }

  const index = sessions.findIndex((s) => s.id === event.payload.sessionId);
  const previous = sessions[index];
  if (!previous) return sessions;
  const patch = sessionPatch(previous, event);
  if (!patch) return sessions;
  const changed = { ...previous, ...patch };
  const next = sessions.slice();
  next[index] = changed;
  onChange?.(changed, previous, patch);
  return next;
}

/** The patch keys also identify which fields survive an older server snapshot. */
function sessionPatch(
  previous: ChatSessionListItem,
  event: Exclude<SessionEvent, { type: 'session.created' | 'session.activity' }>
): Partial<ChatSessionListItem> | null {
  switch (event.type) {
    case 'session.stopped':
    case 'session.failed':
      return {
        status: event.type === 'session.failed' ? 'failed' : 'stopped',
        isTerminated: true,
        endedAt: previous.endedAt ?? Date.now(),
      };
    case 'session.updated': {
      const { topic, taskId, workspaceId, status } = event.payload;
      const patch: Partial<ChatSessionListItem> = {};
      if (topic !== undefined) patch.topic = topic;
      if (taskId !== undefined) patch.taskId = taskId;
      if (workspaceId !== undefined) patch.workspaceId = workspaceId;
      if (status !== undefined) patch.status = status;
      return patch;
    }
    case 'session.agent_completed':
      return { agentCompletedAt: event.payload.agentCompletedAt, isIdle: true };
    case 'attention.created': {
      const { markerId, kind, createdAt, expiresAt, reason, options } = event.payload;
      return { attention: { markerId, kind, createdAt, expiresAt, reason, options } };
    }
    case 'attention.resolved': {
      const { markerId } = event.payload;
      if (markerId && previous.attention?.markerId !== markerId) return null;
      return { attention: null };
    }
    default:
      return null;
  }
}

export function applySessionEvents(
  sessions: ChatSessionListItem[],
  events: SessionEvent[]
): ChatSessionListItem[] {
  return events.reduce((current, event) => applySessionEvent(current, event), sessions);
}

// ---------------------------------------------------------------------------
// React hook: batches rapid WebSocket events into single state updates
// ---------------------------------------------------------------------------

const DEFAULT_SESSION_BATCH_DELAY_MS = 16; // ~1 animation frame
const BATCH_DELAY_MS = parseInt(
  import.meta.env.VITE_SESSION_BATCH_DELAY_MS || String(DEFAULT_SESSION_BATCH_DELAY_MS),
  10
);

export interface SessionListSnapshot {
  sessions: ChatSessionListItem[];
  revision: number;
}

export function useSessionReducer() {
  const [sessions, setSessions] = useState<ChatSessionListItem[]>([]);
  const sessionsRef = useRef(sessions);
  const revision = useRef(0);
  // Weak row keys keep only fixed per-field revisions for current row objects, never events.
  const fieldRevisions = useRef(new WeakMap<ChatSessionListItem, ReadonlyMap<string, number>>());
  const batchRef = useRef<SessionEvent[]>([]);
  const batchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applyTrackedEvents = useCallback(
    (current: ChatSessionListItem[], events: SessionEvent[]) => {
      for (const event of events) {
        current = reduceSessionEvent(current, event, (changed, previous, patch) => {
          const stamp = ++revision.current;
          if (!previous || !patch) return;
          const fields = new Map(fieldRevisions.current.get(previous));
          for (const field of Object.keys(patch)) fields.set(field, stamp);
          fieldRevisions.current.set(changed, fields);
        });
      }
      return current;
    },
    []
  );

  const flushBatch = useCallback(() => {
    batchTimerRef.current = null;
    const events = batchRef.current;
    if (events.length === 0) return;
    batchRef.current = [];
    sessionsRef.current = applyTrackedEvents(sessionsRef.current, events);
    setSessions(sessionsRef.current);
  }, [applyTrackedEvents]);

  const dispatchEvent = useCallback(
    (event: SessionEvent) => {
      batchRef.current.push(event);
      if (!batchTimerRef.current) batchTimerRef.current = setTimeout(flushBatch, BATCH_DELAY_MS);
    },
    [flushBatch]
  );

  const captureSnapshot = useCallback((): SessionListSnapshot => {
    if (batchTimerRef.current) clearTimeout(batchTimerRef.current);
    flushBatch();
    return { sessions: sessionsRef.current, revision: revision.current };
  }, [flushBatch]);

  const resetSessions = useCallback(
    (next: ChatSessionListItem[], before?: SessionListSnapshot) => {
      const pending = batchRef.current;
      batchRef.current = [];
      if (batchTimerRef.current) clearTimeout(batchTimerRef.current);
      batchTimerRef.current = null;
      if (before) {
        const baseline = new Set(before.sessions.map((session) => session.id));
        const current = new Map(sessionsRef.current.map((session) => [session.id, session]));
        const received = new Set(next.map((session) => session.id));
        next = next.map((session) => {
          const live = current.get(session.id);
          if (!live) return session;
          const fields = fieldRevisions.current.get(live);
          const changes = Object.fromEntries(
            Object.entries(live).filter(([key]) => (fields?.get(key) ?? 0) > before.revision)
          );
          const merged = { ...session, ...changes };
          if (fields) fieldRevisions.current.set(merged, fields);
          return merged;
        });
        // Newly created rows may not exist in the request's snapshot; server removals stay removed.
        next = [
          ...next,
          ...[...current.values()].filter(
            (session) => !baseline.has(session.id) && !received.has(session.id)
          ),
        ];
        next = applyTrackedEvents(next, pending);
      }
      sessionsRef.current = next;
      setSessions(next);
    },
    [applyTrackedEvents]
  );

  useEffect(() => {
    return () => {
      if (batchTimerRef.current) clearTimeout(batchTimerRef.current);
    };
  }, []);

  return { sessions, dispatchEvent, resetSessions, captureSnapshot };
}
