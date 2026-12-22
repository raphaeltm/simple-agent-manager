import { Alert, Button, Pane, Spinner } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';

import { getTwoFactorChallenge } from '../../lib/api/two-factor';
import { signOut } from '../../lib/auth';
import { SecondFactorForm } from './SecondFactorForm';

interface SecondFactorChallengeProps {
  /** The account being signed in to, shown so the person knows which one is asking. */
  email: string;
  /** Re-reads the session after the server accepted the second factor. */
  onVerified: () => void | Promise<void>;
  /** The last session read failed. After a verified factor this offers a retry, not a new code. */
  refreshFailed: boolean;
}

/**
 * Shown instead of the app while this session has proved only its first factor
 * (`AuthProvider`). The API refuses every other request until the second factor is verified.
 */
export function SecondFactorChallenge({
  email,
  onVerified,
  refreshFailed,
}: SecondFactorChallengeProps) {
  // Keyed by email: this screen only exists before the account's data is unlocked, and the key
  // must not be shared with a later account on the same browser.
  const challenge = useQuery({
    queryKey: ['two-factor', 'challenge', email],
    queryFn: getTwoFactorChallenge,
    staleTime: 0,
  });
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  // Set once the server accepted the factor. The code (or recovery code) is spent by then, so if
  // reading the verified session fails, the person retries the read rather than proving again.
  const [verified, setVerified] = useState(false);

  const handleVerified = async () => {
    setVerified(true);
    await onVerified();
  };

  const handleSignOut = async () => {
    setSigningOut(true);
    setSignOutError(null);
    try {
      await signOut();
    } catch (err) {
      setSignOutError(err instanceof Error ? err.message : 'Could not sign out. Try again.');
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <main className="sam-void relative isolate h-[var(--sam-app-height)] overflow-y-auto overflow-x-hidden">
      <div className="flex min-h-full items-center justify-center px-4 py-8">
        <Pane className="w-full max-w-sm px-6 py-8" aria-labelledby="two-factor-title">
          <div className="mb-6 text-center">
            <ShieldCheck className="mx-auto mb-3 h-8 w-8 text-accent" aria-hidden="true" />
            <h1 id="two-factor-title" className="text-2xl font-bold text-fg-primary">
              Two-factor verification
            </h1>
            <p className="mt-2 break-words text-sm text-fg-secondary">
              Confirm it’s you to finish signing in as <strong>{email}</strong>.
            </p>
          </div>

          {verified ? (
            refreshFailed ? (
              <div className="space-y-3">
                <Alert variant="error">
                  You’re verified, but your session could not be loaded.
                </Alert>
                <Button type="button" className="w-full" onClick={() => void onVerified()}>
                  Try again
                </Button>
              </div>
            ) : (
              <div
                className="flex justify-center py-6"
                role="status"
                aria-label="Finishing sign-in"
              >
                <Spinner />
              </div>
            )
          ) : challenge.data ? (
            <SecondFactorForm methods={challenge.data.methods} onVerified={handleVerified} />
          ) : challenge.error ? (
            <Alert variant="error">
              {challenge.error instanceof Error
                ? challenge.error.message
                : 'Could not load your verification options.'}
            </Alert>
          ) : (
            <div className="flex justify-center py-6" role="status" aria-label="Loading">
              <Spinner />
            </div>
          )}

          {signOutError && (
            <Alert variant="error" className="mt-6">
              {signOutError}
            </Alert>
          )}
          <Button
            type="button"
            variant="ghost"
            className="mt-6 w-full"
            loading={signingOut}
            onClick={() => void handleSignOut()}
          >
            Sign out
          </Button>
        </Pane>
      </div>
    </main>
  );
}
