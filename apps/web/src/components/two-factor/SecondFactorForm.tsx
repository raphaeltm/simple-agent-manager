import { Alert, Button, Input } from '@simple-agent-manager/ui';
import { KeyRound } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

import {
  type TwoFactorChallenge,
  verifyRecoveryCode,
  verifyTotp,
  verifyWithPasskey,
} from '../../lib/api/two-factor';

/** WebAuthn failures arrive as DOMExceptions with long, browser-specific messages. */
const PASSKEY_ERRORS: Record<string, string> = {
  NotAllowedError: 'The passkey prompt was closed or timed out. Try again.',
  AbortError: 'The passkey prompt was closed or timed out. Try again.',
  InvalidStateError: 'This passkey is already registered on this account.',
  NotSupportedError: 'This browser or device cannot use passkeys here.',
  SecurityError: 'Passkeys are not available on this page. Open SAM from its usual address.',
};

/** What the browser said about a passkey. @simplewebauthn/browser wraps it in an error of its own. */
export function passkeyError(error: unknown): DOMException | null {
  if (error instanceof DOMException) return error;
  return error instanceof Error && error.cause instanceof DOMException ? error.cause : null;
}

export function describeTwoFactorError(error: unknown): string {
  const refused = passkeyError(error);
  if (refused) return PASSKEY_ERRORS[refused.name] ?? 'The passkey could not be used. Try again.';
  // `fetch` has only this for "no connection".
  if (error instanceof TypeError) {
    return 'Could not reach SAM. Check your connection, then try again.';
  }
  return error instanceof Error ? error.message : 'Verification failed. Try again.';
}

type Mode = 'code' | 'recovery' | null;

function initialMode(methods: TwoFactorChallenge['methods']): Mode {
  if (methods.totp) return 'code';
  // Passkey only: show just the passkey button until a recovery code is asked for.
  return methods.passkey ? null : 'recovery';
}

interface SecondFactorFormProps {
  readonly methods: TwoFactorChallenge['methods'];
  /** Called once this session has proved a second factor. */
  readonly onVerified: () => void | Promise<void>;
}

/**
 * Prove a second factor: authenticator code, passkey, or a recovery code. Used by the sign-in
 * challenge and by the step-up dialog, so both ask the same way.
 */
export function SecondFactorForm({ methods, onVerified }: SecondFactorFormProps) {
  const [mode, setMode] = useState<Mode>(() => initialMode(methods));
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<'code' | 'passkey' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  // Put the cursor where the person types next: on open and after switching to a recovery code.
  useEffect(() => {
    if (mode !== null) inputRef.current?.focus();
  }, [mode]);

  async function run(kind: 'code' | 'passkey', action: () => Promise<unknown>) {
    setBusy(kind);
    setError(null);
    try {
      await action();
      await onVerified();
    } catch (err) {
      setError(describeTwoFactorError(err));
      // The input was disabled while busy; give it focus back so a retry is one keystroke away.
      if (kind === 'code') requestAnimationFrame(() => inputRef.current?.focus());
    } finally {
      setBusy(null);
    }
  }

  function submitCode(event: FormEvent) {
    event.preventDefault();
    const value = code.trim();
    if (!value) {
      setError(mode === 'code' ? 'Enter the six-digit code.' : 'Enter a recovery code.');
      inputRef.current?.focus();
      return;
    }
    void run('code', () => (mode === 'code' ? verifyTotp(value) : verifyRecoveryCode(value)));
  }

  function toggleRecovery() {
    setMode(mode === 'recovery' ? (methods.totp ? 'code' : null) : 'recovery');
    setCode('');
    setError(null);
  }

  let toggleLabel = 'Lost your device? Use a recovery code';
  if (mode === 'recovery') {
    toggleLabel = methods.totp ? 'Use your authenticator app instead' : 'Hide recovery code';
  }
  const canToggle =
    methods.recoveryCode && (mode !== 'recovery' || methods.totp || methods.passkey);
  const errorAlert = error ? (
    <Alert variant="error">
      <span id={errorId}>{error}</span>
    </Alert>
  ) : null;

  return (
    <div className="space-y-4">
      {methods.passkey && (
        <Button
          type="button"
          variant="accent"
          size="lg"
          className="w-full"
          loading={busy === 'passkey'}
          disabled={busy !== null}
          onClick={() => void run('passkey', verifyWithPasskey)}
        >
          <KeyRound className="h-5 w-5" aria-hidden="true" />
          Use a passkey
        </Button>
      )}

      {methods.passkey && mode !== null && (
        <div className="flex items-center gap-3 text-xs text-fg-secondary" aria-hidden="true">
          <span className="h-px flex-1 bg-[var(--sam-hairline)]" />
          or
          <span className="h-px flex-1 bg-[var(--sam-hairline)]" />
        </div>
      )}

      {mode === null && errorAlert}

      {mode !== null && (
        <form className="space-y-3" onSubmit={submitCode} noValidate>
          <label htmlFor={inputId} className="block text-sm font-medium text-fg-primary">
            {mode === 'code' ? 'Code from your authenticator app' : 'Recovery code'}
          </label>
          <Input
            ref={inputRef}
            id={inputId}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            inputMode={mode === 'code' ? 'numeric' : 'text'}
            autoComplete="one-time-code"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={mode === 'code' ? '123456' : 'abcde-fghjk'}
            maxLength={mode === 'code' ? 9 : 24}
            className="text-base tracking-widest"
            aria-invalid={error !== null}
            aria-describedby={error ? errorId : undefined}
          />
          {errorAlert}
          <Button
            type="submit"
            variant={methods.passkey ? 'raised' : 'accent'}
            className="w-full"
            loading={busy === 'code'}
            disabled={busy !== null}
          >
            Verify
          </Button>
        </form>
      )}

      {canToggle && (
        <button
          type="button"
          className="min-h-11 w-full text-sm text-accent underline underline-offset-2"
          onClick={toggleRecovery}
        >
          {toggleLabel}
        </button>
      )}
    </div>
  );
}
