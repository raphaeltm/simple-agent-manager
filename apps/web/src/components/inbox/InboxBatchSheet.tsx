import { useModalInteraction } from '@simple-agent-manager/ui';
import { type ReactNode, useRef } from 'react';
import { createPortal } from 'react-dom';

/**
 * A bottom sheet for the Inbox's tools on a phone (filters, the selection, an item's files).
 * Portaled to the body so no pane can trap or clip it. A real modal: focus moves into it and is
 * kept there, the page behind is inert and does not scroll, Escape and the backdrop close it, and
 * focus goes back to what opened it. With `side`, it is a panel at the right edge from 768px.
 */
export function InboxBatchSheet({
  open,
  onClose,
  label,
  side = false,
  testId,
  children,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  /** From 768px, a panel at the right edge instead of a sheet across the bottom. */
  side?: boolean;
  testId?: string;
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
    <div
      className={`fixed inset-0 z-50 flex flex-col justify-end ${side ? 'md:flex-row md:items-stretch md:p-4' : ''}`}
      data-sam-modal-root=""
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Close ${label.toLowerCase()}`}
        onClick={onClose}
        className={`absolute inset-0 cursor-default border-0 bg-black/50 ${side ? 'md:bg-black/25' : ''}`}
      />
      <div
        ref={sheetRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-testid={testId}
        className={`sam-glass sam-glass-rim sam-glass-live relative flex max-h-[85dvh] min-w-0 flex-col rounded-t-[var(--sam-radius-pane)] pb-[env(safe-area-inset-bottom)] outline-none ${side ? 'md:max-h-none md:w-[400px] md:rounded-[var(--sam-radius-pane)] md:pb-0' : ''}`}
      >
        {children}
      </div>
    </div>,
    document.body
  );
}
