import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider, useAuth } from '../../../src/components/AuthProvider';
import { useStepUp } from '../../../src/components/two-factor/StepUp';
import { ApiClientError } from '../../../src/lib/api/client';

const { mockUseSession, mockGetSession, mockRefetch } = vi.hoisted(() => ({
  mockUseSession: vi.fn(),
  mockGetSession: vi.fn(),
  mockRefetch: vi.fn(),
}));

vi.mock('../../../src/lib/auth', () => ({
  authClient: { getSession: (...args: unknown[]) => mockGetSession(...args) },
  signOut: vi.fn(),
  useSession: () => mockUseSession(),
}));

vi.mock('../../../src/lib/terminal-cleanup', () => ({
  broadcastAuthRevocation: vi.fn(),
  cleanupTerminalSecrets: vi.fn(),
  initAuthBroadcastListener: vi.fn(),
  resetAuthRevoked: vi.fn(),
  teardownAuthBroadcastListener: vi.fn(),
}));

const user = {
  id: 'u1',
  email: 'dana@example.com',
  name: 'Dana Reyes',
  role: 'user',
  status: 'active',
  twoFactorEnabled: true,
};
const pending = { user, session: { id: 's1' } };
const verified = {
  user,
  session: { id: 's1', twoFactorVerifiedAt: new Date().toISOString(), twoFactorMethod: 'totp' },
};

function sessionState(data: unknown) {
  return { data, isPending: false, error: null, isRefetching: false, refetch: mockRefetch };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function Protected() {
  const { isAuthenticated } = useAuth();
  return <p>App content (authenticated: {String(isAuthenticated)})</p>;
}

function renderApp(children = <Protected />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockUseSession.mockReset();
  mockGetSession.mockReset().mockResolvedValue({ data: verified });
  mockRefetch.mockReset().mockResolvedValue(undefined);
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/two-factor/challenge')) {
      return json({ pending: true, methods: { totp: true, passkey: false, recoveryCode: true } });
    }
    if (url.endsWith('/api/two-factor/verify/totp')) return json({ verified: true });
    return json({ error: 'NOT_FOUND', message: 'unexpected' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AuthProvider two-factor gate', () => {
  it('shows the challenge instead of the app while the session is pending', async () => {
    mockUseSession.mockReturnValue(sessionState(pending));
    renderApp();
    expect(
      await screen.findByRole('heading', { name: 'Two-factor verification' })
    ).toBeInTheDocument();
    expect(screen.getByText(/dana@example\.com/)).toBeInTheDocument();
    expect(screen.queryByText(/App content/)).not.toBeInTheDocument();
    expect(await screen.findByLabelText('Code from your authenticator app')).toBeInTheDocument();
  });

  it('renders the app for a verified session and for an account without two-factor', async () => {
    mockUseSession.mockReturnValue(sessionState(verified));
    const { unmount } = renderApp();
    expect(await screen.findByText('App content (authenticated: true)')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Two-factor verification' })).toBeNull();
    unmount();

    mockUseSession.mockReturnValue(
      sessionState({ user: { ...user, twoFactorEnabled: false }, session: { id: 's2' } })
    );
    renderApp();
    expect(await screen.findByText('App content (authenticated: true)')).toBeInTheDocument();
  });

  it('a credential session (CLI, token) is not pending', async () => {
    mockUseSession.mockReturnValue(
      sessionState({
        user,
        session: { id: 's3', twoFactorVerifiedAt: Date.now(), twoFactorMethod: 'credential' },
      })
    );
    renderApp();
    expect(await screen.findByText('App content (authenticated: true)')).toBeInTheDocument();
  });

  it('verifies a code, re-reads the session past the cookie cache, then shows the app', async () => {
    let current: unknown = pending;
    mockUseSession.mockImplementation(() => sessionState(current));
    mockRefetch.mockImplementation(async () => {
      current = verified;
    });
    const view = renderApp();
    fireEvent.change(await screen.findByLabelText('Code from your authenticator app'), {
      target: { value: '123 456' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));

    await waitFor(() => expect(mockRefetch).toHaveBeenCalled());
    const verifyCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/api/two-factor/verify/totp')
    );
    expect(JSON.parse(String((verifyCall?.[1] as RequestInit).body))).toEqual({ code: '123 456' });
    expect(mockGetSession).toHaveBeenCalledWith({ query: { disableCookieCache: true } });
    // The session atom changed: the next render shows the app.
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider>
          <Protected />
        </AuthProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByText('App content (authenticated: true)')).toBeInTheDocument();
  });

  it('keeps the challenge and shows the error when the code is wrong', async () => {
    mockUseSession.mockReturnValue(sessionState(pending));
    fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).endsWith('/challenge')
        ? json({ pending: true, methods: { totp: true, passkey: false, recoveryCode: true } })
        : json({ error: 'INVALID_SECOND_FACTOR', message: 'That code did not work' }, 400)
    );
    renderApp();
    fireEvent.change(await screen.findByLabelText('Code from your authenticator app'), {
      target: { value: '000000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByText('That code did not work')).toBeInTheDocument();
    expect(mockRefetch).not.toHaveBeenCalled();
    expect(screen.queryByText(/App content/)).not.toBeInTheDocument();
  });
});

describe('useStepUp', () => {
  function StepUpHarness({ action }: { action: () => Promise<string> }) {
    const { withStepUp, stepUpDialog } = useStepUp();
    const [result, setResult] = useState('idle');
    return (
      <div>
        {stepUpDialog}
        <button
          type="button"
          onClick={() =>
            void withStepUp(action).then(setResult, (err: Error) => setResult(`error:${err.name}`))
          }
        >
          Remove passkey
        </button>
        <p>result: {result}</p>
      </div>
    );
  }

  it('asks for the second factor on SECOND_FACTOR_STEP_UP_REQUIRED, then retries once', async () => {
    mockUseSession.mockReturnValue(sessionState(verified));
    const action = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(
        new ApiClientError('SECOND_FACTOR_STEP_UP_REQUIRED', 'Verify again', 403)
      )
      .mockResolvedValueOnce('removed');
    renderApp(<StepUpHarness action={action} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Remove passkey' }));
    expect(await screen.findByRole('heading', { name: 'Confirm it’s you' })).toBeInTheDocument();
    expect(action).toHaveBeenCalledTimes(1);

    fireEvent.change(await screen.findByLabelText('Code from your authenticator app'), {
      target: { value: '654321' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByText('result: removed')).toBeInTheDocument();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('rejects with StepUpCancelledError when the prompt is closed, without retrying', async () => {
    mockUseSession.mockReturnValue(sessionState(verified));
    const action = vi
      .fn<() => Promise<string>>()
      .mockRejectedValue(new ApiClientError('SECOND_FACTOR_STEP_UP_REQUIRED', 'Verify', 403));
    renderApp(<StepUpHarness action={action} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove passkey' }));
    await screen.findByRole('heading', { name: 'Confirm it’s you' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(await screen.findByText('result: error:StepUpCancelledError')).toBeInTheDocument();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('passes other errors through without prompting', async () => {
    mockUseSession.mockReturnValue(sessionState(verified));
    const action = vi
      .fn<() => Promise<string>>()
      .mockRejectedValue(new ApiClientError('NOT_FOUND', 'gone', 404));
    renderApp(<StepUpHarness action={action} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove passkey' }));
    expect(await screen.findByText('result: error:ApiClientError')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Confirm it’s you' })).toBeNull();
  });
});
