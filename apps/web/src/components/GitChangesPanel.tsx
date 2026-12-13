import { ChevronDown } from 'lucide-react';
import { type CSSProperties, type FC, useCallback, useEffect, useState } from 'react';

import { getGitStatus, type GitFileStatus, type GitStatusData } from '../lib/api';
import { FileListPanel, FileListStatus } from './WorkspaceFilePanels';

interface GitChangesPanelProps {
  workspaceUrl: string;
  workspaceId: string;
  token: string;
  worktree?: string | null;
  isMobile: boolean;
  onClose: () => void;
  onSelectFile: (filePath: string, staged: boolean) => void;
  onStatusChange?: (status: GitStatusData) => void;
  onStatusFetchError?: () => void;
}

const STATUS_LABELS: Record<string, string> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  U: 'Unmerged',
  '??': 'Untracked',
};

const STATUS_COLORS: Record<string, string> = {
  M: 'var(--sam-color-warning-fg)',
  A: 'var(--sam-color-success-fg)',
  D: 'var(--sam-color-danger-fg)',
  R: 'var(--sam-color-info-fg)',
  C: 'var(--sam-color-info-fg)',
  U: 'var(--sam-color-warning-fg)',
  '??': 'var(--sam-color-fg-muted)',
};

function statusColor(status: string): string {
  return STATUS_COLORS[status] ?? 'var(--sam-color-fg-muted)';
}

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

export const GitChangesPanel: FC<GitChangesPanelProps> = ({
  workspaceUrl,
  workspaceId,
  token,
  worktree,
  isMobile,
  onClose,
  onSelectFile,
  onStatusChange,
  onStatusFetchError,
}) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<GitStatusData | null>(null);
  const [expandedSections, setExpandedSections] = useState({
    staged: true,
    unstaged: true,
    untracked: true,
  });

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await getGitStatus(workspaceUrl, workspaceId, token, worktree ?? undefined);
      setData(result);
      onStatusChange?.(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch git status');
      onStatusFetchError?.();
    } finally {
      setLoading(false);
    }
  }, [workspaceUrl, workspaceId, token, worktree, onStatusChange, onStatusFetchError]);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const toggleSection = (section: 'staged' | 'unstaged' | 'untracked') => {
    setExpandedSections((prev) => ({ ...prev, [section]: !prev[section] }));
  };

  const totalChanges = data ? data.staged.length + data.unstaged.length + data.untracked.length : 0;

  return (
    <FileListPanel
      isMobile={isMobile}
      onClose={onClose}
      closeLabel="Close git changes"
      title={
        <>
          Git Changes
          {data && !loading && (
            <span style={{ color: 'var(--sam-color-fg-muted)', fontWeight: 400, marginLeft: 6 }}>
              ({totalChanges})
            </span>
          )}
        </>
      }
      refreshLabel="Refresh git status"
      loading={loading}
      onRefresh={fetchStatus}
    >
      {/* Content */}
      <div style={{ flex: 1, overflow: 'auto', padding: '8px 0' }}>
        <FileListStatus loading={loading && !data} error={error} />

        {data && !loading && totalChanges === 0 && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 48,
              color: 'var(--sam-color-fg-muted)',
              fontSize: 'var(--sam-type-secondary-size)',
            }}
          >
            <span style={{ fontSize: 'var(--sam-type-page-title-size)', marginBottom: 8 }}>
              Clean
            </span>
            <span>No changes detected</span>
          </div>
        )}

        {data &&
          (['staged', 'unstaged', 'untracked'] as const).map((section) =>
            data[section].length > 0 ? (
              <FileSection
                key={section}
                title={section.charAt(0).toUpperCase() + section.slice(1)}
                expanded={expandedSections[section]}
                onToggle={() => toggleSection(section)}
                files={data[section]}
                onSelectFile={(path) => onSelectFile(path, section === 'staged')}
                isMobile={isMobile}
              />
            ) : null
          )}
      </div>
    </FileListPanel>
  );
};

// ---------- Sub-components ----------

interface FileSectionProps {
  title: string;
  expanded: boolean;
  onToggle: () => void;
  files: GitFileStatus[];
  onSelectFile: (path: string) => void;
  isMobile: boolean;
}

const FileSection: FC<FileSectionProps> = ({
  title,
  expanded,
  onToggle,
  files,
  onSelectFile,
  isMobile,
}) => {
  const sectionHeaderStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    padding: isMobile ? '10px 16px' : '8px 16px',
    cursor: 'pointer',
    userSelect: 'none',
    gap: 8,
    borderBottom: '1px solid var(--sam-color-border-default)',
  };

  return (
    <div>
      <div
        onClick={onToggle}
        style={sectionHeaderStyle}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
      >
        <ChevronDown
          size={14}
          style={{
            color: 'var(--sam-color-fg-muted)',
            transition: 'transform 0.15s',
            transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)',
            flexShrink: 0,
          }}
        />
        <span
          style={{
            fontWeight: 600,
            fontSize: 'var(--sam-type-caption-size)',
            color: 'var(--sam-color-fg-muted)',
            textTransform: 'uppercase',
            letterSpacing: '0.05em',
          }}
        >
          {title}
        </span>
        <span
          style={{
            fontSize: '0.6875rem',
            color: 'var(--sam-color-fg-muted)',
            backgroundColor: 'var(--sam-color-bg-surface)',
            borderRadius: 10,
            padding: '1px 8px',
            fontWeight: 600,
          }}
        >
          {files.length}
        </span>
      </div>

      {expanded && (
        <div>
          {files.map((file) => (
            <FileRow
              key={file.path}
              file={file}
              onClick={() => onSelectFile(file.path)}
              isMobile={isMobile}
            />
          ))}
        </div>
      )}
    </div>
  );
};

interface FileRowProps {
  file: GitFileStatus;
  onClick: () => void;
  isMobile: boolean;
}

const FileRow: FC<FileRowProps> = ({ file, onClick, isMobile }) => {
  // Split path into directory and filename
  const lastSlash = file.path.lastIndexOf('/');
  const dir = lastSlash >= 0 ? file.path.slice(0, lastSlash + 1) : '';
  const name = lastSlash >= 0 ? file.path.slice(lastSlash + 1) : file.path;

  const rowStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    padding: isMobile ? '10px 16px 10px 32px' : '6px 16px 6px 32px',
    minHeight: isMobile ? 44 : 32,
    cursor: 'pointer',
    gap: 10,
    transition: 'background-color 0.1s',
  };

  return (
    <div
      className="hover:bg-surface-hover"
      onClick={onClick}
      style={rowStyle}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <span
        style={{
          fontFamily: 'monospace',
          fontSize: '0.6875rem',
          fontWeight: 700,
          color: statusColor(file.status),
          minWidth: 20,
          textAlign: 'center',
          flexShrink: 0,
        }}
        title={statusLabel(file.status)}
      >
        {file.status}
      </span>
      <span
        style={{
          fontFamily: 'monospace',
          fontSize: 'var(--sam-type-caption-size)',
          color: 'var(--sam-color-fg-primary)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          minWidth: 0,
        }}
      >
        {dir && <span style={{ color: 'var(--sam-color-fg-muted)' }}>{dir}</span>}
        {name}
      </span>
      {file.oldPath && (
        <span
          style={{
            fontFamily: 'monospace',
            fontSize: '0.6875rem',
            color: 'var(--sam-color-fg-muted)',
            whiteSpace: 'nowrap',
          }}
        >
          (from {file.oldPath})
        </span>
      )}
    </div>
  );
};
