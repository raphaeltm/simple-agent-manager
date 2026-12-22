import { Alert, Button, Dialog } from '@simple-agent-manager/ui';
import { Check, Copy, Download } from 'lucide-react';
import { useState } from 'react';

interface RecoveryCodesDialogProps {
  readonly codes: string[] | null;
  readonly onClose: () => void;
}

/** Escape and a tap outside do nothing: these codes are shown once, so only the button closes. */
const ignoreDismiss = () => undefined;

/** Shows freshly issued recovery codes once; SAM keeps only their hashes. */
export function RecoveryCodesDialog({ codes, onClose }: RecoveryCodesDialogProps) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const text = (codes ?? []).join('\n');

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopyFailed(true);
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${window.location.hostname}-recovery-codes.txt`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Dialog
      isOpen={codes !== null}
      onClose={ignoreDismiss}
      maxWidth="sm"
      aria-labelledby="recovery-codes-title"
    >
      <div className="space-y-4">
        <div>
          <h2 id="recovery-codes-title" className="text-lg font-semibold text-fg-primary">
            Save your recovery codes
          </h2>
          <p className="mt-1 text-sm text-fg-secondary">
            Each code signs you in once if you lose your authenticator app or passkeys. They will
            not be shown again.
          </p>
        </div>
        <ul
          className="sam-well grid grid-cols-2 gap-x-4 gap-y-2 rounded-[var(--sam-radius-control)] p-4 font-mono text-sm text-fg-primary"
          aria-label="Recovery codes"
        >
          {(codes ?? []).map((code) => (
            <li key={code} className="break-all">
              {code}
            </li>
          ))}
        </ul>
        {copyFailed && (
          <Alert variant="warning">Copy failed. Select the codes and copy them manually.</Alert>
        )}
        <span className="sr-only" role="status">
          {copied ? 'Recovery codes copied' : ''}
        </span>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="raised" onClick={() => void copy()}>
            {copied ? (
              <Check className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Copy className="h-4 w-4" aria-hidden="true" />
            )}
            {copied ? 'Copied' : 'Copy'}
          </Button>
          <Button type="button" variant="raised" onClick={download}>
            <Download className="h-4 w-4" aria-hidden="true" />
            Download
          </Button>
          <Button type="button" variant="accent" className="ml-auto" onClick={onClose}>
            I saved them
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
