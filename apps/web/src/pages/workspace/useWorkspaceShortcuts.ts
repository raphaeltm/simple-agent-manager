import type { AgentInfo, AgentType, WorktreeInfo } from '@simple-agent-manager/shared';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import type { ChatSessionHandle } from '../../components/ChatSession';
import type { ShortcutHandlers } from '../../hooks/useKeyboardShortcuts';
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts';
import type { WorkspaceTab } from './types';

export interface UseWorkspaceShortcutsParams {
  isRunning: boolean;
  connectionToken: string | null;
  filesParam: string | null;
  gitParam: string | null;
  handleCloseFileBrowser: () => void;
  handleOpenFileBrowser: () => void;
  handleCloseGitPanel: () => void;
  handleOpenGitChanges: () => void;
  worktrees: WorktreeInfo[];
  activeChatSessionId: string | null;
  handleCreateSession: (preferredAgentId?: AgentInfo['id']) => Promise<void>;
  defaultAgentId: AgentType | null;
  chatSessionRefs: RefObject<Map<string, ChatSessionHandle>>;
  workspaceTabs: WorkspaceTab[];
  activeTabId: string | null;
  handleSelectWorkspaceTab: (tab: WorkspaceTab) => void;
  setShowCommandPalette: Dispatch<SetStateAction<boolean>>;
  setShowShortcutsHelp: Dispatch<SetStateAction<boolean>>;
}

/**
 * Builds the workspace's global keyboard-shortcut handler map and registers
 * it via useKeyboardShortcuts. Returns the same handler map so the parent can
 * reuse it for the command palette's action list.
 */
export function useWorkspaceShortcuts(input: UseWorkspaceShortcutsParams): ShortcutHandlers {
  const {
    isRunning,
    connectionToken,
    filesParam,
    gitParam,
    handleCloseFileBrowser,
    handleOpenFileBrowser,
    handleCloseGitPanel,
    handleOpenGitChanges,
    worktrees,
    activeChatSessionId,
    handleCreateSession,
    defaultAgentId,
    chatSessionRefs,
    workspaceTabs,
    activeTabId,
    handleSelectWorkspaceTab,
    setShowCommandPalette,
    setShowShortcutsHelp,
  } = input;

  const shortcutHandlers: ShortcutHandlers = {
    'toggle-file-browser': () => {
      if (isRunning && connectionToken) {
        filesParam ? handleCloseFileBrowser() : handleOpenFileBrowser();
      }
    },
    'toggle-git-changes': () => {
      if (isRunning && connectionToken) {
        gitParam ? handleCloseGitPanel() : handleOpenGitChanges();
      }
    },
    'focus-chat': () => {
      const sessionId = activeChatSessionId;
      if (sessionId) {
        requestAnimationFrame(() => chatSessionRefs.current.get(sessionId)?.focusInput());
      }
    },
    'switch-worktree': () => {
      if (isRunning && worktrees.length > 0)
        document.getElementById('worktree-selector-trigger')?.click();
    },
    'next-tab': () => {
      if (workspaceTabs.length > 1) {
        const ci = workspaceTabs.findIndex((t) => t.id === activeTabId);
        const nextTab = workspaceTabs[(ci + 1) % workspaceTabs.length];
        if (nextTab) handleSelectWorkspaceTab(nextTab);
      }
    },
    'prev-tab': () => {
      if (workspaceTabs.length > 1) {
        const ci = workspaceTabs.findIndex((t) => t.id === activeTabId);
        const prevTab = workspaceTabs[ci <= 0 ? workspaceTabs.length - 1 : ci - 1];
        if (prevTab) handleSelectWorkspaceTab(prevTab);
      }
    },
    ...Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [
        `tab-${i + 1}`,
        () => {
          if (i < workspaceTabs.length) {
            const tab = workspaceTabs[i];
            if (tab) handleSelectWorkspaceTab(tab);
          }
        },
      ])
    ),
    'new-chat': () => {
      if (isRunning) void handleCreateSession(defaultAgentId ?? undefined);
    },
    'command-palette': () => {
      setShowCommandPalette((p) => !p);
      setShowShortcutsHelp(false);
    },
    'show-shortcuts': () => setShowShortcutsHelp((p) => !p),
  };

  useKeyboardShortcuts(shortcutHandlers, isRunning);

  return shortcutHandlers;
}
