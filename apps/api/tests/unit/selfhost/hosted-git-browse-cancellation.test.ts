import { createFetchHttpClient } from '@simple-agent-manager/repo-hosting';
import { withArtifactsBudget } from '@simple-agent-manager/repo-hosting/internal/repo-browse/artifacts-budget';
import { describe, expect, it, vi } from 'vitest';

import type { HostedGitEnv } from '../../../src/selfhost/hosted-git/env';
import { artifactsRemoteFetch } from '../../../src/selfhost/hosted-git/local-backend';
import { mintHostedGitToken } from '../../../src/selfhost/hosted-git/tokens';

describe('self-hosted browse cancellation through the real HTTP adapter', () => {
  it('propagates the deadline to a pending Durable Object request and frees admission', async () => {
    let forwarded: Request | undefined;
    const stubFetch = vi.fn((request: Request) => {
      forwarded = request;
      return new Promise<Response>((_, reject) => {
        request.signal.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      });
    });
    const env = {
      BASE_DOMAIN: 'fixture.example',
      ARTIFACTS_ENABLED: 'true',
      HOSTED_GIT_BACKEND: 'durable-object',
      ENCRYPTION_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
      DATABASE: {},
      ARTIFACTS_BROWSE_TIMEOUT_MS: '100',
      HOSTED_GIT: { idFromName: (name: string) => name, get: () => ({ fetch: stubFetch }) },
    } as unknown as HostedGitEnv;
    const { token } = await mintHostedGitToken(env, { repo: 'fixture', scope: 'read' });
    const client = createFetchHttpClient(artifactsRemoteFetch(env));
    await expect(
      withArtifactsBudget(env, async (budget) => {
        await budget.http(client).request({
          url: 'https://api.fixture.example/git/fixture.git/info/refs?service=git-upload-pack',
          method: 'GET',
          headers: { authorization: 'Basic ' + Buffer.from('x:' + token).toString('base64') },
        });
      })
    ).rejects.toMatchObject({ statusCode: 408 });
    expect(stubFetch).toHaveBeenCalledOnce();
    expect(forwarded?.signal.aborted).toBe(true);
    expect(forwarded?.headers.has('authorization')).toBe(false);
    await expect(withArtifactsBudget(env, async () => 'released')).resolves.toBe('released');
  });
});
