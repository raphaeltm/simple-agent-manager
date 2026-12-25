/**
 * Previous and next in a file viewer: the arrow keys and the footer. Shared by the attachment
 * viewer (`AttachmentViewerFrame`) and the Library viewer (`FilePreviewModal`).
 */
import { IconButton } from '@simple-agent-manager/ui';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type RefObject, useEffect } from 'react';

export interface GalleryPaging {
  index: number;
  count: number;
  onNavigate: (index: number) => void;
  /**
   * Past the last file comes the first. Right for the few files of one message; in a whole
   * conversation it would jump the reader from one end to the other, so there the ends stop.
   */
  wrap?: boolean;
}

function step({ index, count, wrap }: GalleryPaging, by: 1 | -1): number | null {
  const next = index + by;
  if (next >= 0 && next < count) return next;
  return wrap ? (next + count) % count : null;
}

/**
 * Arrow keys page only while focus is on the dialog itself (where it lands on open) or on the
 * previous/next buttons. An allow-list, so the scrollable text region, the zoom and wrap
 * toggles, the player and any control added later keep their own arrow keys.
 */
export function useGalleryKeys(
  modalRef: RefObject<HTMLElement | null>,
  paging: GalleryPaging | undefined
) {
  useEffect(() => {
    if (!paging || paging.count < 2) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      const onChrome =
        target === modalRef.current ||
        target === document.body ||
        (target instanceof Element && target.closest('[data-gallery-nav]') !== null);
      if (!onChrome) return;
      const to =
        event.key === 'ArrowLeft'
          ? step(paging, -1)
          : event.key === 'ArrowRight'
            ? step(paging, 1)
            : null;
      if (to !== null) paging.onNavigate(to);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modalRef, paging]);
}

export function GalleryFooter({
  title,
  paging,
  className = '',
}: {
  title: string;
  paging: GalleryPaging;
  className?: string;
}) {
  const previous = step(paging, -1);
  const next = step(paging, 1);
  return (
    <footer className={`flex shrink-0 items-center justify-between ${className}`}>
      <IconButton
        data-gallery-nav=""
        label="Previous attachment"
        icon={<ChevronLeft size={18} />}
        disabled={previous === null}
        onClick={() => previous !== null && paging.onNavigate(previous)}
      />
      <span className="text-xs tabular-nums text-fg-muted" aria-live="polite">
        {/* Paging says which file it landed on, not only its number. */}
        <span className="sr-only">{title}, </span>
        {paging.index + 1} of {paging.count}
      </span>
      <IconButton
        data-gallery-nav=""
        label="Next attachment"
        icon={<ChevronRight size={18} />}
        disabled={next === null}
        onClick={() => next !== null && paging.onNavigate(next)}
      />
    </footer>
  );
}
