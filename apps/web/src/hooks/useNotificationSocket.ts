import { NOTIFICATION_WS_PING } from '@simple-agent-manager/shared';
import { type Query, type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import * as v from 'valibot';

import { getNotificationWsUrl } from '../lib/api';
import { notificationWsMessageSchema } from '../lib/notification-validation';
import {
  approvedCommandsQueryKeys,
  inboxQueryKeys,
  notificationQueryKeys,
} from '../lib/query-options';
import { useRequestsHeld } from '../lib/request-gate';
import {
  BASE_RECONNECT_DELAY,
  MAX_RECONNECT_DELAY,
  MAX_RETRIES,
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
} from './chat-websocket-config';
import { useQueryScope } from './useQueryScope';

/**
 * Coalesces a burst of socket events into one refetch. Override with
 * VITE_NOTIFICATION_REFRESH_DEBOUNCE_MS.
 */
const DEFAULT_NOTIFICATION_REFRESH_DEBOUNCE_MS = 750;
const configuredDebounceMs = Number.parseInt(
  import.meta.env.VITE_NOTIFICATION_REFRESH_DEBOUNCE_MS ?? '',
  10
);
export const NOTIFICATION_REFRESH_DEBOUNCE_MS =
  Number.isFinite(configuredDebounceMs) && configuredDebounceMs >= 0
    ? configuredDebounceMs
    : DEFAULT_NOTIFICATION_REFRESH_DEBOUNCE_MS;

/**
 * How many times a flush waits for an inbox read already in flight (it would otherwise cancel
 * it and start again), one debounce each, before it refetches anyway.
 */
const MAX_FLUSH_DEFERRALS = 4;

/** Projects whose inbox changed since the last flush: `'all'` when unknown, null for none. */
type InboxChange = ReadonlySet<string> | 'all' | null;

function mergeInboxChange(current: InboxChange, next: InboxChange): InboxChange {
  if (current === 'all' || next === 'all') return 'all';
  if (!current) return next;
  if (!next) return current;
  return new Set([...current, ...next]);
}

/**
 * Inbox list, count and item keys, and approved-command views, carry their project at index 4
 * (`'all'` for the global inbox): `['auth', scope, 'inbox', 'list', projectId, ...]`.
 */
function touchesProjects(key: QueryKey, change: Exclude<InboxChange, null>): boolean {
  if (change === 'all') return true;
  const project = key[4];
  return typeof project !== 'string' || project === 'all' || change.has(project);
}

/**
 * The app's one notification WebSocket, mounted by `AppShell`. It holds no state of its own: a
 * `notification.*` frame marks the cached notification lists (the inbox's Updates) stale, and an
 * `inbox.changed` frame marks the inbox lists, counts and open item stale. The server sends it
 * when an agent or SAM changes someone's inbox: a notification that names an item, an agent's
 * response, edit, cancel, resolve or comment, a task changed by a teammate, a permission request
 * or question synced to D1, a reply that could not be delivered. A person's own actions on
 * another device are not signalled; inbox reads refetch on window focus. Bursts are coalesced into one refetch.
 *
 * A hidden tab refetches nothing: what changed is remembered and refetched when it is shown
 * again. A refresh that would cancel an inbox read already in flight waits for it instead.
 *
 * The socket must stay alive for that to work. A ping right after opening and then every
 * `PING_INTERVAL_MS` is answered by the runtime without waking the Durable Object; no answer
 * within `PONG_TIMEOUT_MS` drops the socket and reconnects, as does a handshake that has not
 * finished by then. A closed socket reconnects with capped, jittered backoff while the tab is
 * visible, parks while it is hidden, and parks after `MAX_RETRIES` attempts in a row with no
 * answer (a signed-out session); becoming visible, focused or coming back online reconnects at
 * once. The backoff resets only once the server has answered, so a socket that opens and drops
 * at once keeps backing off. Events sent while the socket was down are lost, so any reopen after
 * a gap refetches everything once. This replaces polling (slice C, idea
 * 01M7G03ZCQ6TM6CMEYDRKQ8ST9).
 */
export function useNotificationSocket(): void {
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const held = useRequestsHeld();
  // `inbox` is the projects whose inbox changed: `'all'` when unknown (a missed frame, a change
  // without a project), null when nothing did.
  const pending = useRef<{ notifications: boolean; inbox: InboxChange }>({
    notifications: false,
    inbox: null,
  });
  const flushTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (!queryScope || held) return undefined;
    let mounted = true;
    let ws: WebSocket | null = null;
    let retries = 0;
    let opened = false;
    // A socket closed or an attempt failed since the last open: the next open must catch up.
    let missed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let pongTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    // The current socket has had an answer from the server.
    let answered = false;
    let deferrals = 0;

    const flush = () => {
      flushTimer.current = undefined;
      // Hidden: keep what changed for when the tab is shown (`wake`), refetch nothing now.
      if (document.hidden) return;
      // An inbox read in flight: invalidating would cancel and restart a refetch, so wait for it,
      // up to the cap. A first read (no data yet) is never restarted, only joined, and could
      // return a list from before the change, so wait for that one however long it takes.
      const inFlight = pending.current.inbox
        ? queryClient
            .getQueryCache()
            .findAll({ queryKey: inboxQueryKeys.all(queryScope), fetchStatus: 'fetching' })
        : [];
      if (
        inFlight.length > 0 &&
        (deferrals < MAX_FLUSH_DEFERRALS ||
          inFlight.some((query) => query.state.data === undefined))
      ) {
        deferrals++;
        flushTimer.current = setTimeout(flush, NOTIFICATION_REFRESH_DEBOUNCE_MS);
        return;
      }
      deferrals = 0;
      const { notifications, inbox } = pending.current;
      pending.current = { notifications: false, inbox: null };
      if (notifications)
        void queryClient.invalidateQueries({ queryKey: notificationQueryKeys.all(queryScope) });
      if (inbox) {
        // Only reads that can show a changed project: the global ones, and that project's.
        const predicate = (query: Query) => touchesProjects(query.queryKey, inbox);
        void queryClient.invalidateQueries({
          queryKey: inboxQueryKeys.lists(queryScope),
          predicate,
        });
        void queryClient.invalidateQueries({
          queryKey: inboxQueryKeys.counts(queryScope),
          predicate,
        });
        // The open item too: an agent's response lands in its conversation. Only a mounted
        // item read refetches; cached ones are marked stale.
        void queryClient.invalidateQueries({
          queryKey: inboxQueryKeys.items(queryScope),
          predicate,
        });
        // A proposal can arrive while a chat is open and its Commands button is still hidden.
        void queryClient.invalidateQueries({
          queryKey: approvedCommandsQueryKeys.all(queryScope),
          predicate,
        });
      }
    };
    const schedule = (what: { notifications?: boolean; inbox?: InboxChange }) => {
      if (what.notifications) pending.current.notifications = true;
      if (what.inbox) pending.current.inbox = mergeInboxChange(pending.current.inbox, what.inbox);
      if (flushTimer.current === undefined)
        flushTimer.current = setTimeout(flush, NOTIFICATION_REFRESH_DEBOUNCE_MS);
    };

    const stopKeepAlive = () => {
      if (pingTimer) clearInterval(pingTimer);
      if (pongTimer) clearTimeout(pongTimer);
      if (connectTimer) clearTimeout(connectTimer);
      pingTimer = undefined;
      pongTimer = undefined;
      connectTimer = undefined;
    };
    // Forget a socket: its late events must not touch the current one.
    const detach = (socket: WebSocket) => {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)
        socket.close();
      if (ws === socket) ws = null;
      stopKeepAlive();
    };

    const scheduleReconnect = () => {
      missed = true;
      // A hidden tab waits for `wake` instead of retrying, and so does one that has failed
      // `MAX_RETRIES` times in a row.
      if (!mounted || reconnectTimer !== undefined || document.hidden || retries >= MAX_RETRIES)
        return;
      const ceiling = Math.min(BASE_RECONNECT_DELAY * 2 ** retries, MAX_RECONNECT_DELAY);
      // Jitter, so every tab of an installation does not reconnect in the same instant.
      const delay = ceiling / 2 + Math.random() * (ceiling / 2);
      retries++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        connect();
      }, delay);
    };

    const sendPing = (socket: WebSocket) => {
      if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(NOTIFICATION_WS_PING);
      if (pongTimer !== undefined) return;
      pongTimer = setTimeout(() => {
        pongTimer = undefined;
        if (ws !== socket) return;
        // No answer: the connection is dead even if the browser has not noticed.
        detach(socket);
        scheduleReconnect();
      }, PONG_TIMEOUT_MS);
    };

    const connect = () => {
      if (!mounted || ws) return;
      let socket: WebSocket;
      try {
        socket = new WebSocket(getNotificationWsUrl());
      } catch {
        scheduleReconnect();
        return;
      }
      ws = socket;
      answered = false;
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        // Still connecting: the handshake hung.
        if (ws !== socket || socket.readyState !== WebSocket.CONNECTING) return;
        detach(socket);
        scheduleReconnect();
      }, PONG_TIMEOUT_MS);
      socket.onopen = () => {
        if (!mounted || ws !== socket) return;
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = undefined;
        if (opened || missed) {
          // Anything sent while the socket was down was missed: catch up once.
          schedule({ notifications: true, inbox: 'all' });
        } else {
          // A proposal can arrive between the first chat read and this handshake.
          const queryKey = approvedCommandsQueryKeys.all(queryScope);
          if (queryClient.getQueryCache().find({ queryKey, exact: false }))
            void queryClient.invalidateQueries({ queryKey });
        }
        opened = true;
        missed = false;
        // Prove the connection now, so one that opens and is dropped keeps backing off.
        sendPing(socket);
        pingTimer = setInterval(() => sendPing(socket), PING_INTERVAL_MS);
      };
      socket.onmessage = (event: MessageEvent) => {
        if (!mounted || ws !== socket) return;
        // Any frame proves the connection is alive.
        if (pongTimer) clearTimeout(pongTimer);
        pongTimer = undefined;
        if (!answered) {
          answered = true;
          retries = 0;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(event.data));
        } catch {
          return;
        }
        const result = v.safeParse(notificationWsMessageSchema, parsed);
        if (!result.success) {
          console.warn('Dropping malformed notification WebSocket frame', result.issues);
          return;
        }
        const msg = result.output;
        if (msg.type === 'pong') return;
        if (msg.type === 'inbox.changed')
          schedule({ inbox: msg.projectId ? new Set([msg.projectId]) : 'all' });
        else schedule({ notifications: true });
      };
      socket.onclose = () => {
        if (ws !== socket) return;
        detach(socket);
        scheduleReconnect();
      };
      socket.onerror = () => {
        // onclose follows.
      };
    };

    // Back in view, focused or back online: refetch what changed while hidden, check an open
    // socket, or reconnect a dead one now.
    const wake = () => {
      if (!mounted || document.hidden) return;
      if (
        (pending.current.inbox || pending.current.notifications) &&
        flushTimer.current === undefined
      )
        flushTimer.current = setTimeout(flush, NOTIFICATION_REFRESH_DEBOUNCE_MS);
      if (ws?.readyState === WebSocket.OPEN) {
        sendPing(ws);
        return;
      }
      if (ws?.readyState === WebSocket.CONNECTING) return;
      missed = true;
      if (ws) detach(ws);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      retries = 0;
      connect();
    };

    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    connect();
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
      if (ws) detach(ws);
      stopKeepAlive();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (flushTimer.current) {
        clearTimeout(flushTimer.current);
        flushTimer.current = undefined;
      }
    };
  }, [held, queryClient, queryScope]);
}
