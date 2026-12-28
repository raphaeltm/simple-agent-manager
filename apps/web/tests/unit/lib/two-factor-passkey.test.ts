/** What a sign-in prompt may ask a passkey to sign. */
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ request: vi.fn(), startAuthentication: vi.fn() }));
vi.mock('../../../src/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api/client')>()),
  request: mocks.request,
}));
vi.mock('@simplewebauthn/browser', () => ({ startAuthentication: mocks.startAuthentication }));

import { verifyWithPasskey } from '../../../src/lib/api/two-factor';
import { updateChallenge } from '../../../src/lib/machine-lock';

const asks = (challenge: string) =>
  mocks.request.mockImplementation(async (path: string) =>
    path.endsWith('/options') ? { options: { challenge } } : {}
  );
beforeEach(() => {
  vi.clearAllMocks();
  mocks.startAuthentication.mockResolvedValue({ id: 'key-1' });
});

it('never signs the update of a machine, whatever SAM asks for', async () => {
  asks(updateChallenge('01MAXDC5TGRRTT55JQF5X3Z0KW', 'docker', 'x'.repeat(43)));
  await expect(verifyWithPasskey()).rejects.toThrow(/something else than a sign-in/);
  // Also the shortest one that a machine would take.
  asks(updateChallenge('', 'docker', ''));
  await expect(verifyWithPasskey()).rejects.toThrow(/something else than a sign-in/);
  expect(mocks.startAuthentication).not.toHaveBeenCalled();
  expect(mocks.request).toHaveBeenCalledTimes(2);
});

it('signs the 32 random bytes of a sign-in', async () => {
  const challenge = Buffer.alloc(32, 200).toString('base64url');
  asks(challenge);
  await verifyWithPasskey();
  expect(mocks.startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge } });
  expect(mocks.request).toHaveBeenLastCalledWith(
    '/api/two-factor/verify/passkey',
    expect.objectContaining({ body: JSON.stringify({ response: { id: 'key-1' } }) })
  );
});
