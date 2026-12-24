import { type RefObject, useLayoutEffect, useState } from 'react';

/** The slot of the ask itself, which holds the controls until the agent's first later turn. */
export const ASK_CONTROLS_SLOT = 'ask';

/**
 * One element that holds the answer controls for the whole life of the item view. The thread
 * renders the controls into it once (a portal) and this hook moves the element under the newest
 * agent turn (`[data-controls-slot]`), so a response or an edit that arrives while the reader is
 * answering moves the controls without remounting them: a picked option, a half-typed answer and
 * an answer being sent all survive. Rendering the controls inside each turn instead would mount a
 * fresh set on every arrival.
 */
export function useAnswerControlsHost(
  threadRef: RefObject<HTMLElement | null>,
  /** The slot to sit in, or null when the item has no answer controls. */
  slotKey: string | null
): HTMLElement {
  const [host] = useState(() => {
    const element = document.createElement('div');
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', 'Answer the agent');
    element.dataset.testid = 'inbox-answer-controls';
    element.className = 'min-w-0 pt-0.5';
    return element;
  });
  useLayoutEffect(() => {
    if (slotKey === null) {
      host.remove();
      return;
    }
    const slots = threadRef.current?.querySelectorAll<HTMLElement>('[data-controls-slot]') ?? [];
    for (const slot of slots) {
      if (slot.dataset.controlsSlot !== slotKey) continue;
      if (host.parentElement === slot) return;
      // Moving an element drops focus from anything inside it: put it back.
      const focused = document.activeElement;
      const refocus = focused instanceof HTMLElement && host.contains(focused) ? focused : null;
      slot.appendChild(host);
      refocus?.focus({ preventScroll: true });
      return;
    }
  }, [host, slotKey, threadRef]);
  useLayoutEffect(() => () => host.remove(), [host]);
  return host;
}
