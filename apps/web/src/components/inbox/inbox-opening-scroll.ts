import { inboxEnvInt } from './inbox-env';

const DEFAULT_INBOX_OPENING_HOLD_MS = 8_000;
/** How long an opened item stays held at its opening turn if the reader never touches it. */
const OPENING_HOLD_MS = inboxEnvInt(
  import.meta.env.VITE_INBOX_OPENING_HOLD_MS,
  DEFAULT_INBOX_OPENING_HOLD_MS
);

/** What a reader does when they take over the scroll position. Focus moves are not in it. */
const HANDS_ON = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * Put `turn` at the top of its scroller and keep it there while the conversation above it is
 * still arriving: file cards and pictures load after the first paint and would push it down.
 * The hold ends the moment the reader touches the page, and after `OPENING_HOLD_MS` whatever
 * happens. Returns the release, which is safe to call more than once.
 */
export function holdOpeningTurn(thread: HTMLElement, turn: HTMLElement): () => void {
  const align = () => turn.scrollIntoView?.({ block: 'start' });
  align();
  if (typeof ResizeObserver === 'undefined') return () => {};
  const observer = new ResizeObserver(align);
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  const release = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const event of HANDS_ON) window.removeEventListener(event, release, true);
  };
  observer.observe(thread);
  for (const event of HANDS_ON)
    window.addEventListener(event, release, { capture: true, passive: true });
  timer = setTimeout(release, OPENING_HOLD_MS);
  return release;
}
