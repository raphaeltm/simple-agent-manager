/**
 * The frame around one attachment in a viewer: full screen on a phone, centred on a desktop,
 * with the file's name and facts, a close button, and previous/next when there are several.
 * The composer's preview (a local file) and the viewer for a sent attachment (a stored file)
 * put their own body and actions in it.
 */
import { IconButton, paneClassName, useModalInteraction } from '@simple-agent-manager/ui';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface AttachmentViewerFrameProps {
  /** What the file is called in the header. */
  title: string;
  /** The full name, shown on hover when the title is shortened or replaced. */
  titleTooltip?: string;
  /** One line under the title: type and size. */
  meta: string;
  /** Buttons before Close (remove, download). */
  actions?: ReactNode;
  /** A line between the header and the body (an upload's state, a failure). */
  notice?: ReactNode;
  index: number;
  count: number;
  onNavigate: (index: number) => void;
  onClose: () => void;
  testId?: string;
  children: ReactNode;
}

export function AttachmentViewerFrame({
  title,
  titleTooltip,
  meta,
  actions,
  notice,
  index,
  count,
  onNavigate,
  onClose,
  testId = 'attachment-preview',
  children,
}: AttachmentViewerFrameProps) {
  const modalRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useModalInteraction({ enabled: true, modalRef, onEscape: onClose });

  // Arrow keys page through attachments only while focus is on the dialog itself (where it lands
  // on open) or on the previous/next buttons. An allow-list, so the scrollable text region, the
  // zoom and wrap toggles, the player and any control added later keep their own arrow keys.
  useEffect(() => {
    if (count < 2) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      const onChrome =
        target === modalRef.current ||
        target === document.body ||
        (target instanceof Element && target.closest('[data-gallery-nav]') !== null);
      if (!onChrome) return;
      if (event.key === 'ArrowLeft') onNavigate((index - 1 + count) % count);
      if (event.key === 'ArrowRight') onNavigate((index + 1) % count);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [count, index, onNavigate]);

  return createPortal(
    <div
      ref={modalRef}
      data-sam-modal-root=""
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="fixed inset-0 z-dialog-backdrop flex items-stretch justify-center sm:items-center sm:p-8"
    >
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- scrim; Escape closes */}
      <div className="fixed inset-0 bg-[rgb(0_0_0/0.5)] backdrop-blur-sm" onClick={onClose} />
      {/* bg-page: a media viewer must be opaque, or the page shows through the glass. */}
      <div
        data-testid={testId}
        className={`${paneClassName('overlay', { rounded: false })} relative flex h-[100dvh] w-full min-w-0 flex-col overflow-hidden bg-page sm:h-[min(820px,calc(100dvh-4rem))] sm:max-w-[960px] sm:rounded-[var(--sam-radius-pane)]`}
      >
        <header className="flex shrink-0 items-start gap-2 border-b border-[var(--sam-hairline)] py-2 pl-4 pr-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
          <div className="min-w-0 flex-1 py-1">
            <h2
              id={titleId}
              title={titleTooltip ?? title}
              className="m-0 line-clamp-2 break-all text-[15px] font-semibold text-fg-primary"
            >
              {title}
            </h2>
            <p className="m-0 mt-0.5 truncate text-xs text-fg-muted">{meta}</p>
          </div>
          {actions}
          <IconButton label="Close preview" icon={<X size={18} />} onClick={onClose} />
        </header>

        {notice}

        {children}

        {count > 1 && (
          <footer className="flex shrink-0 items-center justify-between border-t border-[var(--sam-hairline)] px-2 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]">
            <IconButton
              data-gallery-nav=""
              label="Previous attachment"
              icon={<ChevronLeft size={18} />}
              onClick={() => onNavigate((index - 1 + count) % count)}
            />
            <span className="text-xs tabular-nums text-fg-muted" aria-live="polite">
              {/* Paging says which file it landed on, not only its number. */}
              <span className="sr-only">{title}, </span>
              {index + 1} of {count}
            </span>
            <IconButton
              data-gallery-nav=""
              label="Next attachment"
              icon={<ChevronRight size={18} />}
              onClick={() => onNavigate((index + 1) % count)}
            />
          </footer>
        )}
      </div>
    </div>,
    document.body
  );
}
