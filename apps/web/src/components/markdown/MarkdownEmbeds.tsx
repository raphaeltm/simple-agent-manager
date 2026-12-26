/**
 * Library pictures and videos placed in the text of a message.
 *
 * Only where the text is read inside a `MarkdownEmbedScope` (the inbox): there a markdown image
 * naming a Library file shows that file in place, with its caption, read with the reader's own
 * access. Any other image stays a plain link and is never requested, so reading an inbox item
 * loads nothing from a third party. Outside the scope images render as they always have.
 */
import { createContext, type CSSProperties, type ReactNode, useContext, useMemo } from 'react';
import type { ExtraProps } from 'react-markdown';

import { FILE_CARD_WIDTH } from '../file-card/FileCard';
import { LibraryFileCard } from '../library/LibraryFileCard';
import { libraryEmbedRef, shortLibraryRef } from './markdown-embed-ref';
import { InsideMarkdownLinkContext, MarkdownLink, sanitizeMarkdownHref } from './MarkdownLink';

const EmbedScopeContext = createContext<{ projectId: string } | null>(null);
/** `grid` inside a paragraph of two or more embeds, which share a two-column grid. */
const EmbedShapeContext = createContext<'natural' | 'grid'>('natural');

/** Text under this may place Library files in place. `projectId` is the project being read. */
export function MarkdownEmbedScope({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const scope = useMemo(() => ({ projectId }), [projectId]);
  return <EmbedScopeContext.Provider value={scope}>{children}</EmbedScopeContext.Provider>;
}

export function MarkdownImage({
  src,
  alt,
  title,
}: Readonly<{ src?: string; alt?: string; title?: string }>) {
  const scope = useContext(EmbedScopeContext);
  const shape = useContext(EmbedShapeContext);
  const insideLink = useContext(InsideMarkdownLinkContext);
  const caption = alt?.trim() || title?.trim() || null;
  if (!scope) {
    // Nothing here says which project a `library:` id belongs to: its caption stands in.
    if (shortLibraryRef(src) !== null) return <span>{caption}</span>;
    return <img src={src} alt={alt ?? ''} title={title} />;
  }
  // The link the image is written in is the one target: the image is that link's words.
  if (insideLink) return <span>{caption ?? ''}</span>;
  const file = libraryEmbedRef(src, scope.projectId);
  if (file) {
    return (
      <LibraryFileCard
        projectId={file.projectId}
        fileId={file.fileId}
        label={caption}
        showLabel
        shape={shape}
        testId="markdown-embed"
      />
    );
  }
  // Only Library files are shown in place. Any other image is a link the reader may follow.
  if (sanitizeMarkdownHref(src) === '#') return <span>{caption}</span>;
  return <MarkdownLink href={src}>{caption ?? src}</MarkdownLink>;
}

type HastChild = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
};

const PARAGRAPH_STYLE: CSSProperties = { margin: '0 0 12px' };

/**
 * A paragraph. One holding an embedded file is a block, not a `<p>`, because a card is not
 * phrasing content; two or more embeds alone in a paragraph share a two-column grid.
 */
export function MarkdownParagraph({
  node,
  children,
}: Readonly<{ children?: ReactNode }> & ExtraProps) {
  const scope = useContext(EmbedScopeContext);
  const kids: HastChild[] = scope ? ((node?.children as HastChild[] | undefined) ?? []) : [];
  const isEmbed = (child: HastChild) =>
    scope !== null &&
    child.type === 'element' &&
    child.tagName === 'img' &&
    libraryEmbedRef(
      typeof child.properties?.src === 'string' ? child.properties.src : undefined,
      scope.projectId
    ) !== null;
  const embeds = kids.filter(isEmbed).length;
  if (embeds === 0) {
    return (
      <p className="mb-3" style={PARAGRAPH_STYLE}>
        {children}
      </p>
    );
  }
  // A line break between two embeds (each on its own line of a reply) is still only embeds.
  const nothingElse = kids.every(
    (child) =>
      isEmbed(child) ||
      (child.type === 'text' && !child.value?.trim()) ||
      (child.type === 'element' && child.tagName === 'br')
  );
  const grid = nothingElse && embeds >= 2;
  return (
    <EmbedShapeContext.Provider value={grid ? 'grid' : 'natural'}>
      <div
        data-testid="markdown-embeds"
        className={
          grid ? `mb-3 grid w-full ${FILE_CARD_WIDTH} grid-cols-2 gap-2 [&>br]:hidden` : 'mb-3'
        }
        style={PARAGRAPH_STYLE}
      >
        {children}
      </div>
    </EmbedShapeContext.Provider>
  );
}
