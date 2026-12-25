/**
 * Owns everything the session tool rail needs: strip mode (persisted), the report-issue
 * config gate, the mark-complete flow, and the dialogs those actions open.
 *
 * This state used to live inside `SessionHeader` alongside the action row. It moved out
 * with the actions themselves so the header stays presentational and the rail has a
 * single place to dispatch from.
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import type { ChatSessionResponse } from '../../lib/api';
import { updateProjectTaskStatus } from '../../lib/api';
import {
  approvedCommandsQueryOptions,
  reportIssueConfigQueryOptions,
} from '../../lib/query-options';
import {
  awaitsViewerDecision,
  hasApprovedCommandsContent,
} from '../approved-commands/approved-commands-model';
import {
  buildSessionToolActions,
  DEFAULT_TOOL_STRIP_MODE,
  isToolStripMode,
  type SessionToolAction,
  type SessionToolId,
  taskEndIntent,
  TOOL_STRIP_MODE_STORAGE_KEY,
  type ToolStripMode,
} from './session-tool-actions';
import type { SessionState } from './types';

/** Read the persisted mode. Storage can throw in private-mode Safari, so it fails soft. */
function readStoredMode(): ToolStripMode {
  try {
    const raw = window.localStorage.getItem(TOOL_STRIP_MODE_STORAGE_KEY);
    return isToolStripMode(raw) ? raw : DEFAULT_TOOL_STRIP_MODE;
  } catch {
    return DEFAULT_TOOL_STRIP_MODE;
  }
}

/**
 * Compile-time proof that every `SessionToolId` has a dispatch case.
 *
 * The parameter is typed `never`, so adding an id without a matching `case` fails
 * typecheck at the call site rather than shipping a control that does nothing when
 * clicked. At runtime it is unreachable, and throws if that assumption is ever wrong.
 */
function assertNeverToolId(id: never): never {
  throw new Error(`Unhandled session tool: ${String(id)}`);
}

export interface UseSessionToolsInput {
  projectId: string;
  session: ChatSessionResponse | null;
  sessionState: SessionState;
  taskEmbed: ChatSessionResponse['task'] | null;
  unresolvedCommentCount: number;
  needsAttentionCommentCount: number;
  /** Ideas, files and pull requests linked to this chat — drives the Related badge. */
  relatedCount?: number;
  /** True when `relatedCount` is a minimum, so the badge reads "N+". */
  relatedCountIsLowerBound?: boolean;
  onSessionMutated?: () => void;
  onOpenFiles?: () => void;
  onOpenGit?: () => void;
  onOpenTimeline?: () => void;
  onOpenResources?: () => void;
  onOpenAutomation?: () => void;
  onOpenReceipt?: () => void;
  onOpenRelated?: () => void;
  onOpenComments?: () => void;
  onRetry?: () => void;
  onFork?: () => void;
  onOpenShare?: () => void;
  /** Active shared-access grants on this session. */
  sharedWithCount?: number;
  /** Owner and grantees can add or remove people; everyone else only sees who has access. */
  canManageShare?: boolean;
  /** Owner and grantees browse workspace files; a grantee's reads stay in the repository. */
  canBrowseWorkspace?: boolean;
}

export interface UseSessionToolsResult {
  mode: ToolStripMode;
  setMode: (mode: ToolStripMode) => void;
  actions: SessionToolAction[];
  selectTool: (id: SessionToolId) => void;
  /** Details-panel visibility — the rail's "Details" action toggles this. */
  detailsExpanded: boolean;
  setDetailsExpanded: (expanded: boolean) => void;
  reportOpen: boolean;
  closeReport: () => void;
  /** The approved-commands panel (rendered by `SessionMessageViewDialogs`). */
  commandsOpen: boolean;
  closeCommands: () => void;
  confirmCompleteOpen: boolean;
  /** What the open confirm dialog will do: complete a started task or cancel an unstarted one. */
  confirmIntent: 'completed' | 'cancelled';
  closeConfirmComplete: () => void;
  confirmComplete: () => Promise<void>;
  completeError: string | null;
  dismissCompleteError: () => void;
}

export function useSessionTools(input: UseSessionToolsInput): UseSessionToolsResult {
  const {
    projectId,
    session,
    sessionState,
    taskEmbed,
    unresolvedCommentCount,
    needsAttentionCommentCount,
    relatedCount = 0,
    relatedCountIsLowerBound = false,
    onSessionMutated,
    onOpenFiles,
    onOpenGit,
    onOpenTimeline,
    onOpenResources,
    onOpenAutomation,
    onOpenReceipt,
    onOpenRelated,
    onOpenComments,
    onRetry,
    onFork,
    onOpenShare,
    sharedWithCount = 0,
    canManageShare = false,
    canBrowseWorkspace = true,
  } = input;

  const [mode, setMode] = useState<ToolStripMode>(readStoredMode);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [confirmCompleteOpen, setConfirmCompleteOpen] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  // Derived from the live status, never captured at click time: a task that starts while the
  // dialog is open must not be cancelled under "has not started" copy (and vice versa).
  const endIntent = taskEndIntent(taskEmbed?.status);
  // The status the task had when an end action succeeded. Until a refetch moves it, the control
  // stays disabled so a second press cannot re-send against stale state.
  const [settledStatus, setSettledStatus] = useState<string | null>(null);
  const ending = completing || (settledStatus !== null && settledStatus === taskEmbed?.status);

  const queryScope = useQueryScope();
  const reportConfig = useQuery({
    ...reportIssueConfigQueryOptions(queryScope),
    enabled: Boolean(queryScope),
  });
  // Null while the first load is outstanding; a failed load hides the action.
  const reportEnabled = reportConfig.data?.enabled ?? (reportConfig.isError ? false : null);

  // The same query the Commands panel and the inbox review read, so opening the panel is
  // instant and a decision in either place updates the rail. One GET per chat view; a 404
  // (feature off) or an empty view hides the tool rather than offering an empty panel.
  const sessionId = session?.id ?? '';
  const approvedCommands = useQuery({
    ...approvedCommandsQueryOptions(queryScope, projectId, sessionId),
    enabled: Boolean(queryScope && projectId && sessionId),
  });
  const hasCommands = hasApprovedCommandsContent(approvedCommands.data);
  const commandsNeedYou = awaitsViewerDecision(approvedCommands.data);

  /**
   * Sets the mode and remembers it.
   *
   * The write deliberately sits here rather than inside a `setMode` updater callback:
   * React invokes updaters twice under StrictMode, and a `localStorage` write is a side
   * effect that has no business running during render.
   */
  const persistMode = useCallback((next: ToolStripMode) => {
    setMode(next);
    try {
      window.localStorage.setItem(TOOL_STRIP_MODE_STORAGE_KEY, next);
    } catch {
      // Non-fatal: the mode just will not survive a reload.
    }
  }, []);

  const confirmComplete = useCallback(async () => {
    if (!taskEmbed?.id || ending || !endIntent) {
      setConfirmCompleteOpen(false);
      return;
    }
    const confirmIntent = endIntent;
    setCompleteError(null);
    setCompleting(true);
    setConfirmCompleteOpen(false);
    try {
      // Task completion snapshots and sleeps resumable sessions server-side.
      // Destructive workspace deletion belongs only to the explicit archive/delete flow.
      // A task that never started can only be cancelled, which retires its queued run.
      await updateProjectTaskStatus(projectId, taskEmbed.id, { toStatus: confirmIntent });
      // Reset before the callback so the button is not stuck in "Completing..." if the
      // parent's refresh is slower than expected.
      setSettledStatus(taskEmbed.status ?? null);
      setCompleting(false);
      onSessionMutated?.();
    } catch (err) {
      console.error(`Failed to set task ${confirmIntent}:`, err);
      setCompleteError(
        err instanceof Error
          ? err.message
          : confirmIntent === 'cancelled'
            ? 'Failed to cancel task'
            : 'Failed to complete task'
      );
      setCompleting(false);
    }
  }, [projectId, taskEmbed?.id, taskEmbed?.status, ending, endIntent, onSessionMutated]);

  // Memoized: an inline array would hand the rail a new prop identity on every poll
  // tick, remounting the whole strip mid-interaction (rule 64).
  const actions = useMemo<SessionToolAction[]>(() => {
    if (!session) return [];
    return buildSessionToolActions({
      session,
      sessionState,
      taskEmbed,
      reportEnabled,
      unresolvedCommentCount,
      needsAttentionCommentCount,
      relatedCount,
      relatedCountIsLowerBound,
      hasFilesHandler: !!onOpenFiles,
      hasGitHandler: !!onOpenGit,
      hasTimelineHandler: !!onOpenTimeline,
      hasResourcesHandler: !!onOpenResources,
      hasAutomationHandler: !!onOpenAutomation,
      hasCommandsHandler: hasCommands,
      commandsNeedYou,
      hasReceiptHandler: !!onOpenReceipt,
      hasRelatedHandler: !!onOpenRelated,
      hasCommentsHandler: !!onOpenComments,
      hasRetryHandler: !!onRetry,
      hasForkHandler: !!onFork,
      hasShareHandler: !!onOpenShare,
      sharedWithCount,
      canManageShare,
      canBrowseWorkspace,
      completing: ending,
      detailsExpanded,
    });
  }, [
    session,
    sessionState,
    taskEmbed,
    reportEnabled,
    unresolvedCommentCount,
    needsAttentionCommentCount,
    relatedCount,
    relatedCountIsLowerBound,
    onOpenFiles,
    onOpenGit,
    onOpenTimeline,
    onOpenResources,
    onOpenAutomation,
    hasCommands,
    commandsNeedYou,
    onOpenReceipt,
    onOpenRelated,
    onOpenComments,
    onRetry,
    onFork,
    onOpenShare,
    sharedWithCount,
    canManageShare,
    canBrowseWorkspace,
    ending,
    detailsExpanded,
  ]);

  const selectTool = useCallback(
    (id: SessionToolId) => {
      switch (id) {
        case 'files':
          onOpenFiles?.();
          break;
        case 'git':
          onOpenGit?.();
          break;
        case 'timeline':
          onOpenTimeline?.();
          break;
        case 'resources':
          onOpenResources?.();
          break;
        case 'automation':
          onOpenAutomation?.();
          break;
        case 'commands':
          setCommandsOpen(true);
          break;
        case 'related':
          onOpenRelated?.();
          break;
        case 'receipt':
          onOpenReceipt?.();
          break;
        case 'comments':
          onOpenComments?.();
          break;
        case 'share':
          onOpenShare?.();
          break;
        case 'retry':
          onRetry?.();
          break;
        case 'fork':
          onFork?.();
          break;
        case 'report':
          setReportOpen(true);
          break;
        case 'complete':
        case 'cancel':
          setConfirmCompleteOpen(true);
          break;
        case 'details':
          setDetailsExpanded((v) => !v);
          break;
        default:
          // Adding a `SessionToolId` without a case here would otherwise ship a control
          // that silently does nothing when clicked. Assigning to `never` makes it a
          // compile error instead.
          assertNeverToolId(id);
      }
    },
    [
      onOpenFiles,
      onOpenGit,
      onOpenTimeline,
      onOpenResources,
      onOpenAutomation,
      onOpenReceipt,
      onOpenRelated,
      onOpenComments,
      onOpenShare,
      onRetry,
      onFork,
    ]
  );

  const closeReport = useCallback(() => setReportOpen(false), []);
  const closeCommands = useCallback(() => setCommandsOpen(false), []);
  const closeConfirmComplete = useCallback(() => setConfirmCompleteOpen(false), []);
  const dismissCompleteError = useCallback(() => setCompleteError(null), []);

  return {
    mode,
    setMode: persistMode,
    actions,
    selectTool,
    detailsExpanded,
    setDetailsExpanded,
    reportOpen,
    closeReport,
    commandsOpen,
    closeCommands,
    confirmCompleteOpen,
    confirmIntent: endIntent ?? 'completed',
    closeConfirmComplete,
    confirmComplete,
    completeError,
    dismissCompleteError,
  };
}
