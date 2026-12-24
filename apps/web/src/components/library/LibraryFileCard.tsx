/**
 * The inside of a Library file card, shared by the chat's document card and the inbox: icon,
 * name, one line of facts, then an inline preview tier (an image thumbnail, or the first lines
 * of a markdown file). Presentational: the caller owns the surface, what a click does and where
 * the file's facts come from (a tool call in the chat, the file's metadata in the inbox).
 */
import { FileWarning } from 'lucide-react';
import { type FC, useEffect, useRef, useState } from 'react';

import {
  FILE_PREVIEW_INLINE_MAX_BYTES,
  formatFileSize,
  isHtmlMime,
  isMarkdownMime,
  isPreviewableImageMime,
} from '../../lib/file-utils';
import { getFileIcon } from './types';

/** Timeout for the inline markdown preview fetch (ms). Override via VITE_DOC_CARD_MD_FETCH_TIMEOUT_MS. */
const DEFAULT_DOC_CARD_MD_FETCH_TIMEOUT_MS = 15_000;
const MD_FETCH_TIMEOUT_MS = import.meta.env.VITE_DOC_CARD_MD_FETCH_TIMEOUT_MS
  ? parseInt(import.meta.env.VITE_DOC_CARD_MD_FETCH_TIMEOUT_MS, 10)
  : DEFAULT_DOC_CARD_MD_FETCH_TIMEOUT_MS;

export interface LibraryFileCardBodyProps {
  /** The stored filename: it decides the icon and the preview tier, and is the default title. */
  fileName?: string;
  /** What the card is called when that is not the filename (a label someone gave the file). */
  title?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Shown before the size: what happened to the file, or its filename under a given title. */
  label?: string;
  caption?: string;
  /** Where the file's bytes are read for the inline tiers. Omit for the icon tier only. */
  previewUrl?: string;
  /** Show the first lines of a markdown file. Default true. */
  markdownPreview?: boolean;
  /** The preview read found the file gone (404). */
  onGone?: () => void;
  /** Let a long name run to a second line instead of cutting it at one. Default false. */
  wrapName?: boolean;
  /** An id for the facts line (label and size), so the control around the card can be described by it. */
  factsId?: string;
  /** An id for the caption, for the same reason. */
  captionId?: string;
}

/**
 * Tiered body:
 *   - image    → lazy-loaded thumbnail
 *   - markdown → clamped source preview with a fade
 *   - other    → icon, name and facts only
 * Every tier degrades to the icon tier on error, oversize or an unknown type.
 */
export const LibraryFileCardBody: FC<LibraryFileCardBodyProps> = ({
  fileName,
  title,
  mimeType,
  sizeBytes,
  label,
  caption,
  previewUrl,
  markdownPreview = true,
  onGone,
  wrapName = false,
  factsId,
  captionId,
}) => {
  const [imgFailed, setImgFailed] = useState(false);
  const [mdText, setMdText] = useState<string | null>(null);
  const name = title ?? fileName;
  // The newest callback without making it a reason to read the preview again.
  const onGoneRef = useRef(onGone);
  useEffect(() => {
    onGoneRef.current = onGone;
  });

  // Pass the filename so an octet-stream/empty stored type still resolves to its
  // real previewable type from the extension (agent-uploaded markdown, etc.).
  const isImage = Boolean(mimeType && isPreviewableImageMime(mimeType, fileName));
  const isMarkdown = Boolean(mimeType && isMarkdownMime(mimeType, fileName));
  const isHtml = Boolean(mimeType && isHtmlMime(mimeType, fileName));
  const withinInlineCap = sizeBytes === undefined || sizeBytes <= FILE_PREVIEW_INLINE_MAX_BYTES;

  const showImageTier = Boolean(previewUrl) && isImage && withinInlineCap && !imgFailed;
  const showMarkdownTier = Boolean(previewUrl) && markdownPreview && isMarkdown && withinInlineCap;

  // Fetch markdown source for the clamped inline preview. Only visible/near-
  // visible cards mount (the chat list is virtualized), so this is effectively
  // lazy. A 404 means the file was deleted.
  useEffect(() => {
    if (!showMarkdownTier || !previewUrl) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MD_FETCH_TIMEOUT_MS);
    fetch(previewUrl, { credentials: 'include', signal: controller.signal })
      .then((resp) => {
        if (resp.status === 404) {
          onGoneRef.current?.();
          return null;
        }
        if (!resp.ok) throw new Error(`preview ${resp.status}`);
        return resp.text();
      })
      .then((text) => {
        if (text !== null && !controller.signal.aborted) setMdText(text);
      })
      .catch(() => {
        // Network/timeout — fall back to the icon tier (leave mdText null).
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [showMarkdownTier, previewUrl]);

  return (
    <div className="flex flex-col gap-2 min-w-0">
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="shrink-0">{getFileIcon(mimeType ?? '', fileName)}</span>
        <div className="min-w-0 flex-1">
          <div
            className={`text-sm font-medium text-fg-primary ${wrapName ? 'line-clamp-2 break-words' : 'truncate'}`}
            title={name}
          >
            {name ?? 'Document'}
          </div>
          <div id={factsId} className="text-xs text-fg-muted flex items-center gap-1.5 min-w-0">
            {label && <span className="min-w-0 truncate">{label}</span>}
            {sizeBytes !== undefined && sizeBytes > 0 && (
              <>
                {label && <span aria-hidden="true">·</span>}
                <span className="shrink-0">{formatFileSize(sizeBytes)}</span>
              </>
            )}
          </div>
        </div>
      </div>

      {showImageTier && previewUrl && (
        <img
          src={previewUrl}
          alt={name ?? 'Document preview'}
          loading="lazy"
          onError={() => setImgFailed(true)}
          className="rounded-md max-h-64 w-auto max-w-full object-contain self-start border border-border-default"
        />
      )}

      {showMarkdownTier && mdText !== null && (
        <div className="relative max-h-32 overflow-hidden rounded-md bg-surface-inset px-3 py-2">
          {/* aria-hidden: the source preview is decorative — the control's
              accessible name ("Open <file>") names the card, and the full
              document is available in the preview. */}
          <pre
            aria-hidden="true"
            className="text-xs text-fg-secondary whitespace-pre-wrap break-words m-0 font-sans leading-relaxed"
          >
            {mdText}
          </pre>
          {/* Fade-out to signal truncation */}
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 h-8"
            style={{
              background: 'linear-gradient(to bottom, transparent, var(--sam-glass-bg-surface))',
            }}
            aria-hidden="true"
          />
        </div>
      )}

      {caption && (
        <div id={captionId} className="text-xs text-fg-secondary break-words">
          {caption}
        </div>
      )}

      {isHtml && <div className="text-xs text-fg-muted">Interactive · tap to open</div>}
    </div>
  );
};

/**
 * The referenced file cannot be shown: its name, and why. `gone` (the default) is a deleted
 * file; `forbidden` is one the reader's access does not reach, which may still exist.
 */
export const LibraryFileTombstone: FC<{
  fileName?: string;
  className?: string;
  reason?: 'gone' | 'forbidden';
}> = ({ fileName, className = '', reason = 'gone' }) => (
  <div
    className={`flex items-center gap-2.5 ${className}`}
    role="note"
    aria-label={
      reason === 'forbidden' ? 'Document not available to you' : 'Document no longer available'
    }
  >
    <FileWarning size={18} className="text-fg-muted shrink-0" aria-hidden="true" />
    <div className="min-w-0">
      <div className="text-sm text-fg-primary truncate">{fileName ?? 'Document'}</div>
      <div className="text-xs text-fg-muted">
        {reason === 'forbidden' ? 'Not available to you' : 'No longer in the library'}
      </div>
    </div>
  </div>
);
