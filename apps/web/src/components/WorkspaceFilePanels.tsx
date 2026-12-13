import { Spinner } from '@simple-agent-manager/ui';
import { RefreshCw, X } from 'lucide-react';
import { type CSSProperties, type ReactNode, useEffect } from 'react';
import { createPortal } from 'react-dom';

interface PanelProps {
  isMobile: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
}

export function iconButtonStyle(isMobile: boolean): CSSProperties {
  return {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    color: 'var(--sam-color-fg-muted)',
    padding: isMobile ? 8 : 4,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: isMobile ? 44 : 32,
    minHeight: isMobile ? 44 : 32,
    flexShrink: 0,
  };
}

function BackButton({
  isMobile,
  onBack,
  label,
}: Readonly<{
  isMobile: boolean;
  onBack: () => void;
  label: string;
}>) {
  return (
    <button onClick={onBack} aria-label={label} style={iconButtonStyle(isMobile)}>
      <svg
        aria-hidden="true"
        style={{ height: isMobile ? 18 : 16, width: isMobile ? 18 : 16 }}
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
      >
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}

function CloseButton({ isMobile, onClose }: Readonly<Pick<PanelProps, 'isMobile' | 'onClose'>>) {
  return (
    <button onClick={onClose} aria-label="Close" style={iconButtonStyle(isMobile)}>
      <X size={isMobile ? 18 : 16} />
    </button>
  );
}

function usePanelEscape(onClose: () => void) {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);
}

interface FileListPanelProps extends PanelProps {
  closeLabel: string;
  refreshLabel: string;
  loading: boolean;
  onRefresh: () => void;
}

export function FileListPanel({
  isMobile,
  onClose,
  title,
  children,
  closeLabel,
  refreshLabel,
  loading,
  onRefresh,
}: Readonly<FileListPanelProps>) {
  usePanelEscape(onClose);
  const overlayStyle: CSSProperties = {
    position: 'fixed',
    inset: 0,
    zIndex: 'var(--sam-z-panel)',
    backgroundColor: 'var(--sam-color-bg-canvas)',
    display: 'flex',
    flexDirection: 'column',
  };

  const headerStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    padding: isMobile ? '0 8px' : '0 16px',
    height: isMobile ? 44 : 40,
    backgroundColor: 'var(--sam-color-bg-surface)',
    borderBottom: '1px solid var(--sam-color-border-default)',
    gap: isMobile ? 8 : 12,
    flexShrink: 0,
  };

  return createPortal(
    <div style={overlayStyle}>
      <header style={headerStyle}>
        <BackButton isMobile={isMobile} onBack={onClose} label={closeLabel} />
        <span
          style={{
            fontWeight: 600,
            fontSize: 'var(--sam-type-secondary-size)',
            color: 'var(--sam-color-fg-primary)',
            flex: 1,
          }}
        >
          {title}
        </span>

        <button
          onClick={onRefresh}
          disabled={loading}
          aria-label={refreshLabel}
          style={{
            ...iconButtonStyle(isMobile),
            opacity: loading ? 0.5 : 1,
          }}
        >
          <RefreshCw
            size={isMobile ? 16 : 14}
            style={loading ? { animation: 'spin 1s linear infinite' } : undefined}
          />
        </button>

        <CloseButton isMobile={isMobile} onClose={onClose} />
      </header>
      {children}
    </div>,
    document.body
  );
}

export function FileListStatus({
  loading,
  error,
}: Readonly<{ loading: boolean; error: string | null }>) {
  return (
    <>
      {loading && (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 32 }}>
          <Spinner size="md" />
        </div>
      )}

      {error && (
        <div
          style={{
            margin: 16,
            padding: 12,
            backgroundColor: 'var(--sam-color-danger-tint)',
            borderRadius: 8,
            color: 'var(--sam-color-danger-fg)',
            fontSize: 'var(--sam-type-caption-size)',
          }}
        >
          {error}
        </div>
      )}
    </>
  );
}

interface FileDetailPanelProps extends PanelProps {
  onBack: () => void;
  actions: ReactNode;
}

export function FileDetailPanel({
  isMobile,
  onClose,
  onBack,
  title,
  actions,
  children,
}: Readonly<FileDetailPanelProps>) {
  usePanelEscape(onClose);
  return createPortal(
    <div className="fixed inset-0 z-panel bg-canvas flex flex-col">
      <header
        className="flex items-center bg-surface border-b border-border-default shrink-0"
        style={{
          padding: isMobile ? '0 8px' : '0 16px',
          height: isMobile ? 44 : 40,
          gap: isMobile ? 6 : 12,
        }}
      >
        <BackButton isMobile={isMobile} onBack={onBack} label="Back to file list" />
        <span
          style={{
            fontFamily: 'monospace',
            fontSize: isMobile ? '0.75rem' : '0.8125rem',
            color: 'var(--sam-color-fg-primary)',
            flex: 1,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            minWidth: 0,
          }}
        >
          {title}
        </span>

        {actions}
        <CloseButton isMobile={isMobile} onClose={onClose} />
      </header>
      {children}
    </div>,
    document.body
  );
}
