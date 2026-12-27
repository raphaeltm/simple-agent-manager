/**
 * The first lines of a markdown file under its card, with a fade. The chat's document card
 * shows it; a card in the inbox does not (the conversation is the text there).
 */
import { useEffect, useRef, useState } from 'react';

import { positiveIntEnv } from '../../lib/positive-int-env';
import { useRequestsHeld } from '../../lib/request-gate';

/** Timeout for the snippet's read (ms). Override via VITE_DOC_CARD_MD_FETCH_TIMEOUT_MS. */
export const DEFAULT_DOC_CARD_MD_FETCH_TIMEOUT_MS = 15_000;
const MD_FETCH_TIMEOUT_MS = positiveIntEnv(
  import.meta.env.VITE_DOC_CARD_MD_FETCH_TIMEOUT_MS,
  DEFAULT_DOC_CARD_MD_FETCH_TIMEOUT_MS
);

/**
 * `previewUrl` is the Library preview of a markdown file within the inline ceiling. Renders
 * nothing until the text arrives, and nothing if it never does. A 404 means the file was
 * deleted: `onGone`.
 */
export function MarkdownSnippet({
  previewUrl,
  onGone,
}: {
  previewUrl: string;
  onGone?: () => void;
}) {
  const [loaded, setLoaded] = useState<{ from: string; text: string } | null>(null);
  // The newest callback without making it a reason to read the file again.
  const onGoneRef = useRef(onGone);
  useEffect(() => {
    onGoneRef.current = onGone;
  });

  // Only visible and near-visible cards mount (the chat list is virtualized), so this is lazy.
  // While requests are held the read would only use up its timeout.
  const requestsHeld = useRequestsHeld();
  useEffect(() => {
    if (requestsHeld) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MD_FETCH_TIMEOUT_MS);
    fetch(previewUrl, { credentials: 'include', signal: controller.signal })
      .then((response) => {
        if (response.status === 404) {
          onGoneRef.current?.();
          return null;
        }
        if (!response.ok) throw new Error(`preview ${response.status}`);
        return response.text();
      })
      .then((text) => {
        if (text !== null && !controller.signal.aborted) setLoaded({ from: previewUrl, text });
      })
      .catch(() => {
        // Network or timeout: the card stays without its snippet.
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [previewUrl, requestsHeld]);

  if (!loaded || loaded.from !== previewUrl) return null;
  return (
    <div className="relative max-h-32 overflow-hidden rounded-md bg-surface-inset px-3 py-2">
      {/* aria-hidden: decorative. The control's name ("Open <file>") names the card, and the
          whole document is in the preview. */}
      <pre
        aria-hidden="true"
        className="m-0 font-sans text-xs leading-relaxed break-words whitespace-pre-wrap text-fg-secondary"
      >
        {loaded.text}
      </pre>
      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 h-8"
        style={{
          background: 'linear-gradient(to bottom, transparent, var(--sam-glass-bg-surface))',
        }}
        aria-hidden="true"
      />
    </div>
  );
}
