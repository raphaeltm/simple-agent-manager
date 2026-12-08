import type { AgentInfo, AgentSession, WorktreeInfo } from '@simple-agent-manager/shared';
import type {
  MultiTerminalHandle,
  MultiTerminalSessionSnapshot,
} from '@simple-agent-manager/terminal';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from 'react';
import type { NavigateFunction } from 'react-router';

import type { WorkspaceTabItem } from '../../components/WorkspaceTabStrip';
import { useQueryScope } from '../../hooks/useQueryScope';
import type { UseTabOrderReturn } from '../../hooks/useTabOrder';
import { listAgentSessions, renameAgentSession, resumeChatSessionAgent } from '../../lib/api';
import { chatAgentSessionIdQueryOptions, chatQueryKeys } from '../../lib/query-options';
import { isSessionActive } from '../../lib/session-utils';
import type { ViewMode, WorkspaceTab } from './types';
import { deriveWorktreeBadge, isLinkedChatTab, workspaceTabStatusColor } from './types';

/**
 * Agent session states the resume route brings back to `running`
 * (`resumeOwnedAgentSession`); prompt delivery refuses them as a terminal target.
 */
const RESUME_BEFORE_PROMPT_STATUSES: ReadonlySet<AgentSession['status']> = new Set([
  'stopped',
  'suspended',
  'error',
]);

export interface UseWorkspaceTabsParams {
  id: string | undefined;
  navigate: NavigateFunction;
  searchParams: URLSearchParams;
  viewMode: ViewMode;
  setViewMode: (mode: ViewMode) => void;
  isRunning: boolean;
  multiTerminalEnabled: boolean;
  terminalTabs: MultiTerminalSessionSnapshot[];
  activeTerminalSessionId: string | null;
  setActiveTerminalSessionId: Dispatch<SetStateAction<string | null>>;
  worktrees: WorktreeInfo[];
  projectId: string | null | undefined;
  chatSessionId: string | null | undefined;
  agentSessions: AgentSession[];
  setAgentSessions: Dispatch<SetStateAction<AgentSession[]>>;
  recentlyStopped: Set<string>;
  preferredAgentsBySession: Record<string, AgentInfo['id']>;
  agentNameById: Map<string, string>;
  activeChatSessionId: string | null;
  handleResumeSession: (sessionId: string) => Promise<void>;
  handleAttachSession: (sessionId: string) => void;
  handleStopSession: (sessionId: string) => Promise<void>;
  tabOrder: UseTabOrderReturn<WorkspaceTab>;
  multiTerminalRef: RefObject<MultiTerminalHandle | null>;
  setCreateMenuOpen: Dispatch<SetStateAction<boolean>>;
}

export interface UseWorkspaceTabsResult {
  workspaceTabs: WorkspaceTab[];
  /**
   * Restarts the linked chat's agent session before the chat sends a prompt. Set only when
   * that session is stopped, suspended or errored, which prompt delivery refuses; `null` when
   * it is live or sleeping (a sleeping session wakes through prompt delivery) or there is no
   * linked chat. Resolves once the agent session is running; rejects when it is not.
   */
  resumeLinkedChatAgent: (() => Promise<void>) | null;
  activeTabId: string | null;
  tabStripItems: WorkspaceTabItem[];
  handleCreateTerminalTab: () => void;
  handleSelectWorkspaceTab: (tab: WorkspaceTab) => void;
  /**
   * Kept fresh every render so memoized callers (e.g. the command palette's
   * select handler in the parent component) always invoke the latest closure
   * without needing `handleSelectWorkspaceTab` in their deps.
   */
  handleSelectWorkspaceTabRef: RefObject<(tab: WorkspaceTab) => void>;
  handleRenameWorkspaceTab: (tabItem: WorkspaceTabItem, newName: string) => void;
  handleSelectTabItem: (ti: WorkspaceTabItem) => void;
  handleCloseTabItem: (ti: WorkspaceTabItem) => void;
}

/**
 * Workspace tab-strip state: derives the merged terminal+chat tab list,
 * tracks the active tab, and owns the create/select/close/rename handlers.
 */
export function useWorkspaceTabs(input: UseWorkspaceTabsParams): UseWorkspaceTabsResult {
  const {
    id,
    navigate,
    searchParams,
    viewMode,
    setViewMode,
    isRunning,
    multiTerminalEnabled,
    terminalTabs,
    activeTerminalSessionId,
    setActiveTerminalSessionId,
    worktrees,
    projectId,
    chatSessionId,
    agentSessions,
    setAgentSessions,
    recentlyStopped,
    preferredAgentsBySession,
    agentNameById,
    activeChatSessionId,
    handleResumeSession,
    handleAttachSession,
    handleStopSession,
    tabOrder,
    multiTerminalRef,
    setCreateMenuOpen,
  } = input;

  const visibleTerminalTabs = useMemo<MultiTerminalSessionSnapshot[]>(
    () => (!isRunning || !multiTerminalEnabled ? [] : terminalTabs),
    [multiTerminalEnabled, isRunning, terminalTabs]
  );

  // A workspace linked to a project chat shows one "Chat" row keyed by the chat session.
  // Stop must target that chat's own agent session, resolved through the canonical
  // chat → agent session mapping, never "latest agent session in the workspace".
  const queryScope = useQueryScope();
  const linkedChatEnabled = Boolean(queryScope && projectId && chatSessionId);
  const { data: linkedAgentSessionId = null } = useQuery({
    ...chatAgentSessionIdQueryOptions(queryScope, projectId ?? '', chatSessionId ?? ''),
    enabled: linkedChatEnabled,
  });
  // A wake or recovery that starts a fresh agent session shows up first in the polled
  // agent-session list; re-resolve the mapping then instead of waiting for the backstop.
  const queryClient = useQueryClient();
  const agentSessionIdsKey = useMemo(
    () =>
      agentSessions
        .map((s) => s.id)
        .sort((a, b) => a.localeCompare(b))
        .join(','),
    [agentSessions]
  );
  const seenAgentSessionIdsKeyRef = useRef(agentSessionIdsKey);
  useEffect(() => {
    if (seenAgentSessionIdsKeyRef.current === agentSessionIdsKey) return;
    seenAgentSessionIdsKeyRef.current = agentSessionIdsKey;
    if (!linkedChatEnabled || !projectId || !chatSessionId) return;
    void queryClient.invalidateQueries({
      queryKey: chatQueryKeys.agentSession(queryScope, projectId, chatSessionId),
    });
  }, [agentSessionIdsKey, chatSessionId, linkedChatEnabled, projectId, queryClient, queryScope]);

  const workspaceTabs = useMemo<WorkspaceTab[]>(() => {
    const termTabs: WorkspaceTab[] = visibleTerminalTabs.map((s) => ({
      id: `terminal:${s.id}`,
      kind: 'terminal',
      sessionId: s.id,
      title: s.name,
      status: s.status,
      badge: deriveWorktreeBadge(s.workingDirectory, worktrees),
    }));
    let chatTabs: WorkspaceTab[];
    if (chatSessionId) {
      // Workspace linked to a project chat session — show a single "Chat" tab whose
      // status and Stop target come from the chat's own agent session.
      const linked = linkedAgentSessionId
        ? agentSessions.find((s) => s.id === linkedAgentSessionId)
        : undefined;
      const stopped = linked ? recentlyStopped.has(linked.id) : false;
      // A live host status only describes a running agent session; for a sleeping or stopped
      // one it is stale and would contradict the missing Stop control.
      const live = linked?.status === 'running' && !stopped;
      let status: AgentSession['status'] | null = null;
      if (linked) status = stopped ? 'stopped' : linked.status;
      chatTabs = [
        {
          id: `chat:${chatSessionId}`,
          kind: 'chat' as const,
          sessionId: chatSessionId,
          agentSessionId: linked?.id ?? null,
          title: 'Chat',
          status,
          hostStatus: live ? (linked?.hostStatus ?? null) : null,
          viewerCount: linked?.viewerCount ?? null,
        },
      ];
    } else {
      // Fallback: per-agent-session tabs for workspaces without a linked project session
      chatTabs = agentSessions
        .filter(
          (s) => (isSessionActive(s) || s.status === 'suspended') && !recentlyStopped.has(s.id)
        )
        .map((s) => {
          const pref = preferredAgentsBySession[s.id];
          const prefName = pref ? agentNameById.get(pref) : undefined;
          const title =
            s.label?.trim() || (prefName ? `${prefName} Chat` : `Chat ${s.id.slice(-4)}`);
          return {
            id: `chat:${s.id}`,
            kind: 'chat' as const,
            sessionId: s.id,
            agentSessionId: s.id,
            title,
            status: s.status,
            hostStatus: s.hostStatus,
            viewerCount: s.viewerCount,
            badge: deriveWorktreeBadge(s.worktreePath ?? undefined, worktrees),
          };
        });
    }
    return tabOrder.getSortedTabs([...termTabs, ...chatTabs]);
  }, [
    agentNameById,
    agentSessions,
    chatSessionId,
    linkedAgentSessionId,
    preferredAgentsBySession,
    recentlyStopped,
    tabOrder,
    visibleTerminalTabs,
    worktrees,
  ]);

  const linkedChatResumeAgentSessionId = useMemo(() => {
    if (!chatSessionId) return null;
    const linkedTab = workspaceTabs.find((t) => t.kind === 'chat' && isLinkedChatTab(t));
    if (linkedTab?.kind !== 'chat' || !linkedTab.agentSessionId || !linkedTab.status) return null;
    return RESUME_BEFORE_PROMPT_STATUSES.has(linkedTab.status) ? linkedTab.agentSessionId : null;
  }, [chatSessionId, workspaceTabs]);

  const resumeLinkedChatAgent = useMemo(() => {
    if (!id || !projectId || !chatSessionId || !linkedChatResumeAgentSessionId) return null;
    const agentSessionId = linkedChatResumeAgentSessionId;
    return async () => {
      try {
        // The chat-scoped route, as the project chat's resume uses (rule 26).
        await resumeChatSessionAgent(projectId, chatSessionId, agentSessionId);
      } catch (err) {
        // An Instant runtime restarted from a deliberate stop has no checkpoint to restore,
        // so the resume answers 409 RUNTIME_RECOVERY_DEGRADED although the agent is running
        // again (seen on staging, 2026-12-08). The agent session's own status is the
        // authority: continue when it is running, otherwise report the resume error.
        const sessions = await listAgentSessions(id).catch(() => null);
        if (sessions) setAgentSessions(sessions);
        if (sessions?.find((s) => s.id === agentSessionId)?.status === 'running') return;
        throw err;
      }
      setAgentSessions(await listAgentSessions(id));
    };
  }, [chatSessionId, id, linkedChatResumeAgentSessionId, projectId, setAgentSessions]);

  const handleCreateTerminalTab = () => {
    setViewMode('terminal');
    const params = new URLSearchParams(searchParams);
    params.set('view', 'terminal');
    params.delete('sessionId');
    navigate(`/workspaces/${id}?${params.toString()}`, { replace: true });
    const sid = multiTerminalRef.current?.createSession();
    if (sid) {
      tabOrder.assignOrder(`terminal:${sid}`);
      setActiveTerminalSessionId(sid);
      multiTerminalRef.current?.activateSession(sid);
    }
    setCreateMenuOpen(false);
  };

  const handleSelectWorkspaceTab = (tab: WorkspaceTab) => {
    if (tab.kind === 'terminal') {
      setViewMode('terminal');
      const params = new URLSearchParams(searchParams);
      params.set('view', 'terminal');
      params.delete('sessionId');
      navigate(`/workspaces/${id}?${params.toString()}`, { replace: true });
      multiTerminalRef.current?.activateSession(tab.sessionId);
      return;
    }
    // A linked chat's own view handles waking its agent; the agent-session resume
    // route only accepts agent session ids.
    if (tab.status === 'suspended' && !isLinkedChatTab(tab)) {
      void handleResumeSession(tab.sessionId);
      return;
    }
    handleAttachSession(tab.sessionId);
  };
  // Kept fresh every render so memoized callers (below) always invoke the
  // latest closure without needing `handleSelectWorkspaceTab` in their deps.
  const handleSelectWorkspaceTabRef = useRef(handleSelectWorkspaceTab);
  handleSelectWorkspaceTabRef.current = handleSelectWorkspaceTab;

  const activeTabId = useMemo(() => {
    if (viewMode === 'terminal') {
      if (activeTerminalSessionId) return `terminal:${activeTerminalSessionId}`;
      const firstTerminalTab = visibleTerminalTabs[0];
      return firstTerminalTab ? `terminal:${firstTerminalTab.id}` : null;
    }
    return activeChatSessionId ? `chat:${activeChatSessionId}` : null;
  }, [activeChatSessionId, activeTerminalSessionId, viewMode, visibleTerminalTabs]);

  const handleCloseWorkspaceTab = (tab: WorkspaceTab) => {
    if (activeTabId === tab.id) {
      const ci = workspaceTabs.findIndex((c) => c.id === tab.id);
      const remaining = workspaceTabs.filter((c) => c.id !== tab.id);
      if (remaining.length > 0) {
        const nextTab = remaining[Math.min(ci, remaining.length - 1)];
        if (!nextTab)
          throw new Error('handleCloseWorkspaceTab: failed to resolve next tab after closing');
        handleSelectWorkspaceTab(nextTab);
      } else {
        setViewMode('terminal');
        setActiveTerminalSessionId(null);
        const params = new URLSearchParams(searchParams);
        params.set('view', 'terminal');
        params.delete('sessionId');
        navigate(`/workspaces/${id}?${params.toString()}`, { replace: true });
      }
    }
    tabOrder.removeTab(tab.id);
    if (tab.kind === 'terminal') {
      multiTerminalRef.current?.closeSession(tab.sessionId);
      return;
    }
    if (tab.agentSessionId) void handleStopSession(tab.agentSessionId);
  };
  // Kept fresh every render — same rationale as handleSelectWorkspaceTabRef above.
  const handleCloseWorkspaceTabRef = useRef(handleCloseWorkspaceTab);
  handleCloseWorkspaceTabRef.current = handleCloseWorkspaceTab;

  const handleRenameWorkspaceTab = useCallback(
    (tabItem: WorkspaceTabItem, newName: string) => {
      const tab = workspaceTabs.find((t) => t.id === tabItem.id);
      if (!tab) return;
      if (tab.kind === 'terminal') multiTerminalRef.current?.renameSession(tab.sessionId, newName);
      else if (tab.kind === 'chat' && id && tab.agentSessionId) {
        const agentSessionId = tab.agentSessionId;
        setAgentSessions((prev) =>
          prev.map((s) => (s.id === agentSessionId ? { ...s, label: newName } : s))
        );
        void renameAgentSession(id, agentSessionId, newName).catch(() => {
          void listAgentSessions(id).then(setAgentSessions);
        });
      }
    },
    [id, workspaceTabs, setAgentSessions]
  );

  const handleSelectTabItem = useCallback(
    (ti: WorkspaceTabItem) => {
      const t = workspaceTabs.find((w) => w.id === ti.id);
      if (t) handleSelectWorkspaceTabRef.current(t);
    },
    [workspaceTabs]
  );
  const handleCloseTabItem = useCallback(
    (ti: WorkspaceTabItem) => {
      const t = workspaceTabs.find((w) => w.id === ti.id);
      if (t) handleCloseWorkspaceTabRef.current(t);
    },
    [workspaceTabs]
  );
  const tabStripItems = useMemo<WorkspaceTabItem[]>(
    () =>
      workspaceTabs.map((t) => ({
        id: t.id,
        kind: t.kind,
        sessionId: t.sessionId,
        title: t.title,
        statusColor: workspaceTabStatusColor(t),
        badge: t.badge,
        dimmed: t.kind === 'chat' && t.status === 'suspended',
        // Closing a chat tab stops its agent session; a linked chat with nothing live
        // to stop keeps its tab without a close button.
        closable:
          t.kind === 'terminal' ||
          !isLinkedChatTab(t) ||
          (t.agentSessionId !== null && t.status === 'running'),
      })),
    [workspaceTabs]
  );

  return {
    workspaceTabs,
    resumeLinkedChatAgent,
    activeTabId,
    tabStripItems,
    handleCreateTerminalTab,
    handleSelectWorkspaceTab,
    handleSelectWorkspaceTabRef,
    handleRenameWorkspaceTab,
    handleSelectTabItem,
    handleCloseTabItem,
  };
}
