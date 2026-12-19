import type { AgentHostStatus, AgentSession, WorktreeInfo } from '@simple-agent-manager/shared';
import type { MultiTerminalSessionSnapshot } from '@simple-agent-manager/terminal';

import type { GitStatusData } from '../../lib/api';

/** View modes */
export type ViewMode = 'terminal' | 'conversation';

export type WorkspaceTab =
  | {
      id: string;
      kind: 'terminal';
      sessionId: string;
      title: string;
      status: MultiTerminalSessionSnapshot['status'];
      badge?: string;
    }
  | {
      id: string;
      kind: 'chat';
      /** Identifies the conversation shown: the linked project chat, or the agent session. */
      sessionId: string;
      /**
       * The agent session that Stop and rename act on (`agent_sessions.id`). For a linked
       * project chat this is the chat's canonical agent session, and `null` until it is known
       * or when the chat has none, in which case there is nothing to stop.
       */
      agentSessionId: string | null;
      title: string;
      /** The agent session's status; `null` when no agent session is known. */
      status: AgentSession['status'] | null;
      hostStatus?: AgentHostStatus | null;
      viewerCount?: number | null;
      badge?: string;
    };

/**
 * A chat tab for a workspace's linked project chat: it shows the chat transcript, while
 * Stop acts on the chat's agent session. Per-agent-session tabs use one id for both.
 */
export function isLinkedChatTab(tab: WorkspaceTab): boolean {
  return tab.kind === 'chat' && tab.agentSessionId !== tab.sessionId;
}

export const GIT_STATUS_POLL_INTERVAL_MS = 30_000;
export const GIT_STATUS_RETRY_DELAYS_MS = [750, 1500];
export const ACTIVITY_THROTTLE_MS = 10_000;

export function countGitChanges(status: GitStatusData): number {
  return status.staged.length + status.unstaged.length + status.untracked.length;
}

export function workspaceTabStatusColor(tab: WorkspaceTab): string {
  if (tab.kind === 'terminal') {
    switch (tab.status) {
      case 'connecting':
        return 'var(--sam-workspace-warning-fg)';
      case 'connected':
        return 'var(--sam-workspace-success-fg)';
      case 'error':
        return 'var(--sam-workspace-danger-fg)';
      default:
        return 'var(--sam-workspace-tab-muted)';
    }
  }

  // Use live hostStatus when available for finer-grained colors
  if (tab.hostStatus) {
    switch (tab.hostStatus) {
      case 'prompting':
        return 'var(--sam-workspace-purple-fg)'; // purple: actively working
      case 'ready':
        return 'var(--sam-workspace-success-fg)'; // green: ready for prompts
      case 'starting':
        return 'var(--sam-workspace-warning-fg)'; // amber: initializing
      case 'idle':
        return 'var(--sam-workspace-tab-muted)'; // dim: no agent selected
      case 'stopped':
        return 'var(--sam-workspace-muted-dot)'; // dimmer: stopped
      case 'error':
        return 'var(--sam-workspace-danger-fg)'; // red
    }
  }

  // Fallback to DB status when hostStatus is not available
  switch (tab.status) {
    case 'running':
      return 'var(--sam-workspace-success-fg)';
    case 'suspended':
      return 'var(--sam-workspace-warning-fg)';
    case 'error':
      return 'var(--sam-workspace-danger-fg)';
    default:
      return 'var(--sam-workspace-tab-muted)';
  }
}

export function deriveWorktreeBadge(
  path: string | null | undefined,
  worktrees: WorktreeInfo[]
): string | undefined {
  if (!path) return undefined;
  const found = worktrees.find((wt) => wt.path === path);
  if (found?.branch) {
    return found.branch;
  }
  const parts = path.split('/');
  return parts[parts.length - 1] || undefined;
}
