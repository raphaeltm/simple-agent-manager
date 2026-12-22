import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '../../../src/hooks/useToast';
import type { TwoFactorStatus } from '../../../src/lib/api/two-factor';
import { SettingsSecurity } from '../../../src/pages/SettingsSecurity';
import { renderWithQuery } from '../../test-utils/query-test-utils';

const { mockGetStatus, mockRemoveTotp } = vi.hoisted(() => ({
  mockGetStatus: vi.fn(),
  mockRemoveTotp: vi.fn(),
}));

vi.mock('../../../src/lib/api/two-factor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api/two-factor')>()),
  getTwoFactorStatus: () => mockGetStatus(),
  removeTotp: () => mockRemoveTotp(),
}));
vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'user-1' }));

const passkey = { id: 'pk-1', name: 'Phone', createdAt: 0, lastUsedAt: null, backedUp: false };
const session = { method: 'totp', verifiedAt: Date.now(), recentlyVerified: true };
const bothFactors = {
  enabled: true,
  totp: { enabled: true },
  passkeys: [passkey],
  recoveryCodesRemaining: 10,
  session,
} as unknown as TwoFactorStatus;
const passkeyOnly = {
  ...bothFactors,
  totp: { enabled: false },
} as unknown as TwoFactorStatus;

function Providers({ children }: { children: ReactNode }) {
  return <ToastProvider>{children}</ToastProvider>;
}

describe('Settings → Security factor removal', () => {
  beforeEach(() => {
    mockGetStatus.mockReset();
    mockRemoveTotp.mockReset().mockResolvedValue({ success: true });
  });

  it('keeps removal disabled until the status after a removal has arrived', async () => {
    let releaseStatus!: (status: TwoFactorStatus) => void;
    mockGetStatus.mockResolvedValueOnce(bothFactors).mockReturnValueOnce(
      new Promise<TwoFactorStatus>((resolve) => {
        releaseStatus = resolve;
      })
    );
    renderWithQuery(<SettingsSecurity />, { wrapper: Providers });

    const removePasskeyButton = await screen.findByRole('button', { name: 'Remove passkey Phone' });
    expect(removePasskeyButton).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove', exact: true }));
    const confirm = await screen.findByRole('dialog');
    expect(
      within(confirm).getByText('It will no longer work as your second factor.')
    ).toBeVisible();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockRemoveTotp).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalledTimes(2));

    // The removal finished but the fresh status has not: the page stays, the controls wait.
    expect(screen.getByRole('button', { name: 'Remove passkey Phone' })).toBeDisabled();
    expect(screen.getByRole('heading', { name: 'Passkeys' })).toBeVisible();

    releaseStatus(passkeyOnly);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove passkey Phone' })).toBeEnabled()
    );
    // The passkey is now the last factor, and the warning says so.
    fireEvent.click(screen.getByRole('button', { name: 'Remove passkey Phone' }));
    const last = await screen.findByRole('dialog');
    expect(within(last).getByText(/This is your last second factor/)).toBeVisible();
  });
});
