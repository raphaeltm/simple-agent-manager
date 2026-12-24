/**
 * Which Library file a markdown image names, if any.
 *
 *   ![The chart](library:<fileId>)                         a file of the project being read
 *   ![The chart](https://app…/projects/<id>/library?preview=<fileId>)   the file's own link
 *
 * The short form is what an agent has: it knows the file's id, not the app's address.
 */
import { defaultUrlTransform, type UrlTransform } from 'react-markdown';

import { type LibraryFileReference, parseLibraryFileHref } from '../../lib/project-routes';

const LIBRARY_REF = /^library:([0-9A-Za-z_-]{1,64})$/;

/** The file id of a `library:<fileId>` reference, or null. */
export function shortLibraryRef(src: string | undefined): string | null {
  return LIBRARY_REF.exec(src?.trim() ?? '')?.[1] ?? null;
}

/** The file a markdown image names. `projectId` is the project whose text is being read. */
export function libraryEmbedRef(
  src: string | undefined,
  projectId: string
): Pick<LibraryFileReference, 'projectId' | 'fileId'> | null {
  if (!src) return null;
  const fileId = shortLibraryRef(src);
  if (fileId) return { projectId, fileId };
  return parseLibraryFileHref(src, window.location.origin, window.location.href);
}

/**
 * The renderer's URL check, with one addition: `library:<fileId>` survives as an image source,
 * where it is only ever read as a file id (`MarkdownImage`) and never handed to the browser.
 * Everywhere else, and for every other scheme, the default check applies.
 */
export const markdownUrlTransform: UrlTransform = (url, key, node) =>
  key === 'src' && node.tagName === 'img' && shortLibraryRef(url) !== null
    ? url
    : defaultUrlTransform(url);
