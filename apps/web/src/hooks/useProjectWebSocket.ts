import { CHAT_MESSAGE_APPEND_CAPABILITY } from '@simple-agent-manager/shared';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  mapBackendMessageCommentThread,
  type MessageCommentRealtimeEvent,
} from '../lib/api/comments';
import { useRequestsHeld } from '../lib/request-gate';
import { expectJsonRecord } from '../lib/runtime-validation';
import { publishSessionAccessChanged } from '../lib/session-access-events';
import { useCommentSubscriptionRefresh } from './useCommentSubscriptionRefresh';

export type SessionEventType =
  | 'session.created'
  | 'session.stopped'
  | 'session.failed'
  | 'session.updated'
  | 'session.agent_completed'
  | 'session.activity'
  | 'attention.created'
  | 'attention.resolved';

export interface RawSessionEvent {
  type: SessionEventType;
  payload: Record<string, unknown>;
}

export type ProjectConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

const BASE_RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 30000;
const MAX_RETRIES = 10;
const PING_INTERVAL_MS = 30000;

/** Session lifecycle event types the hook routes as typed deltas. */
const SESSION_DELTA_EVENTS = new Set([
  'session.created',
  'session.stopped',
  'session.failed',
  'session.updated',
  'session.agent_completed',
  'session.activity',
  'attention.created',
  'attention.resolved',
]);

interface UseProjectWebSocketOptions {
  projectId: string;
  /** Called with raw session delta events for incremental state updates. */
  onSessionEvent?: (event: RawSessionEvent) => void;
  /** Called with server-authoritative comment deltas from the project-wide socket. */
  onCommentEvent?: (event: MessageCommentRealtimeEvent) => void;
  /** Called after each successful subscription, including the first, to refresh its snapshot. */
  onReconnected?: () => void;
}

export interface UseProjectWebSocketReturn {
  connectionState: ProjectConnectionState;
}

/**
 * Project-wide WebSocket hook for sidebar session list updates.
 *
 * Connects WITHOUT a sessionId query param, so it is a project socket: it
 * receives every non-transcript event for all sessions (lifecycle, attention,
 * comments, access, activity) and never transcript frames (`message.new`,
 * `messages.batch`, `message.append`); see
 * `packages/project-data/src/do/session-sockets.ts`. Session lifecycle
 * events are forwarded as typed deltas via `onSessionEvent` for incremental
 * state updates. On initial subscription and reconnect, `onReconnected` is called so the consumer
 * can do a full refetch to re-sync.
 */
export function useProjectWebSocket({
  projectId,
  onSessionEvent,
  onCommentEvent,
  onReconnected,
}: UseProjectWebSocketOptions): UseProjectWebSocketReturn {
  const held = useRequestsHeld();
  const refreshComments = useCommentSubscriptionRefresh(projectId);
  const refreshCommentsRef = useRef(refreshComments);
  refreshCommentsRef.current = refreshComments;
  const [connectionState, setConnectionState] = useState<ProjectConnectionState>('disconnected');

  const wsRef = useRef<WebSocket | null>(null);
  const retriesRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mountedRef = useRef(true);
  const connectRef = useRef<() => void>(() => {});

  const onSessionEventRef = useRef(onSessionEvent);
  onSessionEventRef.current = onSessionEvent;
  const onCommentEventRef = useRef(onCommentEvent);
  onCommentEventRef.current = onCommentEvent;
  const onReconnectedRef = useRef(onReconnected);
  onReconnectedRef.current = onReconnected;

  const getReconnectDelay = useCallback((attempt: number) => {
    return Math.min(BASE_RECONNECT_DELAY * Math.pow(2, attempt), MAX_RECONNECT_DELAY);
  }, []);

  const scheduleReconnect = useCallback(() => {
    if (!mountedRef.current) return;
    if (retriesRef.current >= MAX_RETRIES) {
      setConnectionState('disconnected');
      return;
    }

    setConnectionState('reconnecting');
    const delay = getReconnectDelay(retriesRef.current);
    retriesRef.current++;

    reconnectTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        connectRef.current();
      }
    }, delay);
  }, [getReconnectDelay]);

  const connect = useCallback(() => {
    if (!mountedRef.current) return;

    const isReconnect = retriesRef.current > 0;
    setConnectionState(isReconnect ? 'reconnecting' : 'connecting');

    if (wsRef.current) {
      wsRef.current.close(1000);
      wsRef.current = null;
    }

    const API_URL = import.meta.env.VITE_API_URL || '';
    // This socket reads lifecycle/comment deltas, never transcript frames. The
    // capability no longer affects merging for project sockets; it is kept so a
    // Worker from before that change does not switch merging off for this project.
    const wsUrl =
      API_URL.replace(/^http/, 'ws') +
      `/api/projects/${projectId}/sessions/ws?messageAppend=${CHAT_MESSAGE_APPEND_CAPABILITY}`;

    try {
      const ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        if (!mountedRef.current) {
          ws.close(1000);
          return;
        }
        retriesRef.current = 0;
        setConnectionState('connected');
        void refreshCommentsRef.current();
        // Refresh on the first subscription too: the initial snapshot may predate
        // this socket's access check. The same idempotent refresh closes both gaps.
        onReconnectedRef.current?.();
      };

      ws.onmessage = (event) => {
        if (!mountedRef.current || wsRef.current !== ws) return;

        try {
          const data = expectJsonRecord(
            JSON.parse(String(event.data)),
            'project.websocket.message'
          );
          const type = typeof data.type === 'string' ? data.type : '';
          if (type === 'comment.thread.changed') {
            const payload = expectJsonRecord(data.payload, 'project.websocket.comment.payload');
            const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
            if (!sessionId) return;
            const reason = typeof payload.reason === 'string' ? payload.reason : '';
            const eventType =
              reason === 'reply_created'
                ? 'comment.reply.created'
                : reason === 'thread_created'
                  ? 'comment.thread.created'
                  : 'comment.thread.updated';
            const thread = expectJsonRecord(
              payload.thread,
              'project.websocket.comment.payload.thread'
            );
            onCommentEventRef.current?.({
              type: eventType,
              payload: {
                projectId,
                sessionId,
                comment: mapBackendMessageCommentThread(
                  projectId,
                  thread as Parameters<typeof mapBackendMessageCommentThread>[1]
                ),
              },
            } as MessageCommentRealtimeEvent);
            return;
          }
          if (type === 'session.access.changed') {
            // The open chat re-reads its access; its own socket is off while the chat sleeps.
            const payload = expectJsonRecord(data.payload, 'project.websocket.access.payload');
            if (typeof payload.sessionId === 'string' && payload.sessionId) {
              publishSessionAccessChanged(payload.sessionId);
            }
            return;
          }
          if (SESSION_DELTA_EVENTS.has(type)) {
            const payload =
              typeof data.payload === 'object' && data.payload !== null
                ? (data.payload as Record<string, unknown>)
                : {};
            onSessionEventRef.current?.({ type: type as SessionEventType, payload });
          }
        } catch {
          // Ignore malformed messages
        }
      };

      ws.onclose = (event) => {
        if (!mountedRef.current) return;
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        if (event.code !== 1000) {
          scheduleReconnect();
        } else {
          setConnectionState('disconnected');
        }
      };

      ws.onerror = () => {
        // Error is followed by close event
      };

      wsRef.current = ws;
    } catch {
      scheduleReconnect();
    }
  }, [projectId, scheduleReconnect]);

  connectRef.current = connect;

  // Ping keep-alive
  useEffect(() => {
    const interval = setInterval(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, PING_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  // Connection lifecycle
  useEffect(() => {
    if (held) return;
    mountedRef.current = true;
    connectRef.current();

    return () => {
      mountedRef.current = false;
      clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        wsRef.current.close(1000);
        wsRef.current = null;
      }
    };
  }, [held, projectId]);

  return { connectionState };
}
