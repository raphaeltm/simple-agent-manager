import { CopyButton } from '../page-kit/ui';

/** A command to run on a person's own machine, with a copy button. */
export function MachineCommand({ label, command }: { label: string; command: string }) {
  return (
    <div
      role="group"
      aria-label={label}
      className="sam-well flex min-w-0 items-start gap-1 rounded-[var(--sam-radius-control)] py-1 pr-1 pl-3"
    >
      <code className="min-w-0 flex-1 self-center py-2 font-mono text-[13px] leading-relaxed text-fg-primary select-all [overflow-wrap:anywhere]">
        {command}
      </code>
      <CopyButton quiet label={label} value={command} />
    </div>
  );
}
