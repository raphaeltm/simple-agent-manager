import type {
  AgentSession,
  DetectedPort,
  Event,
  WorkspaceResponse,
} from '@simple-agent-manager/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';

import { useBootLogStream } from '../../hooks/useBootLogStream';
import { useTokenRefresh } from '../../hooks/useTokenRefresh';
import { useVisibilityAwarePoll } from '../../hooks/useVisibilityAwarePoll';
import { useWorkspacePorts } from '../../hooks/useWorkspacePorts';
import {
  getWorkspace,
  getWorkspaceConnectionToken,
  isStopKeptChatSleeping,
  listAgentSessions,
  listAgentSessionsLive,
  listWorkspaceEvents,
  rebuildWorkspace,
  restartWorkspace,
  stopWorkspace,
  updateWorkspace,
} from '../../lib/api';
import { ApiClientError } from '../../lib/api/client';
import { endedWorkspaceNavigationState } from '../../lib/ended-workspace-navigation';
import { WORKSPACE_EVENTS_POLL_MS, WORKSPACE_STATE_POLL_MS } from '../../lib/poll-intervals';
import { isWorkspaceOperational } from '../../lib/workspace-status-utils';

export interface UseWorkspaceCoreResult {
  workspace: WorkspaceResponse | null;
  loading: boolean;
  error: string | null;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  /** Shows an error that the next successful workspace read clears (session actions use it). */
  showPassingError: (message: string | null) => void;
  actionLoading: boolean;
  connectionToken: string | null;
  connectionError: string | null;
  connectionLoading: boolean;
  refreshConnectionToken: () => Promise<void>;
  displayNameInput: string;
  setDisplayNameInput: React.Dispatch<React.SetStateAction<string>>;
  renaming: boolean;
  workspaceEvents: Event[];
  isRunning: boolean;
  /**
   * True while Stop waits for its answer. The page makes no background reads of the workspace on
   * its machine then (ports, events, git status, worktrees), keeps what it shows, and reads again
   * at once if Stop is refused. On a person's own machine Stop ends the chat's processes before it
   * answers, so a read in that window would fail. The node's health figures go on: they come from
   * the machine's agent, which Stop does not end.
   */
  machineReadsPaused: boolean;
  streamedBootLogs: import('@simple-agent-manager/shared').BootLogEntry[];
  detectedPorts: DetectedPort[];
  agentSessions: AgentSession[];
  setAgentSessions: React.Dispatch<React.SetStateAction<AgentSession[]>>;
  loadWorkspaceState: () => Promise<void>;
  handleStop: () => Promise<void>;
  handleRestart: () => Promise<void>;
  handleRebuild: () => Promise<void>;
  handleRename: () => Promise<void>;
}

export function useWorkspaceCore(id: string | undefined): UseWorkspaceCoreResult {
  const [workspace, setWorkspace] = useState<WorkspaceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [displayNameInput, setDisplayNameInput] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [workspaceEvents, setWorkspaceEvents] = useState<Event[]>([]);
  const [agentSessions, setAgentSessions] = useState<AgentSession[]>([]);

  // Refs for polling effect — break the feedback loop where loadWorkspaceState
  // and workspace?.status in deps cause the effect to re-run on every state update.
  // The polling interval reads current values via refs instead of depending on them.
  const loadWorkspaceStateRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const workspaceStatusRef = useRef<string | undefined>(undefined);
  // Set while a Stop request is in flight. On a person's own machine Stop ends the workspace
  // while it answers, so a poll in that window can read a 404 and show it as an error.
  const stopInFlightRef = useRef(false);
  // The same, as state, for the reads that go to the machine itself (`machineReadsPaused`).
  const [stopInFlight, setStopInFlight] = useState(false);
  // True when `error` came from a failed read, which the next successful read may clear.
  const errorFromLoadRef = useRef(false);
  // The message on screen, for reads that must not replace an action's message (a refused Stop).
  const errorRef = useRef(error);
  errorRef.current = error;
  const navigate = useNavigate();

  const showActionError = useCallback((err: unknown, fallback: string) => {
    const message = err instanceof Error ? err.message : fallback;
    errorFromLoadRef.current = false;
    // Now, not at the next render: a read can fail before the page has drawn the message.
    errorRef.current = message;
    setError(message);
  }, []);
  // An action that starts again clears the message its last attempt left.
  const clearActionError = useCallback(() => {
    errorFromLoadRef.current = false;
    setError(null);
  }, []);
  const showPassingError = useCallback((message: string | null) => {
    errorFromLoadRef.current = message !== null;
    setError(message);
  }, []);

  const isRunning = isWorkspaceOperational(workspace?.status);

  // Proactive token refresh
  const tokenRefreshFetchToken = useCallback(async () => {
    if (!id) throw new Error('No workspace ID');
    return getWorkspaceConnectionToken(id);
  }, [id]);

  const {
    token: connectionToken,
    error: connectionError,
    loading: connectionLoading,
    refresh: refreshConnectionToken,
  } = useTokenRefresh({
    fetchToken: tokenRefreshFetchToken,
    enabled: isRunning && !!id,
  });

  // Boot log streaming
  const { logs: streamedBootLogs } = useBootLogStream(id, workspace?.url, workspace?.status);

  // Ref for connectionToken so loadWorkspaceState doesn't need it as a dependency.
  // This prevents token refreshes from invalidating the callback and cascading
  // into the polling effect (the core cause of React error #185).
  const connectionTokenRef = useRef(connectionToken);
  connectionTokenRef.current = connectionToken;

  // Load workspace state — depends only on `id` (stable).
  // Reads connectionToken from ref to avoid callback identity changes on token refresh.
  const loadWorkspaceState = useCallback(async () => {
    if (!id) return;

    try {
      const workspaceData = await getWorkspace(id);
      // A successful read clears only an error an earlier read (or a session action) showed. A
      // workspace action's error (a refused Stop says why and what to do instead) stays until
      // the person dismisses it or starts an action again, or the 5 s poll would erase it
      // before it can be read.
      if (errorFromLoadRef.current) {
        errorFromLoadRef.current = false;
        // Now, not at the next render: another read can fail before the page has drawn this.
        errorRef.current = null;
        setError(null);
      }
      setWorkspace(workspaceData);
      workspaceStatusRef.current = workspaceData.status;
      setDisplayNameInput(workspaceData.displayName || workspaceData.name);

      const currentToken = connectionTokenRef.current;
      const wsRunning = isWorkspaceOperational(workspaceData.status);
      let sessionsData: AgentSession[] = [];
      // A read that was already waiting when Stop was pressed must not go on to the machine:
      // while Stop waits, only SAM's own record of the sessions is read.
      if (wsRunning && workspaceData.url && currentToken && !stopInFlightRef.current) {
        try {
          const [liveSessions, cpSessions] = await Promise.all([
            listAgentSessionsLive(workspaceData.url, id, currentToken),
            listAgentSessions(id).catch(() => [] as AgentSession[]),
          ]);
          const cpMap = new Map(cpSessions.map((s) => [s.id, s]));
          sessionsData = liveSessions.map((s) => ({
            ...s,
            agentType: s.agentType ?? cpMap.get(s.id)?.agentType ?? null,
          }));
        } catch {
          sessionsData = await listAgentSessions(id);
        }
      } else {
        sessionsData = await listAgentSessions(id);
      }
      setAgentSessions(sessionsData || []);
    } catch (err) {
      // A read that lands while Stop is ending the workspace can see it already deleted; Stop's
      // own answer decides what the page shows next.
      if (stopInFlightRef.current) return;
      // A failed read does not replace an action's message (a refused Stop says what to do
      // instead); the next read tries again, and the person dismisses the message themselves.
      // A workspace that is gone does replace it: the message no longer applies.
      const gone = err instanceof ApiClientError && err.status === 404;
      if (errorRef.current !== null && !errorFromLoadRef.current && !gone) return;
      errorFromLoadRef.current = true;
      setError(err instanceof Error ? err.message : 'Failed to load workspace');
    } finally {
      setLoading(false);
    }
  }, [id]);

  // Keep the ref in sync so the polling interval always calls the latest version
  loadWorkspaceStateRef.current = loadWorkspaceState;

  // Note: workspaceStatusRef is updated synchronously inside loadWorkspaceState
  // (line where workspaceStatusRef.current = workspaceData.status), so it's always
  // current before the next interval tick. No separate sync effect needed.

  // Reload once when connection token first becomes available.
  // The initial load (from the polling effect) may run before the token is ready,
  // causing it to fall back to CP-only sessions. This ensures live sessions are
  // fetched once the token arrives, without re-triggering on every token refresh.
  // A token that arrives while Stop waits is used once Stop is answered, and only if the
  // workspace is still running (a refused Stop): that read goes to the machine itself.
  const hasLoadedWithTokenRef = useRef(false);
  useEffect(() => {
    if (!connectionToken) {
      hasLoadedWithTokenRef.current = false;
      return;
    }
    if (hasLoadedWithTokenRef.current || stopInFlight || !isRunning) return;
    hasLoadedWithTokenRef.current = true;
    void loadWorkspaceStateRef.current();
  }, [connectionToken, stopInFlight, isRunning]);

  // Load/reload workspace — depends ONLY on `id`.
  // The polling interval reads workspace status and loadWorkspaceState from refs,
  // breaking the feedback loop that caused React error #185.
  useEffect(() => {
    if (!id) return;
    void loadWorkspaceStateRef.current();
  }, [id]);

  // Paused on hidden tabs. The callback is a fresh closure each render, which is
  // safe: useVisibilityAwarePoll holds it in a ref and never treats it as an
  // effect dependency, so the ref-based indirection that broke the React #185
  // feedback loop here is preserved.
  useVisibilityAwarePoll(
    () => {
      if (stopInFlightRef.current) return;
      const status = workspaceStatusRef.current;
      if (
        status === 'creating' ||
        status === 'stopping' ||
        status === 'running' ||
        status === 'recovery'
      ) {
        void loadWorkspaceStateRef.current();
      }
    },
    WORKSPACE_STATE_POLL_MS,
    { enabled: Boolean(id) }
  );

  // Poll detected ports
  const { ports: detectedPorts } = useWorkspacePorts(
    workspace?.url ?? undefined,
    id,
    connectionToken ?? undefined,
    workspace?.status,
    stopInFlight
  );

  // Fetch workspace events from VM Agent.
  // Depends on connectionToken directly (safe — this effect only reads state, it does
  // not set any state that feeds back into connectionToken, so no feedback loop).
  // The connectionToken dep ensures events are fetched once the token arrives.
  const workspaceUrl = workspace?.url;
  const eventsEnabled = Boolean(
    id && workspaceUrl && connectionToken && isRunning && !stopInFlight
  );

  const fetchWorkspaceEvents = useCallback(async () => {
    if (!id || !workspaceUrl || !connectionToken) return;
    try {
      const data = await listWorkspaceEvents(workspaceUrl, id, connectionToken, 50);
      setWorkspaceEvents(data.events || []);
    } catch {
      // Events are secondary — polling retries
    }
  }, [id, workspaceUrl, connectionToken]);

  useEffect(() => {
    if (!eventsEnabled) return;
    void fetchWorkspaceEvents();
  }, [eventsEnabled, fetchWorkspaceEvents]);

  // Paused on hidden tabs; refreshes immediately on return if stale.
  useVisibilityAwarePoll(fetchWorkspaceEvents, WORKSPACE_EVENTS_POLL_MS, {
    enabled: eventsEnabled,
  });

  // Workspace actions
  const handleStop = async () => {
    if (!id) return;
    const projectId = workspace?.projectId ?? null;
    try {
      clearActionError();
      setActionLoading(true);
      stopInFlightRef.current = true;
      setStopInFlight(true);
      const result = await stopWorkspace(id);
      if (isStopKeptChatSleeping(result)) {
        // The chat was saved as sleeping and its workspace is being ended, so this page has
        // nothing left to show and must not poll the row, which is about to be deleted. Continue
        // in the chat, which shows it as sleeping; the next message there wakes it.
        workspaceStatusRef.current = 'sleeping';
        setWorkspace((prev) => (prev ? { ...prev, status: 'sleeping' } : null));
        navigate(
          projectId
            ? `/projects/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(result.chatSessionId)}`
            : '/dashboard',
          { replace: true, state: endedWorkspaceNavigationState(id) }
        );
        return;
      }
      setWorkspace((prev) => (prev ? { ...prev, status: 'stopping' } : null));
    } catch (err) {
      showActionError(err, 'Failed to stop workspace');
    } finally {
      stopInFlightRef.current = false;
      setStopInFlight(false);
      setActionLoading(false);
    }
  };

  const handleRestart = async () => {
    if (!id) return;
    try {
      clearActionError();
      setActionLoading(true);
      await restartWorkspace(id);
      setWorkspace((prev) =>
        prev ? { ...prev, status: 'creating', errorMessage: null, bootLogs: [] } : null
      );
    } catch (err) {
      showActionError(err, 'Failed to restart workspace');
    } finally {
      setActionLoading(false);
    }
  };

  const handleRebuild = async () => {
    if (!id) return;
    const confirmed = window.confirm('This will rebuild the devcontainer from scratch. Continue?');
    if (!confirmed) return;
    try {
      clearActionError();
      setActionLoading(true);
      await rebuildWorkspace(id);
      setWorkspace((prev) =>
        prev ? { ...prev, status: 'creating', errorMessage: null, bootLogs: [] } : null
      );
    } catch (err) {
      showActionError(err, 'Failed to rebuild workspace');
    } finally {
      setActionLoading(false);
    }
  };

  const handleRename = async () => {
    if (!id || !displayNameInput.trim()) return;
    try {
      clearActionError();
      setRenaming(true);
      const updated = await updateWorkspace(id, { displayName: displayNameInput.trim() });
      setWorkspace(updated);
      setDisplayNameInput(updated.displayName || updated.name);
    } catch (err) {
      showActionError(err, 'Failed to rename workspace');
    } finally {
      setRenaming(false);
    }
  };

  return {
    workspace,
    loading,
    error,
    setError,
    showPassingError,
    actionLoading,
    connectionToken,
    connectionError,
    connectionLoading,
    refreshConnectionToken,
    displayNameInput,
    setDisplayNameInput,
    renaming,
    workspaceEvents,
    isRunning,
    machineReadsPaused: stopInFlight,
    streamedBootLogs,
    detectedPorts,
    agentSessions,
    setAgentSessions,
    loadWorkspaceState,
    handleStop,
    handleRestart,
    handleRebuild,
    handleRename,
  };
}
