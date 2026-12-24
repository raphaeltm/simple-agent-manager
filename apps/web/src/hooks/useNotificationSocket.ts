import { NOTIFICATION_WS_PING } from '@simple-agent-manager/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import * as v from 'valibot';

import { getNotificationWsUrl } from '../lib/api';
import { notificationWsMessageSchema } from '../lib/notification-validation';
import {
  approvedCommandsQueryKeys,
  inboxQueryKeys,
  notificationQueryKeys,
} from '../lib/query-options';
import {
  BASE_RECONNECT_DELAY,
  MAX_RECONNECT_DELAY,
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
 * The app's one notification WebSocket, mounted by `AppShell`. It holds no state of its own: a
 * `notification.*` frame marks the cached notification lists (the inbox's Updates) stale, and an
 * `inbox.changed` frame, which the server sends whenever someone's inbox changes (an item filed,
 * an agent's reply, edit or cancel, a permission request synced to D1), marks the inbox lists,
 * counts and open item stale. Bursts are coalesced into one refetch.
 *
 * The socket must stay alive for that to work. A ping every `PING_INTERVAL_MS` is answered by
 * the runtime without waking the Durable Object; no answer within `PONG_TIMEOUT_MS` drops the
 * socket and reconnects. A closed socket reconnects with capped backoff while the tab is visible
 * and parks while it is hidden; becoming visible or coming back online reconnects at once. Events
 * sent while the socket was down are lost, so any reopen after a gap refetches everything once.
 * This replaces polling (slice C, idea 01M7G03ZCQ6TM6CMEYDRKQ8ST9).
 */
export function useNotificationSocket(): void {
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const pending = useRef({ notifications: false, inbox: false });
  const flushTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (!queryScope) return undefined;
    let mounted = true;
    let ws: WebSocket | null = null;
    let retries = 0;
    let opened = false;
    // A socket closed or an attempt failed since the last open: the next open must catch up.
    let missed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let pongTimer: ReturnType<typeof setTimeout> | undefined;

    const flush = () => {
      flushTimer.current = undefined;
      const { notifications, inbox } = pending.current;
      pending.current = { notifications: false, inbox: false };
      if (notifications)
        void queryClient.invalidateQueries({ queryKey: notificationQueryKeys.all(queryScope) });
      if (inbox) {
        void queryClient.invalidateQueries({ queryKey: inboxQueryKeys.lists(queryScope) });
        void queryClient.invalidateQueries({ queryKey: inboxQueryKeys.counts(queryScope) });
        // The open item too: an agent's response lands in its conversation. Only a mounted
        // item read refetches; cached ones are marked stale.
        void queryClient.invalidateQueries({ queryKey: inboxQueryKeys.items(queryScope) });
        // A proposal can arrive while a chat is open and its Commands button is still hidden.
        void queryClient.invalidateQueries({ queryKey: approvedCommandsQueryKeys.all(queryScope) });
      }
    };
    const schedule = (what: { notifications?: boolean; inbox?: boolean }) => {
      if (what.notifications) pending.current.notifications = true;
      if (what.inbox) pending.current.inbox = true;
      if (flushTimer.current === undefined)
        flushTimer.current = setTimeout(flush, NOTIFICATION_REFRESH_DEBOUNCE_MS);
    };

    const stopKeepAlive = () => {
      if (pingTimer) clearInterval(pingTimer);
      if (pongTimer) clearTimeout(pongTimer);
      pingTimer = undefined;
      pongTimer = undefined;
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
      // A hidden tab waits for `visibilitychange` (or `online`) instead of retrying.
      if (!mounted || reconnectTimer !== undefined || document.hidden) return;
      const delay = Math.min(
        BASE_RECONNECT_DELAY * 2 ** Math.min(retries, 10),
        MAX_RECONNECT_DELAY
      );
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
      socket.onopen = () => {
        if (!mounted || ws !== socket) return;
        retries = 0;
        if (opened || missed) {
          // Anything sent while the socket was down was missed: catch up once.
          schedule({ notifications: true, inbox: true });
        } else {
          // A proposal can arrive between the first chat read and this handshake.
          const queryKey = approvedCommandsQueryKeys.all(queryScope);
          if (queryClient.getQueryCache().find({ queryKey, exact: false }))
            void queryClient.invalidateQueries({ queryKey });
        }
        opened = true;
        missed = false;
        pingTimer = setInterval(() => sendPing(socket), PING_INTERVAL_MS);
      };
      socket.onmessage = (event: MessageEvent) => {
        if (!mounted || ws !== socket) return;
        // Any frame proves the connection is alive.
        if (pongTimer) clearTimeout(pongTimer);
        pongTimer = undefined;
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
        if (msg.type === 'inbox.changed') schedule({ inbox: true });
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

    // Back in view or back online: check an open socket, or reconnect a dead one now.
    const wake = () => {
      if (!mounted || document.hidden) return;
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
    connect();
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      if (ws) detach(ws);
      stopKeepAlive();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (flushTimer.current) {
        clearTimeout(flushTimer.current);
        flushTimer.current = undefined;
      }
    };
  }, [queryClient, queryScope]);
}
