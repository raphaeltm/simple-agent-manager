/**
 * The chat tool rail's "Commands" panel: the commands approved for this chat, any revision
 * waiting for review, and their runs. Loaded on first open (`SessionMessageViewDialogs`).
 */
import { IconButton } from '@simple-agent-manager/ui';
import { RefreshCw, SquareTerminal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { isApprovedCommandsMissing } from '../../lib/query-options';
import { useDialogFocusTrap } from '../chat/useDialogFocusTrap';
import { ConfirmDialog } from '../ConfirmDialog';
import { GlassSheet, GlassSheetHeader } from '../shell/GlassSheet';
import { ApprovedCommandsPanel } from './ApprovedCommandsPanel';
import { approvedCommandsErrorText, useApprovedCommands } from './useApprovedCommands';

export function ApprovedCommandsDrawer({
  projectId,
  sessionId,
  onClose,
}: {
  projectId: string;
  sessionId: string;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const { query, view, act, busy, error, clearError } = useApprovedCommands(projectId, sessionId, {
    drawer: true,
  });
  const confirming = !!revoking && view?.active?.id === revoking && view.canDecide;
  useEffect(() => {
    const opener = document.activeElement;
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  useDialogFocusTrap(panelRef, onClose, !confirming);
  const refreshing = query.isFetching;

  let body;
  if (view) {
    body = (
      <ApprovedCommandsPanel
        view={view}
        busy={busy}
        error={error}
        onAction={act}
        onRevoke={setRevoking}
        onDismissError={clearError}
      />
    );
  } else if (query.error) {
    body = (
      <p role="alert" className="m-0 text-sm text-fg-secondary">
        {isApprovedCommandsMissing(query.error)
          ? 'Approved commands are not available for this chat.'
          : approvedCommandsErrorText(query.error, 'Could not load the commands for this chat.')}
      </p>
    );
  } else {
    body = (
      <p role="status" className="m-0 text-sm text-fg-muted">
        Loading commands…
      </p>
    );
  }

  return (
    <GlassSheet
      label="Commands for this chat"
      panelRef={panelRef}
      onBackdropClick={onClose}
      backdrop="desktop"
      mobile="full"
      widthClassName="w-full md:w-[460px] lg:w-[540px]"
      zClassName="z-50"
      backdropZClassName="z-40"
      animated={false}
      testId="approved-commands-drawer"
    >
      <GlassSheetHeader
        icon={<SquareTerminal size={20} strokeWidth={1.75} />}
        title="Commands"
        onClose={onClose}
        closeLabel="Close commands"
        actions={
          <IconButton
            label={refreshing ? 'Refreshing commands' : 'Refresh commands'}
            icon={
              <RefreshCw
                size={18}
                strokeWidth={1.75}
                className={refreshing ? 'animate-spin motion-reduce:animate-none' : ''}
              />
            }
            disabled={refreshing}
            onClick={() => void query.refetch()}
            showTooltip={false}
          />
        }
      />
      {/* Positioned so absolute descendants (sr-only text) scroll with it (rule 56). */}
      <div className="relative min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-6">{body}</div>
      {confirming && (
        <ConfirmDialog
          isOpen
          onClose={() => setRevoking(null)}
          onConfirm={() => {
            setRevoking(null);
            void act({ action: 'revoke', revisionId: revoking });
          }}
          title="Revoke these commands?"
          message="The agent can no longer request them in this chat. SAM requests cancellation of running work and earlier passes stop counting. You can approve a new revision later."
          confirmLabel="Revoke"
          variant="danger"
        />
      )}
    </GlassSheet>
  );
}
