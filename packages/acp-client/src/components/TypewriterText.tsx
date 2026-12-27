import { memo, useMemo } from 'react';
import type { Components } from 'react-markdown';
import Markdown from 'react-markdown';

import { useStreamingReveal } from '../hooks/useStreamingReveal';
import { REMARK_PLUGINS } from './markdown-config';

export interface TypewriterTextProps {
  /** The full accumulated text to display. When this grows, new content is animated. */
  text: string;
  /** When false, renders all text instantly (use for historical messages). Default: true. */
  animated?: boolean;
  /** Slowest pace, in milliseconds per character. Default: 10. */
  charDelayMs?: number;
  /** Custom react-markdown component overrides (for code highlighting, file links, etc.). */
  markdownComponents?: Components;
}

/**
 * TypewriterText — types out text that arrives while `animated` is on.
 *
 * Text is revealed in small steps via `useStreamingReveal`, then rendered through
 * `react-markdown` for full markdown support. It adds no wrapper element, so a settled
 * reply has the same DOM as plain `react-markdown`. The reveal itself IS the animation — no
 * imperative DOM manipulation is used, so React's reconciler always owns the DOM tree.
 */
export const TypewriterText = memo(function TypewriterText({
  text,
  animated = true,
  charDelayMs = 10,
  markdownComponents,
}: TypewriterTextProps) {
  const { revealedText, isRevealing } = useStreamingReveal(text, animated, { charDelayMs });

  // A chunk that arrives changes `text` before any of it is shown. Keeping the element skips
  // parsing the whole reply again for the same output.
  const markdown = useMemo(
    () => (
      <Markdown remarkPlugins={REMARK_PLUGINS} components={markdownComponents}>
        {revealedText}
      </Markdown>
    ),
    [revealedText, markdownComponents]
  );

  return (
    <>
      {markdown}
      {isRevealing && <span className="streaming-cursor" aria-hidden="true" />}
    </>
  );
});
