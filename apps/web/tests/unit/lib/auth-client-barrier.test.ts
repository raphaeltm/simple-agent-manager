import { afterEach, describe, expect, it, vi } from 'vitest';

import { authClient } from '../../../src/lib/auth';
import { holdRequests, releaseRequests, RequestHeldError } from '../../../src/lib/request-gate';

describe('the sign-in library and the request barrier', () => {
  const realFetch = window.fetch;
  afterEach(() => {
    releaseRequests();
    window.fetch = realFetch;
  });

  // BetterAuth keeps the `fetch` it finds when its client is created, which is before the barrier.
  it('cannot send past a barrier closed after its client was created', async () => {
    const network = vi.fn(() => Promise.resolve(Response.json({ status: true })));
    window.fetch = network;
    holdRequests();
    await expect(authClient.updateUser({ name: 'Ada' })).rejects.toBeInstanceOf(RequestHeldError);
    expect(network).not.toHaveBeenCalled();

    releaseRequests();
    await authClient.updateUser({ name: 'Ada' });
    expect(network).toHaveBeenCalled();
  });
});
