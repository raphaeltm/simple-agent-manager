import { afterEach, describe, expect, it, vi } from 'vitest';

import { ScalewayProvider } from '../../src/scaleway';
import { ProviderError, type VMConfig } from '../../src/types';
import { createMockScalewayServer } from '../fixtures/scaleway-mocks';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const config: VMConfig = {
  name: 'node-test',
  size: 'small',
  location: 'fr-par-1',
  userData: '#cloud-config',
  image: '00000000-0000-4000-8000-000000000001',
};
const provider = () => new ScalewayProvider('token', 'project', 'fr-par-1');

async function createError(): Promise<ProviderError> {
  const err = await provider()
    .createVM(config)
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ProviderError);
  if (!(err instanceof ProviderError)) throw new Error('expected create error');
  return err;
}

describe('Scaleway create errors at the real HTTP boundary', () => {
  it.each([
    [503, 'transient', 'DEV1-M is out of stock in this zone', 'transient_capacity'],
    [400, 'invalid_request_error', 'insufficient capacity for DEV1-M', 'transient_capacity'],
    [409, undefined, 'no available instances for DEV1-M', 'transient_capacity'],
    [403, 'permission_denied', 'out of stock access denied', 'auth_error'],
    [401, 'denied', 'invalid token', 'auth_error'],
    [403, 'quota_exceeded', 'quota exceeded', 'quota_exceeded'],
    [400, 'quota_exceeded', 'quota exceeded', 'quota_exceeded'],
    [429, undefined, 'too many requests', 'rate_limited'],
    [400, 'invalid_request_error', 'invalid commercial type', 'invalid_config'],
    [503, undefined, 'Service Unavailable', 'unknown'],
    [503, 'transient', 'Service temporarily unavailable', 'unknown'],
    [503, 'transient', 'resource unavailable', 'unknown'],
    [500, undefined, 'Internal server error', 'unknown'],
  ])('HTTP %s / %s / %s -> %s', async (status, type, message, category) => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ type, message }), { status })
    );
    globalThis.fetch = fetchMock;
    // Repeat to prove the fixture retains its body and code on each call.
    for (let attempt = 0; attempt < 2; attempt++) {
      const err = await createError();
      expect(err).toMatchObject({
        statusCode: status,
        providerCode: type,
        category,
        message: `scaleway API error (${status}): ${message}`,
      });
      expect(err.cause).toBeInstanceOf(ProviderError);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['listVMs', 'getVM', 'deleteVM', 'powerOn', 'powerOff', 'validateToken'] as const)(
    'classifies VM operation %s without masking authorization errors',
    async (operation) => {
      globalThis.fetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ type: 'permission_denied', message: 'invalid token' }), {
            status: 403,
          })
      );
      const p = provider();
      const result =
        operation === 'listVMs'
          ? p.listVMs()
          : operation === 'validateToken'
            ? p.validateToken()
            : p[operation]('server-id');
      await expect(result).rejects.toMatchObject({
        category: 'auth_error',
        providerCode: 'permission_denied',
        message: 'scaleway API error (403): invalid token',
      });
    }
  );

  it.each([true, false])(
    'never offers quota fallback after allocation (cleanup succeeds=%s)',
    async (cleanupSucceeds) => {
      globalThis.fetch = vi.fn(async (input, init) => {
        if (String(input).endsWith('/servers'))
          return new Response(JSON.stringify({ server: createMockScalewayServer() }), {
            status: 201,
          });
        if (cleanupSucceeds && init?.body === JSON.stringify({ action: 'terminate' }))
          return new Response('{}', { status: 202 });
        return new Response(JSON.stringify({ type: 'quota_exceeded', message: 'quota exceeded' }), {
          status: 403,
        });
      });
      expect(await createError()).toMatchObject({
        category: 'unknown',
        providerCode: 'quota_exceeded',
        message: 'scaleway API error (403): quota exceeded',
      });
    }
  );

  it('retains the original code and never falls back when cleanup itself fails', async () => {
    globalThis.fetch = vi.fn(async (input, init) => {
      if (String(input).endsWith('/servers'))
        return new Response(JSON.stringify({ server: createMockScalewayServer() }), {
          status: 201,
        });
      if (init?.body === JSON.stringify({ action: 'terminate' }))
        return new Response(
          JSON.stringify({ type: 'permission_denied', message: 'cleanup permission denied' }),
          { status: 403 }
        );
      return new Response(JSON.stringify({ type: 'transient', message: 'out of stock' }), {
        status: 503,
      });
    });
    expect(await createError()).toMatchObject({
      category: 'unknown',
      providerCode: 'transient',
      message: 'scaleway API error (503): out of stock',
      context: {
        cleanup: {
          serverId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
          error: { message: 'scaleway API error (403): cleanup permission denied' },
        },
      },
    });
  });

  it('keeps an empty 503 ambiguous', async () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 503 }));
    expect(await createError()).toMatchObject({
      category: 'unknown',
      providerCode: undefined,
      message: 'scaleway API error (503): HTTP 503',
    });
  });

  it.each(['upload', 'poweron'])(
    'never offers fallback after allocation fails at %s',
    async (step) => {
      globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/servers'))
          return new Response(JSON.stringify({ server: createMockScalewayServer() }), {
            status: 201,
          });
        if (url.includes('/user_data/') && step !== 'upload')
          return new Response(null, { status: 204 });
        if (init?.body === JSON.stringify({ action: 'terminate' }))
          return new Response('{}', { status: 202 });
        return new Response(JSON.stringify({ type: 'transient', message: 'out of stock' }), {
          status: 503,
        });
      });
      expect(await createError()).toMatchObject({
        category: 'unknown',
        providerCode: 'transient',
        message: 'scaleway API error (503): out of stock',
        context: { serverId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' },
      });
    }
  );

  it('preserves a ProviderError-shaped caller abort and starts no cleanup or follow-up', async () => {
    const controller = new AbortController();
    const reason = new ProviderError('scaleway', 503, 'out of stock', {
      category: 'transient_capacity',
    });
    const fetchMock = vi.fn(async () => {
      controller.abort(reason);
      throw reason;
    });
    globalThis.fetch = fetchMock;
    await expect(provider().createVM(config, { signal: controller.signal })).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(provider().createVM(config, { signal: controller.signal })).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
