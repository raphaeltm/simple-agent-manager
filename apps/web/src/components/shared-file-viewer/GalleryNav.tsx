/**
 * Previous and next in a file viewer: the arrow keys and the footer. Shared by the attachment
 * viewer (`AttachmentViewerFrame`) and the Library viewer (`FilePreviewModal`).
 */
import { IconButton } from '@simple-agent-manager/ui';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type RefObject, useEffect, useId, useMemo, useState } from 'react';

export type GallerySide = 'previous' | 'next';

export interface GalleryPaging {
  index: number;
  count: number;
  /** There may be files that are not counted yet: "3 of 9+". */
  more?: boolean;
  /**
   * One file on or back. The owner stops it at the ends, not the viewer: with two quick presses
   * the file on screen is one behind the file already asked for.
   */
  onStep: (by: 1 | -1) => void;
  /**
   * Past the last file comes the first. Right for the few files of one message; in a whole
   * conversation it would jump the reader from one end to the other, so there the ends stop.
   */
  wrap?: boolean;
  /**
   * Which of the two buttons has focus, kept by the caller. Set it where paging opens a new
   * viewer for the next file: that viewer puts focus back on the button, so a keyboard user can
   * press it again.
   */
  navFocus?: RefObject<GallerySide | null>;
}

function canStep({ index, count, wrap }: GalleryPaging, by: 1 | -1): boolean {
  const next = index + by;
  return wrap === true || (next >= 0 && next < count);
}

/** Whether there is a place to show: other files, or turns that may hold some ("1 of 1+"). */
export function hasGalleryPlace(paging: GalleryPaging | undefined): paging is GalleryPaging {
  return paging !== undefined && (paging.count > 1 || paging.more === true);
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
  // After the viewer's own effect has put focus on the dialog: call this hook below that one.
  const navFocus = paging?.navFocus;
  useEffect(() => {
    const modal = modalRef.current;
    if (!modal || !navFocus) return;
    if (navFocus.current)
      modal.querySelector<HTMLElement>(`[data-gallery-nav="${navFocus.current}"]`)?.focus();
    const track = (event: FocusEvent) => {
      const nav = (event.target as Element).closest<HTMLElement>('[data-gallery-nav]');
      navFocus.current = nav ? (nav.dataset.galleryNav as GallerySide) : null;
    };
    modal.addEventListener('focusin', track);
    return () => modal.removeEventListener('focusin', track);
  }, [modalRef, navFocus]);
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
      if (event.key === 'ArrowLeft') paging.onStep(-1);
      else if (event.key === 'ArrowRight') paging.onStep(1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modalRef, paging]);
}

/** What ends a hold's notice: the reader is doing something about it, or about something else. */
const RESUMES = ['input', 'keydown', 'pointerdown'] as const;

/**
 * Paging that never throws away typing: another file opens a fresh viewer, so while a comment or
 * reply in this one is half-written the reader is taken back to it instead. Escape keeps the same
 * promise (`FilePreviewModal`).
 */
export function useHoldForUnsentText(
  modalRef: RefObject<HTMLElement | null>,
  paging: GalleryPaging | undefined
): { heldPaging: GalleryPaging | undefined; holding: boolean } {
  const [holding, setHolding] = useState(false);
  const heldPaging = useMemo<GalleryPaging | undefined>(
    () =>
      paging && {
        ...paging,
        onStep: (by) => {
          const fields = modalRef.current?.querySelectorAll('textarea') ?? [];
          const unsent = [...fields].find(
            (field) => field.value.trim() !== '' || field.dataset.dictating !== undefined
          );
          if (!unsent) {
            paging.onStep(by);
            return;
          }
          if (!canStep(paging, by)) return;
          setHolding(true);
          unsent.focus();
        },
      },
    [modalRef, paging]
  );
  useEffect(() => {
    const modal = modalRef.current;
    if (!holding || !modal) return;
    const resume = () => setHolding(false);
    for (const type of RESUMES) modal.addEventListener(type, resume);
    return () => {
      for (const type of RESUMES) modal.removeEventListener(type, resume);
    };
  }, [holding, modalRef]);
  return { heldPaging, holding };
}

const NAV_END = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-55';

export function GalleryFooter({
  title,
  paging,
  notice,
  positionId,
  className = '',
}: {
  title: string;
  paging: GalleryPaging;
  /** Why the last press did not page (`useHoldForUnsentText`). */
  notice?: string;
  /** Id for "3 of 9", for a dialog that is described by it. */
  positionId?: string;
  className?: string;
}) {
  const ownId = useId();
  const position = positionId ?? ownId;
  return (
    <footer className={`flex shrink-0 items-center justify-between ${className}`}>
      <IconButton
        data-gallery-nav="previous"
        label="Previous attachment"
        icon={<ChevronLeft size={18} />}
        // Not `disabled`: at the end it would drop the focus of whoever just pressed it.
        aria-disabled={!canStep(paging, -1)}
        aria-describedby={position}
        className={NAV_END}
        onClick={() => paging.onStep(-1)}
      />
      <div className="flex min-w-0 flex-col items-center px-2 text-center text-xs text-fg-muted">
        <span className="tabular-nums" aria-live="polite">
          {/* Paging says which file it landed on, not only its number. */}
          <span className="sr-only">{title}, </span>
          <span id={position}>
            {paging.index + 1} of {paging.count}
            {paging.more && '+'}
          </span>
        </span>
        <span role="status" className="text-warning-fg">
          {notice}
        </span>
      </div>
      <IconButton
        data-gallery-nav="next"
        label="Next attachment"
        icon={<ChevronRight size={18} />}
        aria-disabled={!canStep(paging, 1)}
        aria-describedby={position}
        className={NAV_END}
        onClick={() => paging.onStep(1)}
      />
    </footer>
  );
}
