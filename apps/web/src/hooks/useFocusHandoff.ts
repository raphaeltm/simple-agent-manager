import { type RefObject, useEffect, useRef } from 'react';

/**
 * Keyboard and screen-reader focus for a form that opens in the page instead of in a dialog.
 */

/** Focuses the element when it appears and each time `step` changes. Give it `tabIndex={-1}`. */
export function useFocusOnStep<T extends HTMLElement>(step: string): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [step]);
  return ref;
}

/** Puts the focus back on the button that opened the form once the form has closed. */
export function useReturnFocus<T extends HTMLElement>(open: boolean): RefObject<T | null> {
  const ref = useRef<T>(null);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) ref.current?.focus();
    wasOpen.current = open;
  }, [open]);
  return ref;
}
