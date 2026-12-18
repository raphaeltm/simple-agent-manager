import { Alert, Button, Input } from '@simple-agent-manager/ui';
import { KeyRound, Smartphone } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';

import {
  type TwoFactorChallenge,
  verifyRecoveryCode,
  verifyTotp,
  verifyWithPasskey,
} from '../../lib/api/two-factor';

export function describeTwoFactorError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'NotAllowedError') {
    return 'The passkey prompt was closed or timed out. Try again.';
  }
  return error instanceof Error ? error.message : 'Verification failed. Try again.';
}

interface SecondFactorFormProps {
  methods: TwoFactorChallenge['methods'];
  /** Called once this session has proved a second factor. */
  onVerified: () => void | Promise<void>;
}

/**
 * Prove a second factor: authenticator code, passkey, or a recovery code. Used by the sign-in
 * challenge and by the step-up dialog, so both ask the same way.
 */
export function SecondFactorForm({ methods, onVerified }: SecondFactorFormProps) {
  // null: only the passkey button shows (no authenticator app, recovery code not asked for yet).
  const [mode, setMode] = useState<'code' | 'recovery' | null>(
    methods.totp ? 'code' : methods.passkey ? null : 'recovery'
  );
  const otherMode = methods.totp ? 'code' : null;
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<'code' | 'passkey' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();

  async function run(kind: 'code' | 'passkey', action: () => Promise<unknown>) {
    setBusy(kind);
    setError(null);
    try {
      await action();
      await onVerified();
    } catch (err) {
      setError(describeTwoFactorError(err));
    } finally {
      setBusy(null);
    }
  }

  function submitCode(event: FormEvent) {
    event.preventDefault();
    const value = code.trim();
    if (!value) return;
    void run('code', () => (mode === 'code' ? verifyTotp(value) : verifyRecoveryCode(value)));
  }

  return (
    <div className="space-y-4">
      {error && <Alert variant="error">{error}</Alert>}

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

      {mode !== null && (
        <form className="space-y-3" onSubmit={submitCode}>
          <label htmlFor={inputId} className="block text-sm font-medium text-fg-primary">
            {mode === 'code' ? 'Code from your authenticator app' : 'Recovery code'}
          </label>
          <Input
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
          />
          <Button
            type="submit"
            variant={methods.passkey ? 'raised' : 'accent'}
            className="w-full"
            loading={busy === 'code'}
            disabled={busy !== null || code.trim().length === 0}
          >
            {mode === 'code' ? <Smartphone className="h-4 w-4" aria-hidden="true" /> : null}
            Verify
          </Button>
        </form>
      )}

      {methods.recoveryCode && (
        <button
          type="button"
          className="min-h-11 w-full text-sm text-fg-secondary underline-offset-2 hover:underline"
          onClick={() => {
            setMode(mode === 'recovery' ? otherMode : 'recovery');
            setCode('');
            setError(null);
          }}
          hidden={mode === 'recovery' && !methods.totp && !methods.passkey}
        >
          {mode !== 'recovery'
            ? 'Lost your device? Use a recovery code'
            : methods.totp
              ? 'Use your authenticator app instead'
              : 'Hide recovery code'}
        </button>
      )}
    </div>
  );
}
