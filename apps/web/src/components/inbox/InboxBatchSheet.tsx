import { useModalInteraction } from '@simple-agent-manager/ui';
import { type ReactNode, useRef } from 'react';
import { createPortal } from 'react-dom';

/**
 * A bottom sheet for the Inbox's batch tools on a phone (filters, the selection). Portaled to
 * the body so no pane can trap or clip it. A real modal: focus moves into it and is kept there,
 * the page behind is inert and does not scroll, Escape and the backdrop close it, and focus goes
 * back to what opened it.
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
  const sheetRef = useRef<HTMLDivElement>(null);
  useModalInteraction({
    enabled: open,
    modalRef: sheetRef,
    onEscape: onClose,
    restoreFocus: true,
    lockScroll: true,
    isolateBackground: true,
  });
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col justify-end" data-sam-modal-root="">
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Close ${label.toLowerCase()}`}
        onClick={onClose}
        className="absolute inset-0 cursor-default border-0 bg-black/50"
      />
      <div
        ref={sheetRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="sam-glass sam-glass-rim sam-glass-live relative flex max-h-[85dvh] flex-col rounded-t-[var(--sam-radius-pane)] pb-[env(safe-area-inset-bottom)] outline-none"
      >
        {children}
      </div>
    </div>,
    document.body
  );
}
