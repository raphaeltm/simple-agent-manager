import { Button, Dialog, Spinner } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';

import { getTwoFactorChallenge, isStepUpRequired } from '../../lib/api/two-factor';
import { SecondFactorForm } from './SecondFactorForm';

export class StepUpCancelledError extends Error {
  constructor() {
    super('Verification cancelled');
    this.name = 'StepUpCancelledError';
  }
}

interface StepUpDialogProps {
  isOpen: boolean;
  onVerified: () => void;
  onCancel: () => void;
}

/** "Confirm it's you": asks for a second factor before a sensitive change goes through. */
export function StepUpDialog({ isOpen, onVerified, onCancel }: StepUpDialogProps) {
  const challenge = useQuery({
    queryKey: ['two-factor', 'step-up-methods'],
    queryFn: getTwoFactorChallenge,
    enabled: isOpen,
    staleTime: 0,
  });
  return (
    <Dialog isOpen={isOpen} onClose={onCancel} maxWidth="sm" aria-labelledby="step-up-title">
      <div className="space-y-4">
        <div>
          <h2 id="step-up-title" className="text-lg font-semibold text-fg-primary">
            Confirm it’s you
          </h2>
          <p className="mt-1 text-sm text-fg-secondary">
            This change needs a fresh check of your second factor.
          </p>
        </div>
        {challenge.data ? (
          <SecondFactorForm methods={challenge.data.methods} onVerified={onVerified} />
        ) : (
          <div className="flex justify-center py-4" role="status" aria-label="Loading">
            <Spinner />
          </div>
        )}
        <Button type="button" variant="ghost" className="w-full" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * Run an API call that may need a recent second factor (`requireRecentSecondFactor` on the
 * API). When the API answers SECOND_FACTOR_STEP_UP_REQUIRED, ask for the factor and retry once.
 * Render `stepUpDialog` once in the component using it. Rejects with `StepUpCancelledError`
 * when the person closes the prompt.
 */
export function useStepUp(): {
  withStepUp: <T>(action: () => Promise<T>) => Promise<T>;
  stepUpDialog: ReactNode;
} {
  const [open, setOpen] = useState(false);
  const waiter = useRef<{ resolve: () => void; reject: (error: Error) => void } | null>(null);

  const withStepUp = useCallback(async <T,>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      if (!isStepUpRequired(error)) throw error;
      await new Promise<void>((resolve, reject) => {
        waiter.current = { resolve, reject };
        setOpen(true);
      });
      return action();
    }
  }, []);

  const settle = useCallback((verified: boolean) => {
    const current = waiter.current;
    waiter.current = null;
    setOpen(false);
    if (verified) current?.resolve();
    else current?.reject(new StepUpCancelledError());
  }, []);

  const stepUpDialog = useMemo(
    () => (
      <StepUpDialog isOpen={open} onVerified={() => settle(true)} onCancel={() => settle(false)} />
    ),
    [open, settle]
  );

  return { withStepUp, stepUpDialog };
}
