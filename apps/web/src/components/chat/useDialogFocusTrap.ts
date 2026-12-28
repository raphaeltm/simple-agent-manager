import { type RefObject, useEffect } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'details > summary:first-of-type',
  // A player's own controls are tab stops; left out, Tab wraps past it (`useModalInteraction`).
  'audio[controls]',
  'video[controls]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusableElements(panel: HTMLElement): HTMLElement[] {
  // jsdom has no layout. Always check the DOM, then also exclude CSS-hidden
  // controls when the panel has a layout box in the browser.
  const hasLayout = panel.getClientRects().length > 0;
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((element) => {
    if (element.matches(':disabled, input[type="hidden"], [tabindex="-1"]')) return false;
    if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    if (element.closest('details:not([open]) > :not(summary:first-of-type)')) return false;
    return (
      !hasLayout ||
      (element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible')
    );
  });
}

/**
 * Minimal modal-dialog focus management for the slide-over drawers.
 *
 * The drawers already identify themselves as modal dialogs; this supplies the
 * behavioral half by keeping Tab focus inside the active panel and closing on
 * Escape. Pass `enabled: false` while a modal opened from the panel is on top, so Tab and
 * Escape belong to that modal rather than to the panel underneath it. `isActive` is the same gate
 * read at key time, for dialogs that cannot know reactively whether another is above them.
 */
export function useDialogFocusTrap(
  panelRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  enabled = true,
  isActive?: () => boolean
) {
  useEffect(() => {
    const panel = panelRef.current;
    panel?.focus();
  }, [panelRef]);

  useEffect(() => {
    if (!enabled) return;
    // Tab was pressed inside a player that is the last control: the browser moves on to the
    // player's next button, or out of the panel after its last one.
    let leavingPlayer = false;
    const handleFocusIn = (event: FocusEvent) => {
      const panel = panelRef.current;
      if (!leavingPlayer || !panel || (isActive && !isActive())) return;
      leavingPlayer = false;
      if (event.target instanceof Node && !panel.contains(event.target))
        focusableElements(panel)[0]?.focus();
    };
    const handleKey = (event: KeyboardEvent) => {
      leavingPlayer = false;
      if (isActive && !isActive()) return;
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;

      const panel = panelRef.current;
      if (!panel) return;

      const focusable = focusableElements(panel);
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const active = document.activeElement;

      if (!(active instanceof HTMLElement) || !panel.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
        return;
      }

      if (!event.shiftKey && active === last) {
        // While focus is on one of a player's own buttons the active element is the player, so
        // wrapping here would skip them.
        if (active instanceof HTMLMediaElement) {
          leavingPlayer = true;
          return;
        }
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleKey);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      window.removeEventListener('keydown', handleKey);
      document.removeEventListener('focusin', handleFocusIn);
    };
  }, [enabled, isActive, onClose, panelRef]);
}
