import { Spinner } from '@simple-agent-manager/ui';
import { type CSSProperties, type FC, useCallback, useEffect, useState } from 'react';

import { getFileRawUrl, getGitFile } from '../lib/api';
import { detectLanguage, isImageFile } from '../lib/file-utils';
import { isMarkdownFile } from './chat/chat-file-panel-utils';
import { RenderedMarkdown, SyntaxHighlightedCode } from './MarkdownRenderer';
import { ImageViewer } from './shared-file-viewer';
import { FileDetailPanel } from './WorkspaceFilePanels';

interface FileViewerPanelProps {
  workspaceUrl: string;
  workspaceId: string;
  token: string;
  worktree?: string | null;
  filePath: string;
  isMobile: boolean;
  /** If the file has git changes, show a "View Diff" button */
  hasGitChanges?: boolean;
  /** Whether this file is staged (needed for the diff link) */
  isStaged?: boolean;
  onBack: () => void;
  onClose: () => void;
  onViewDiff?: (filePath: string, staged: boolean) => void;
}

function isBinaryContent(content: string): boolean {
  // Check for null bytes (strong indicator of binary)
  return content.includes('\0');
}

type MarkdownViewMode = 'rendered' | 'source';

const MARKDOWN_MODE_STORAGE_KEY = 'sam:md-render-mode';

function readMarkdownViewMode(): MarkdownViewMode {
  if (typeof window === 'undefined') return 'rendered';
  const stored = window.localStorage.getItem(MARKDOWN_MODE_STORAGE_KEY);
  return stored === 'source' ? 'source' : 'rendered';
}

export const FileViewerPanel: FC<FileViewerPanelProps> = ({
  workspaceUrl,
  workspaceId,
  token,
  worktree,
  filePath,
  isMobile,
  hasGitChanges,
  isStaged,
  onBack,
  onClose,
  onViewDiff,
}) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [markdownMode, setMarkdownMode] = useState<MarkdownViewMode>(() => readMarkdownViewMode());

  const imageFile = isImageFile(filePath);

  const fetchFile = useCallback(async () => {
    // Image files are rendered via <img src> — no text content fetch needed
    if (imageFile) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await getGitFile(
        workspaceUrl,
        workspaceId,
        token,
        filePath,
        undefined,
        worktree ?? undefined
      );
      setContent(result.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load file');
    } finally {
      setLoading(false);
    }
  }, [workspaceUrl, workspaceId, token, filePath, worktree, imageFile]);

  useEffect(() => {
    fetchFile();
  }, [fetchFile]);

  useEffect(() => {
    window.localStorage.setItem(MARKDOWN_MODE_STORAGE_KEY, markdownMode);
  }, [markdownMode]);

  const fileName = filePath.split('/').pop() ?? filePath;
  const markdownFile = isMarkdownFile(filePath);
  const language = detectLanguage(filePath);
  const binary = content !== null && isBinaryContent(content);

  return (
    <FileDetailPanel
      isMobile={isMobile}
      onBack={onBack}
      onClose={onClose}
      title={fileName}
      actions={
        <>
          {markdownFile && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                border: '1px solid var(--sam-color-border-default)',
                borderRadius: 6,
                overflow: 'hidden',
                flexShrink: 0,
              }}
            >
              <button
                onClick={() => setMarkdownMode('rendered')}
                aria-label="Show rendered markdown"
                style={markdownModeButtonStyle(markdownMode === 'rendered')}
              >
                Rendered
              </button>
              <button
                onClick={() => setMarkdownMode('source')}
                aria-label="Show markdown source"
                style={markdownModeButtonStyle(markdownMode === 'source')}
              >
                Source
              </button>
            </div>
          )}

          {hasGitChanges && onViewDiff && (
            <button
              onClick={() => onViewDiff(filePath, isStaged ?? false)}
              style={{
                padding: '3px 10px',
                fontSize: '0.6875rem',
                fontWeight: 600,
                border: '1px solid var(--sam-color-border-default)',
                borderRadius: 6,
                cursor: 'pointer',
                backgroundColor: 'transparent',
                color: 'var(--sam-color-fg-primary)',
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              View Diff
            </button>
          )}
        </>
      }
    >
      {/* Content */}
      <div className="flex-1 overflow-hidden flex flex-col">
        {imageFile ? (
          <ImageViewer
            src={getFileRawUrl(workspaceUrl, workspaceId, token, filePath, worktree ?? undefined)}
            fileName={fileName}
          />
        ) : (
          <div className="flex-1 overflow-auto">
            {loading && (
              <div className="flex justify-center p-8">
                <Spinner size="md" />
              </div>
            )}

            {error && (
              <div
                className="m-4 p-3 bg-danger-tint rounded-lg text-danger-fg"
                style={{ fontSize: 'var(--sam-type-caption-size)' }}
              >
                {error}
              </div>
            )}

            {!loading && !error && binary && (
              <div
                className="flex justify-center p-12 text-fg-muted"
                style={{ fontSize: 'var(--sam-type-secondary-size)' }}
              >
                Binary file — cannot display
              </div>
            )}

            {!loading &&
              !error &&
              content !== null &&
              !binary &&
              (markdownFile && markdownMode === 'rendered' ? (
                <RenderedMarkdown content={content} />
              ) : (
                <SyntaxHighlightedCode content={content} language={language} />
              ))}
          </div>
        )}
      </div>
    </FileDetailPanel>
  );
};

// ---------- Shared styles ----------

function markdownModeButtonStyle(active: boolean): CSSProperties {
  return {
    border: 'none',
    backgroundColor: active ? 'var(--sam-color-info-tint)' : 'transparent',
    color: active ? 'var(--sam-color-fg-primary)' : 'var(--sam-color-fg-muted)',
    fontSize: '0.6875rem',
    fontWeight: 600,
    padding: '4px 8px',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  };
}
