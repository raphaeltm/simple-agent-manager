import { useEscapeKey } from '@simple-agent-manager/ui';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * A bottom sheet for the Inbox's batch tools on a phone (filters, the selection). Portaled to
 * the body so no pane's stacking or clipping can trap it; Escape and the backdrop close it.
 */
export function InboxBatchSheet({
  open,
  onClose,
  label,
  children,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  children: ReactNode;
}) {
  useEscapeKey(onClose, open);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      <button
        type="button"
        aria-label={`Close ${label.toLowerCase()}`}
        onClick={onClose}
        className="absolute inset-0 cursor-default border-0 bg-black/50"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="sam-glass sam-glass-rim sam-glass-live relative flex max-h-[85vh] flex-col rounded-t-[var(--sam-radius-pane)]"
      >
        {children}
      </div>
    </div>,
    document.body
  );
}
