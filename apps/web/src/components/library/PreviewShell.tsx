/**
 * The Library viewer's frame around one file with nothing beside it: a header slab, one pane, and
 * previous/next when there are several. The viewer's loading and not-found states
 * (`LibraryFilePreview`) and a file a person sent (`SentFilePreview`) use it, so paging from one
 * kind of file to another keeps the same window.
 */
import { IconButton, paneClassName } from '@simple-agent-manager/ui';
import { X } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';

import { useDialogFocusTrap } from '../chat/useDialogFocusTrap';
import {
  GalleryFooter,
  type GalleryPaging,
  hasGalleryPlace,
  useGalleryKeys,
} from '../shared-file-viewer/GalleryNav';
import { isTopmostPreview, PreviewFrame, type PreviewPresentation } from './PreviewFrame';

export function PreviewShell({
  title,
  meta,
  actions,
  presentation,
  paging,
  onClose,
  testId,
  loaded = true,
  children,
}: Readonly<{
  title: string;
  /** One line under the title: type and size. */
  meta?: string;
  /** Controls before Close. */
  actions?: ReactNode;
  presentation: PreviewPresentation;
  paging?: GalleryPaging;
  onClose: () => void;
  testId: string;
  /** False while there is no file to see yet: the pane is not called its preview. */
  loaded?: boolean;
  children: ReactNode;
}>) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const positionId = useId();

  const isTopmost = useCallback(() => isTopmostPreview(dialogRef.current), []);
  useDialogFocusTrap(dialogRef, onClose, true, isTopmost);
  useGalleryKeys(dialogRef, paging);

  // Hand focus back to the opener on unmount. React runs this cleanup before the next viewer's
  // mount effect, so that viewer records the opener — not this frame — as where focus returns.
  // `useState` captures the opener during the first render, before the trap moves focus.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  // preventScroll: the page may have been scrolled to another file's card meanwhile (paging).
  useEffect(() => () => opener?.focus({ preventScroll: true }), [opener]);

  return (
    <PreviewFrame
      presentation={presentation}
      dialogRef={dialogRef}
      onClose={onClose}
      aria-labelledby={titleId}
      aria-describedby={hasGalleryPlace(paging) ? positionId : undefined}
      data-testid={testId}
    >
      <header
        className={`${paneClassName('slab')} flex shrink-0 items-center gap-1 py-1 pl-3.5 pr-1 md:pl-4`}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-1">
          <h3
            id={titleId}
            title={title}
            className="m-0 line-clamp-3 text-sm leading-snug font-semibold text-fg-primary [overflow-wrap:anywhere] md:line-clamp-2 md:text-[15px]"
          >
            {title}
          </h3>
          {meta && <p className="m-0 truncate text-xs text-fg-muted">{meta}</p>}
        </div>
        {actions}
        <IconButton
          label="Close preview"
          icon={<X size={18} aria-hidden="true" />}
          onClick={onClose}
        />
      </header>
      <section
        aria-label={loaded ? `Preview of ${title}` : undefined}
        className={`${paneClassName('quiet')} relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden`}
      >
        {children}
      </section>
      {hasGalleryPlace(paging) && (
        <GalleryFooter title={title} paging={paging} positionId={positionId} />
      )}
    </PreviewFrame>
  );
}
