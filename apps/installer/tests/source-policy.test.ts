import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { githubReads } from '../src/service/github-read';
import { internalAncestry, type RepoAccess } from '../src/service/internal-repo';
import { verifySource } from '../src/service/source-policy';
import { fakeArtifacts } from './internal-repo-fixture';
import { supportedProtocol, supportedSourceFetch } from './source-policy-fixture';

const account = 'c'.repeat(32);
const access: RepoAccess = {
  token: 'private-deployment-token',
  accountId: account,
  name: 'svc-source',
};
const hex = (n: number) => n.toString(16).padStart(40, '0');
const reads = () => githubReads({ GITHUB_READ_BACKOFF_MS: '0' });

let artifacts: ReturnType<typeof fakeArtifacts>;
let github: string[];
/** GitHub's answers by URL; undefined passes to the supported-source stand-in. */
let githubAnswer: (url: string, init?: RequestInit) => Response | undefined;
beforeEach(() => {
  artifacts = fakeArtifacts(account);
  github = [];
  githubAnswer = () => undefined;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (artifacts.handles(url)) return artifacts.handle(url, init);
      github.push((init?.method ?? 'GET') + ' ' + url.replace(/^https:\/\/[^/]+/, ''));
      return githubAnswer(url, init) ?? supportedSourceFetch(input, init);
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const protocol = JSON.stringify(supportedProtocol);

describe('the forward-only order from the internal repo', () => {
  it('proves a newer commit ahead from its log without asking GitHub to compare', async () => {
    const history = [hex(1), hex(2), hex(3), hex(4)];
    artifacts.ready('svc-source', history, protocol);
    const verified = await verifySource(hex(4), hex(2), [], access, false, reads());
    expect(verified).toEqual({
      ok: true,
      proof: { protocolVersion: 1, sourceCommit: hex(4), previousSourceCommit: hex(2) },
    });
    // GitHub is asked only whether it knows the commit (agents can push to the internal repo).
    expect(github).toEqual([
      `HEAD /raphaeltm/simple-agent-manager/${hex(4)}/scripts/deploy/installer-protocol.json`,
    ]);
  });

  it('refuses the deployed commit again without GitHub', async () => {
    artifacts.ready('svc-source', [hex(1), hex(2), hex(3)], protocol);
    await expect(verifySource(hex(3), hex(3), [], access, false, reads())).resolves.toEqual({
      ok: false,
      reason: 'not-forward',
    });
    expect(github).toEqual([]);
  });

  it('asks GitHub when the log does not hold the older commit, and refuses what GitHub refuses', async () => {
    // hex(3) is newer than hex(2): the log from hex(2) never meets it.
    artifacts.ready('svc-source', [hex(1), hex(2), hex(3)], protocol);
    githubAnswer = (url) =>
      url.includes('/compare/')
        ? Response.json({ status: 'behind', ahead_by: 0, behind_by: 1 })
        : undefined;
    await expect(verifySource(hex(2), hex(3), [], access, false, reads())).resolves.toEqual({
      ok: false,
      reason: 'not-forward',
    });
    expect(github).toEqual([
      `GET /repos/raphaeltm/simple-agent-manager/compare/${hex(3)}...${hex(2)}?per_page=1&page=2`,
    ]);
  });

  it('accepts a release whose installed predecessor sits on a merged side branch (first-parent log)', async () => {
    // Regression, observed live on 2026-12-13: Artifacts' log follows first parents only, so an
    // ancestor reached through a merge's second parent (hex(8) here) is never listed. Reaching
    // the root without it must not refuse the update: GitHub's compare decides.
    artifacts.ready('svc-source', [hex(1), hex(2), hex(3), hex(4)], protocol);
    githubAnswer = (url) =>
      url.includes(`/compare/${hex(8)}...${hex(4)}`)
        ? Response.json({ status: 'ahead', ahead_by: 3, behind_by: 0 })
        : undefined;
    await expect(verifySource(hex(4), hex(8), [], access, false, reads())).resolves.toEqual({
      ok: true,
      proof: { protocolVersion: 1, sourceCommit: hex(4), previousSourceCommit: hex(8) },
    });
    expect(artifacts.state.logReads).toEqual([`?ref=${hex(4)}&limit=200&offset=0`]);
  });

  it('still refuses a commit GitHub does not know, even when the internal repo says it is ahead', async () => {
    // An agent pushed a commit on top of the deployed one: the log proves order, not origin.
    artifacts.ready('svc-source', [hex(1), hex(2), hex(9)], protocol);
    githubAnswer = (url, init) =>
      init?.method === 'HEAD' && url.includes(hex(9))
        ? new Response(null, { status: 404 })
        : undefined;
    await expect(verifySource(hex(9), hex(2), [], access, false, reads())).resolves.toEqual({
      ok: false,
      reason: 'unsupported-source',
    });
  });

  it('walks pages until it finds the older commit, beyond one page', async () => {
    const history = Array.from({ length: 450 }, (_, index) => hex(index + 1));
    artifacts.ready('svc-source', history, protocol);
    await expect(internalAncestry(access, hex(5), hex(450), Date.now() + 30000)).resolves.toBe(
      'ahead'
    );
    expect(artifacts.state.logReads).toEqual([
      `?ref=${hex(450)}&limit=200&offset=0`,
      `?ref=${hex(450)}&limit=200&offset=200`,
      `?ref=${hex(450)}&limit=200&offset=400`,
    ]);
    // The end of the log without the commit decides nothing, also at an exact page multiple.
    artifacts.state.logReads = [];
    artifacts.ready('svc-source', history.slice(0, 400), protocol);
    await expect(internalAncestry(access, hex(999), hex(400), Date.now() + 30000)).resolves.toBe(
      'unknown'
    );
    expect(artifacts.state.logReads).toHaveLength(3);
  });

  it('gives up without an answer when its deadline is spent or the log is unreadable', async () => {
    artifacts.ready('svc-source', [hex(1), hex(2)], protocol);
    await expect(internalAncestry(access, hex(1), hex(2), Date.now() + 10)).resolves.toBe(
      'unknown'
    );
    // A commit the repo does not hold lists nothing: not evidence of anything.
    await expect(internalAncestry(access, hex(1), hex(7), Date.now() + 30000)).resolves.toBe(
      'unknown'
    );
    artifacts.state.mode = 'forbidden';
    await expect(internalAncestry(access, hex(1), hex(2), Date.now() + 30000)).resolves.toBe(
      'unknown'
    );
  });

  it('in staging mode asks neither the order nor GitHub (unchanged)', async () => {
    artifacts.ready('svc-source', [hex(1), hex(2), hex(3)], protocol);
    await expect(verifySource(hex(1), hex(3), [], access, true, reads())).resolves.toMatchObject({
      ok: true,
    });
    expect(github).toEqual([]);
    expect(artifacts.state.logReads).toEqual([]);
  });
});

describe('precise failures from GitHub', () => {
  it('reports a rate-limited comparison by check and cause, after retrying it', async () => {
    githubAnswer = (url) =>
      url.includes('/compare/')
        ? new Response('', {
            status: 429,
            headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' },
          })
        : undefined;
    const verified = await verifySource(hex(4), hex(2), [], undefined, false, reads());
    expect(verified).toEqual({
      ok: false,
      reason: 'source-unavailable',
      failure: { check: 'compare', cause: 'rate-limited', status: 429, resetAt: 1000 },
    });
    expect(github.filter((line) => line.includes('/compare/'))).toHaveLength(3);
  });

  it('does not repeat a failed GitHub comparison through the GitHub-only fallback', async () => {
    // The log from hex(4) does not hold hex(2), so GitHub is asked.
    artifacts.ready('svc-source', [hex(4)], protocol);
    githubAnswer = (url) =>
      url.includes('/compare/') ? new Response('', { status: 503 }) : undefined;
    const verified = await verifySource(hex(4), hex(2), [], access, false, reads());
    expect(verified).toMatchObject({ reason: 'source-unavailable', failure: { check: 'compare' } });
    expect(github.filter((line) => line.includes('/compare/'))).toHaveLength(3);
  });

  it('reports a failing raw read as unavailable, and a missing file as unsupported', async () => {
    githubAnswer = (url, init) =>
      init?.method === 'HEAD' && url.endsWith('installer-engine-cli.ts')
        ? new Response(null, { status: 502 })
        : undefined;
    await expect(verifySource(hex(4), hex(2), [], undefined, false, reads())).resolves.toEqual({
      ok: false,
      reason: 'source-unavailable',
      failure: { check: 'raw', cause: 'server-error', status: 502 },
    });
    githubAnswer = (url, init) =>
      init?.method === 'HEAD' && url.endsWith('installer-engine-cli.ts')
        ? new Response(null, { status: 404 })
        : undefined;
    await expect(verifySource(hex(4), hex(2), [], undefined, false, reads())).resolves.toEqual({
      ok: false,
      reason: 'unsupported-source',
    });
  });

  it('keeps the unchanged refusals: unpinned commits, an unknown base, a diverged release', async () => {
    await expect(verifySource('main', undefined, [], undefined, false, reads())).resolves.toEqual({
      ok: false,
      reason: 'unsupported-source',
    });
    githubAnswer = (url) =>
      url.includes('/compare/') ? new Response('', { status: 404 }) : undefined;
    await expect(verifySource(hex(4), hex(2), [], undefined, false, reads())).resolves.toEqual({
      ok: false,
      reason: 'unsupported-source',
    });
    githubAnswer = (url) =>
      url.includes('/compare/')
        ? Response.json({ status: 'diverged', ahead_by: 2, behind_by: 1 })
        : undefined;
    await expect(verifySource(hex(4), hex(2), [], undefined, false, reads())).resolves.toEqual({
      ok: false,
      reason: 'not-forward',
    });
  });
});
