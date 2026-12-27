import type { ReactNode } from 'react';

// ── Shared glass styling constants ──────────────────────────────────────────

export const GLASS_CARD =
  'rounded-lg border border-[var(--sam-form-border)] bg-[var(--sam-glass-nested-bg)]';
export const GLASS_CARD_HOVER = `${GLASS_CARD} hover:border-[var(--sam-form-border-hover)] transition-colors`;
export const GLASS_CARD_MUTED =
  'rounded-md bg-accent-tint border border-[color-mix(in_srgb,var(--sam-form-border)_60%,transparent)]';
const GLASS_BADGE =
  'inline-flex min-h-[22px] items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight';
export const FOCUS_RING =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

// ── Shared primitive components ─────────────────────────────────────────────

type StyledContent = Readonly<{ children: ReactNode; className?: string }>;

export function Badge({ children, className = '' }: StyledContent) {
  return <span className={`${GLASS_BADGE} ${className}`}>{children}</span>;
}

export function Panel({ children, className = '' }: StyledContent) {
  return <section className={`${GLASS_CARD} p-3 md:p-4 ${className}`}>{children}</section>;
}

export function SectionHeader({
  title,
  description,
}: Readonly<{ title: string; description: string }>) {
  return (
    <div className="min-w-0 px-1">
      <h2 className="m-0 text-base font-semibold text-fg-primary">{title}</h2>
      <p className="m-0 mt-1 text-sm text-fg-muted leading-relaxed max-w-3xl">{description}</p>
    </div>
  );
}

export function formatDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function clampConfidence(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function IconButton({
  label,
  children,
  className = '',
  onClick,
}: Readonly<{
  label: string;
  children: ReactNode;
  className?: string;
  onClick: () => void;
}>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[var(--sam-form-border)] bg-accent-tint text-fg-muted transition-colors hover:border-[var(--sam-form-border-hover)] hover:text-fg-primary ${FOCUS_RING} ${className}`}
    >
      {children}
    </button>
  );
}

export function CancelButton({
  children = 'Cancel',
  onClick,
}: Readonly<{
  children?: ReactNode;
  onClick: () => void;
}>) {
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className={`min-h-11 rounded-lg border border-[var(--sam-form-border)] bg-transparent px-3 text-sm font-medium text-fg-muted transition-colors hover:text-fg-primary ${FOCUS_RING}`}
    >
      {children}
    </button>
  );
}

export function DeleteDialog({
  target,
  busy,
  onCancel,
  onConfirm,
}: Readonly<{
  target: { kind: 'policy' | 'entity' | 'observation'; label: string };
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}>) {
  const prefix = target.kind === 'policy' ? 'policy' : 'memory';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="Cancel delete"
        className="absolute inset-0 bg-overlay backdrop-blur-md"
        onClick={onCancel}
      />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${prefix}-delete-title`}
        aria-describedby={`${prefix}-delete-description`}
        className={`${GLASS_CARD} relative w-full max-w-md p-4 shadow-overlay`}
      >
        <h3 id={`${prefix}-delete-title`} className="m-0 text-base font-semibold text-fg-primary">
          Delete {target.kind}
        </h3>
        <p
          id={`${prefix}-delete-description`}
          className="m-0 mt-2 text-sm leading-relaxed text-fg-muted"
        >
          This will delete <span className="text-fg-primary">{target.label}</span>. This action
          cannot be undone.
        </p>
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <CancelButton onClick={onCancel} />
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`min-h-11 rounded-lg border border-danger/30 bg-danger-tint px-3 text-sm font-medium text-danger-fg transition-colors hover:border-danger disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING}`}
          >
            {busy ? 'Deleting...' : 'Delete'}
          </button>
        </div>
      </div>
    </div>
  );
}
