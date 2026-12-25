import { createContext, type CSSProperties, type ReactNode } from 'react';

import { parseLibraryFileHref } from '../../lib/project-routes';
import { useLibraryPreview } from '../library/library-preview-context';
import { LibraryFileLink } from '../library/LibraryFileLink';

const SAFE_MARKDOWN_URL_PROTOCOLS = new Set(['http:', 'https:']);

/** A link target that is safe to put in an `href`, or `#` for anything else. */
export function sanitizeMarkdownHref(href: string | undefined): string {
  if (!href) return '#';
  const trimmed = href.trim();
  if (!trimmed) return '#';
  if (
    trimmed.startsWith('#') ||
    (trimmed.startsWith('/') && !trimmed.startsWith('//')) ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    return SAFE_MARKDOWN_URL_PROTOCOLS.has(parsed.protocol) ? trimmed : '#';
  } catch {
    return '#';
  }
}

const MARKDOWN_LINK_STYLE: CSSProperties = { overflowWrap: 'anywhere' };

/**
 * True for what is written inside a markdown link. An image there must not become a link or a
 * card of its own: a link inside a link has two targets and no way to tell which a tap means.
 */
export const InsideMarkdownLinkContext = createContext(false);

/**
 * A markdown link. A link to a Library file in this app opens the file's preview over the page
 * (`LibraryFileLink`) instead of a new tab on the Library; every other link opens in a new tab.
 */
export function MarkdownLink({
  href,
  children,
}: Readonly<{ href?: string; children?: ReactNode }>) {
  const safeHref = sanitizeMarkdownHref(href);
  const openLibraryFile = useLibraryPreview();
  const libraryFile =
    openLibraryFile && safeHref !== '#'
      ? parseLibraryFileHref(safeHref, window.location.origin, window.location.href)
      : null;
  if (libraryFile) {
    return (
      <LibraryFileLink
        projectId={libraryFile.projectId}
        fileId={libraryFile.fileId}
        commentThreadId={libraryFile.commentThreadId}
        className="text-tn-blue"
        style={MARKDOWN_LINK_STYLE}
      >
        <InsideMarkdownLinkContext.Provider value>{children}</InsideMarkdownLinkContext.Provider>
      </LibraryFileLink>
    );
  }
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noreferrer noopener"
      className="text-tn-blue"
      style={MARKDOWN_LINK_STYLE}
    >
      <InsideMarkdownLinkContext.Provider value>{children}</InsideMarkdownLinkContext.Provider>
    </a>
  );
}
