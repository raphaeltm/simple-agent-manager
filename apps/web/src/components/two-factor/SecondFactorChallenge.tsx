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
  onVerified: () => void | Promise<void>;
}

/**
 * Shown instead of the app while this session has proved only its first factor
 * (`AuthProvider`). The API refuses every other request until the second factor is verified.
 */
export function SecondFactorChallenge({ email, onVerified }: SecondFactorChallengeProps) {
  // Keyed by email: this screen only exists before the account's data is unlocked, and the key
  // must not be shared with a later account on the same browser.
  const challenge = useQuery({
    queryKey: ['two-factor', 'challenge', email],
    queryFn: getTwoFactorChallenge,
    staleTime: 0,
  });
  const [signingOut, setSigningOut] = useState(false);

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

          {challenge.data ? (
            <SecondFactorForm methods={challenge.data.methods} onVerified={onVerified} />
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

          <Button
            type="button"
            variant="ghost"
            className="mt-6 w-full"
            loading={signingOut}
            onClick={() => {
              setSigningOut(true);
              void signOut().catch(() => setSigningOut(false));
            }}
          >
            Sign out
          </Button>
        </Pane>
      </div>
    </main>
  );
}
