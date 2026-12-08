import type { APIRequestContext } from '@playwright/test';
import { afterEach, describe, expect, it } from 'vitest';

import {
  deployCheckFetch,
  fetchWithDeployCheck,
  isSmokeOriginWebSocket,
  mockSmokeWebSocket,
  smokeOrigins,
} from '../../tests/smoke/deploy-check';

const SECRET = 'DEPLOY_CHECK_CANARY_7f3a';

function fakeRequest(behaviour: (url: string, options: Record<string, unknown>) => unknown) {
  const calls: { url: string; options: Record<string, unknown> }[] = [];
  const request = {
    fetch: async (url: string, options: Record<string, unknown>) => {
      calls.push({ url, options });
      return behaviour(url, options);
    },
  } as unknown as APIRequestContext;
  return { request, calls };
}

describe('smoke-test deploy-check API helper', () => {
  afterEach(() => {
    delete process.env.DEPLOY_CHECK_HEADER_VALUE;
  });

  it('sends the header with redirects disabled, keeping the caller options', async () => {
    process.env.DEPLOY_CHECK_HEADER_VALUE = SECRET;
    const { request, calls } = fakeRequest(() => 'response');
    await expect(
      deployCheckFetch(request, 'https://api.example.test/api/auth/token-login', {
        method: 'POST',
        data: { token: 't' },
        headers: { 'Content-Type': 'application/json' },
        maxRedirects: 5,
      })
    ).resolves.toBe('response');
    expect(calls).toEqual([
      {
        url: 'https://api.example.test/api/auth/token-login',
        options: {
          method: 'POST',
          data: { token: 't' },
          headers: { 'Content-Type': 'application/json', 'x-sam-deploy-check': SECRET },
          maxRedirects: 0,
        },
      },
    ]);
  });

  it('rethrows a failed call without the secret Playwright puts in its call log', async () => {
    process.env.DEPLOY_CHECK_HEADER_VALUE = SECRET;
    const { request } = fakeRequest(() => {
      throw new Error(
        `apiRequestContext.fetch: connect ETIMEDOUT\nCall log:\n  - → GET https://api.example.test/health\n    - x-sam-deploy-check: ${SECRET}\n    - x-again: ${SECRET}`
      );
    });
    const failure = await deployCheckFetch(request, 'https://api.example.test/health').catch(
      (error: Error) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('connect ETIMEDOUT');
    expect((failure as Error).message).toContain('x-sam-deploy-check: [deploy-check header]');
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain(SECRET);
    expect((failure as Error).cause).toBeUndefined();
  });

  it('adds nothing and changes no error when the secret is not configured', async () => {
    const { request, calls } = fakeRequest(() => {
      throw new Error('apiRequestContext.fetch: getaddrinfo ENOTFOUND');
    });
    await expect(deployCheckFetch(request, 'https://api.example.test/health')).rejects.toThrow(
      'apiRequestContext.fetch: getaddrinfo ENOTFOUND'
    );
    expect(calls[0].options).toEqual({ headers: {}, maxRedirects: 0 });
  });
});

describe('smoke-test WebSocket stand-in', () => {
  const origins = new Set(['https://app.example.test', 'https://api.example.test']);

  it('matches only secure sockets to a smoke origin', () => {
    expect(
      isSmokeOriginWebSocket(new URL('wss://api.example.test/api/notifications/ws'), origins)
    ).toBe(true);
    expect(isSmokeOriginWebSocket(new URL('wss://api.example.test:8443/ws'), origins)).toBe(false);
    expect(isSmokeOriginWebSocket(new URL('ws://api.example.test/ws'), origins)).toBe(false);
    expect(isSmokeOriginWebSocket(new URL('wss://other.example.test/ws'), origins)).toBe(false);
  });

  it('answers the keep-alive ping with pong and drops everything else', () => {
    let handler: ((message: string | Buffer) => unknown) | undefined;
    const sent: string[] = [];
    mockSmokeWebSocket({
      onMessage: (h) => {
        handler = h;
      },
      send: (message) => {
        sent.push(String(message));
      },
    });
    handler?.(JSON.stringify({ type: 'ping' }));
    handler?.(JSON.stringify({ type: 'subscribe', channel: 'x' }));
    handler?.('not json');
    handler?.('null');
    handler?.(Buffer.from(JSON.stringify({ type: 'ping' })));
    expect(sent).toEqual([JSON.stringify({ type: 'pong' })]);
  });
});

describe('smoke-test browser route handler', () => {
  function fakeRoute(fetchResult: () => Promise<unknown>) {
    const calls: { fetch: unknown[]; fulfill: unknown[]; abort: unknown[] } = {
      fetch: [],
      fulfill: [],
      abort: [],
    };
    const route = {
      request: () => ({ headers: () => ({ accept: 'text/html', cookie: 'a=b' }) }),
      fetch: async (options: unknown) => {
        calls.fetch.push(options);
        return fetchResult();
      },
      fulfill: async (options: unknown) => {
        calls.fulfill.push(options);
      },
      abort: async (code: unknown) => {
        calls.abort.push(code);
      },
    } as unknown as Parameters<typeof fetchWithDeployCheck>[0];
    return { route, calls };
  }

  it('adds the header to the request headers, refuses redirects and fulfills with the response', async () => {
    const { route, calls } = fakeRoute(async () => 'response-302');
    await fetchWithDeployCheck(route, { 'x-sam-deploy-check': SECRET });
    expect(calls.fetch).toEqual([
      {
        headers: { accept: 'text/html', cookie: 'a=b', 'x-sam-deploy-check': SECRET },
        maxRedirects: 0,
      },
    ]);
    // The browser gets the 3xx itself and follows it without the header.
    expect(calls.fulfill).toEqual([{ response: 'response-302' }]);
    expect(calls.abort).toEqual([]);
  });

  it('aborts a failed fetch instead of continuing with the header', async () => {
    const { route, calls } = fakeRoute(async () => {
      throw new Error(`call log: x-sam-deploy-check: ${SECRET}`);
    });
    await expect(fetchWithDeployCheck(route, { 'x-sam-deploy-check': SECRET })).resolves.toBe(
      undefined
    );
    expect(calls.abort).toEqual(['failed']);
    expect(calls.fulfill).toEqual([]);
  });
});

describe('smoke origins', () => {
  afterEach(() => {
    delete process.env.SMOKE_TEST_URL;
    delete process.env.SMOKE_TEST_API_URL;
  });

  it('routes only https origins of the deployment under test', () => {
    process.env.SMOKE_TEST_URL = 'https://app.example.com/dashboard';
    process.env.SMOKE_TEST_API_URL = 'http://api.example.com';
    expect([...smokeOrigins()]).toEqual(['https://app.example.com']);
  });

  it('routes nothing when no smoke URL is set', () => {
    expect(smokeOrigins().size).toBe(0);
  });
});
