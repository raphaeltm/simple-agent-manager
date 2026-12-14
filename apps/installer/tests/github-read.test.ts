import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  GITHUB_API,
  GITHUB_RAW,
  githubFetch,
  githubJson,
  githubReads,
  latestRelease,
  parseLsRefs,
  ReadFailure,
  readFailureSentence,
} from '../src/service/github-read';
import { lsRefsResponse } from './source-policy-fixture';

const token = 'github_pat_' + 'S'.repeat(40);
const compare = GITHUB_API + '/compare/' + 'a'.repeat(40) + '...' + 'b'.repeat(40);
let warnings: unknown[][];
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warnings.push(args));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Reply = Response | Error | (() => Response);
/** Answers each request with the next reply (the last repeats); a function builds a fresh one. */
function answers(...replies: Reply[]) {
  const seen: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)]!;
      if (reply instanceof Error) throw reply;
      return typeof reply === 'function' ? reply() : reply;
    })
  );
  return seen;
}
const limited = (reset = Math.floor(Date.now() / 1000) + 3600) =>
  new Response('{"message":"API rate limit exceeded"}', {
    status: 403,
    headers: {
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-used': '60',
      'x-ratelimit-reset': String(reset),
      'x-ratelimit-resource': 'core',
    },
  });
const noWait = (extra: Record<string, string> = {}) =>
  githubReads({ GITHUB_READ_BACKOFF_MS: '0', ...extra });

describe('the latest release over git smart-HTTP', () => {
  it('asks git ls-refs for release tags and picks the newest, suffixes included', async () => {
    const seen = answers(
      lsRefsResponse({
        'v2026.09.21': '1'.repeat(40),
        'v2026.12.11': '2'.repeat(40),
        'v2026.12.11.2': '3'.repeat(40),
        'v2026.12.11.10': '4'.repeat(40),
        'v2026.12.10': '5'.repeat(40),
        // Not release tags: never chosen, however they sort.
        'vendor-snapshot': '6'.repeat(40),
        'v2099.01.01-rc': '7'.repeat(40),
      })
    );
    await expect(latestRelease(noWait({ GITHUB_READ_TOKEN: token }))).resolves.toEqual({
      tag: 'v2026.12.11.10',
      commit: '4'.repeat(40),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(
      'https://github.com/raphaeltm/simple-agent-manager.git/git-upload-pack'
    );
    // Protocol v2 commands are POSTed; a GET with a body would be refused before it is sent.
    expect(seen[0]!.init!.method).toBe('POST');
    const headers = seen[0]!.init!.headers as Record<string, string>;
    expect(headers['Git-Protocol']).toBe('version=2');
    expect(String(seen[0]!.init!.body)).toContain('command=ls-refs');
    expect(String(seen[0]!.init!.body)).toContain('ref-prefix refs/tags/v');
    // The owner's token goes to GitHub's API and raw hosts only, never github.com.
    expect(headers.Authorization).toBeUndefined();
    // No REST call at all.
    expect(seen.some(({ url }) => url.includes('api.github.com'))).toBe(false);
  });

  it('reads packet lengths as bytes: a non-ASCII ref before a release does not break the list', async () => {
    // A 2-byte character makes the packet one byte longer than its UTF-16 length.
    answers(
      lsRefsResponse({
        'vendor-café': '6'.repeat(40),
        'v2026.12.13': '8'.repeat(40),
      })
    );
    await expect(latestRelease(noWait())).resolves.toEqual({
      tag: 'v2026.12.13',
      commit: '8'.repeat(40),
    });
  });

  it('uses the peeled commit of an annotated tag and the object of a lightweight one', () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
    const refs = parseLsRefs(
      encode(
        pkt(`${'a'.repeat(40)} refs/tags/v2026.12.12 peeled:${'b'.repeat(40)}\n`) +
          pkt(`${'c'.repeat(40)} refs/tags/v2026.12.13\n`) +
          '0000'
      )
    );
    expect(refs.get('refs/tags/v2026.12.12')).toBe('b'.repeat(40));
    expect(refs.get('refs/tags/v2026.12.13')).toBe('c'.repeat(40));
  });

  it('refuses a malformed or truncated answer, and an answer without release tags', async () => {
    expect(() => parseLsRefs(new TextEncoder().encode('zzzz'))).toThrow(ReadFailure);
    expect(() => parseLsRefs(new TextEncoder().encode('00ff' + 'x'.repeat(10)))).toThrow(
      ReadFailure
    );
    answers(lsRefsResponse({ 'vendor-snapshot': '6'.repeat(40) }));
    await expect(latestRelease(noWait())).rejects.toMatchObject({
      info: { check: 'release', cause: 'invalid' },
    });
  });
});

describe('retries and precise failures', () => {
  it('retries a rate-limited read and succeeds when GitHub allows it again', async () => {
    const seen = answers(
      new Response('', { status: 429, headers: { 'retry-after': '0' } }),
      Response.json({ status: 'ahead' })
    );
    const response = await githubFetch('compare', compare, noWait());
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![1]).toMatchObject({
      check: 'compare',
      cause: 'rate-limited',
      status: 429,
      attempt: 1,
      willRetry: true,
      rateLimit: { 'retry-after': '0' },
    });
  });

  it('stops at once when the primary limit resets after the budget, and names it', async () => {
    const reset = Math.floor(Date.now() / 1000) + 1800;
    const seen = answers(() => limited(reset));
    const failure = await githubFetch('compare', compare, noWait()).catch((error) => error);
    expect(failure).toBeInstanceOf(ReadFailure);
    expect(failure.info).toEqual({
      check: 'compare',
      cause: 'rate-limited',
      status: 403,
      resetAt: reset * 1000,
    });
    // Waiting cannot help inside the budget: one attempt, no sleep.
    expect(seen).toHaveLength(1);
    expect(warnings[0]![1]).toMatchObject({
      willRetry: false,
      authenticated: false,
      rateLimit: {
        limit: '60',
        remaining: '0',
        used: '60',
        reset: String(reset),
        resource: 'core',
      },
    });
  });

  it('waits out a primary limit that resets inside the budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const seen = answers(
      limited(Math.floor(Date.now() / 1000) + 3),
      Response.json({ status: 'ahead' })
    );
    const pending = githubFetch('compare', compare, noWait());
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).status).toBe(200);
    expect(seen).toHaveLength(2);
  });

  it('retries 5xx with doubling backoff, then reports the server error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const seen = answers(() => new Response('', { status: 502 }));
    const pending = githubFetch('raw', GITHUB_RAW + 'a'.repeat(40) + '/x', githubReads()).catch(
      (error) => error
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(seen).toHaveLength(1); // the first retry waits 1 s
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000); // the second waits 2 s
    const failure = await pending;
    expect(seen).toHaveLength(3);
    expect(failure.info).toEqual({ check: 'raw', cause: 'server-error', status: 502 });
    expect(warnings.map((args) => (args[1] as { willRetry: boolean }).willRetry)).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('retries a timeout and a lost connection, then reports which', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    answers(timeout);
    await expect(githubFetch('compare', compare, noWait())).rejects.toMatchObject({
      info: { check: 'compare', cause: 'timeout' },
    });
    expect(warnings).toHaveLength(3);
    warnings = [];
    answers(new TypeError('fetch failed'));
    await expect(githubFetch('commit', compare, noWait())).rejects.toMatchObject({
      info: { check: 'commit', cause: 'network' },
    });
    expect(warnings).toHaveLength(3);
  });

  it('never retries a plain refusal or a missing resource', async () => {
    const refused = answers(new Response('', { status: 403 }));
    await expect(githubFetch('compare', compare, noWait())).rejects.toMatchObject({
      info: { cause: 'refused', status: 403 },
    });
    expect(refused).toHaveLength(1);
    const missing = answers(new Response('', { status: 404 }));
    const failure = await githubFetch('raw', compare, noWait()).catch((error) => error);
    expect(failure.info).toMatchObject({ cause: 'missing', status: 404 });
    // The old sentinel callers rely on.
    expect(failure.message).toBe('Source missing');
    expect(missing).toHaveLength(1);
  });

  it('stays inside the budget: nothing starts once it is spent, and a short rest allows one try', async () => {
    const seen = answers(() => new Response('', { status: 503 }));
    await expect(
      githubFetch('compare', compare, { attempts: 6, backoffMs: 0, deadline: Date.now() - 1 })
    ).rejects.toMatchObject({ info: { check: 'compare' } });
    expect(seen).toHaveLength(0);
    // Less than the retry reserve left: the first attempt still runs, and no retry follows.
    await expect(
      githubFetch('compare', compare, { attempts: 6, backoffMs: 0, deadline: Date.now() + 500 })
    ).rejects.toMatchObject({ info: { cause: 'server-error', status: 503 } });
    expect(seen).toHaveLength(1);
  });

  it('does not wait after the last attempt failed to connect', async () => {
    const seen = answers(new TypeError('fetch failed'));
    const started = Date.now();
    await expect(
      githubFetch('compare', compare, githubReads({ GITHUB_READ_ATTEMPTS: '1' }))
    ).rejects.toMatchObject({ info: { cause: 'network' } });
    expect(seen).toHaveLength(1);
    // The default first backoff is 1 s; none is taken after the final attempt.
    expect(Date.now() - started).toBeLessThan(500);
    expect(warnings[0]![1]).toMatchObject({ willRetry: false });
  });

  it('recognizes a secondary rate limit without wait headers, and does not retry it early', async () => {
    // GitHub: a secondary limit may come as a 403 naming the limit, with no wait headers; the
    // wait is then at least a minute, longer than the default budget.
    const secondary = answers(
      () => new Response('{"message":"You have exceeded a secondary rate limit."}', { status: 403 })
    );
    await expect(githubFetch('compare', compare, noWait())).rejects.toMatchObject({
      info: { cause: 'rate-limited', status: 403 },
    });
    expect(secondary).toHaveLength(1);
    const bare = answers(() => new Response('', { status: 429 }));
    await expect(githubFetch('compare', compare, noWait())).rejects.toMatchObject({
      info: { cause: 'rate-limited', status: 429 },
    });
    expect(bare).toHaveLength(1);
    // Control: an ordinary 403 is a refusal, not a rate limit.
    answers(() => new Response('{"message":"Resource not accessible"}', { status: 403 }));
    await expect(githubFetch('compare', compare, noWait())).rejects.toMatchObject({
      info: { cause: 'refused', status: 403 },
    });
    // The body is never logged.
    expect(JSON.stringify(warnings)).not.toContain('secondary');
  });
});

describe('reading the body inside the attempt', () => {
  /** A 200 whose body fails after the headers, as a dropped connection does. */
  const dropped = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"status":'));
          controller.error(new TypeError('connection reset'));
        },
      }),
      { status: 200 }
    );

  it('retries a body that drops after the headers, within the same budget', async () => {
    const seen = answers(dropped, () => Response.json({ status: 'ahead' }));
    await expect(githubJson('compare', compare, noWait())).resolves.toEqual({ status: 'ahead' });
    expect(seen).toHaveLength(2);
    expect(warnings[0]![1]).toMatchObject({ check: 'compare', cause: 'network', willRetry: true });
  });

  it('reports a body that keeps dropping, and never retries an oversized one', async () => {
    const dropping = answers(dropped);
    await expect(githubJson('compare', compare, noWait())).rejects.toMatchObject({
      info: { check: 'compare', cause: 'network' },
    });
    expect(dropping).toHaveLength(3);
    const oversized = answers(() => new Response('x'.repeat(100), { status: 200 }));
    await expect(githubJson('compare', compare, noWait(), 10)).rejects.toMatchObject({
      info: { check: 'compare', cause: 'invalid' },
    });
    expect(oversized).toHaveLength(1);
    // An unparseable body is an answer too: no retry.
    const garbled = answers(() => new Response('{not json', { status: 200 }));
    await expect(githubJson('compare', compare, noWait())).rejects.toMatchObject({
      info: { cause: 'invalid' },
    });
    expect(garbled).toHaveLength(1);
  });
});

describe('the owner token and the logs', () => {
  it('sends the token to the API and raw hosts, and never logs it', async () => {
    const seen = answers(limited(), () => Response.json({}));
    const reads = noWait({ GITHUB_READ_TOKEN: token });
    await githubFetch('compare', compare, reads).catch(() => undefined);
    await githubFetch('raw', GITHUB_RAW + 'a'.repeat(40) + '/x', reads, { method: 'HEAD' });
    expect((seen[0]!.init!.headers as Record<string, string>).Authorization).toBe(
      'Bearer ' + token
    );
    expect((seen[1]!.init!.headers as Record<string, string>).Authorization).toBe(
      'Bearer ' + token
    );
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]![1]).toMatchObject({ authenticated: true });
    expect(JSON.stringify(warnings)).not.toContain(token);
    expect(JSON.stringify(warnings)).not.toContain('S'.repeat(20));
    // Only the check class is logged, never the URL.
    expect(JSON.stringify(warnings)).not.toContain('api.github.com');
  });

  it('refuses a redirect instead of carrying the token to it', async () => {
    const seen = answers(
      () => new Response(null, { status: 302, headers: { Location: 'https://example.com/' } })
    );
    await expect(
      githubFetch('compare', compare, noWait({ GITHUB_READ_TOKEN: token }))
    ).rejects.toMatchObject({ info: { cause: 'refused', status: 302 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.init!.redirect).toBe('manual');
    // Anonymous reads follow redirects as before.
    const anonymous = answers(Response.json({}));
    await githubFetch('compare', compare, noWait());
    expect(anonymous[0]!.init!.redirect).toBe('follow');
  });

  it('never sends the token to another host', async () => {
    const seen = answers(Response.json({}));
    await githubFetch('compare', 'https://example.com/x', noWait({ GITHUB_READ_TOKEN: token }));
    expect((seen[0]!.init!.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('drops malformed rate-limit header values from the log', async () => {
    answers(
      () =>
        new Response('', {
          status: 429,
          headers: { 'retry-after': '99999', 'x-ratelimit-resource': '<script>alert(1)</script>' },
        })
    );
    await githubFetch('compare', compare, noWait()).catch(() => undefined);
    expect(warnings[0]![1]).toMatchObject({ rateLimit: { 'retry-after': '99999' } });
    expect(JSON.stringify(warnings)).not.toContain('script');
  });
});

describe('what the owner reads', () => {
  it('names the check and the cause', () => {
    const reset = Date.parse('2099-01-01T12:34:00Z');
    expect(
      readFailureSentence(
        { check: 'compare', cause: 'rate-limited', status: 403, resetAt: reset },
        false
      )
    ).toBe(
      "GitHub refused the request (rate limited) while checking that the release is newer than your installed source. Retry in a few minutes. GitHub's limit resets at 12:34 UTC. A GitHub read token raises the limit: return to maintenance and add one under GitHub read token."
    );
    // The release lookup reads github.com over git, which never receives the token.
    expect(
      readFailureSentence({ check: 'release', cause: 'rate-limited', status: 429 }, false)
    ).toBe(
      'GitHub refused the request (rate limited) while looking up the latest release. Retry in a few minutes.'
    );
    expect(
      readFailureSentence({ check: 'release', cause: 'rate-limited', status: 429 }, true)
    ).toBe(
      'GitHub refused the request (rate limited) while looking up the latest release. Retry in a few minutes.'
    );
    expect(readFailureSentence({ check: 'raw', cause: 'server-error', status: 503 }, false)).toBe(
      "GitHub answered with an error (HTTP 503) while reading the release's installer files. Retry later."
    );
    expect(readFailureSentence({ check: 'commit', cause: 'timeout' }, false)).toBe(
      'GitHub did not answer in time while confirming the release commit on GitHub. Retry later.'
    );
    expect(
      readFailureSentence({ check: 'compare', cause: 'refused', status: 401 }, true)
    ).toContain('Check the GitHub read token on the maintenance page.');
    expect(readFailureSentence(undefined, false)).toBe(
      'Source compatibility could not be checked. Retry later.'
    );
  });
});
