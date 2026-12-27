import type { FailureClassification, TaskStatusEvent } from '@simple-agent-manager/shared';
import { classifyFailure } from '@simple-agent-manager/shared';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  ExternalLink,
  XCircle,
} from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { taskEventsQueryOptions } from '../../lib/query-options';
import { useAuth } from '../AuthProvider';
import { CopyableId } from '../project-message-view/CopyableId';
import { buildDebugReport } from './debug-report';
import { TaskLifecycleTimeline } from './TaskLifecycleTimeline';

interface TaskEmbedLike {
  id: string;
  status?: string;
  executionStep?: string | null;
  errorMessage?: string | null;
  taskMode?: string | null;
}

interface FailureCardProps {
  projectId: string;
  taskEmbed: TaskEmbedLike;
  sessionId?: string;
  workspaceId?: string | null;
  nodeId?: string | null;
  recoverable: boolean;
  isSessionCreator?: boolean;
}

function settingsActionFor(code: FailureClassification['code']) {
  switch (code) {
    case 'model-credential-missing':
    case 'model-credential-rejected':
      return { href: '/settings/agents', label: 'Open agent accounts' };
    case 'mcp-auth-required':
      return { href: '/settings/mcp-servers', label: 'Review personal MCP settings' };
    case 'own-machine':
      return { href: '/nodes', label: 'Open your machines' };
    default:
      return null;
  }
}

function ClassificationIcon({ code }: { code: string }) {
  const size = 14;
  if (code === 'cancelled' || code === 'input-expired') return <XCircle size={size} />;
  return <AlertTriangle size={size} />;
}

function getClassificationStyle(classification: FailureClassification) {
  if (!classification.diagnosable) {
    return {
      border: 'var(--sam-color-fg-muted)',
      bg: 'color-mix(in srgb, var(--sam-color-fg-muted) 6%, transparent)',
      fg: 'var(--sam-color-fg-muted)',
      label: 'var(--sam-color-fg-primary)',
    };
  }
  return {
    border: 'var(--sam-color-danger)',
    bg: 'var(--sam-color-danger-tint)',
    fg: 'var(--sam-color-danger-fg)',
    label: 'var(--sam-color-danger-fg)',
  };
}

export function FailureCard({
  projectId,
  taskEmbed,
  sessionId,
  workspaceId,
  nodeId,
  recoverable,
  isSessionCreator = false,
}: FailureCardProps) {
  const { isSuperadmin } = useAuth();
  const queryScope = useQueryScope();
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const eventsQuery = useQuery({
    ...taskEventsQueryOptions(queryScope, projectId, taskEmbed.id, 50),
    enabled: expanded && Boolean(projectId && taskEmbed.id && queryScope),
  });
  const events: TaskStatusEvent[] = useMemo(() => eventsQuery.data ?? [], [eventsQuery.data]);
  const eventsLoading = expanded && eventsQuery.isPending && eventsQuery.data === undefined;
  const eventsError =
    eventsQuery.data === undefined && eventsQuery.error
      ? eventsQuery.error instanceof Error
        ? eventsQuery.error.message
        : 'Failed to load events'
      : null;

  const classification = useMemo(
    () => classifyFailure(taskEmbed.errorMessage ?? '', taskEmbed.executionStep ?? undefined),
    [taskEmbed.errorMessage, taskEmbed.executionStep]
  );

  const style = useMemo(() => getClassificationStyle(classification), [classification]);
  // The session can continue, but "send another message to retry" is wrong when retrying
  // cannot help (for example SAM's AI usage limit).
  const retryInSession = recoverable && classification.retryable;
  // SAM wrote this error for the person it concerns: it already says what happened and what to do.
  const plainMessage =
    classification.code === 'own-machine' ? (taskEmbed.errorMessage ?? null) : null;
  const settingsAction = isSessionCreator ? settingsActionFor(classification.code) : null;

  const handleCopyReport = useCallback(async () => {
    const report = buildDebugReport({
      taskId: taskEmbed.id,
      sessionId,
      workspaceId,
      nodeId,
      projectId,
      status: taskEmbed.status,
      executionStep: taskEmbed.executionStep,
      classificationCode: classification.code,
      errorMessage: taskEmbed.errorMessage,
      events,
    });
    try {
      if (!navigator.clipboard?.writeText) throw new Error('unavailable');
      await navigator.clipboard.writeText(report);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
    setTimeout(() => setCopyState('idle'), 2000);
  }, [taskEmbed, sessionId, workspaceId, nodeId, projectId, classification.code, events]);

  const adminErrorsUrl =
    classification.diagnosable && isSuperadmin
      ? `/admin/errors?${[
          sessionId && `sessionId=${sessionId}`,
          taskEmbed.id && `taskId=${taskEmbed.id}`,
        ]
          .filter(Boolean)
          .join('&')}`
      : null;

  return (
    <div
      data-failure-kind={classification.diagnosable ? 'diagnosable' : 'lifecycle'}
      className="rounded-lg overflow-hidden"
      style={{
        border: `1px solid color-mix(in srgb, ${style.border} 30%, transparent)`,
        backgroundColor: style.bg,
      }}
    >
      {/* Compact summary — always visible */}
      {/* No aria-label here: the accessible name must derive from the full
          content (label, badges, explanation) so screen readers hear it all. */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full text-left px-3 py-2.5 flex items-start gap-2 cursor-pointer bg-transparent border-0 hover:brightness-110 transition-all"
        aria-expanded={expanded}
      >
        <span className="shrink-0 mt-0.5" aria-hidden="true" style={{ color: style.fg }}>
          <ClassificationIcon code={classification.code} />
        </span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs font-semibold" style={{ color: style.label }}>
              {classification.label}
            </span>
            {retryInSession && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-warning-tint text-warning-fg font-medium">
                Recoverable
              </span>
            )}
            {classification.retryable && !recoverable && classification.diagnosable && (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded-full font-medium"
                style={{
                  backgroundColor:
                    'color-mix(in srgb, var(--sam-color-accent-primary) 12%, transparent)',
                  color: 'var(--sam-color-accent-primary)',
                }}
              >
                Retryable
              </span>
            )}
          </div>
          <p
            className="text-[11px] mt-0.5 m-0 leading-snug"
            style={{ color: 'var(--sam-color-fg-secondary)' }}
          >
            {plainMessage ?? classification.explanation}
          </p>
        </div>
        <span className="shrink-0 mt-0.5 text-fg-muted" aria-hidden="true">
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </span>
      </button>

      {/* Expanded detail */}
      {expanded && (
        <div
          className="px-3 pb-3 flex flex-col gap-3"
          style={{ borderTop: `1px solid color-mix(in srgb, ${style.border} 15%, transparent)` }}
        >
          {/* Guidance */}
          {!plainMessage && (
            <div className="flex items-start gap-2 pt-2">
              <span className="text-[10px] font-medium text-fg-muted uppercase shrink-0 mt-px">
                Next step
              </span>
              <p
                className="text-[11px] m-0 leading-snug"
                style={{ color: 'var(--sam-color-fg-primary)' }}
              >
                {classification.guidance}
              </p>
            </div>
          )}
          {settingsAction && (
            <a
              href={settingsAction.href}
              className="inline-flex self-start items-center gap-2 rounded-md border border-border-default px-3 py-2 text-xs font-medium text-accent no-underline hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary"
            >
              {settingsAction.label}
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
          {settingsAction && classification.code === 'mcp-auth-required' && (
            <a
              href={`/projects/${encodeURIComponent(projectId)}/settings/runtime`}
              className="inline-flex self-start items-center gap-2 rounded-md border border-border-default px-3 py-2 text-xs font-medium text-accent no-underline hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary"
            >
              View project MCP settings
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}

          {/* Failure reason */}
          {taskEmbed.errorMessage && !plainMessage && (
            <div className="flex flex-col gap-1">
              <span className="text-[10px] font-medium text-fg-muted uppercase">
                {classification.diagnosable ? 'Error' : 'Reason'}
              </span>
              <pre
                className="text-[11px] font-mono m-0 p-2 rounded-md break-words whitespace-pre-wrap leading-snug"
                style={{
                  overflowWrap: 'anywhere',
                  backgroundColor:
                    'color-mix(in srgb, var(--sam-color-bg-canvas) 60%, transparent)',
                  color: 'var(--sam-color-fg-secondary)',
                  border: '1px solid var(--sam-form-border)',
                }}
              >
                {taskEmbed.errorMessage}
              </pre>
            </div>
          )}

          {/* Execution step */}
          {taskEmbed.executionStep && !plainMessage && (
            <div className="flex items-baseline gap-2">
              <span className="text-[10px] font-medium text-fg-muted uppercase shrink-0">Step</span>
              <span className="text-[11px]" style={{ color: 'var(--sam-color-fg-primary)' }}>
                {taskEmbed.executionStep.replace(/_/g, ' ')}
              </span>
            </div>
          )}

          {/* Lifecycle timeline */}
          <div className="flex flex-col gap-1">
            <span className="text-[10px] font-medium text-fg-muted uppercase">Timeline</span>
            <TaskLifecycleTimeline events={events} loading={eventsLoading} error={eventsError} />
          </div>

          {/* IDs */}
          <div className="flex flex-wrap gap-1.5">
            <CopyableId label="Task" value={taskEmbed.id} />
            {sessionId && <CopyableId label="Session" value={sessionId} />}
            {workspaceId && <CopyableId label="Workspace" value={workspaceId} />}
            {nodeId && <CopyableId label="Node" value={nodeId} />}
          </div>

          {/* Actions */}
          {classification.diagnosable && (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => void handleCopyReport()}
                className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1.5 rounded-md border cursor-pointer transition-colors"
                style={{
                  borderColor: 'var(--sam-form-border)',
                  backgroundColor: 'var(--sam-form-bg)',
                  color:
                    copyState === 'copied'
                      ? 'var(--sam-color-success)'
                      : 'var(--sam-color-fg-primary)',
                }}
                aria-live="polite"
              >
                {copyState === 'copied' ? (
                  <>
                    <CheckCircle2 size={12} /> Copied
                  </>
                ) : copyState === 'failed' ? (
                  <>
                    <ClipboardCopy size={12} /> Copy failed
                  </>
                ) : (
                  <>
                    <ClipboardCopy size={12} /> Copy debug report
                  </>
                )}
              </button>

              {adminErrorsUrl && (
                <a
                  href={adminErrorsUrl}
                  className="inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1.5 rounded-md border transition-colors no-underline"
                  style={{
                    borderColor: 'var(--sam-form-border)',
                    backgroundColor: 'var(--sam-form-bg)',
                    color: 'var(--sam-color-accent-primary)',
                  }}
                >
                  <ExternalLink size={12} />
                  View in admin errors
                </a>
              )}
            </div>
          )}

          {/* Recoverable guidance */}
          {retryInSession && (
            <p className="text-[11px] m-0 leading-snug text-fg-muted italic">
              This session is still active. Send another message to retry — your workspace is
              preserved.
            </p>
          )}
          {recoverable && !classification.retryable && (
            <p className="text-[11px] m-0 leading-snug text-fg-muted italic">
              This session is still open. Fix the cause above, then send a message — your workspace
              is preserved.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
