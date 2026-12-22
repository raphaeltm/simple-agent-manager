import { Alert, Button, Dialog, Input } from '@simple-agent-manager/ui';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

import { confirmTotpSetup } from '../../lib/api/two-factor';
import { QrCode } from './QrCode';
import { describeTwoFactorError } from './SecondFactorForm';

interface TotpSetupDialogProps {
  /** The started setup (from `startTotpSetup`); null keeps the dialog closed. */
  readonly setup: { secret: string; uri: string } | null;
  readonly onClose: () => void;
  /** Setup confirmed; `recoveryCodes` is set when this was the account's first factor. */
  readonly onConfirmed: (recoveryCodes: string[] | null) => void;
}

/** Scan (or type) the secret into an authenticator app, then prove it with one code. */
export function TotpSetupDialog({ setup, onClose, onConfirmed }: TotpSetupDialogProps) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  // The dialog focuses its container; the next thing to do is type the code.
  useEffect(() => {
    if (setup) requestAnimationFrame(() => inputRef.current?.focus());
  }, [setup]);

  function close() {
    setCode('');
    setError(null);
    onClose();
  }

  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (!code.trim()) {
      setError('Enter the six-digit code from the app.');
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await confirmTotpSetup(code.trim());
      setCode('');
      onConfirmed(result.recoveryCodes);
    } catch (err) {
      setError(describeTwoFactorError(err));
      requestAnimationFrame(() => inputRef.current?.focus());
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      isOpen={setup !== null}
      onClose={close}
      maxWidth="sm"
      aria-labelledby="totp-setup-title"
    >
      <div className="space-y-4">
        <h2 id="totp-setup-title" className="text-lg font-semibold text-fg-primary">
          Set up an authenticator app
        </h2>
        {setup && (
          <>
            <ol className="list-decimal space-y-2 pl-5 text-sm text-fg-secondary">
              <li>Scan this code with your authenticator app, or tap it on this phone.</li>
              <li>Enter the six-digit code the app shows.</li>
            </ol>
            <a
              href={setup.uri}
              className="mx-auto block w-fit rounded-md focus-visible:outline-2"
              aria-label="Open in an authenticator app"
            >
              <QrCode value={setup.uri} label="Authenticator setup QR code" />
            </a>
            <details className="text-sm text-fg-secondary">
              <summary className="min-h-11 cursor-pointer py-2">Can’t scan? Enter this key</summary>
              <code className="sam-well block break-all rounded-[var(--sam-radius-control)] p-3 font-mono text-fg-primary">
                {setup.secret.replace(/(.{4})/g, '$1 ').trim()}
              </code>
            </details>
            <form className="space-y-3" onSubmit={(event) => void confirm(event)} noValidate>
              <label htmlFor={inputId} className="block text-sm font-medium text-fg-primary">
                Code from the app
              </label>
              <Input
                ref={inputRef}
                id={inputId}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                maxLength={9}
                className="text-base tracking-widest"
                aria-invalid={error !== null}
                aria-describedby={error ? errorId : undefined}
              />
              {/* Right above the button, so a phone shows it without scrolling. */}
              {error && (
                <Alert variant="error">
                  <span id={errorId}>{error}</span>
                </Alert>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="raised" onClick={close}>
                  Cancel
                </Button>
                <Button type="submit" variant="accent" loading={busy} disabled={busy}>
                  Turn on
                </Button>
              </div>
            </form>
          </>
        )}
      </div>
    </Dialog>
  );
}
