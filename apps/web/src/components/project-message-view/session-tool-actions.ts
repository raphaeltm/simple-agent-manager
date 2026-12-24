import { isExpiredTask } from '@simple-agent-manager/shared';
/**
 * Single source of truth for "which tools does this session expose".
 *
 * These conditions previously lived as nine inline JSX conditions spread across
 * `SessionHeader` — seven inside the collapsed details disclosure and two as unlabeled
 * icons in the title row. Deriving them once means the rail, any future surface, and
 * the tests all agree about what a given session offers (rules 24 / 59).
 */
import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  CheckCircle2,
  Clock,
  Flag,
  FolderOpen,
  GitCompare,
  GitFork,
  Info,
  Link2,
  MessageSquareQuote,
  ReceiptText,
  RotateCcw,
  SquareTerminal,
  Users,
  Workflow,
  XCircle,
} from 'lucide-react';

import type { ChatSessionResponse } from '../../lib/api';
import type { SessionState } from './types';

/**
 * `hidden` still renders a labelled pull-tab, so the strip is always recoverable.
 * The default is `icons`, never `hidden` — defaulting to hidden would recreate the
 * discoverability problem this rail exists to solve.
 */
export type ToolStripMode = 'icons' | 'labels' | 'hidden';

export const TOOL_STRIP_MODES: readonly ToolStripMode[] = ['icons', 'labels', 'hidden'];

export const DEFAULT_TOOL_STRIP_MODE: ToolStripMode = 'icons';

/** Where the user's chosen mode is remembered between sessions. */
export const TOOL_STRIP_MODE_STORAGE_KEY = 'sam-session-tool-strip-mode';

export function isToolStripMode(value: unknown): value is ToolStripMode {
  return typeof value === 'string' && (TOOL_STRIP_MODES as readonly string[]).includes(value);
}

export function nextToolStripMode(mode: ToolStripMode): ToolStripMode {
  const index = (TOOL_STRIP_MODES.indexOf(mode) + 1) % TOOL_STRIP_MODES.length;
  return TOOL_STRIP_MODES[index] ?? DEFAULT_TOOL_STRIP_MODE;
}

export const TOOL_STRIP_MODE_LABEL: Record<ToolStripMode, string> = {
  icons: 'Icons only',
  labels: 'Icons and labels',
  hidden: 'Hidden',
};

/** Groups render with a hairline divider between them. */
export type SessionToolGroup = 'workspace' | 'session' | 'meta';

export type SessionToolId =
  | 'files'
  | 'git'
  | 'timeline'
  | 'resources'
  | 'automation'
  | 'commands'
  | 'related'
  | 'receipt'
  | 'comments'
  | 'share'
  | 'retry'
  | 'fork'
  | 'report'
  | 'complete'
  | 'cancel'
  | 'details';

export interface SessionToolAction {
  id: SessionToolId;
  label: string;
  /**
   * Full sentence used for both `title` and `aria-label`. In icon-only mode the glyph
   * is the entire visible affordance, so the accessible name has to carry the meaning.
   */
  hint: string;
  icon: LucideIcon;
  group: SessionToolGroup;
  tone?: 'default' | 'success';
  /** Unresolved comment count — a dot in icon mode, a number in label mode. */
  badge?: number;
  /**
   * Renders the badge as "N+". Set when the server could only establish a minimum count
   * (`CappedList.totalIsLowerBound`), so a bare number would assert what it declined to claim.
   */
  badgeIsLowerBound?: boolean;
  /**
   * Amber-tints the badge, matching the header chip's "N needs you" treatment. Without
   * it the two surfaces disagreed about urgency for the same session.
   */
  badgeNeedsAttention?: boolean;
  disabled?: boolean;
  /**
   * Present on actions that toggle a disclosure, rendered as `aria-expanded`. The
   * accessible NAME stays stable while this changes — screen readers announce the
   * state from the attribute, so varying both is redundant.
   */
  expanded?: boolean;
}

export interface BuildSessionToolActionsInput {
  session: ChatSessionResponse;
  sessionState: SessionState;
  taskEmbed: ChatSessionResponse['task'] | null;
  /** From `getReportIssueConfig()` — null while the config is still loading. */
  reportEnabled: boolean | null;
  unresolvedCommentCount: number;
  /** Subset of the above whose last activity came from someone else. */
  needsAttentionCommentCount?: number;
  /** Ideas, files and pull requests this chat is related to — the Related badge. */
  relatedCount?: number;
  /** True when `relatedCount` is a minimum, so the badge reads "N+". */
  relatedCountIsLowerBound?: boolean;
  /** Handler availability mirrors the old per-button `{onOpenX && ...}` guards. */
  hasFilesHandler: boolean;
  hasGitHandler: boolean;
  hasTimelineHandler: boolean;
  hasResourcesHandler: boolean;
  hasAutomationHandler: boolean;
  /**
   * The chat has approved commands, a revision to review, or runs (the server view says so).
   * Absent until that view loads, and on installations where the feature is off.
   */
  hasCommandsHandler?: boolean;
  /** A pending command revision this viewer decides: the Commands badge turns amber. */
  commandsNeedYou?: boolean;
  hasRelatedHandler: boolean;
  /** The Run receipt (Insights slice R); offered only for a task-backed chat. */
  hasReceiptHandler?: boolean;
  hasCommentsHandler: boolean;
  hasRetryHandler: boolean;
  hasForkHandler: boolean;
  hasShareHandler?: boolean;
  /** People the session is shared with — the Share badge. */
  sharedWithCount?: number;
  /**
   * Whether this viewer can add or remove people (owner and grantees). Everyone else can only
   * see who has access, so their hint must not invite them to share.
   */
  canManageShare?: boolean;
  /**
   * Files/Git: the owner, and teammates the session is shared with (their reads are limited to
   * the repository folder). Other members do not get them.
   */
  canBrowseWorkspace?: boolean;
  /** True while a mark-complete request is in flight. */
  completing?: boolean;
  /** Drives `aria-expanded` on the Details action. */
  detailsExpanded?: boolean;
}

/**
 * What a group builder returns: an action minus its `group`, which is stamped on by
 * `withGroup` at the one place the grouping is decided.
 *
 * Hardcoding `group` on each action literal meant a copy-pasted block could claim a group
 * that contradicted the helper it lived in — and since `SessionToolRail` partitions on that
 * field rather than on position, a stray `group: 'meta'` would silently relocate an action
 * into the pinned footer. Omitting it here makes that unrepresentable.
 */
type SessionToolSpec = Omit<SessionToolAction, 'group'>;

/** Stamps one group onto every spec a builder produced. */
function withGroup(group: SessionToolGroup, specs: SessionToolSpec[]): SessionToolAction[] {
  return specs.map((spec) => ({ ...spec, group }));
}

/**
 * Related tool hint.
 *
 * Names the three things it lists, because in icon-only mode a chain-link glyph is the whole
 * affordance and "Related" alone does not say related to what.
 */
function buildRelatedHint(count: number, isLowerBound: boolean): string {
  const base = 'See the ideas, files and pull requests related to this chat';
  if (count <= 0) return base;
  const noun = count === 1 && !isLowerBound ? 'item' : 'items';
  return `${base} — ${count}${isLowerBound ? ' or more' : ''} ${noun}`;
}

/** Comment tool hint — attention outranks a plain unresolved count. */
function buildCommentsHint(needsAttentionCount: number, unresolvedCount: number): string {
  if (needsAttentionCount > 0) {
    return `Open comment threads — ${needsAttentionCount} needs you`;
  }
  if (unresolvedCount > 0) {
    return `Open comment threads — ${unresolvedCount} unresolved`;
  }
  return 'Open comment threads on this session';
}

/** Tools that act on the workspace or the conversation's history. */
function buildWorkspaceGroup(input: BuildSessionToolActionsInput): SessionToolSpec[] {
  const {
    session,
    sessionState,
    unresolvedCommentCount,
    needsAttentionCommentCount = 0,
    hasFilesHandler,
    hasGitHandler,
    hasTimelineHandler,
    hasResourcesHandler,
    hasAutomationHandler,
    hasCommandsHandler = false,
    commandsNeedYou = false,
    hasRelatedHandler,
    hasCommentsHandler,
    canBrowseWorkspace = true,
    relatedCount = 0,
    relatedCountIsLowerBound = false,
  } = input;

  const actions: SessionToolSpec[] = [];

  // Files / Git / Workspace need a live workspace to act on.
  if (session.workspaceId && sessionState === 'active' && canBrowseWorkspace) {
    if (hasFilesHandler) {
      actions.push({
        id: 'files',
        label: 'Files',
        hint: 'Browse workspace files',
        icon: FolderOpen,
      });
    }
    if (hasGitHandler) {
      actions.push({
        id: 'git',
        label: 'Git',
        hint: 'Review uncommitted changes',
        icon: GitCompare,
      });
    }
  }

  if (hasTimelineHandler) {
    actions.push({
      id: 'timeline',
      label: 'Timeline',
      hint: 'Jump through session history',
      icon: Clock,
    });
  }

  /*
   * Related sits beside Timeline on purpose: Timeline answers "what happened in this chat"
   * and Related answers "what this chat is connected to". Both are always present and both
   * are reading surfaces, so they belong together and above the operational tools.
   *
   * It is offered even with nothing linked — the panel's empty state is how someone learns the
   * feature exists, and hiding the tool until a link happens would make it undiscoverable on
   * exactly the chats where a user might want to create one.
   */
  if (hasRelatedHandler) {
    actions.push({
      id: 'related',
      label: 'Related',
      hint: buildRelatedHint(relatedCount, relatedCountIsLowerBound),
      icon: Link2,
      badge: relatedCount > 0 ? relatedCount : undefined,
      badgeIsLowerBound: relatedCountIsLowerBound,
    });
  }

  if (hasResourcesHandler) {
    actions.push({
      id: 'resources',
      label: 'Resources',
      hint: 'Inspect session CPU, memory, I/O and tool-window correlation',
      icon: Activity,
    });
  }

  if (hasAutomationHandler) {
    actions.push({
      id: 'automation',
      label: 'Automation',
      hint: 'What this chat waits for, and reminders',
      icon: Workflow,
    });
  }

  // Beside Automation: both are about what runs for this chat without a person typing.
  if (hasCommandsHandler) {
    actions.push({
      id: 'commands',
      label: 'Commands',
      hint: commandsNeedYou
        ? 'Approved commands — a revision is waiting for your review'
        : 'Approved commands, their status and runs',
      icon: SquareTerminal,
      badge: commandsNeedYou ? 1 : undefined,
      badgeNeedsAttention: commandsNeedYou,
    });
  }

  if (hasCommentsHandler) {
    actions.push({
      id: 'comments',
      label: 'Comments',
      hint: buildCommentsHint(needsAttentionCommentCount, unresolvedCommentCount),
      icon: MessageSquareQuote,
      badge: unresolvedCommentCount > 0 ? unresolvedCommentCount : undefined,
      badgeNeedsAttention: needsAttentionCommentCount > 0,
    });
  }

  return actions;
}

function buildShareHint(sharedWithCount: number, canManageShare: boolean): string {
  if (sharedWithCount === 0) {
    return canManageShare ? 'Share chat access with a teammate' : 'See who has access to this chat';
  }
  const people = `${sharedWithCount} ${sharedWithCount === 1 ? 'person' : 'people'}`;
  return canManageShare
    ? `Shared with ${people} — manage chat access`
    : `Shared with ${people} — see who has access`;
}

/** Tools that act on the task behind the session. */
function buildSessionGroup(input: BuildSessionToolActionsInput): SessionToolSpec[] {
  const { session, taskEmbed, hasRetryHandler, hasForkHandler } = input;
  const { hasShareHandler = false, sharedWithCount = 0, canManageShare = false } = input;
  const actions: SessionToolSpec[] = [];

  if (hasShareHandler) {
    actions.push({
      id: 'share',
      label: 'Share',
      hint: buildShareHint(sharedWithCount, canManageShare),
      icon: Users,
      badge: sharedWithCount > 0 ? sharedWithCount : undefined,
    });
  }

  // Retry / Fork act on the task, so they only exist when there is one.
  //
  // `taskEmbed` is the signal Complete already gates on, and the one the WebSocket delta
  // path keeps current. The pre-refactor header read `session.task?.id ?? session.taskId`
  // here and `taskEmbed` for Complete — two signals answering the same question, which
  // could disagree. Consolidating the conditions is the point of this function, so both
  // now read `taskEmbed`, falling back to the session fields only when the embed has not
  // arrived yet (the detail response populates it, list responses do not).
  const hasTask = !!(taskEmbed?.id ?? session.task?.id ?? session.taskId);
  // The receipt reads the task's run, so like Retry and Fork it exists only with a task. It is
  // offered while the run is live too: it then shows the time so far.
  if (hasTask && input.hasReceiptHandler) {
    actions.push({
      id: 'receipt',
      label: 'Receipt',
      hint: 'Run receipt: where the time went, the outcome and what slowed it down',
      icon: ReceiptText,
    });
  }
  if (hasTask) {
    if (hasRetryHandler && !isExpiredTask(taskEmbed ?? session.task)) {
      actions.push({
        id: 'retry',
        label: 'Retry',
        hint: 'Retry — re-run this task',
        icon: RotateCcw,
      });
    }
    if (hasForkHandler) {
      actions.push({
        id: 'fork',
        label: 'Fork',
        hint: 'Fork — start a new task from this session',
        icon: GitFork,
      });
    }
  }

  return actions;
}

/**
 * How the rail can end this task. A task that has never started (draft, ready, queued,
 * delegated) cannot be completed (`apps/api/src/services/task-status.ts`), only cancelled,
 * which also stops a queued run from spawning later. Started tasks are completed.
 */
export function taskEndIntent(status: string | undefined): 'completed' | 'cancelled' | null {
  switch (status) {
    case 'in_progress':
    case 'sleeping':
      return 'completed';
    case 'draft':
    case 'ready':
    case 'queued':
    case 'delegated':
      return 'cancelled';
    default:
      return null;
  }
}

/** Cross-cutting tools, pinned to the bottom of the rail. */
function buildMetaGroup(input: BuildSessionToolActionsInput): SessionToolSpec[] {
  const { taskEmbed, reportEnabled, completing = false, detailsExpanded = false } = input;
  const actions: SessionToolSpec[] = [];

  if (reportEnabled) {
    actions.push({
      id: 'report',
      label: 'Report',
      hint: 'Report an issue with this session',
      icon: Flag,
    });
  }

  const endIntent = taskEndIntent(taskEmbed?.id ? taskEmbed.status : undefined);
  if (endIntent === 'completed') {
    actions.push({
      id: 'complete',
      label: completing ? 'Completing...' : 'Complete',
      hint: 'Mark this task complete',
      icon: CheckCircle2,
      tone: 'success',
      disabled: completing,
    });
  } else if (endIntent === 'cancelled') {
    actions.push({
      id: 'cancel',
      label: completing ? 'Cancelling...' : 'Cancel task',
      hint: 'Cancel this task before it starts',
      icon: XCircle,
      disabled: completing,
    });
  }

  // The old chevron's job, given a name and an icon.
  actions.push({
    id: 'details',
    label: 'Details',
    hint: 'Show session details, IDs and infrastructure',
    icon: Info,
    expanded: detailsExpanded,
  });

  return actions;
}

/**
 * The single source of truth for "which tools does this session expose".
 *
 * Replaces the nine inline JSX conditions the header used to carry (rules 24 / 59), so the
 * rail, the tests, and any future surface all answer that question the same way.
 *
 * On ordering: `SessionToolRail` pins the `meta` group to a non-scrolling footer by
 * FILTERING on `action.group`, not by position — so moving the `meta` spread here would
 * render identically. The concat order is load-bearing only for the workspace → session
 * sequence, and `isToolGroupStart` draws its divider over the already-meta-filtered list,
 * so workspace → session is the only boundary it can ever see in production.
 */
export function buildSessionToolActions(input: BuildSessionToolActionsInput): SessionToolAction[] {
  return [
    ...withGroup('workspace', buildWorkspaceGroup(input)),
    ...withGroup('session', buildSessionGroup(input)),
    ...withGroup('meta', buildMetaGroup(input)),
  ];
}

/** True where `actions[index]` starts a new group, so a divider is drawn before it. */
export function isToolGroupStart(actions: SessionToolAction[], index: number): boolean {
  const current = actions[index];
  const previous = actions[index - 1];
  return !!current && !!previous && current.group !== previous.group;
}
