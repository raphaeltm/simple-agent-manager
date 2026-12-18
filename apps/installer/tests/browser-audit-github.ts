import { readFileSync } from 'node:fs';

import { expect, type Page } from '@playwright/test';

/** The installer protocol a supported release carries. */
const protocol = readFileSync(
  new URL('../../../scripts/deploy/installer-protocol.json', import.meta.url),
  'utf8'
);

/**
 * The GitHub read surfaces of a completed installation (github-read.ts, github-token.ts): the
 * GitHub read token control, unset and set, and the update check when GitHub rate-limits it,
 * next to the different "release does not support this installer protocol" refusal. The real
 * service code runs in this process, so its GitHub reads go through the fetch stubbed here.
 * Leaves the service as it found it: no token, the real fetch restored.
 */
export async function auditGithubReads(
  page: Page,
  target: string,
  env: Record<string, unknown>,
  captureState: (page: Page, name: string) => Promise<number>
) {
  let screenshots = 0;
  const realFetch = globalThis.fetch;
  let github: (url: string, init?: RequestInit) => Response = () =>
    new Response('', { status: 503 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/^https:\/\/(?:github\.com|api\.github\.com|raw\.githubusercontent\.com)\//.test(url))
      return github(url, init);
    return realFetch(input, init);
  }) as typeof fetch;
  const previous = { attempts: env.GITHUB_READ_ATTEMPTS, backoff: env.GITHUB_READ_BACKOFF_MS };
  Object.assign(env, { GITHUB_READ_ATTEMPTS: '2', GITHUB_READ_BACKOFF_MS: '0' });
  try {
    // The token control as an owner first sees it.
    await page.goto(target + '/?tab=settings');
    const section = page.locator('section.github-token');
    await expect(section.getByRole('heading', { name: 'GitHub read token' })).toBeVisible();
    await expect(section.locator('.svc-chip')).toHaveText('Not set');
    await expect(section.locator('input[type="password"][name="token"]')).toBeVisible();
    await section.scrollIntoViewIfNeeded();
    screenshots += await captureState(page, 'maintenance-github-token-unset');

    // GitHub rate-limits the comparison: the page names the check, the reset and the token.
    const reset = Math.floor(Date.now() / 1000) + 1800;
    github = (url) => {
      if (url.endsWith('.git/git-upload-pack')) return lsRefs('v2026.12.14', 'd'.repeat(40));
      return new Response('{"message":"API rate limit exceeded"}', {
        status: 403,
        headers: {
          'x-ratelimit-limit': '60',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(reset),
          'x-ratelimit-resource': 'core',
        },
      });
    };
    await page.goto(target + '/?tab=overview');
    await page.getByRole('button', { name: 'Check for an update', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Update unavailable' })).toBeVisible();
    await expect(
      page.getByText(
        'GitHub refused the request (rate limited) while checking that the release is newer than your installed source.'
      )
    ).toBeVisible();
    await expect(
      page.getByText(/return to maintenance and add one under GitHub read token/)
    ).toBeVisible();
    screenshots += await captureState(page, 'maintenance-update-rate-limited');

    // The release lookup itself rate-limited: no token advice (github.com never receives it).
    github = () => new Response('', { status: 429, headers: { 'retry-after': '0' } });
    await page.goto(target + '/?tab=overview');
    await page.getByRole('button', { name: 'Check for an update', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Could not check releases' })).toBeVisible();
    await expect(page.getByText(/while looking up the latest release/)).toBeVisible();
    await expect(page.getByText(/GitHub read token/)).toHaveCount(0);
    screenshots += await captureState(page, 'maintenance-release-rate-limited');

    // Control: a release that lacks the installer protocol says so, not "rate limited".
    github = (url, init) => {
      if (url.endsWith('.git/git-upload-pack')) return lsRefs('v2026.12.14', 'd'.repeat(40));
      if (url.includes('/compare/'))
        return Response.json({ status: 'ahead', ahead_by: 3, behind_by: 0 });
      if (url.endsWith('/installer-protocol.json') && init?.method !== 'HEAD')
        return Response.json({ schemaVersion: 1, protocolVersion: 999 });
      return new Response(null, { status: 200 });
    };
    await page.goto(target + '/?tab=overview');
    await page.getByRole('button', { name: 'Check for an update', exact: true }).click();
    await expect(
      page.getByText('This release does not support this installer protocol.')
    ).toBeVisible();
    await expect(page.getByText(/rate limited/)).toHaveCount(0);
    screenshots += await captureState(page, 'maintenance-update-unsupported');

    // GitHub history was replaced: the release is on main, the installed commit is known to
    // GitHub but shares no history with it (compare 404). The owner sees the explanation and a
    // one-time approval (history-replaced.ts); nothing is approved here.
    github = (url, init) => {
      if (url.endsWith('.git/git-upload-pack')) return lsRefs('v2026.12.14.1', 'd'.repeat(40));
      if (url.includes('/compare/' + 'd'.repeat(40) + '...main'))
        return Response.json({ status: 'identical', ahead_by: 0, behind_by: 0 });
      if (url.includes('/compare/'))
        return Response.json({ message: 'No common ancestor' }, { status: 404 });
      if (url.endsWith('/installer-protocol.json') && init?.method !== 'HEAD')
        return new Response(protocol);
      return new Response(null, { status: 200 });
    };
    await page.goto(target + '/?tab=overview');
    await page.getByRole('button', { name: 'Check for an update', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'GitHub history was replaced' })).toBeVisible();
    await expect(page.getByText(/Agents can never approve this/)).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Approve this update across the new history' })
    ).toBeVisible();
    screenshots += await captureState(page, 'maintenance-update-history-replaced');

    // The control once a token is set: never shown back, only "Set" and a remove button.
    env.GITHUB_READ_TOKEN = 'github_pat_' + 'A'.repeat(70);
    await page.goto(target + '/?tab=settings');
    await expect(section.locator('.svc-chip')).toHaveText('Set');
    await expect(section.getByRole('button', { name: 'Remove the token' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText('A'.repeat(20));
    await section.scrollIntoViewIfNeeded();
    screenshots += await captureState(page, 'maintenance-github-token-set');
  } finally {
    globalThis.fetch = realFetch;
    delete env.GITHUB_READ_TOKEN;
    Object.assign(env, {
      GITHUB_READ_ATTEMPTS: previous.attempts,
      GITHUB_READ_BACKOFF_MS: previous.backoff,
    });
  }
  return screenshots;
}

/** GitHub's protocol v2 ls-refs answer with one annotated release tag. */
function lsRefs(tag: string, commit: string): Response {
  const line = `${'a'.repeat(40)} refs/tags/${tag} peeled:${commit}\n`;
  const packet = (new TextEncoder().encode(line).byteLength + 4).toString(16).padStart(4, '0');
  return new Response(packet + line + '0000');
}
