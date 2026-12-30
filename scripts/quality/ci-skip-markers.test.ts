import { describe, expect, it, vi } from 'vitest';

import { checkCiSkipMarkers } from './check-ci-skip-markers';
import { loadWorkflow } from './ci-job-simulator';

const markers = [
  '[skip ci]',
  '[ci skip]',
  '[skip actions]',
  '[no ci]',
  '[actions skip]',
  'skip-checks: true',
];
const clean = {
  title: 'fix: preserve CI',
  body: 'Validation complete',
  commits: 1,
  head: { sha: 'head' },
};
const env = {
  GITHUB_TOKEN: 'fixture',
  GITHUB_REPOSITORY: 'owner/repo',
  GITHUB_API_URL: 'https://api.example.test',
};
function api(pr = clean, messages = ['fix: clean']) {
  return vi
    .fn<typeof fetch>()
    .mockImplementation(
      async (url) =>
        new Response(
          JSON.stringify(
            String(url).includes('/commits?')
              ? messages.map((message) => ({ commit: { message } }))
              : pr
          )
        )
    );
}

describe('CI skip markers in squash inputs', () => {
  it.each(markers)(
    'rejects %s case-insensitively in title, body and branch commit',
    async (marker) => {
      for (const field of ['title', 'body', 'commit']) {
        const message = `prose\n${marker.toUpperCase()}\nmore prose`;
        const pr = field === 'commit' ? clean : { ...clean, [field]: message };
        await expect(
          checkCiSkipMarkers(1, 'head', env, api(pr, [field === 'commit' ? message : 'clean']))
        ).rejects.toThrow('CI skip marker');
      }
    }
  );
  it('passes clean inputs', async () => {
    await expect(checkCiSkipMarkers(1, 'head', env, api())).resolves.toBe(1);
  });
  it('paginates so a marker after the first page cannot hide', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...clean, commits: 101 })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(Array.from({ length: 100 }, () => ({ commit: { message: 'clean' } })))
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify([{ commit: { message: '[no ci]' } }])));
    await expect(checkCiSkipMarkers(1, 'head', env, fetchImpl)).rejects.toThrow('CI skip marker');
    expect(fetchImpl).toHaveBeenLastCalledWith(
      expect.stringContaining('page=2'),
      expect.anything()
    );
  });
  it('fails closed on incomplete commits, changed head, API errors and missing token', async () => {
    await expect(checkCiSkipMarkers(1, 'head', env, api({ ...clean, commits: 2 }))).rejects.toThrow(
      'Incomplete'
    );
    await expect(checkCiSkipMarkers(1, 'old', env, api())).rejects.toThrow('head changed');
    await expect(checkCiSkipMarkers(1, 'head', {}, api())).rejects.toThrow('GITHUB_TOKEN');
    const badApi = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 403 }));
    await expect(checkCiSkipMarkers(1, 'head', env, badApi)).rejects.toThrow('HTTP 403');
  });
  it('is wired into a required always-running check with PR read permission', () => {
    const workflow = loadWorkflow();
    const job = workflow.jobs['secret-scan']!;
    expect(workflow.jobs['durable-object-workers']!.needs).toContain('secret-scan');
    const step = job.steps!.find((s) => s.name === 'Reject CI skip markers')!;
    expect(step.run).toBe('pnpm exec tsx scripts/quality/check-ci-skip-markers.ts');
    expect(step.if).toBe("github.event_name == 'pull_request'");
    expect(job).toHaveProperty('permissions', {
      actions: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(step.env?.GITHUB_TOKEN).toBe('${{ github.token }}');
  });
});
