import { Alert, Button, Dialog, Spinner } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getTwoFactorChallenge, isStepUpRequired } from '../../lib/api/two-factor';
import { SecondFactorForm } from './SecondFactorForm';

export class StepUpCancelledError extends Error {
  constructor() {
    super('Verification cancelled');
    this.name = 'StepUpCancelledError';
  }
}

interface StepUpDialogProps {
  readonly isOpen: boolean;
  readonly onVerified: () => void;
  readonly onCancel: () => void;
}

/** "Confirm it's you": asks for a second factor before a sensitive change goes through. */
export function StepUpDialog({ isOpen, onVerified, onCancel }: StepUpDialogProps) {
  const challenge = useQuery({
    queryKey: ['two-factor', 'step-up-methods'],
    queryFn: getTwoFactorChallenge,
    enabled: isOpen,
    staleTime: 0,
    retry: false,
  });
  // The last factor was removed meanwhile, in another tab. There is nothing left to prove, so the
  // action goes on and the API says what it needs. An older answer may be out of date.
  const nothingToAsk =
    isOpen &&
    !challenge.isFetching &&
    challenge.data !== undefined &&
    !challenge.data.methods.totp &&
    !challenge.data.methods.passkey;
  useEffect(() => {
    if (nothingToAsk) onVerified();
  }, [nothingToAsk, onVerified]);
  let body: ReactNode;
  if (challenge.data && (challenge.data.methods.totp || challenge.data.methods.passkey)) {
    body = <SecondFactorForm methods={challenge.data.methods} onVerified={onVerified} />;
  } else if (challenge.error) {
    body = (
      <div className="space-y-3">
        <Alert variant="error">Could not load your verification options.</Alert>
        <Button type="button" variant="raised" onClick={() => void challenge.refetch()}>
          Try again
        </Button>
      </div>
    );
  } else {
    body = (
      <div className="flex justify-center py-4" role="status" aria-label="Loading">
        <Spinner />
      </div>
    );
  }
  return (
    <Dialog isOpen={isOpen} onClose={onCancel} maxWidth="sm" aria-labelledby="step-up-title">
      <div className="space-y-4">
        <div>
          <h2 id="step-up-title" className="text-lg font-semibold text-fg-primary">
            Confirm it’s you
          </h2>
          <p className="mt-1 text-sm text-fg-secondary">
            Use your passkey or authenticator app to make this change.
          </p>
        </div>
        {body}
        <Button type="button" variant="ghost" className="w-full" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}

interface PendingPrompt {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Run an API call that may need a recent second factor (`requireRecentSecondFactor` on the
 * API). When the API answers SECOND_FACTOR_STEP_UP_REQUIRED, ask for the factor and retry once.
 * Render `stepUpDialog` once in the component using it. Rejects with `StepUpCancelledError`
 * when the person closes the prompt. Calls that need a step-up while one is already showing wait
 * for that same prompt instead of replacing it. With `always` the prompt comes first, for an action
 * that a person confirms each time, whatever they proved a moment ago.
 */
export function useStepUp(): {
  withStepUp: <T>(action: () => Promise<T>, options?: { always: boolean }) => Promise<T>;
  stepUpDialog: ReactNode;
} {
  const [open, setOpen] = useState(false);
  const pending = useRef<PendingPrompt | null>(null);

  const prompt = useCallback((): Promise<void> => {
    if (pending.current) return pending.current.promise;
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    pending.current = { promise, resolve, reject };
    setOpen(true);
    return promise;
  }, []);

  const withStepUp = useCallback(
    async <T,>(action: () => Promise<T>, options?: { always: boolean }): Promise<T> => {
      if (options?.always) {
        await prompt();
        return action();
      }
      try {
        return await action();
      } catch (error) {
        if (!isStepUpRequired(error)) throw error;
        await prompt();
        return action();
      }
    },
    [prompt]
  );

  const settle = useCallback((verified: boolean) => {
    const current = pending.current;
    pending.current = null;
    setOpen(false);
    if (verified) current?.resolve();
    else current?.reject(new StepUpCancelledError());
  }, []);

  // A prompt left open when the page goes away must not leave its callers waiting forever.
  useEffect(() => () => pending.current?.reject(new StepUpCancelledError()), []);

  const stepUpDialog = useMemo(
    () => (
      <StepUpDialog isOpen={open} onVerified={() => settle(true)} onCancel={() => settle(false)} />
    ),
    [open, settle]
  );

  return { withStepUp, stepUpDialog };
}
